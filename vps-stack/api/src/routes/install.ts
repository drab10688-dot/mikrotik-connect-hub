import crypto from 'crypto';
import { Router, Request, Response } from 'express';
import { pool } from '../lib/db';
import { AuthRequest } from '../middleware/auth';
import { notifyTelegram, notifyTelegramPhoto } from '../lib/net-monitor';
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
const KIT_DAYS = 30;
/** Kit sin terminar cuyo plazo ya pasó. */
const isExpired = (k: any) => !['done', 'cancelled'].includes(k.status) && !!k.expires_at && new Date(k.expires_at).getTime() < Date.now();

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

import { seal, unseal } from '../lib/kit-seal';
import { unsealSecret } from '../lib/uisp';
import { createClientKit, finishClientKit, cleanKitClient } from '../lib/tech-register';

/** Clave nueva del formulario: vacío = no cambiar (undefined), "-" = borrar (null). */
function passInput(v: any): string | null | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  if (v === '-') return null;
  return seal(String(v).slice(0, 128));
}

/** MAC sin separadores y en mayúsculas, para comparar con el Caller ID del PPPoE. */
const normMac = (m: any) => String(m || '').toUpperCase().replace(/[^0-9A-F]/g, '');
const macList = (v: any): string[] =>
  Array.isArray(v) ? [...new Set(v.map(normMac).filter((m: string) => m.length === 12 && m !== '000000000000'))].slice(0, 16) as string[] : [];

// ─── Ajustes ───────────────────────────────────────────────────────────
export async function settingsRow(tenantId: string | null) {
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
    mk_api_port: r?.mk_api_port || 8728, mk_wifi_key_set: Boolean(r?.mk_wifi_key), mk_nv2_key_set: Boolean(r?.mk_nv2_key),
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
      secret(b.mk_wifi_key, cur?.mk_wifi_key), str(b.support_phone, 40), secret(b.mk_nv2_key, cur?.mk_nv2_key),
    ];
    if (cur) {
      await pool.query(
        `UPDATE install_settings SET ubnt_ip=$2, ubnt_user=$3, ubnt_pass=$4, ubnt_wifi_key=$5, mk_ip=$6, mk_user=$7, mk_pass=$8,
           mk_api_port=$9, mk_wifi_key=$10, support_phone=$11, mk_nv2_key=$12, updated_at=now() WHERE id=$1`, [cur.id, ...vals]);
    } else {
      await pool.query(
        `INSERT INTO install_settings (tenant_id, ubnt_ip, ubnt_user, ubnt_pass, ubnt_wifi_key, mk_ip, mk_user, mk_pass, mk_api_port, mk_wifi_key, support_phone, mk_nv2_key)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`, [t, ...vals]);
    }
    res.json({ data: publicSettings(await settingsRow(t)) });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// ─── Sectores ──────────────────────────────────────────────────────────
