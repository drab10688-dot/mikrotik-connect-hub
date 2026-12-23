import { Router, Response } from 'express';
import bcrypt from 'bcryptjs';
import { pool } from '../lib/db';
import { AuthRequest } from '../middleware/auth';
import {
  getUispConn, normalizeBaseUrl, sealSecret, testUisp, listOrganizations, listInternetPlans,
} from '../lib/uisp';
import { umCatalog, umDevices, parseRanges } from '../lib/user-manager';
import { runRegistration } from '../lib/tech-register';
import { sectorsByTech, pendingSectors } from '../lib/tech-sectors';
import { detectTenantUm } from '../lib/um-backup';

/**
 * Panel (admin del ISP): conexión con UISP y técnicos que registran clientes
 * desde la app "Omnisync Técnico". Las claves de UISP y de los técnicos nunca
 * se devuelven.
 */
export const techsRouter = Router();

const tenantOf = (req: AuthRequest, res: Response): string | null => {
  if (req.tenantId) return req.tenantId;
  res.status(400).json({ error: 'Elige primero el ISP en el selector de arriba' });
  return null;
};
const fail = (res: Response, e: any) => res.status(500).json({ error: String(e?.message || e) });

// ─── Conexión UISP ─────────────────────────────────────────────────────
techsRouter.get('/uisp', async (req: AuthRequest, res: Response) => {
  const t = tenantOf(req, res); if (!t) return;
  try {
    const { rows } = await pool.query(`SELECT * FROM uisp_connections WHERE tenant_id = $1`, [t]);
    const r = rows[0];
    res.json({ data: { base_url: r?.base_url || '', has_crm_key: !!r?.crm_key_enc, has_nms_token: !!r?.nms_token_enc, last_test: r?.last_test || null, updated_at: r?.updated_at || null } });
  } catch (e) { fail(res, e); }
});

techsRouter.put('/uisp', async (req: AuthRequest, res: Response) => {
  const t = tenantOf(req, res); if (!t) return;
  try {
    const base = normalizeBaseUrl(String(req.body?.base_url || ''));
    if (!base) return res.status(400).json({ error: 'Escribe la dirección de tu UISP, por ejemplo https://suros.xyz' });
    const crmKey = String(req.body?.crm_key ?? '').trim();
    const nmsToken = String(req.body?.nms_token ?? '').trim();
    if (crmKey && !/^[A-Za-z0-9+/=_.-]{16,200}$/.test(crmKey)) return res.status(400).json({ error: 'La clave del CRM no tiene el formato esperado' });
    if (nmsToken && !/^[A-Za-z0-9+/=_.-]{16,200}$/.test(nmsToken)) return res.status(400).json({ error: 'El token del NMS no tiene el formato esperado' });
    await pool.query(
      `INSERT INTO uisp_connections (tenant_id, base_url, crm_key_enc, nms_token_enc, updated_at)
       VALUES ($1, $2, $3, $4, now())
       ON CONFLICT (tenant_id) DO UPDATE SET base_url = $2,
         crm_key_enc = COALESCE($3, uisp_connections.crm_key_enc),
         nms_token_enc = COALESCE($4, uisp_connections.nms_token_enc), updated_at = now()`,
      [t, base, crmKey ? sealSecret(crmKey) : null, nmsToken ? sealSecret(nmsToken) : null]
    );
    res.json({ data: { ok: true, base_url: base } });
  } catch (e) { fail(res, e); }
});

techsRouter.post('/uisp/test', async (req: AuthRequest, res: Response) => {
  const t = tenantOf(req, res); if (!t) return;
  try {
    const c = await getUispConn(t);
    if (!c) return res.status(400).json({ error: 'Primero guarda la dirección y las claves de UISP' });
    const out = { ...(await testUisp(c)), at: new Date().toISOString() };
    await pool.query(`UPDATE uisp_connections SET last_test = $2 WHERE tenant_id = $1`, [t, JSON.stringify(out)]);
    res.json({ data: out });
  } catch (e) { fail(res, e); }
});

