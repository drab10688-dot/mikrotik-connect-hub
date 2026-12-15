import crypto from 'crypto';
import { Router, Request, Response } from 'express';
import { pool } from '../lib/db';
import { AuthRequest } from '../middleware/auth';
import { notifyTelegram } from '../lib/net-monitor';
import { notifyAdmin } from '../lib/whatsapp';

/**
 * Autoinstalación de antenas por el cliente (app "Omnisync Cliente").
 *
 * El ISP prepara un kit (antena + PoE) con la configuración base y un QR que
 * solo lleva el código del kit. La app del cliente, con ese código, recibe:
 *  - cómo entrar a la antena (IP LAN, usuario y clave de los kits);
 *  - la lista de sectores compatibles con la marca de la antena (SSID y clave);
 *  - la ubicación de las torres para la flecha.
 * Escanea, elige el sector con mejor señal, lo configura en la antena, guía el
 * apuntado y avisa cuando el PPPoE del cliente conecta.
 *
 * Los datos de acceso solo se entregan mientras el kit está asignado y sin
 * terminar; al completar la instalación el código deja de servir.
 */
export const installRouter = Router();
export const installPublicRouter = Router();

const KIND_BY_BRAND: Record<string, string> = { ubiquiti: 'airmax', mikrotik: 'mikrotik' };
const OPEN_STATUSES = ['assigned', 'installing'];

const scopeAll = (req: AuthRequest) => req.userRole === 'super_admin' && !req.tenantId;
const tenantOf = (req: AuthRequest) => req.tenantId || null;

function newCode(): string {
  // 8 caracteres sin letras confundibles (0/O, 1/I/L)
  const abc = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  let c = '';
  for (let i = 0; i < 8; i++) c += abc[crypto.randomInt(abc.length)];
  return c;
}

const str = (v: any, max = 200) => (v === undefined || v === null || v === '' ? null : String(v).trim().slice(0, max));
const num = (v: any) => (v === undefined || v === null || v === '' || Number.isNaN(Number(v)) ? null : Number(v));

// ─── Ajustes ───────────────────────────────────────────────────────────
async function settingsRow(tenantId: string | null) {
  const { rows } = await pool.query(
    `SELECT * FROM install_settings WHERE tenant_id IS NOT DISTINCT FROM $1 LIMIT 1`, [tenantId]);
  return rows[0] || null;
}

/** Para el panel: sin claves, solo si están puestas. */
function publicSettings(r: any) {
  return {
    ubnt_ip: r?.ubnt_ip || '192.168.1.20', ubnt_user: r?.ubnt_user || '', ubnt_pass_set: Boolean(r?.ubnt_pass),
    ubnt_wifi_key_set: Boolean(r?.ubnt_wifi_key),
    mk_ip: r?.mk_ip || '192.168.88.1', mk_user: r?.mk_user || '', mk_pass_set: Boolean(r?.mk_pass),
    mk_api_port: r?.mk_api_port || 8728, mk_wifi_key_set: Boolean(r?.mk_wifi_key),
    support_phone: r?.support_phone || '',
  };
}