installRouter.get('/sectors', async (req: AuthRequest, res: Response) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, name, ssid, kind, (wifi_key IS NOT NULL) AS own_key, (nv2_key IS NOT NULL) AS own_nv2, tower, latitude, longitude, azimuth, enabled, tech_ids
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

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const techIds = (b: any): string[] => (Array.isArray(b?.tech_ids) ? b.tech_ids : []).map(String).filter((x: string) => UUID_RE.test(x)).slice(0, 50);

/** Sector y kit siempre con técnico: valida que los técnicos sean de este ISP. */
async function checkTechs(req: AuthRequest, ids: string[], what: string): Promise<string[]> {
  if (!ids.length) throw new Error(`Escoge el técnico ${what}`);
  const { rows } = await pool.query(`SELECT id FROM tech_installers WHERE id = ANY($1::uuid[]) AND ($2::boolean OR tenant_id IS NOT DISTINCT FROM $3)`,
    [ids, scopeAll(req), tenantOf(req)]);
  if (rows.length !== ids.length) throw new Error('Técnico no válido');
  return ids;
}

installRouter.post('/sectors', async (req: AuthRequest, res: Response) => {
  try {
    const v = sectorValues(req.body || {});
    const newKey = (x: any) => (x === '-' ? null : str(x, 128));
    const key = newKey(req.body?.wifi_key);
    const { rows } = await pool.query(
      `INSERT INTO install_sectors (tenant_id, name, ssid, kind, tower, latitude, longitude, azimuth, enabled, wifi_key, tech_ids, nv2_key)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`, [tenantOf(req), ...v, key, await checkTechs(req, techIds(req.body), 'que usa este sector'),
        v[2] === 'mikrotik' ? newKey(req.body?.nv2_key) : null]);
    res.json({ data: rows[0] });
  } catch (e: any) { res.status(400).json({ error: e.message }); }
});

installRouter.put('/sectors/:id', async (req: AuthRequest, res: Response) => {
  try {
    const v = sectorValues(req.body || {});
    const editKey = (x: any) => (x === undefined || x === null || x === '' ? null : String(x).slice(0, 128));
    // wifi_key: vacío = no cambiar, "-" = usar la clave general de la marca
    const { rowCount } = await pool.query(
      `UPDATE install_sectors SET name=$3, ssid=$4, kind=$5, tower=$6, latitude=$7, longitude=$8, azimuth=$9, enabled=$10,
         wifi_key = CASE WHEN $11::text IS NULL THEN wifi_key WHEN $11 = '-' THEN NULL ELSE $11 END, tech_ids = $13,
         nv2_key = CASE WHEN $5::text <> 'mikrotik' OR $14::text = '-' THEN NULL WHEN $14::text IS NULL THEN nv2_key ELSE $14 END
       WHERE id=$1 AND ($2::boolean OR tenant_id IS NOT DISTINCT FROM $12)`,
      [req.params.id, scopeAll(req), ...v, editKey(req.body?.wifi_key), tenantOf(req),
        await checkTechs(req, techIds(req.body), 'que usa este sector'), editKey(req.body?.nv2_key)]);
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
      `SELECT k.id, k.code, k.brand, k.model, k.mac, k.antenna_ip, k.pppoe_user, (k.pppoe_pass_enc IS NOT NULL) AS pppoe_pass_set,
              k.client_name, k.client_phone, k.notes, k.status, k.created_at, k.assigned_at, k.started_at, k.done_at, k.progress, k.result,
              k.reg_id, k.tech_id, k.expires_at, (k.status NOT IN ('done','cancelled') AND k.expires_at < now()) AS expired, t.name AS tech_name, r.ref AS reg_ref, r.status AS reg_status, r.last_error AS reg_error, r.plan_name AS reg_plan, r.tech_name AS reg_tech
         FROM install_kits k LEFT JOIN tech_registrations r ON r.id = k.reg_id LEFT JOIN tech_installers t ON t.id = k.tech_id
        WHERE ($1 OR k.tenant_id IS NOT DISTINCT FROM $2) ORDER BY k.created_at DESC LIMIT 300`,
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
    const [techId] = await checkTechs(req, techIds({ tech_ids: [req.body?.tech_id] }), 'del kit');
    const pass = passInput(req.body?.pppoe_pass) ?? null;
    for (let i = 0; i < 5; i++) {
      try {
        const { rows } = await pool.query(
          `INSERT INTO install_kits (tenant_id, code, brand, model, mac, antenna_ip, pppoe_user, client_name, client_phone, notes, status, created_by, assigned_at, pppoe_pass_enc, tech_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12, CASE WHEN $11 = 'assigned' THEN now() END, $13, $14) RETURNING id, code`,
          [tenantOf(req), newCode(), k.brand, k.model, k.mac, k.antenna_ip, k.pppoe_user, k.client_name, k.client_phone, k.notes,
           k.pppoe_user ? 'assigned' : 'ready', req.userId || null, k.pppoe_user ? pass : null, techId]);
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
    const [techId] = await checkTechs(req, techIds({ tech_ids: [req.body?.tech_id] }), 'del kit');
    // Clave PPPoE: vacío = no cambiar, "-" = borrar; sin usuario no se guarda clave
    const p = passInput(req.body?.pppoe_pass);
    const passMode = !k.pppoe_user || p === null ? 'clear' : p === undefined ? 'keep' : 'set';
    const { rowCount } = await pool.query(
      `UPDATE install_kits SET brand=$3, model=$4, mac=$5, antenna_ip=$6, pppoe_user=$7, client_name=$8, client_phone=$9, notes=$10,
         status = CASE WHEN status IN ('ready','assigned') THEN (CASE WHEN $7::text IS NULL THEN 'ready' ELSE 'assigned' END) ELSE status END,
         assigned_at = CASE WHEN $7::text IS NOT NULL AND assigned_at IS NULL THEN now() ELSE assigned_at END,
         pppoe_pass_enc = CASE $12::text WHEN 'keep' THEN pppoe_pass_enc WHEN 'set' THEN $13 ELSE NULL END, tech_id = $14
       WHERE id=$1 AND ($2::boolean OR tenant_id IS NOT DISTINCT FROM $11)`,
      [req.params.id, scopeAll(req), k.brand, k.model, k.mac, k.antenna_ip, k.pppoe_user, k.client_name, k.client_phone, k.notes, tenantOf(req),
       passMode, passMode === 'set' ? p : null, techId]);
    if (!rowCount) return res.status(404).json({ error: 'Kit no encontrado' });
    res.json({ data: { ok: true } });
  } catch (e: any) { res.status(400).json({ error: e.message }); }
});

/** Kit que también crea al cliente (User Manager + CRM) a nombre de un técnico. */
installRouter.post('/kits/with-client', async (req: AuthRequest, res: Response) => {
  try {
    const b = req.body || {};
    const { rows: tr } = await pool.query(`SELECT * FROM tech_installers WHERE id = $1 AND ($2::boolean OR tenant_id IS NOT DISTINCT FROM $3)`,
      [String(b.tech_id || ''), scopeAll(req), tenantOf(req)]);
    if (!tr[0]) return res.status(400).json({ error: 'Escoge el técnico o socio' });
    const cl = cleanKitClient(b.client || {});
    if (!cl.ok) return res.status(400).json({ error: (cl as { error: string }).error });
    const out = await createClientKit({
      tech: tr[0], orgId: b.org_id ? Number(b.org_id) : null, planId: Number(b.plan_id), client: (cl as { client: any }).client,
      brand: b.brand === 'mikrotik' ? 'mikrotik' : 'ubiquiti', createdBy: req.userId || null,
    });
    res.json({ data: { id: out.kit?.id, code: out.kit?.code, ref: out.ref, error: out.error } });
  } catch (e: any) { res.status(400).json({ error: e.message }); }
});

/** Reabrir (volver a "asignado") o cancelar un kit. */
installRouter.post('/kits/:id/status', async (req: AuthRequest, res: Response) => {
  try {
    const to = req.body?.status;
    if (!['assigned', 'cancelled', 'ready'].includes(to)) return res.status(400).json({ error: 'Estado no válido' });
    const { rowCount } = await pool.query(
      `UPDATE install_kits SET status=$3, done_at = CASE WHEN $3 = 'cancelled' THEN done_at ELSE NULL END,
         started_at = CASE WHEN $3 = 'cancelled' THEN started_at ELSE NULL END,
         expires_at = CASE WHEN $3 = 'cancelled' THEN expires_at ELSE now() + interval '${KIT_DAYS} days' END
       WHERE id=$1 AND ($2::boolean OR tenant_id IS NOT DISTINCT FROM $4) AND ($3 <> 'assigned' OR pppoe_user IS NOT NULL)`,
      [req.params.id, scopeAll(req), to, tenantOf(req)]);
    if (!rowCount) return res.status(400).json({ error: 'No se pudo cambiar (¿falta el usuario PPPoE?)' });
    res.json({ data: { ok: true } });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

/** Reactivar un kit vencido (o dar más plazo): 30 días más desde hoy. */
installRouter.post('/kits/:id/extend', async (req: AuthRequest, res: Response) => {
  try {
    const { rows } = await pool.query(
      `UPDATE install_kits SET expires_at = now() + interval '${KIT_DAYS} days'
        WHERE id=$1 AND ($2 OR tenant_id IS NOT DISTINCT FROM $3) AND status NOT IN ('done','cancelled') RETURNING expires_at`,
      [req.params.id, scopeAll(req), tenantOf(req)]);
    if (!rows[0]) return res.status(400).json({ error: 'Ese kit ya se instaló o está anulado' });
    res.json({ data: { ok: true, expires_at: rows[0].expires_at } });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

installRouter.delete('/kits/:id', async (req: AuthRequest, res: Response) => {
  try {
    await pool.query(`DELETE FROM install_kits WHERE id=$1 AND ($2 OR tenant_id IS NOT DISTINCT FROM $3)`,
      [req.params.id, scopeAll(req), tenantOf(req)]);
    res.json({ data: { ok: true } });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// ─── Códigos para alinear (clientes que ya tienen servicio) ────────────
const ALIGN_HOURS = 2;

function newAlignCode(): string {
  return String(crypto.randomInt(100000, 1000000));
}

installRouter.get('/align', async (req: AuthRequest, res: Response) => {
  try {
    // Los vencidos se marcan al listar
    await pool.query(`UPDATE install_align_codes SET status='expired' WHERE status='open' AND expires_at < now()`);
    const { rows } = await pool.query(
      `SELECT id, code, client_name, client_phone, pppoe_user, status, created_at, expires_at, started_at, used_at, identity, progress, result
         FROM install_align_codes WHERE ($1 OR tenant_id IS NOT DISTINCT FROM $2) ORDER BY created_at DESC LIMIT 100`,
      [scopeAll(req), tenantOf(req)]);
    res.json({ data: rows });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

installRouter.post('/align', async (req: AuthRequest, res: Response) => {
  try {
    const b = req.body || {};
    const hours = Math.min(Math.max(num(b.hours) || ALIGN_HOURS, 0.25), 48);
    for (let i = 0; i < 10; i++) {
      const code = newAlignCode();
      const { rows: used } = await pool.query(
        `SELECT 1 FROM install_align_codes WHERE code = $1 AND status = 'open' AND expires_at > now()`, [code]);
      if (used.length) continue;
      const { rows } = await pool.query(
        `INSERT INTO install_align_codes (tenant_id, code, client_name, client_phone, pppoe_user, created_by, expires_at)
         VALUES ($1,$2,$3,$4,$5,$6, now() + make_interval(mins => $7)) RETURNING id, code, expires_at`,
        [tenantOf(req), code, str(b.client_name, 100), str(b.client_phone, 30), str(b.pppoe_user, 80), req.userId || null, Math.round(hours * 60)]);
      return res.json({ data: rows[0] });
    }
    res.status(500).json({ error: 'No se pudo generar el código' });
  } catch (e: any) { res.status(400).json({ error: e.message }); }
});

/** Más tiempo a un código vigente o vencido (no a uno ya usado o cancelado). */
installRouter.post('/align/:id/extend', async (req: AuthRequest, res: Response) => {
  try {
    const hours = Math.min(Math.max(num(req.body?.hours) || ALIGN_HOURS, 0.25), 48);
    const { rows } = await pool.query(
      `SELECT id, code, status FROM install_align_codes WHERE id=$1 AND ($2 OR tenant_id IS NOT DISTINCT FROM $3)`,
      [req.params.id, scopeAll(req), tenantOf(req)]);
    const a = rows[0];
    if (!a) return res.status(404).json({ error: 'Código no encontrado' });
    if (!['open', 'expired'].includes(a.status)) return res.status(400).json({ error: 'Ese código ya se usó o se canceló: genera uno nuevo' });
    // Un código vencido pudo salir otra vez para otro cliente
    const { rows: clash } = await pool.query(
      `SELECT 1 FROM install_align_codes WHERE code=$1 AND id<>$2 AND status='open' AND expires_at > now()`, [a.code, a.id]);
    if (clash.length) return res.status(409).json({ error: 'Ese número ya lo tiene otro código vigente: genera uno nuevo' });
    const { rows: up } = await pool.query(
      `UPDATE install_align_codes SET status='open', expires_at = GREATEST(expires_at, now()) + make_interval(mins => $2)
        WHERE id=$1 RETURNING expires_at`, [a.id, Math.round(hours * 60)]);
    res.json({ data: up[0] });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

installRouter.post('/align/:id/cancel', async (req: AuthRequest, res: Response) => {
  try {
    await pool.query(
      `UPDATE install_align_codes SET status='cancelled' WHERE id=$1 AND status='open' AND ($2 OR tenant_id IS NOT DISTINCT FROM $3)`,
      [req.params.id, scopeAll(req), tenantOf(req)]);
    res.json({ data: { ok: true } });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

installRouter.delete('/align/:id', async (req: AuthRequest, res: Response) => {
  try {
    await pool.query(`DELETE FROM install_align_codes WHERE id=$1 AND ($2 OR tenant_id IS NOT DISTINCT FROM $3)`,
      [req.params.id, scopeAll(req), tenantOf(req)]);
    res.json({ data: { ok: true } });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// ─── Códigos de referencia (lo que el cliente te envía cuando algo falla) ──
installRouter.get('/refs', async (req: AuthRequest, res: Response) => {
  try {
    const q = String(req.query.q || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    // R-XXXX (cliente) o E-XXXXX (técnico), con o sin la letra
    const ref = !q ? null : q.length === 6 && q.startsWith('E') ? `E-${q.slice(1)}` : q.length === 5 && !q.startsWith('R') ? `E-${q}` : q.length > 4 && q.startsWith('R') ? `R-${q.slice(1)}` : `R-${q}`;
    const { rows } = await pool.query(
      `SELECT ref, kind, code, client_name, pppoe_user, step, reason, detail, data, created_at
         FROM install_refs WHERE ($1 OR tenant_id IS NOT DISTINCT FROM $2) AND ($3::text IS NULL OR ref = $3)
        ORDER BY created_at DESC LIMIT 50`,
      [scopeAll(req), tenantOf(req), ref]);
    res.json({ data: rows });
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
    res.json({ data: { code: kit.code, status: isExpired(kit) ? 'expired' : kit.status, isp: await ispOf(kit.tenant_id) } });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

installPublicRouter.get('/:code', async (req: Request, res: Response) => {
  try {
    if (tooMany(clientIp(req))) return res.status(429).json({ error: 'Demasiados intentos. Espera un minuto.' });
    const kit = await kitByCode(cleanCode(req.params.code));
    if (!kit || kit.status === 'cancelled') return res.status(404).json({ error: 'Código no válido. Revisa la etiqueta de tu antena.' });
    const isp = await ispOf(kit.tenant_id);
    const s = await settingsRow(kit.tenant_id);
    const base = { code: kit.code, status: kit.status, brand: kit.brand, model: kit.model || '', client: firstName(kit.client_name), isp, support_phone: s?.support_phone || null };
    if (kit.status === 'done') return res.json({ data: { ...base, done: true } });
    if (isExpired(kit)) {
      return res.status(410).json({ error: 'Este código venció. Comunícate con tu proveedor para que lo reactive.', data: { ...base, status: 'expired' } });
    }
    if (!OPEN_STATUSES.includes(kit.status)) {
      return res.status(409).json({ error: 'Este kit todavía no está activado. Comunícate con tu proveedor.', data: base });
    }
    const ubnt = kit.brand === 'ubiquiti';
    // Kit de un técnico: sus datos de acceso a la antena (Técnicos → Acceso a sus antenas); si no tiene, los de Ajustes
    let own: any = null;
    if (kit.tech_id) {
      const { rows: tr } = await pool.query(`SELECT antennas FROM tech_installers WHERE id = $1`, [kit.tech_id]);
      own = (Array.isArray(tr[0]?.antennas) ? tr[0].antennas : []).find((a: any) => a?.brand === kit.brand && a.pass_enc) || null;
    }
    const antenna = own ? {
      ip: kit.antenna_ip || own.ip, user: own.user || '', pass: unsealSecret(own.pass_enc) || '',
      api_port: own.api_port || s?.mk_api_port || 8728,
    } : {
      ip: kit.antenna_ip || (ubnt ? s?.ubnt_ip : s?.mk_ip) || (ubnt ? '192.168.1.20' : '192.168.88.1'),
      user: (ubnt ? s?.ubnt_user : s?.mk_user) || '',
      pass: (ubnt ? s?.ubnt_pass : s?.mk_pass) || '',
      api_port: s?.mk_api_port || 8728,
    };
    const generalKey = (ubnt ? s?.ubnt_wifi_key : s?.mk_wifi_key) || '';
    // Sectores sin técnico asignado los ven todos; los asignados, solo los kits de esos técnicos
    const { rows: sectors } = await pool.query(
      `SELECT name, ssid, wifi_key, nv2_key, tower, latitude, longitude, azimuth FROM install_sectors
        WHERE tenant_id IS NOT DISTINCT FROM $1 AND enabled AND kind = $2
          AND $3::uuid = ANY(tech_ids)
        ORDER BY tower NULLS LAST, name`,
      [kit.tenant_id, KIND_BY_BRAND[kit.brand], kit.tech_id || null]);
    // PPPoE para escribir en la antena: solo si el kit tiene clave (si no, la app solo espera)
    const pass = unseal(kit.pppoe_pass_enc);
    res.json({
      data: {
        ...base, antenna,
        require_gps: !!kit.require_gps,
        pppoe: kit.pppoe_user && pass ? { user: kit.pppoe_user, pass } : null,
        sectors: sectors.map((r: any) => ({ ...r, wifi_key: r.wifi_key || generalKey, nv2_key: ubnt ? '' : r.nv2_key || s?.mk_nv2_key || '' })),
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

/**
 * ¿Está conectado ese cliente? Por usuario PPPoE o por la MAC de su antena
 * (el Caller ID que guarda el monitor de PPPoE de cada router).
 */
export async function pppoeOnline(tenantId: string | null, user: string | null, macs: string[] = []): Promise<boolean> {
  if (!user && !macs.length) return false;
  const { rows } = await pool.query(
    `SELECT 1 FROM pppoe_sessions p JOIN mikrotik_devices m ON m.id = p.mikrotik_id
      WHERE p.is_online AND m.tenant_id IS NOT DISTINCT FROM $2
        AND (($1::text IS NOT NULL AND lower(p.username) = lower($1))
          OR upper(regexp_replace(coalesce(p.caller_id, ''), '[^0-9A-Fa-f]', '', 'g')) = ANY($3::text[]))
      LIMIT 1`, [user, tenantId, macs]);
  return rows.length > 0;
}

/** Último rastro de ese usuario en los routers (para explicar en el panel por qué no conecta). */
export async function pppoeTrace(tenantId: string | null, user: string | null): Promise<string> {
  if (!user) return 'El kit no tiene usuario PPPoE.';
  const { rows } = await pool.query(
    `SELECT m.name, p.is_online, p.last_up, p.last_down, p.caller_id FROM pppoe_sessions p JOIN mikrotik_devices m ON m.id = p.mikrotik_id
      WHERE lower(p.username) = lower($1) AND m.tenant_id IS NOT DISTINCT FROM $2
      ORDER BY p.last_seen DESC NULLS LAST LIMIT 1`, [user, tenantId]);
  const r = rows[0];
  if (!r) return `El usuario ${user} nunca se ha conectado en tus routers: revisa que exista en el router o RADIUS del sector y que la clave sea la misma del kit.`;
  const when = (d: any) => (d ? new Date(d).toLocaleString('es-CO', { timeZone: 'America/Bogota' }) : '—');
  return r.is_online
    ? `El usuario ${user} aparece conectado en ${r.name} (Caller ID ${r.caller_id || '—'}).`
    : `El usuario ${user} se vio por última vez en ${r.name}: conectó ${when(r.last_up)}, se desconectó ${when(r.last_down)}.`;
}

/** Igual que notifyIsp pero con la foto de la MAC de un registro del técnico (Telegram y WhatsApp). */
export async function notifyIspPhoto(tenantId: string | null, plain: string, photoId: number | null) {
  if (!photoId) return notifyIsp(tenantId, plain);
  const { rows: ph } = await pool.query(`SELECT mime, data FROM tech_reg_photos WHERE id = $1`, [photoId]).catch(() => ({ rows: [] as any[] }));
  if (!ph[0]) return notifyIsp(tenantId, plain);
  const html = plain.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  notifyTelegramPhoto(tenantId, html, Buffer.from(ph[0].data), ph[0].mime).catch(() => undefined);
  if (tenantId) {
    const { rows } = await pool.query(`SELECT enable_whatsapp FROM tenants WHERE id = $1`, [tenantId]).catch(() => ({ rows: [] as any[] }));
    if (rows[0]?.enable_whatsapp) notifyAdmin(tenantId, plain, null, { media: `techphoto:${photoId}` }).catch(() => undefined);
  }
}

export async function notifyIsp(tenantId: string | null, plain: string) {
  const html = plain.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  notifyTelegram(tenantId, html).catch(() => undefined);
  if (tenantId) {
    const { rows } = await pool.query(`SELECT enable_whatsapp FROM tenants WHERE id = $1`, [tenantId]).catch(() => ({ rows: [] as any[] }));
    if (rows[0]?.enable_whatsapp) notifyAdmin(tenantId, plain).catch(() => undefined);
  }
}

// ─── Códigos de referencia ─────────────────────────────────────────────
const REASONS: Record<string, string> = {
  'antena-no-encontrada': 'La app no encontró la antena en la red de la casa',
  'antena-acceso': 'La antena no aceptó el usuario y la clave de Ajustes (o la API de MikroTik está cerrada)',
  'escaneo': 'La antena no pudo escanear los sectores',
  'sin-torre': 'La antena no ve ningún sector tuyo',
  'configurar': 'No se pudo guardar la configuración en la antena',
  'plantilla-sin-pppoe': 'La antena no tiene PPPoE en su plantilla: configúrala en modo router con PPPoE antes de entregarla',
  'senal-baja': 'No logra buena señal',
  'pppoe-no-conecta': 'La antena tiene señal pero el PPPoE no conecta',
  'antena-ajena': 'La antena leída no es la del cliente de este código',
  'ayuda': 'El cliente pidió ayuda',
  'app': 'La app del técnico tuvo un error',
};

function newRef(): string {
  const abc = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  let c = '';
  for (let i = 0; i < 4; i++) c += abc[crypto.randomInt(abc.length)];
  return 'R-' + c;
}

/**
 * Guarda la falla con un código corto. El cliente solo ve el código; el detalle
 * (usuario, MAC, IP, mensaje de la antena) queda en el panel. Si el mismo kit
 * repite la misma falla en 15 minutos se devuelve el mismo código y no se avisa otra vez.
 */
async function makeRef(o: {
  tenantId: string | null; kind: 'kit' | 'align'; kitId?: string | null; alignId?: string | null; code: string;
  client: string | null; pppoeUser: string | null; step: string | null; reason: string; detail: string | null; data: any;
}): Promise<string> {
  const reason = REASONS[o.reason] ? o.reason : 'ayuda';
  const { rows: same } = await pool.query(
    `SELECT ref FROM install_refs WHERE code = $1 AND reason = $2 AND created_at > now() - interval '15 minutes'
      ORDER BY created_at DESC LIMIT 1`, [o.code, reason]);
  if (same[0]) return same[0].ref;
  for (let i = 0; i < 6; i++) {
    const ref = newRef();
    try {
      await pool.query(
        `INSERT INTO install_refs (ref, tenant_id, kind, kit_id, align_id, code, client_name, pppoe_user, step, reason, detail, data)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
        [ref, o.tenantId, o.kind, o.kitId || null, o.alignId || null, o.code, o.client, o.pppoeUser, o.step, reason, o.detail, o.data]);
      const who = o.client || o.pppoeUser || o.code;
      notifyIsp(o.tenantId, `⚠️ ${ref} · ${o.kind === 'kit' ? 'Kit' : 'Alineación'} de ${who}\n${REASONS[reason]}` +
        (o.detail ? `\n${o.detail.slice(0, 300)}` : '') + `\nDetalle en Omnisync → Kits → Referencias.`).catch(() => undefined);
      return ref;
    } catch (e: any) {
      if (e.code !== '23505') throw e;
    }
  }
  throw new Error('No se pudo generar el código');
}

/** Falla de la app del técnico: el código (E-XXXXX) lo crea la app, porque puede fallar sin internet. */
export async function saveTechError(t: any, b: any): Promise<boolean> {
  const ref = String(b.ref || '');
  if (!/^E-[A-Z0-9]{5}$/.test(ref)) return false;
  const reason = REASONS[b.reason] ? String(b.reason) : 'app';
  const at = Number(b.at);
  const when = new Date(at > Date.now() - 30 * 86400_000 && at < Date.now() ? at : Date.now());
  const detail = str(b.detail, 1500);
  const { rows: same } = await pool.query(
    `SELECT 1 FROM install_refs WHERE kind = 'tech' AND code = $1 AND reason = $2 AND created_at > now() - interval '15 minutes' LIMIT 1`, [t.username, reason]);
  const { rowCount } = await pool.query(
    `INSERT INTO install_refs (ref, tenant_id, kind, code, client_name, step, reason, detail, data, created_at)
     VALUES ($1,$2,'tech',$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (ref) DO NOTHING`,
    [ref, t.tenant_id, t.username, str(b.client, 120), str(b.step, 60), reason, detail,
      { ...reportBody(b).data, tech_id: t.id, tech: t.name }, when]);
  if (rowCount && !same[0]) {
    notifyIsp(t.tenant_id, `⚠️ ${ref} · Técnico ${t.name}\n${REASONS[reason]}${detail ? `\n${detail.slice(0, 300)}` : ''}\nDetalle en Omnisync → Kits → Referencias.`).catch(() => undefined);
  }
  return true;
}

function reportBody(b: any) {
  return {
    step: str(b.step, 40),
    reason: str(b.reason, 40) || 'ayuda',
    detail: str(b.detail, 1000),
    data: {
      sector: str(b.sector, 80), signal: num(b.signal), brand: str(b.brand, 20),
      pppoe_read: str(b.pppoe_user, 80), macs: macList(b.macs), device: str(b.device, 120),
    },
  };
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
      device: str(b.device, 120), macs: macList(b.macs), antenna_model: str(b.antenna_model, 60), accuracy: num(b.accuracy),
    };
    const online = await pppoeOnline(kit.tenant_id, kit.pppoe_user);
    if (!online) {
      await pool.query(`UPDATE install_kits SET progress = $2 WHERE id = $1`,
        [kit.id, { ...result, step: 'esperando-pppoe', at: new Date().toISOString() }]);
      return res.json({ data: { online: false } });
    }
    await pool.query(`UPDATE install_kits SET status='done', done_at=now(), result=$2 WHERE id=$1`, [kit.id, result]);
    // Kit con cliente: antena en UISP (corte) y ubicación en el CRM, en segundo plano
    if (kit.reg_id) {
      finishClientKit(kit.reg_id, {
        macs: result.macs, brand: kit.brand, model: result.antenna_model || kit.model || null, signal: result.signal,
        sector: result.sector || result.ssid || null, lat: result.lat, lng: result.lng, accuracy: result.accuracy,
      }).then((out) => {
        if (out?.error) notifyIsp(kit.tenant_id, `⚠️ Kit ${kit.code} (${kit.client_name || kit.pppoe_user}) conectó, pero falta: ${out.error}. Reintenta en Omnisync → Técnicos → Registros.`).catch(() => undefined);
      }).catch(() => undefined);
    }
    const who = kit.client_name || kit.pppoe_user;
    notifyIsp(kit.tenant_id, `✅ Autoinstalación completa: ${who} (${kit.pppoe_user})\nSector: ${result.sector || result.ssid || '—'} · señal ${result.signal ?? '—'} dBm` +
      (result.macs[0] ? `\nMAC: ${result.macs[0].replace(/(..)(?!$)/g, '$1:')}${result.antenna_model ? ` · ${result.antenna_model}` : ''}` : '') +
      (result.lat && result.lng ? `\nUbicación: https://maps.google.com/?q=${result.lat},${result.lng}${result.accuracy != null ? ` (±${Math.round(result.accuracy)} m)` : ''}` : '\n⚠️ Sin ubicación GPS')).catch(() => undefined);
    res.json({ data: { online: true } });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

/** Falla en un kit: devuelve el código de referencia para el cliente. */
installPublicRouter.post('/:code/report', async (req: Request, res: Response) => {
  try {
    if (tooMany(clientIp(req))) return res.status(429).json({ error: 'Demasiados intentos. Espera un minuto.' });
    const kit = await kitByCode(cleanCode(req.params.code));
    if (!kit || kit.status === 'cancelled') return res.status(404).json({ error: 'Código no válido' });
    const r = reportBody(req.body || {});
    let detail = r.detail;
    if (r.reason === 'pppoe-no-conecta') detail = [await pppoeTrace(kit.tenant_id, kit.pppoe_user), detail].filter(Boolean).join(' · ');
    const ref = await makeRef({
      tenantId: kit.tenant_id, kind: 'kit', kitId: kit.id, code: kit.code, client: kit.client_name, pppoeUser: kit.pppoe_user,
      step: r.step, reason: r.reason, detail, data: r.data,
    });
    res.json({ data: { ref } });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// ─── Alinear (app, con el código de 6 números) ─────────────────────────
async function alignByCode(code: string) {
  const c = String(code || '').replace(/[^0-9]/g, '').slice(0, 6);
  if (c.length !== 6) return null;
  const { rows } = await pool.query(
    `SELECT * FROM install_align_codes WHERE code = $1 AND status = 'open' AND expires_at > now()
      ORDER BY created_at DESC LIMIT 1`, [c]);
  return rows[0] || null;
}

const alignFail = { error: 'Código no válido o vencido. Pide uno nuevo a tu proveedor.' };

installPublicRouter.get('/align/:code', async (req: Request, res: Response) => {
  try {
    if (tooMany(clientIp(req))) return res.status(429).json({ error: 'Demasiados intentos. Espera un minuto.' });
    const a = await alignByCode(req.params.code);
    if (!a) return res.status(404).json(alignFail);
    const s = await settingsRow(a.tenant_id);
    // La app prueba primero Ubiquiti y luego MikroTik con los datos de Ajustes
    const antennas = [
      { brand: 'ubiquiti', ip: s?.ubnt_ip || '192.168.1.20', user: s?.ubnt_user || '', pass: s?.ubnt_pass || '' },
      { brand: 'mikrotik', ip: s?.mk_ip || '192.168.88.1', user: s?.mk_user || '', pass: s?.mk_pass || '', api_port: s?.mk_api_port || 8728 },
    ].filter((x) => x.user);
    const { rows: sectors } = await pool.query(
      `SELECT name, ssid, kind, tower, latitude, longitude FROM install_sectors
        WHERE tenant_id IS NOT DISTINCT FROM $1 AND enabled ORDER BY tower NULLS LAST, name`, [a.tenant_id]);
    await pool.query(`UPDATE install_align_codes SET started_at = COALESCE(started_at, now()) WHERE id = $1`, [a.id]);
    res.json({
      data: {
        code: a.code, client: firstName(a.client_name), isp: await ispOf(a.tenant_id), support_phone: s?.support_phone || null,
        expires_at: a.expires_at, antennas, sectors,
      },
    });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

/**
 * La app leyó la antena: usuario PPPoE y MACs. Si el código es de un cliente,
 * la antena tiene que ser la suya (por usuario PPPoE).
 */
installPublicRouter.post('/align/:code/identify', async (req: Request, res: Response) => {
  try {
    if (tooMany(clientIp(req))) return res.status(429).json({ error: 'Demasiados intentos. Espera un minuto.' });
    const a = await alignByCode(req.params.code);
    if (!a) return res.status(404).json(alignFail);
    const b = req.body || {};
    const identity = {
      brand: str(b.brand, 20), pppoe_user: str(b.pppoe_user, 80), macs: macList(b.macs),
      sector: str(b.sector, 80), signal_before: num(b.signal), at: new Date().toISOString(),
    };
    if (a.pppoe_user && (!identity.pppoe_user || identity.pppoe_user.toLowerCase() !== a.pppoe_user.toLowerCase())) {
      const ref = await makeRef({
        tenantId: a.tenant_id, kind: 'align', alignId: a.id, code: a.code, client: a.client_name, pppoeUser: a.pppoe_user,
        step: 'identificar', reason: 'antena-ajena',
        detail: `El código es para ${a.pppoe_user} y la antena tiene ${identity.pppoe_user || 'ningún usuario PPPoE'} (MAC ${identity.macs.join(', ') || '—'}).`,
        data: identity,
      });
      return res.status(403).json({ error: 'Esta antena no corresponde a tu código.', ref });
    }
    await pool.query(`UPDATE install_align_codes SET identity = $2 WHERE id = $1`, [a.id, identity]);
    res.json({ data: { ok: true } });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

installPublicRouter.post('/align/:code/progress', async (req: Request, res: Response) => {
  try {
    const a = await alignByCode(req.params.code);
    if (!a) return res.status(404).json(alignFail);
    const b = req.body || {};
    const progress = { step: str(b.step, 40), sector: str(b.sector, 80), signal: num(b.signal), at: new Date().toISOString() };
    await pool.query(`UPDATE install_align_codes SET progress = $2 WHERE id = $1`, [a.id, progress]);
    res.json({ data: { ok: true } });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

installPublicRouter.post('/align/:code/finish', async (req: Request, res: Response) => {
  try {
    const a = await alignByCode(req.params.code);
    if (!a) return res.status(404).json(alignFail);
    const b = req.body || {};
    const id = a.identity || {};
    const user = id.pppoe_user || a.pppoe_user || null;
    const macs: string[] = id.macs || [];
    const result = {
      sector: str(b.sector, 80), ssid: str(b.ssid, 32), signal_before: id.signal_before ?? null, signal: num(b.signal), ccq: num(b.ccq),
      pppoe_user: user, macs, lat: num(b.lat), lng: num(b.lng), device: str(b.device, 120),
    };
    if (!(await pppoeOnline(a.tenant_id, user, macs))) {
      await pool.query(`UPDATE install_align_codes SET progress = $2 WHERE id = $1`,
        [a.id, { sector: result.sector, signal: result.signal, step: 'esperando-pppoe', at: new Date().toISOString() }]);
      return res.json({ data: { online: false } });
    }
    await pool.query(`UPDATE install_align_codes SET status='used', used_at=now(), result=$2 WHERE id=$1`, [a.id, result]);
    const who = a.client_name || user || 'cliente';
    const before = result.signal_before != null ? `${result.signal_before} → ` : '';
    notifyIsp(a.tenant_id, `🎯 Antena alineada: ${who}${user ? ` (${user})` : ''}\nSector: ${result.sector || result.ssid || '—'} · señal ${before}${result.signal ?? '—'} dBm`)
      .catch(() => undefined);
    res.json({ data: { online: true, signal_before: result.signal_before, signal: result.signal } });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

installPublicRouter.post('/align/:code/report', async (req: Request, res: Response) => {
  try {
    if (tooMany(clientIp(req))) return res.status(429).json({ error: 'Demasiados intentos. Espera un minuto.' });
    const a = await alignByCode(req.params.code);
    if (!a) return res.status(404).json(alignFail);
    const r = reportBody(req.body || {});
    const id = a.identity || {};
    let detail = r.detail;
    if (r.reason === 'pppoe-no-conecta') detail = [await pppoeTrace(a.tenant_id, id.pppoe_user || a.pppoe_user), detail].filter(Boolean).join(' · ');
    const ref = await makeRef({
      tenantId: a.tenant_id, kind: 'align', alignId: a.id, code: a.code, client: a.client_name,
      pppoeUser: id.pppoe_user || a.pppoe_user || r.data.pppoe_read, step: r.step, reason: r.reason, detail, data: { ...r.data, identity: id },
    });
    res.json({ data: { ref } });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});