// ─── Opciones para armar un técnico ────────────────────────────────────
techsRouter.get('/options', async (req: AuthRequest, res: Response) => {
  const t = tenantOf(req, res); if (!t) return;
  try {
    const out: any = { organizations: [], plans: [], um_devices: [], errors: [] as string[] };
    const c = await getUispConn(t);
    if (c?.crmKey) {
      await Promise.all([
        listOrganizations(c).then((o) => { out.organizations = o; }).catch((e) => out.errors.push(`Organizaciones: ${e.message}`)),
        listInternetPlans(c).then((p) => { out.plans = p; }).catch((e) => out.errors.push(`Planes: ${e.message}`)),
      ]);
    } else {
      out.errors.push('Falta la conexión con UISP: sin ella no se ven organizaciones ni planes');
    }
    out.um_devices = await umDevices(t);
    if (!out.um_devices.length) out.errors.push('No hay ningún router con User Manager detectado: pulsa "Detectar" junto al router');
    const wanted = String(req.query.um_device_id || out.um_devices[0]?.id || '');
    if (wanted && out.um_devices.some((d: any) => d.id === wanted)) {
      try { out.um = { device_id: wanted, ...(await umCatalog(wanted)) }; }
      catch (e: any) { out.errors.push(`User Manager: ${e.message}`); }
    }
    res.json({ data: out });
  } catch (e) { fail(res, e); }
});

// Revisa ya los routers del ISP en busca de User Manager (sin esperar la revisión diaria)
techsRouter.post('/detect-um', async (req: AuthRequest, res: Response) => {
  const t = tenantOf(req, res); if (!t) return;
  try {
    const r = await detectTenantUm(t);
    res.json({ data: { ...r, um_devices: await umDevices(t) } });
  } catch (e) { fail(res, e); }
});

// ─── Técnicos ──────────────────────────────────────────────────────────
const PUBLIC_COLS = `id, name, username, active, um_device_id, um_customer, ip_ranges, crm_org_id, crm_org_name, plan_map, created_at, last_login_at, (pppoe_pass_enc IS NOT NULL) AS pppoe_pass_set,
  (logo IS NOT NULL) AS has_logo, logo_updated, antennas, can_payments, payment_orgs, orgs, can_kits, fee_pct, return_point`;

// Datos de acceso a las antenas del técnico: la clave va cifrada y nunca sale al panel
interface TechAntenna { brand: 'ubiquiti' | 'mikrotik'; ip: string; user: string; api_port: number | null; pass_enc: string | null }
const antKey = (a: { brand: string; ip: string; user: string }) => `${a.brand}|${a.ip}|${a.user}`;

function pub(r: any) {
  if (!r) return r;
  const list: TechAntenna[] = Array.isArray(r.antennas) ? r.antennas : [];
  return { ...r, antennas: list.map(({ pass_enc, ...a }) => ({ ...a, pass_set: !!pass_enc })) };
}

/** Valida las filas; clave vacía = la que ya tenía esa misma marca/IP/usuario. */
function parseAntennas(b: any, old: TechAntenna[]): { ok: true; list: TechAntenna[] } | { ok: false; error: string } {
  const rows = Array.isArray(b?.antennas) ? b.antennas : [];
  if (rows.length > 6) return { ok: false, error: 'Máximo 6 datos de antena por técnico' };
  const prev = new Map(old.map((a) => [antKey(a), a.pass_enc]));
  const list: TechAntenna[] = [];
  for (const x of rows) {
    const brand = x?.brand === 'mikrotik' ? 'mikrotik' : x?.brand === 'ubiquiti' ? 'ubiquiti' : null;
    if (!brand) return { ok: false, error: 'Marca de antena inválida' };
    const ip = String(x?.ip || '').trim();
    if (!/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.test(ip) || ip.split('.').some((n) => Number(n) > 255))
      return { ok: false, error: `IP de antena inválida: ${ip || '(vacía)'}` };
    const user = String(x?.user || '').trim();
    if (!/^[\x21-\x7e]{1,64}$/.test(user)) return { ok: false, error: 'Usuario de antena inválido' };
    const port = brand === 'mikrotik' ? Number(x?.api_port || 8728) : null;
    if (port !== null && (!Number.isInteger(port) || port < 1 || port > 65535)) return { ok: false, error: 'Puerto de la API inválido' };
    const pass = String(x?.pass ?? '');
    if (pass.length > 128) return { ok: false, error: 'Clave de antena demasiado larga' };
    const a = { brand, ip, user } as const;
    const pass_enc = pass === '-' ? null : pass ? sealSecret(pass) : prev.get(antKey(a)) ?? null;
    list.push({ ...a, api_port: port, pass_enc });
  }
  return { ok: true, list };
}