installRouter.get('/settings', async (req: AuthRequest, res: Response) => {
  try {
    res.json({ data: publicSettings(await settingsRow(tenantOf(req))) });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

installRouter.put('/settings', async (req: AuthRequest, res: Response) => {
  try {
    const t = tenantOf(req);
    const b = req.body || {};
    const cur = await settingsRow(t);
    // Claves: vacío = no cambiar; "-" = borrar
    const secret = (v: any, old: any) => (v === undefined || v === '' ? old ?? null : v === '-' ? null : String(v));
    const vals = [
      str(b.ubnt_ip, 64) || '192.168.1.20', str(b.ubnt_user, 64), secret(b.ubnt_pass, cur?.ubnt_pass), secret(b.ubnt_wifi_key, cur?.ubnt_wifi_key),
      str(b.mk_ip, 64) || '192.168.88.1', str(b.mk_user, 64), secret(b.mk_pass, cur?.mk_pass), num(b.mk_api_port) || 8728,
      secret(b.mk_wifi_key, cur?.mk_wifi_key), str(b.support_phone, 40),
    ];
    if (cur) {
      await pool.query(
        `UPDATE install_settings SET ubnt_ip=$2, ubnt_user=$3, ubnt_pass=$4, ubnt_wifi_key=$5, mk_ip=$6, mk_user=$7, mk_pass=$8,
           mk_api_port=$9, mk_wifi_key=$10, support_phone=$11, updated_at=now() WHERE id=$1`, [cur.id, ...vals]);
    } else {
      await pool.query(
        `INSERT INTO install_settings (tenant_id, ubnt_ip, ubnt_user, ubnt_pass, ubnt_wifi_key, mk_ip, mk_user, mk_pass, mk_api_port, mk_wifi_key, support_phone)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`, [t, ...vals]);
    }
    res.json({ data: publicSettings(await settingsRow(t)) });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// ─── Sectores ──────────────────────────────────────────────────────────
installRouter.get('/sectors', async (req: AuthRequest, res: Response) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, name, ssid, kind, (wifi_key IS NOT NULL) AS own_key, tower, latitude, longitude, azimuth, enabled
         FROM install_sectors WHERE ($1 OR tenant_id IS NOT DISTINCT FROM $2) ORDER BY tower NULLS LAST, name`,
      [scopeAll(req), tenantOf(req)]);
    res.json({ data: rows });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

function sectorValues(b: any) {
  const kind = b.kind === 'mikrotik' ? 'mikrotik' : 'airmax';
  const name = str(b.name, 80);
  const ssid = str(b.ssid, 32);
  if (!name || !ssid) throw new Error('Nombre y SSID son obligatorios');
  return [name, ssid, kind, str(b.tower, 80), num(b.latitude), num(b.longitude), num(b.azimuth), b.enabled !== false];
}

installRouter.post('/sectors', async (req: AuthRequest, res: Response) => {
  try {
    const v = sectorValues(req.body || {});
    const key = str(req.body?.wifi_key, 128);
    const { rows } = await pool.query(
      `INSERT INTO install_sectors (tenant_id, name, ssid, kind, tower, latitude, longitude, azimuth, enabled, wifi_key)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`, [tenantOf(req), ...v, key]);
    res.json({ data: rows[0] });
  } catch (e: any) { res.status(400).json({ error: e.message }); }
});

installRouter.put('/sectors/:id', async (req: AuthRequest, res: Response) => {
  try {
    const v = sectorValues(req.body || {});
    const k = req.body?.wifi_key;
    // wifi_key: vacío = no cambiar, "-" = usar la clave general de la marca
    const { rowCount } = await pool.query(
      `UPDATE install_sectors SET name=$3, ssid=$4, kind=$5, tower=$6, latitude=$7, longitude=$8, azimuth=$9, enabled=$10,
         wifi_key = CASE WHEN $11::text IS NULL THEN wifi_key WHEN $11 = '-' THEN NULL ELSE $11 END
       WHERE id=$1 AND ($2::boolean OR tenant_id IS NOT DISTINCT FROM $12)`,
      [req.params.id, scopeAll(req), ...v, k === undefined || k === '' ? null : String(k).slice(0, 128), tenantOf(req)]);
    if (!rowCount) return res.status(404).json({ error: 'Sector no encontrado' });
    res.json({ data: { ok: true } });
  } catch (e: any) { res.status(400).json({ error: e.message }); }
});

installRouter.delete('/sectors/:id', async (req: AuthRequest, res: Response) => {
  try {
    await pool.query(`DELETE FROM install_sectors WHERE id=$1 AND ($2 OR tenant_id IS NOT DISTINCT FROM $3)`,
      [req.params.id, scopeAll(req), tenantOf(req)]);
    res.json({ data: { ok: true } });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// ─── Kits ──────────────────────────────────────────────────────────────
installRouter.get('/kits', async (req: AuthRequest, res: Response) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, code, brand, model, mac, antenna_ip, pppoe_user, client_name, client_phone, notes, status,
              created_at, assigned_at, started_at, done_at, progress, result
         FROM install_kits WHERE ($1 OR tenant_id IS NOT DISTINCT FROM $2) ORDER BY created_at DESC LIMIT 300`,
      [scopeAll(req), tenantOf(req)]);
    res.json({ data: rows });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

function kitValues(b: any) {
  const brand = b.brand === 'mikrotik' ? 'mikrotik' : 'ubiquiti';
  const pppoe = str(b.pppoe_user, 80);
  return {
    brand, model: str(b.model, 60), mac: str(b.mac, 20)?.toUpperCase() || null, antenna_ip: str(b.antenna_ip, 64),
    pppoe_user: pppoe, client_name: str(b.client_name, 100), client_phone: str(b.client_phone, 30), notes: str(b.notes, 500),
  };
}

installRouter.post('/kits', async (req: AuthRequest, res: Response) => {
  try {
    const k = kitValues(req.body || {});
    for (let i = 0; i < 5; i++) {
      try {
        const { rows } = await pool.query(
          `INSERT INTO install_kits (tenant_id, code, brand, model, mac, antenna_ip, pppoe_user, client_name, client_phone, notes, status, created_by, assigned_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12, CASE WHEN $11 = 'assigned' THEN now() END) RETURNING id, code`,
          [tenantOf(req), newCode(), k.brand, k.model, k.mac, k.antenna_ip, k.pppoe_user, k.client_name, k.client_phone, k.notes,
           k.pppoe_user ? 'assigned' : 'ready', req.userId || null]);
        return res.json({ data: rows[0] });
      } catch (e: any) {
        if (e.code !== '23505') throw e; // código repetido: se intenta otro
      }
    }
    res.status(500).json({ error: 'No se pudo generar el código' });
  } catch (e: any) { res.status(400).json({ error: e.message }); }
});

installRouter.put('/kits/:id', async (req: AuthRequest, res: Response) => {
  try {
    const k = kitValues(req.body || {});
    const { rowCount } = await pool.query(
      `UPDATE install_kits SET brand=$3, model=$4, mac=$5, antenna_ip=$6, pppoe_user=$7, client_name=$8, client_phone=$9, notes=$10,
         status = CASE WHEN status IN ('ready','assigned') THEN (CASE WHEN $7::text IS NULL THEN 'ready' ELSE 'assigned' END) ELSE status END,
         assigned_at = CASE WHEN $7::text IS NOT NULL AND assigned_at IS NULL THEN now() ELSE assigned_at END
       WHERE id=$1 AND ($2::boolean OR tenant_id IS NOT DISTINCT FROM $11)`,
      [req.params.id, scopeAll(req), k.brand, k.model, k.mac, k.antenna_ip, k.pppoe_user, k.client_name, k.client_phone, k.notes, tenantOf(req)]);
    if (!rowCount) return res.status(404).json({ error: 'Kit no encontrado' });
    res.json({ data: { ok: true } });
  } catch (e: any) { res.status(400).json({ error: e.message }); }
});

/** Reabrir (volver a "asignado") o cancelar un kit. */
installRouter.post('/kits/:id/status', async (req: AuthRequest, res: Response) => {
  try {
    const to = req.body?.status;
    if (!['assigned', 'cancelled', 'ready'].includes(to)) return res.status(400).json({ error: 'Estado no válido' });
    const { rowCount } = await pool.query(
      `UPDATE install_kits SET status=$3, done_at = CASE WHEN $3 = 'cancelled' THEN done_at ELSE NULL END,
         started_at = CASE WHEN $3 = 'cancelled' THEN started_at ELSE NULL END
       WHERE id=$1 AND ($2::boolean OR tenant_id IS NOT DISTINCT FROM $4) AND ($3 <> 'assigned' OR pppoe_user IS NOT NULL)`,
      [req.params.id, scopeAll(req), to, tenantOf(req)]);
    if (!rowCount) return res.status(400).json({ error: 'No se pudo cambiar (¿falta el usuario PPPoE?)' });
    res.json({ data: { ok: true } });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

installRouter.delete('/kits/:id', async (req: AuthRequest, res: Response) => {
  try {
    await pool.query(`DELETE FROM install_kits WHERE id=$1 AND ($2 OR tenant_id IS NOT DISTINCT FROM $3)`,
      [req.params.id, scopeAll(req), tenantOf(req)]);
    res.json({ data: { ok: true } });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// ─── App del cliente (pública, con el código del kit) ──────────────────
const tries = new Map<string, { n: number; t: number }>();
function tooMany(ip: string): boolean {
  const now = Date.now();
  const e = tries.get(ip);
  if (!e || now - e.t > 60_000) { tries.set(ip, { n: 1, t: now }); return false; }
  return ++e.n > 30;
}
setInterval(() => { const now = Date.now(); for (const [k, v] of tries) if (now - v.t > 120_000) tries.delete(k); }, 300_000).unref();

const clientIp = (req: Request) => String(req.headers['x-real-ip'] || req.ip || '');
const cleanCode = (c: any) => String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);

async function kitByCode(code: string) {
  const { rows } = await pool.query(`SELECT * FROM install_kits WHERE code = $1`, [code]);
  return rows[0] || null;
}

async function ispOf(tenantId: string | null) {
  if (!tenantId) return { name: 'Omnisync', logo_url: null };
  const { rows } = await pool.query(`SELECT name, logo_url FROM tenants WHERE id = $1`, [tenantId]);
  const t = rows[0] || {};
  const logo = typeof t.logo_url === 'string' && t.logo_url.length < 400_000 ? t.logo_url : null;
  return { name: t.name || 'Tu proveedor de internet', logo_url: logo };
}

const firstName = (n: string | null) => (n ? n.trim().split(/\s+/)[0] : null);

/** Para la página web del QR (sin datos de acceso): ISP y estado del kit. */
installPublicRouter.get('/:code/info', async (req: Request, res: Response) => {
  try {
    if (tooMany(clientIp(req))) return res.status(429).json({ error: 'Demasiados intentos. Espera un minuto.' });
    const kit = await kitByCode(cleanCode(req.params.code));
    if (!kit || kit.status === 'cancelled') return res.status(404).json({ error: 'Código no válido' });
    res.json({ data: { code: kit.code, status: kit.status, isp: await ispOf(kit.tenant_id) } });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

installPublicRouter.get('/:code', async (req: Request, res: Response) => {
  try {
    if (tooMany(clientIp(req))) return res.status(429).json({ error: 'Demasiados intentos. Espera un minuto.' });
    const kit = await kitByCode(cleanCode(req.params.code));
    if (!kit || kit.status === 'cancelled') return res.status(404).json({ error: 'Código no válido. Revisa la etiqueta de tu antena.' });
    const isp = await ispOf(kit.tenant_id);
    const s = await settingsRow(kit.tenant_id);
    const base = { code: kit.code, status: kit.status, brand: kit.brand, model: kit.model, client: firstName(kit.client_name), isp, support_phone: s?.support_phone || null };
    if (kit.status === 'done') return res.json({ data: { ...base, done: true } });
    if (!OPEN_STATUSES.includes(kit.status)) {
      return res.status(409).json({ error: 'Este kit todavía no está activado. Comunícate con tu proveedor.', data: base });
    }
    const ubnt = kit.brand === 'ubiquiti';
    const antenna = {
      ip: kit.antenna_ip || (ubnt ? s?.ubnt_ip : s?.mk_ip) || (ubnt ? '192.168.1.20' : '192.168.88.1'),
      user: (ubnt ? s?.ubnt_user : s?.mk_user) || '',
      pass: (ubnt ? s?.ubnt_pass : s?.mk_pass) || '',
      api_port: s?.mk_api_port || 8728,
    };
    const generalKey = (ubnt ? s?.ubnt_wifi_key : s?.mk_wifi_key) || '';
    const { rows: sectors } = await pool.query(
      `SELECT name, ssid, wifi_key, tower, latitude, longitude, azimuth FROM install_sectors
        WHERE tenant_id IS NOT DISTINCT FROM $1 AND enabled AND kind = $2 ORDER BY tower NULLS LAST, name`,
      [kit.tenant_id, KIND_BY_BRAND[kit.brand]]);
    res.json({
      data: {
        ...base, antenna,
        sectors: sectors.map((r: any) => ({ ...r, wifi_key: r.wifi_key || generalKey })),
      },
    });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

/** Avance (para ver en el panel en qué paso va el cliente). */
installPublicRouter.post('/:code/progress', async (req: Request, res: Response) => {
  try {
    const b = req.body || {};
    const progress = {
      step: str(b.step, 40), sector: str(b.sector, 80), signal: num(b.signal), lat: num(b.lat), lng: num(b.lng),
      at: new Date().toISOString(),
    };
    const { rowCount } = await pool.query(
      `UPDATE install_kits SET progress = $2, status = 'installing', started_at = COALESCE(started_at, now())
        WHERE code = $1 AND status IN ('assigned','installing')`, [cleanCode(req.params.code), progress]);
    if (!rowCount) return res.status(404).json({ error: 'Kit no válido' });
    res.json({ data: { ok: true } });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

async function pppoeOnline(tenantId: string | null, user: string | null): Promise<boolean> {
  if (!user) return false;
  const { rows } = await pool.query(
    `SELECT 1 FROM pppoe_sessions p JOIN mikrotik_devices m ON m.id = p.mikrotik_id
      WHERE lower(p.username) = lower($1) AND p.is_online AND m.tenant_id IS NOT DISTINCT FROM $2 LIMIT 1`, [user, tenantId]);
  return rows.length > 0;
}

/**
 * Fin: la app lo llama cuando la señal es buena. Si el PPPoE del cliente ya
 * conectó se da por instalada y se avisa al ISP; si no, la app reintenta.
 */
installPublicRouter.post('/:code/finish', async (req: Request, res: Response) => {
  try {
    const kit = await kitByCode(cleanCode(req.params.code));
    if (!kit || !OPEN_STATUSES.includes(kit.status)) return res.status(404).json({ error: 'Kit no válido' });
    const b = req.body || {};
    const result = {
      sector: str(b.sector, 80), ssid: str(b.ssid, 32), signal: num(b.signal), ccq: num(b.ccq), lat: num(b.lat), lng: num(b.lng),
      device: str(b.device, 120),
    };
    const online = await pppoeOnline(kit.tenant_id, kit.pppoe_user);
    if (!online) {
      await pool.query(`UPDATE install_kits SET progress = $2 WHERE id = $1`,
        [kit.id, { ...result, step: 'esperando-pppoe', at: new Date().toISOString() }]);
      return res.json({ data: { online: false } });
    }
    await pool.query(`UPDATE install_kits SET status='done', done_at=now(), result=$2 WHERE id=$1`, [kit.id, result]);
    const who = kit.client_name || kit.pppoe_user;
    const plain = `✅ Autoinstalación completa: ${who} (${kit.pppoe_user})\nSector: ${result.sector || result.ssid || '—'} · señal ${result.signal ?? '—'} dBm` +
      (result.lat && result.lng ? `\nUbicación: https://maps.google.com/?q=${result.lat},${result.lng}` : '');
    const html = plain.replace(/&/g, '&amp;').replace(/</g, '&lt;');
    notifyTelegram(kit.tenant_id, html).catch(() => undefined);
    if (kit.tenant_id) {
      const { rows } = await pool.query(`SELECT enable_whatsapp FROM tenants WHERE id = $1`, [kit.tenant_id]).catch(() => ({ rows: [] as any[] }));
      if (rows[0]?.enable_whatsapp) notifyAdmin(kit.tenant_id, plain).catch(() => undefined);
    }
    res.json({ data: { online: true } });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});