techsRouter.get('/', async (req: AuthRequest, res: Response) => {
  const t = tenantOf(req, res); if (!t) return;
  try {
    const { rows } = await pool.query(`SELECT ${PUBLIC_COLS}, synced_at, synced_sectors FROM tech_installers WHERE tenant_id = $1 ORDER BY name`, [t]);
    const sectors = await sectorsByTech(t, rows.map((r) => r.id));
    // Al panel solo le llegan los nombres de los sectores que faltan por bajar
    res.json({ data: rows.map(({ synced_sectors, ...r }) => {
      const list = sectors.get(r.id) || [];
      return { ...pub(r), sectors_total: list.length, sectors_pending: pendingSectors(list, synced_sectors) };
    }) });
  } catch (e) { fail(res, e); }
});

interface TechInput {
  name: string; username: string; active: boolean; um_device_id: string | null; um_customer: string | null;
  ip_ranges: string; crm_org_id: number | null; crm_org_name: string | null; plan_map: { plan_id: number; plan_name: string; profile: string }[];
  can_payments: boolean; payment_orgs: number[];
  orgs: { org_id: number | null; org_name: string | null; plan_map: { plan_id: number; plan_name: string; profile: string }[] }[];
  can_kits: boolean; fee_pct: number | null; return_point: string | null;
}

async function validate(t: string, b: any): Promise<{ ok: true; v: TechInput } | { ok: false; error: string }> {
  const name = String(b?.name || '').trim().slice(0, 80);
  if (!name) return { ok: false, error: 'Escribe el nombre del técnico' };
  const username = String(b?.username || '').trim().toLowerCase();
  if (!/^[a-z0-9._-]{3,32}$/.test(username)) return { ok: false, error: 'El usuario debe tener de 3 a 32 letras, números, punto, guion o guion bajo' };
  const umDevice = b?.um_device_id ? String(b.um_device_id) : null;
  if (umDevice && !(await umDevices(t)).some((d) => d.id === umDevice)) return { ok: false, error: 'Ese router no tiene User Manager en este ISP' };
  const umCustomer = b?.um_customer ? String(b.um_customer).trim().slice(0, 64) : null;
  if (umCustomer && !/^[A-Za-z0-9._@-]+$/.test(umCustomer)) return { ok: false, error: 'Customer del User Manager inválido' };
  const r = parseRanges(String(b?.ip_ranges || ''));
  if ('error' in r) return { ok: false, error: r.error };
  const cleanMap = (list: any) => (Array.isArray(list) ? list : [])
    .map((m: any) => ({ plan_id: Number(m?.plan_id), plan_name: String(m?.plan_name || '').slice(0, 120), profile: String(m?.profile || '').trim().slice(0, 64) }))
    .filter((m: any) => Number.isInteger(m.plan_id) && m.plan_id > 0 && m.profile);
  // Varias organizaciones (cada una con sus planes); los clientes viejos del panel mandan una sola
  const rawOrgs = Array.isArray(b?.orgs) ? b.orgs
    : (b?.crm_org_id || (Array.isArray(b?.plan_map) && b.plan_map.length)) ? [{ org_id: b.crm_org_id, org_name: b.crm_org_name, plan_map: b.plan_map }] : [];
  if (rawOrgs.length > 20) return { ok: false, error: 'Máximo 20 organizaciones por técnico' };
  const orgs: TechInput['orgs'] = [];
  for (const o of rawOrgs) {
    const id = o?.org_id != null && o.org_id !== '' ? Number(o.org_id) : null;
    if (id !== null && (!Number.isInteger(id) || id <= 0)) return { ok: false, error: 'Organización inválida' };
    if (orgs.some((x) => x.org_id === id)) continue;
    const pm = cleanMap(o?.plan_map);
    if (pm.length > 100) return { ok: false, error: 'Demasiados planes en una organización' };
    orgs.push({ org_id: id, org_name: o?.org_name ? String(o.org_name).slice(0, 120) : null, plan_map: pm });
  }
  // Comisión propia por instalar un kit: vacío = la general de Kits → Ajustes; 0 = contratado, sin comisión
  const fee = String(b?.fee_pct ?? '').trim() === '' ? null : Number(b.fee_pct);
  if (fee !== null && !(fee >= 0 && fee <= 100)) return { ok: false, error: 'La comisión debe ser un porcentaje entre 0 y 100' };
  const orgId = orgs[0]?.org_id ?? null;
  const map = orgs[0]?.plan_map ?? [];
  return {
    ok: true,
    v: { name, username, active: b?.active !== false, um_device_id: umDevice, um_customer: umCustomer, ip_ranges: (r as { text: string }).text,
      crm_org_id: orgId, crm_org_name: orgs[0]?.org_name ?? null, plan_map: map, orgs, can_kits: b?.can_kits === true,
      fee_pct: fee, return_point: String(b?.return_point || '').trim().slice(0, 200) || null,
      can_payments: b?.can_payments === true,
      payment_orgs: (Array.isArray(b?.payment_orgs) ? b.payment_orgs : []).map(Number).filter((n: number) => Number.isInteger(n) && n > 0).slice(0, 50) },
  };
}

const passOk = (p: string) => p.length >= 8 && p.length <= 72;

/** Contraseña PPPoE estándar: '' = no cambiar, '-' = quitar (se genera una al azar por cliente). */
function pppoePass(b: any): { keep: true } | { keep: false; enc: string | null } | { error: string } {
  const p = String(b?.pppoe_password ?? '');
  if (!p) return { keep: true };
  if (p === '-') return { keep: false, enc: null };
  if (!/^[\x21-\x7e]{4,64}$/.test(p) || /["'\\]/.test(p)) return { error: 'La contraseña PPPoE debe tener de 4 a 64 caracteres, sin espacios ni comillas' };
  return { keep: false, enc: sealSecret(p) };
}

techsRouter.post('/', async (req: AuthRequest, res: Response) => {
  const t = tenantOf(req, res); if (!t) return;
  try {
    const r = await validate(t, req.body);
    if ('error' in r) return res.status(400).json({ error: r.error });
    const pass = String(req.body?.password || '');
    if (!passOk(pass)) return res.status(400).json({ error: 'La contraseña del técnico debe tener al menos 8 caracteres' });
    const v = (r as { ok: true; v: TechInput }).v;
    const pp = pppoePass(req.body);
    if ('error' in pp) return res.status(400).json({ error: pp.error });
    const an = parseAntennas(req.body, []);
    if ('error' in an) return res.status(400).json({ error: an.error });
    const { rows } = await pool.query(
      `INSERT INTO tech_installers (tenant_id, name, username, pass_hash, active, um_device_id, um_customer, ip_ranges, crm_org_id, crm_org_name, plan_map, pppoe_pass_enc, antennas,
                                   can_payments, payment_orgs, orgs, can_kits, fee_pct, return_point)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19) RETURNING ${PUBLIC_COLS}`,
      [t, v.name, v.username, await bcrypt.hash(pass, 12), v.active, v.um_device_id, v.um_customer, v.ip_ranges, v.crm_org_id, v.crm_org_name, JSON.stringify(v.plan_map),
        pp.keep ? null : (pp as { enc: string | null }).enc, JSON.stringify((an as { list: TechAntenna[] }).list), v.can_payments, v.payment_orgs,
        JSON.stringify(v.orgs), v.can_kits, v.fee_pct, v.return_point]
    );
    res.json({ data: pub(rows[0]) });
  } catch (e: any) {
    if (e?.code === '23505') return res.status(400).json({ error: 'Ese usuario ya existe: elige otro' });
    fail(res, e);
  }
});

techsRouter.put('/:id', async (req: AuthRequest, res: Response) => {
  const t = tenantOf(req, res); if (!t) return;
  try {
    if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) return res.status(400).json({ error: 'Técnico inválido' });
    const r = await validate(t, req.body);
    if ('error' in r) return res.status(400).json({ error: r.error });
    const pass = String(req.body?.password || '');
    if (pass && !passOk(pass)) return res.status(400).json({ error: 'La contraseña del técnico debe tener al menos 8 caracteres' });
    const v = (r as { ok: true; v: TechInput }).v;
    const pp = pppoePass(req.body);
    if ('error' in pp) return res.status(400).json({ error: pp.error });
    const { rows: cur } = await pool.query(`SELECT antennas FROM tech_installers WHERE id = $1 AND tenant_id = $2`, [req.params.id, t]);
    if (!cur[0]) return res.status(404).json({ error: 'Técnico no encontrado' });
    const an = parseAntennas(req.body, cur[0].antennas || []);
    if ('error' in an) return res.status(400).json({ error: an.error });
    const { rows } = await pool.query(
      `UPDATE tech_installers SET antennas = $15, can_payments = $16, payment_orgs = $17, orgs = $18, can_kits = $19, fee_pct = $20, return_point = $21, name=$3, username=$4, active=$5, um_device_id=$6, um_customer=$7, ip_ranges=$8, crm_org_id=$9,
              crm_org_name=$10, plan_map=$11, pass_hash = COALESCE($12, pass_hash),
              pppoe_pass_enc = CASE WHEN $13 THEN pppoe_pass_enc ELSE $14 END
        WHERE id = $1 AND tenant_id = $2 RETURNING ${PUBLIC_COLS}`,
      [req.params.id, t, v.name, v.username, v.active, v.um_device_id, v.um_customer, v.ip_ranges, v.crm_org_id, v.crm_org_name,
        JSON.stringify(v.plan_map), pass ? await bcrypt.hash(pass, 12) : null, pp.keep, pp.keep ? null : (pp as { enc: string | null }).enc,
        JSON.stringify((an as { list: TechAntenna[] }).list), v.can_payments, v.payment_orgs, JSON.stringify(v.orgs), v.can_kits, v.fee_pct, v.return_point]
    );
    if (!rows[0]) return res.status(404).json({ error: 'Técnico no encontrado' });
    res.json({ data: pub(rows[0]) });
  } catch (e: any) {
    if (e?.code === '23505') return res.status(400).json({ error: 'Ese usuario ya existe: elige otro' });
    fail(res, e);
  }
});

// ─── Logo del técnico (se ve en su app) ────────────────────────────────
const LOGO_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp']);

techsRouter.put('/:id/logo', async (req: AuthRequest, res: Response) => {
  const t = tenantOf(req, res); if (!t) return;
  try {
    if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) return res.status(400).json({ error: 'Técnico inválido' });
    const mime = String(req.body?.mime || '');
    if (!LOGO_MIMES.has(mime)) return res.status(400).json({ error: 'El logo debe ser PNG, JPG o WEBP' });
    const buf = Buffer.from(String(req.body?.data || ''), 'base64');
    if (buf.length < 100) return res.status(400).json({ error: 'No llegó la imagen' });
    if (buf.length > 1024 * 1024) return res.status(400).json({ error: 'El logo debe pesar menos de 1 MB' });
    const { rows } = await pool.query(
      `UPDATE tech_installers SET logo = $3, logo_mime = $4, logo_updated = now() WHERE id = $1 AND tenant_id = $2 RETURNING ${PUBLIC_COLS}`,
      [req.params.id, t, buf, mime]);
    if (!rows[0]) return res.status(404).json({ error: 'Técnico no encontrado' });
    res.json({ data: pub(rows[0]) });
  } catch (e) { fail(res, e); }
});

techsRouter.delete('/:id/logo', async (req: AuthRequest, res: Response) => {
  const t = tenantOf(req, res); if (!t) return;
  try {
    if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) return res.status(400).json({ error: 'Técnico inválido' });
    const { rows } = await pool.query(
      `UPDATE tech_installers SET logo = NULL, logo_mime = NULL, logo_updated = now() WHERE id = $1 AND tenant_id = $2 RETURNING ${PUBLIC_COLS}`,
      [req.params.id, t]);
    if (!rows[0]) return res.status(404).json({ error: 'Técnico no encontrado' });
    res.json({ data: pub(rows[0]) });
  } catch (e) { fail(res, e); }
});

techsRouter.delete('/:id', async (req: AuthRequest, res: Response) => {
  const t = tenantOf(req, res); if (!t) return;
  try {
    if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) return res.status(400).json({ error: 'Técnico inválido' });
    await pool.query(`DELETE FROM tech_installers WHERE id = $1 AND tenant_id = $2`, [req.params.id, t]);
    res.json({ data: { ok: true } });
  } catch (e) { fail(res, e); }
});

// ─── Registros hechos por los técnicos ─────────────────────────────────
techsRouter.get('/registrations/list', async (req: AuthRequest, res: Response) => {
  const t = tenantOf(req, res); if (!t) return;
  try {
    const { rows } = await pool.query(
      `SELECT r.id, r.ref, r.status, r.tech_name, r.client, r.plan_name, r.profile, r.um_customer, r.pppoe_user, r.ip, r.mac, r.brand, r.model,
              r.signal, r.sector, r.crm_client_id, r.crm_service_id, r.nms_device_id, r.steps, r.last_error, r.created_at, r.online_at,
              (SELECT array_agg(kind ORDER BY id) FROM tech_reg_photos p WHERE p.reg_id = r.id) AS photos
         FROM tech_registrations r WHERE r.tenant_id = $1 ORDER BY r.created_at DESC LIMIT 200`, [t]);
    res.json({ data: rows });
  } catch (e) { fail(res, e); }
});

techsRouter.post('/registrations/:id/retry', async (req: AuthRequest, res: Response) => {
  const t = tenantOf(req, res); if (!t) return;
  try {
    if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) return res.status(400).json({ error: 'Registro inválido' });
    const { rows } = await pool.query(`SELECT id FROM tech_registrations WHERE id = $1 AND tenant_id = $2`, [req.params.id, t]);
    if (!rows[0]) return res.status(404).json({ error: 'Registro no encontrado' });
    res.json({ data: await runRegistration(rows[0].id) });
  } catch (e) { fail(res, e); }
});

// Borra solo el registro de Omnisync (y sus fotos). No toca CRM, User Manager
// ni UISP. Si vino de un kit que no se ha instalado, el kit queda anulado.
techsRouter.delete('/registrations/:id', async (req: AuthRequest, res: Response) => {
  const t = tenantOf(req, res); if (!t) return;
  try {
    if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) return res.status(400).json({ error: 'Registro inválido' });
    const { rows } = await pool.query(
      `DELETE FROM tech_registrations WHERE id = $1 AND tenant_id = $2 RETURNING kit_id`, [req.params.id, t]);
    if (!rows[0]) return res.status(404).json({ error: 'Registro no encontrado' });
    if (rows[0].kit_id) {
      await pool.query(
        `UPDATE install_kits SET reg_id = NULL, status = CASE WHEN status = 'done' THEN status ELSE 'cancelled' END
          WHERE id = $1 AND tenant_id = $2`, [rows[0].kit_id, t]);
    }
    res.json({ data: { ok: true, kit_cancelled: !!rows[0].kit_id } });
  } catch (e) { fail(res, e); }
});

techsRouter.get('/payments/list', async (req: AuthRequest, res: Response) => {
  const t = tenantOf(req, res); if (!t) return;
  try {
    const { rows } = await pool.query(
      `SELECT id, ref, tech_name, crm_client_id, client_name, client_ident, amount, method_name, note, crm_payment_id, outstanding_after, created_at
         FROM tech_payments WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT 200`, [t]);
    res.json({ data: rows });
  } catch (e) { fail(res, e); }
});
