import { Router, Request, Response, NextFunction } from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { pool } from '../lib/db';
import { getUispConn, listInternetPlans, unsealSecret, crm } from '../lib/uisp';
import crypto from 'crypto';
import { techOrgs, findPlan } from '../lib/tech-orgs';
import { sectorsByTech, markSynced } from '../lib/tech-sectors';
import { createClientKit, cleanKitClient, EMAIL_RE } from '../lib/tech-register';
import { newRef, runRegistration } from '../lib/tech-register';
import { pppoeOnline, pppoeTrace, notifyIsp, notifyIspPhoto, settingsRow, saveTechError } from './install';

/**
 * API de la app "Omnisync Técnico" (/api/public/tech). El técnico entra con
 * el usuario que el admin le creó en Técnicos; el token dura 30 días y deja
 * de servir si el técnico se desactiva o se borra.
 */
export const techPublicRouter = Router();

const SECRET = () => process.env.JWT_SECRET || 'changeme';
const str = (x: unknown, max = 200) => String(x ?? '').trim().slice(0, max);
const num = (x: unknown) => (x === null || x === undefined || x === '' || !Number.isFinite(Number(x)) ? null : Number(x));
const normMac = (m: unknown) => String(m || '').toUpperCase().replace(/[^0-9A-F]/g, '');
const prettyMac = (m: string) => (m.length === 12 ? m.match(/../g)!.join(':') : m);

// Freno a intentos de clave: 10 por IP+usuario y 30 por usuario (aunque cambien de IP) cada 15 min
const tries = new Map<string, { n: number; at: number }>();
function tooMany(key: string, max: number): boolean {
  const now = Date.now();
  if (tries.size > 5000) for (const [k, v] of tries) if (now - v.at > 15 * 60_000) tries.delete(k);
  const t = tries.get(key);
  if (!t || now - t.at > 15 * 60_000) { tries.set(key, { n: 1, at: now }); return false; }
  t.n++;
  return t.n > max;
}
// Hash de relleno: el login tarda lo mismo exista o no el usuario
const DUMMY_HASH = bcrypt.hashSync('omnisync-relleno', 10);

interface TechReq extends Request { tech?: any }

async function techAuth(req: TechReq, res: Response, next: NextFunction) {
  try {
    const h = String(req.headers.authorization || '');
    const token = h.startsWith('Bearer ') ? h.slice(7) : '';
    const d: any = jwt.verify(token, SECRET());
    if (d?.typ !== 'tech' || !d.tid) throw new Error('token');
    const { rows } = await pool.query(`SELECT * FROM tech_installers WHERE id = $1 AND active`, [d.tid]);
    if (!rows[0]) return res.status(401).json({ error: 'Tu usuario de técnico ya no está activo. Habla con el administrador.' });
    req.tech = rows[0];
    next();
  } catch {
    res.status(401).json({ error: 'Vuelve a iniciar sesión' });
  }
}

/** Usuario y clave del técnico (app y programa de Windows). Si falla, ya respondió y devuelve null. */
export async function checkTechLogin(req: Request, res: Response): Promise<any | null> {
  const username = str(req.body?.username, 40).toLowerCase();
  const password = String(req.body?.password || '');
  const ip = String(req.headers['x-real-ip'] || req.socket.remoteAddress || '').trim();
  if (tooMany(`${ip}|${username}`, 10) || tooMany(`u|${username}`, 30)) { res.status(429).json({ error: 'Demasiados intentos. Espera 15 minutos.' }); return null; }
  const { rows } = await pool.query(`SELECT * FROM tech_installers WHERE lower(username) = $1`, [username]);
  const t = rows[0];
  const okPass = await bcrypt.compare(password, t?.pass_hash || DUMMY_HASH);
  if (!t || !okPass) { res.status(401).json({ error: 'Usuario o contraseña incorrectos' }); return null; }
  if (!t.active) { res.status(403).json({ error: 'Tu usuario está desactivado' }); return null; }
  return t;
}

techPublicRouter.post('/login', async (req: Request, res: Response) => {
  try {
    const t = await checkTechLogin(req, res);
    if (!t) return;
    await pool.query(`UPDATE tech_installers SET last_login_at = now() WHERE id = $1`, [t.id]);
    const token = jwt.sign({ tid: t.id, typ: 'tech' }, SECRET(), { expiresIn: '30d' });
    res.json({ data: { token, name: t.name } });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// Precios de los planes (cache 10 min por ISP)
const planCache = new Map<string, { at: number; plans: any[] }>();
async function crmPlans(tenantId: string): Promise<any[]> {
  const hit = planCache.get(tenantId);
  if (hit && Date.now() - hit.at < 600_000) return hit.plans;
  const c = await getUispConn(tenantId);
  const plans = c?.crmKey ? await listInternetPlans(c).catch(() => []) : [];
  planCache.set(tenantId, { at: Date.now(), plans });
  return plans;
}

/** Logo del técnico (no es secreto: lo ve el cliente en la pantalla final). */
techPublicRouter.get('/logo/:id', async (req: Request, res: Response) => {
  try {
    if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) return res.status(404).end();
    const { rows } = await pool.query(`SELECT logo, logo_mime FROM tech_installers WHERE id = $1 AND logo IS NOT NULL`, [req.params.id]);
    if (!rows[0]) return res.status(404).end();
    res.setHeader('Content-Type', rows[0].logo_mime);
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.end(rows[0].logo);
  } catch { res.status(500).end(); }
});

techPublicRouter.get('/me', techAuth, async (req: TechReq, res: Response) => {
  try {
    const t = req.tech;
    const st = await settingsRow(t.tenant_id);
    const prices = new Map((await crmPlans(t.tenant_id)).map((p: any) => [p.id, p]));
    const planOut = (m: any) => {
      const p: any = prices.get(m.plan_id);
      return { id: m.plan_id, name: p?.name || m.plan_name, download: p?.download ?? null, upload: p?.upload ?? null, price: p?.price ?? null };
    };
    const orgs = techOrgs(t).map((o) => ({ id: o.org_id, name: o.org_name || 'Organización', plans: o.plan_map.map(planOut) }));
    // Apps de antes (sin organizaciones): todos los planes, sin repetir
    const seen = new Set<number>();
    const plans = orgs.flatMap((o) => o.plans).filter((p: any) => (seen.has(p.id) ? false : (seen.add(p.id), true)));
    // Primero los datos del técnico, luego los generales de Ajustes (la app suma los de fábrica)
    const own = (Array.isArray(t.antennas) ? t.antennas : []).map((a: any) => ({
      brand: a.brand, ip: a.ip, user: a.user, pass: unsealSecret(a.pass_enc) || '', ...(a.brand === 'mikrotik' ? { api_port: a.api_port || 8728 } : {}),
    }));
    const antennas = [
      ...own,
      { brand: 'ubiquiti', ip: st?.ubnt_ip || '192.168.1.20', user: st?.ubnt_user || '', pass: st?.ubnt_pass || '' },
      { brand: 'mikrotik', ip: st?.mk_ip || '192.168.88.1', user: st?.mk_user || '', pass: st?.mk_pass || '', api_port: st?.mk_api_port || 8728 },
    ].filter((x) => x.user);
    const sectors = (await sectorsByTech(t.tenant_id, [t.id])).get(t.id) || [];
    const { rows: isp } = await pool.query(`SELECT name FROM tenants WHERE id = $1`, [t.tenant_id]);
    const missing: string[] = [];
    if (!t.um_customer) missing.push('customer del User Manager');
    if (!t.ip_ranges) missing.push('rangos de IP');
    if (!plans.length) missing.push('planes con perfil');
    // Para el panel: qué sectores ya están en el celular de este técnico
    res.on('finish', () => { markSynced(t.id, sectors).catch((e) => console.warn(`[tech-sync] ${e.message}`)); });
    res.json({
      data: {
        logo_url: t.logo_mime ? `/api/public/tech/logo/${t.id}?v=${new Date(t.logo_updated || 0).getTime()}` : null,
        can_payments: !!t.can_payments,
        can_kits: !!t.can_kits, orgs,
        payment_methods: t.can_payments ? await payMethods(t.tenant_id) : [],
        name: t.name, isp: isp[0]?.name || '', support_phone: st?.support_phone || null, plans, antennas, missing,
        sectors,
      },
    });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

const PHOTO_KINDS = new Set(['mac', 'cedula', 'recibo']);

async function macPhotoId(regId: string): Promise<number | null> {
  const { rows } = await pool.query(`SELECT id FROM tech_reg_photos WHERE reg_id = $1 AND kind = 'mac' ORDER BY id DESC LIMIT 1`, [regId]);
  return rows[0] ? Number(rows[0].id) : null;
}

techPublicRouter.post('/registrations', techAuth, async (req: TechReq, res: Response) => {
  try {
    const t = req.tech;
    const b = req.body || {};
    const cl = b.client || {};
    const client = {
      first_name: str(cl.first_name, 80), last_name: str(cl.last_name, 80), cedula: str(cl.cedula, 30).replace(/[^0-9A-Za-z-]/g, ''),
      phone: str(cl.phone, 30), email: str(cl.email, 120), address: str(cl.address, 200), city: str(cl.city, 80),
      lat: num(cl.lat), lng: num(cl.lng),
    };
    if (!client.first_name || !client.last_name) return res.status(400).json({ error: 'Faltan nombre y apellido del cliente' });
    if (!client.cedula) return res.status(400).json({ error: 'Falta la cédula del cliente' });
    if (!client.phone) return res.status(400).json({ error: 'Falta el teléfono del cliente' });
    if (!EMAIL_RE.test(client.email)) return res.status(400).json({ error: 'Falta un correo válido del cliente' });
    const planId = Number(b.plan_id);
    const hit = findPlan(t, planId, b.org_id ? Number(b.org_id) : null);
    if (!hit) return res.status(400).json({ error: 'Ese plan no está habilitado para ti' });
    const plan = hit.plan;
    const ant = b.antenna || {};
    const macs = (Array.isArray(ant.macs) ? ant.macs : []).map(normMac).filter((m: string) => m.length === 12).slice(0, 8);
    const photos = (Array.isArray(b.photos) ? b.photos : [])
      .filter((p: any) => PHOTO_KINDS.has(p?.kind) && typeof p?.data === 'string')
      .map((p: any) => ({ kind: p.kind, mime: p.mime === 'image/png' ? 'image/png' : 'image/jpeg', data: Buffer.from(p.data, 'base64') }))
      .filter((p: any) => p.data.length > 2000 && p.data.length < 4 * 1024 * 1024);
    if (!photos.some((p: any) => p.kind === 'mac')) return res.status(400).json({ error: 'Falta la foto de la etiqueta con la MAC' });
    // Mismo técnico, misma cédula en los últimos 10 min: es el mismo registro repetido
    const { rows: dup } = await pool.query(
      `SELECT id FROM tech_registrations WHERE tech_id = $1 AND client->>'cedula' = $2 AND created_at > now() - interval '10 minutes'
        ORDER BY created_at DESC LIMIT 1`, [t.id, client.cedula]);
    let id: string;
    if (dup[0]) {
      id = dup[0].id;
    } else {
      const { rows } = await pool.query(
        `INSERT INTO tech_registrations (tenant_id, tech_id, tech_name, ref, client, plan_id, plan_name, profile, um_device_id, um_customer,
                                         mac, macs, brand, model, signal, sector, pppoe_pass_enc, crm_org_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) RETURNING id`,
        [t.tenant_id, t.id, t.name, newRef(), JSON.stringify(client), planId, plan.plan_name, plan.profile, t.um_device_id, t.um_customer,
          macs[0] ? prettyMac(macs[0]) : null, macs, str(ant.brand, 20) || null, str(ant.model, 60) || null, num(ant.signal), str(ant.sector, 80) || null, t.pppoe_pass_enc || null, hit.org.org_id]
      );
      id = rows[0].id;
      for (const p of photos) {
        await pool.query(`INSERT INTO tech_reg_photos (reg_id, kind, mime, data) VALUES ($1,$2,$3,$4)`, [id, p.kind, p.mime, p.data]);
      }
    }
    const out = await runRegistration(id);
    const { rows: r } = await pool.query(`SELECT ref, pppoe_user, pppoe_pass_enc, ip FROM tech_registrations WHERE id = $1`, [id]);
    if (out.error) {
      notifyIspPhoto(t.tenant_id, `⚠️ Registro ${r[0].ref} de ${t.name} (${client.first_name} ${client.last_name}) quedó incompleto: ${out.error}. Revísalo en Omnisync → Técnicos.`, await macPhotoId(id)).catch(() => undefined);
    }
    res.json({
      data: {
        id, ref: r[0].ref, ip: r[0].ip, steps: out.steps, error: out.error,
        pppoe: out.steps?.um?.ok ? { user: r[0].pppoe_user, pass: unsealSecret(r[0].pppoe_pass_enc) } : null,
      },
    });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

async function ownReg(req: TechReq, res: Response) {
  if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) { res.status(400).json({ error: 'Registro inválido' }); return null; }
  const { rows } = await pool.query(`SELECT * FROM tech_registrations WHERE id = $1 AND tech_id = $2`, [req.params.id, req.tech.id]);
  if (!rows[0]) { res.status(404).json({ error: 'Registro no encontrado' }); return null; }
  return rows[0];
}

techPublicRouter.post('/registrations/:id/retry', techAuth, async (req: TechReq, res: Response) => {
  try {
    const reg = await ownReg(req, res); if (!reg) return;
    const out = await runRegistration(reg.id);
    const { rows: r } = await pool.query(`SELECT pppoe_user, pppoe_pass_enc, ip FROM tech_registrations WHERE id = $1`, [reg.id]);
    res.json({ data: { id: reg.id, ref: reg.ref, ip: r[0].ip, steps: out.steps, error: out.error,
      pppoe: out.steps?.um?.ok ? { user: r[0].pppoe_user, pass: unsealSecret(r[0].pppoe_pass_enc) } : null } });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

/** Pasa el registro a conectado y avisa al administrador una sola vez, aunque la app y el servidor lo vean a la vez. */
async function markOnline(reg: any, sig: number | null): Promise<boolean> {
  const { rowCount } = await pool.query(`UPDATE tech_registrations SET status = 'online', online_at = now() WHERE id = $1 AND status <> 'online'`, [reg.id]);
  if (!rowCount) return false;
  const cl = reg.client || {};
  const pend = Object.entries(reg.steps || {}).filter(([, v]: any) => !v?.ok).map(([k]) => k);
  notifyIspPhoto(reg.tenant_id,
    `✅ Cliente instalado por ${reg.tech_name}: ${cl.first_name} ${cl.last_name} · ${reg.plan_name} · ${reg.pppoe_user} (${reg.ip})` +
    `${reg.sector ? ` · ${reg.sector}` : ''}${sig !== null ? ` ${sig} dBm` : ''}` +
    (pend.length ? `\n⚠️ Falta: ${pend.join(', ')} (reintenta en Omnisync → Técnicos)` : ''), await macPhotoId(reg.id)).catch(() => undefined);
  return true;
}

/**
 * Registros que quedaron "Esperando conexión" cuando el técnico ya se fue. Solo cuenta el usuario
 * del cliente, no la MAC: una antena que sigue con el usuario inicial todavía no está terminada.
 */
export async function sweepPending(): Promise<number> {
  const { rows } = await pool.query(
    `SELECT * FROM tech_registrations WHERE status = 'pending' AND source = 'tech' AND COALESCE(pppoe_user, '') <> ''
        AND created_at > now() - interval '60 days' ORDER BY created_at DESC LIMIT 200`);
  let n = 0;
  for (const reg of rows) {
    try { if (await pppoeOnline(reg.tenant_id, reg.pppoe_user) && await markOnline(reg, num(reg.signal))) n++; }
    catch (e: any) { console.warn(`[TECNICOS] ${reg.ref}: ${e.message}`); }
  }
  return n;
}

/** ¿Ya conectó el PPPoE del cliente? */
techPublicRouter.post('/registrations/:id/check', techAuth, async (req: TechReq, res: Response) => {
  try {
    const reg = await ownReg(req, res); if (!reg) return;
    const sig = num(req.body?.signal);
    if (sig !== null) await pool.query(`UPDATE tech_registrations SET signal = $2 WHERE id = $1`, [reg.id, sig]);
    const online = reg.status === 'online' || await pppoeOnline(reg.tenant_id, reg.pppoe_user, reg.macs || []);
    if (online && reg.status !== 'online') await markOnline(reg, sig);
    res.json({ data: { online } });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

/** La app no logró conectar el PPPoE: queda pendiente con aviso. */
techPublicRouter.post('/registrations/:id/report', techAuth, async (req: TechReq, res: Response) => {
  try {
    const reg = await ownReg(req, res); if (!reg) return;
    const detail = str(req.body?.detail, 300);
    const trace = await pppoeTrace(reg.tenant_id, reg.pppoe_user);
    await pool.query(`UPDATE tech_registrations SET last_error = $2 WHERE id = $1`, [reg.id, `${detail} ${trace}`.trim().slice(0, 600)]);
    const cl = reg.client || {};
    notifyIspPhoto(reg.tenant_id, `🕓 Registro ${reg.ref} de ${reg.tech_name} (${cl.first_name} ${cl.last_name}) quedó pendiente: el PPPoE no conectó. ${detail} ${trace}`.trim(),
      await macPhotoId(reg.id)).catch(() => undefined);
    res.json({ data: { ref: reg.ref } });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

techPublicRouter.get('/registrations', techAuth, async (req: TechReq, res: Response) => {
  try {
    // Solo lo que la app pinta: sin IP ni error interno (puede traer el usuario PPPoE)
    const { rows } = await pool.query(
      `SELECT id, ref, status, client->>'first_name' AS first_name, client->>'last_name' AS last_name, plan_name, created_at, online_at
         FROM tech_registrations WHERE tech_id = $1 ORDER BY created_at DESC LIMIT 30`, [req.tech.id]);
    res.json({ data: { items: rows } });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});


// ─── Pagos registrados por el técnico (entran directo al CRM) ──────────
const methodCache = new Map<string, { at: number; list: { id: string; name: string }[] }>();
async function payMethods(tenantId: string): Promise<{ id: string; name: string }[]> {
  const hit = methodCache.get(tenantId);
  if (hit && Date.now() - hit.at < 600_000) return hit.list;
  const c = await getUispConn(tenantId);
  if (!c?.crmKey) return [];
  const all = await crm(c, 'GET', '/payment-methods').catch(() => []);
  // Lo que un técnico puede recibir en la calle
  const list = (Array.isArray(all) ? all : [])
    .filter((m: any) => m.visible !== false && !/paypal|stripe|tarjeta|cheque|ipay|mercado|authorize|card/i.test(m.name || ''))
    .map((m: any) => ({ id: String(m.id), name: String(m.name) }));
  methodCache.set(tenantId, { at: Date.now(), list });
  return list;
}

function payOrgs(t: any): number[] {
  const list = (Array.isArray(t.payment_orgs) ? t.payment_orgs : []).map(Number).filter((n: number) => n > 0);
  return list.length ? list : t.crm_org_id ? [Number(t.crm_org_id)] : [];
}

function canPay(req: TechReq, res: Response): boolean {
  if (!req.tech?.can_payments) { res.status(403).json({ error: 'No tienes permiso para registrar pagos' }); return false; }
  return true;
}

const clientName = (x: any) => (x?.clientType === 2 && x?.companyName ? x.companyName : `${x?.firstName || ''} ${x?.lastName || ''}`.trim()) || `Cliente #${x?.id}`;

/** Buscar cliente por ID de cliente (Custom ID del CRM), cédula o nombre; solo en sus organizaciones. */
techPublicRouter.get('/clients', techAuth, async (req: TechReq, res: Response) => {
  try {
    if (!canPay(req, res)) return;
    const q = str(req.query.q, 60);
    if (q.length < 3) return res.status(400).json({ error: 'Escribe al menos 3 letras o números' });
    const c = await getUispConn(req.tech.tenant_id);
    if (!c?.crmKey) return res.status(500).json({ error: 'Falta la conexión con UISP' });
    const orgs = new Set(payOrgs(req.tech));
    const found = new Map<number, any>();
    if (/^[0-9A-Za-z-]+$/.test(q)) {
      const byIdent = await crm(c, 'GET', `/clients?userIdent=${encodeURIComponent(q)}`).catch(() => []);
      for (const x of Array.isArray(byIdent) ? byIdent : []) found.set(x.id, x);
    }
    if (!found.size) {
      const byQuery = await crm(c, 'GET', `/clients?query=${encodeURIComponent(q)}&limit=30`).catch(() => []);
      for (const x of Array.isArray(byQuery) ? byQuery : []) found.set(x.id, x);
    }
    const items = [...found.values()]
      .filter((x) => !x.isArchived && !x.isLead && orgs.has(Number(x.organizationId)))
      .slice(0, 10)
      .map((x) => ({ id: x.id, name: clientName(x), ident: x.userIdent || null, outstanding: Number(x.accountOutstanding || 0),
        address: x.fullAddress || x.street1 || '' }));
    res.json({ data: { items } });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

techPublicRouter.post('/payments', techAuth, async (req: TechReq, res: Response) => {
  try {
    if (!canPay(req, res)) return;
    const t = req.tech;
    const clientId = Number(req.body?.client_id);
    const amount = Math.round(Number(req.body?.amount) * 100) / 100;
    const methodId = str(req.body?.method_id, 60);
    const note = '';   // sin nota del técnico: en el CRM solo va su nombre
    if (!Number.isInteger(clientId) || clientId <= 0) return res.status(400).json({ error: 'Cliente inválido' });
    if (!(amount >= 100 && amount <= 50_000_000)) return res.status(400).json({ error: 'Revisa el valor del pago' });
    const methods = await payMethods(t.tenant_id);
    const method = methods.find((m) => m.id === methodId);
    if (!method) return res.status(400).json({ error: 'Escoge el medio de pago' });
    const c = await getUispConn(t.tenant_id);
    if (!c?.crmKey) return res.status(500).json({ error: 'Falta la conexión con UISP' });
    const cl = await crm(c, 'GET', `/clients/${clientId}`);
    if (!payOrgs(t).includes(Number(cl?.organizationId))) return res.status(403).json({ error: 'Ese cliente no es de tus organizaciones' });
    // Mismo cliente, mismo valor, mismo técnico en los últimos 3 minutos: es el mismo pago enviado dos veces
    const { rows: dup } = await pool.query(
      `SELECT * FROM tech_payments WHERE tech_id = $1 AND crm_client_id = $2 AND amount = $3 AND created_at > now() - interval '3 minutes'
        ORDER BY created_at DESC LIMIT 1`, [t.id, clientId, amount]);
    let p = dup[0];
    if (!p) {
      const ref = 'P-' + crypto.randomBytes(4).toString('hex').slice(0, 6).toUpperCase();
      const created = await crm(c, 'POST', '/payments', {
        clientId, methodId, amount, applyToInvoicesAutomatically: true,
        createdDate: new Date().toISOString().replace(/\.\d{3}Z$/, '+0000'),
        // "Creado por" del CRM es el usuario dueño de la clave API y no se puede cambiar: el técnico va en la nota
        note: String(t.name).slice(0, 80),
      });
      const after = await crm(c, 'GET', `/clients/${clientId}`).catch(() => null);
      const { rows } = await pool.query(
        `INSERT INTO tech_payments (tenant_id, tech_id, tech_name, ref, crm_client_id, client_name, client_ident, amount, method_id, method_name,
                                    note, crm_payment_id, outstanding_after)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
        [t.tenant_id, t.id, t.name, ref, clientId, clientName(cl), cl.userIdent || null, amount, methodId, method.name, note || null,
          Number(created?.id) || null, after ? Number(after.accountOutstanding || 0) : null]);
      p = rows[0];
      p.credit = after ? Math.max(0, Number(after.accountCredit || 0)) : null;
      const money = (n: number) => '$' + Math.round(n).toLocaleString('es-CO');
      notifyIsp(t.tenant_id, `💵 Pago recibido por ${t.name}: ${p.client_name}${p.client_ident ? ` (ID ${p.client_ident})` : ''} · ${money(amount)} en ${method.name}` +
        `${p.credit > 0 ? ` · saldo a favor ${money(p.credit)}` : p.outstanding_after != null ? ` · queda debiendo ${money(Number(p.outstanding_after))}` : ''} · ${p.ref}`).catch(() => undefined);
    }
    const { rows: isp } = await pool.query(`SELECT name FROM tenants WHERE id = $1`, [t.tenant_id]);
    res.json({
      data: {
        ref: p.ref, client: p.client_name, ident: p.client_ident, amount: Number(p.amount), method: p.method_name,
        payment_id: p.crm_payment_id, outstanding: p.outstanding_after != null ? Number(p.outstanding_after) : null,
        credit: p.credit ?? null,
        at: p.created_at, tech: t.name, isp: isp[0]?.name || '',
      },
    });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

/** Soporte de pago: el PDF que genera el propio CRM (solo pagos de este técnico). */
techPublicRouter.get('/payments/:ref/pdf', techAuth, async (req: TechReq, res: Response) => {
  try {
    const { rows } = await pool.query(`SELECT crm_payment_id FROM tech_payments WHERE ref = $1 AND tech_id = $2`, [str(req.params.ref, 20), req.tech.id]);
    if (!rows[0]?.crm_payment_id) return res.status(404).json({ error: 'No encontré ese pago' });
    const c = await getUispConn(req.tech.tenant_id);
    if (!c?.crmKey) return res.status(500).json({ error: 'Falta la conexión con UISP' });
    const r = await fetch(`${c.baseUrl}/crm/api/v1.0/payments/${Number(rows[0].crm_payment_id)}/pdf`,
      { headers: { 'X-Auth-App-Key': c.crmKey }, signal: AbortSignal.timeout(30_000) });
    if (!r.ok) return res.status(r.status === 404 ? 404 : 502).json({ error: r.status === 404 ? 'El pago ya no está en el CRM' : 'El CRM no entregó el soporte' });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="soporte-${str(req.params.ref, 20)}.pdf"`);
    res.send(Buffer.from(await r.arrayBuffer()));
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

/** Pagos del técnico por mes, con totales de hoy, esta semana y el mes (hora de Colombia). */
techPublicRouter.get('/payments', techAuth, async (req: TechReq, res: Response) => {
  try {
    const t = req.tech;
    const m = /^\d{4}-\d{2}$/.test(String(req.query.month || '')) ? String(req.query.month) : null;
    const TZ = `'America/Bogota'`;
    const month = m || (await pool.query(`SELECT to_char(now() AT TIME ZONE ${TZ}, 'YYYY-MM') AS m`)).rows[0].m;
    const { rows: items } = await pool.query(
      `SELECT ref, client_name, client_ident, amount, method_name, outstanding_after,
              to_char(created_at AT TIME ZONE ${TZ}, 'YYYY-MM-DD HH24:MI') AS at
         FROM tech_payments
        WHERE tech_id = $1 AND to_char(created_at AT TIME ZONE ${TZ}, 'YYYY-MM') = $2
        ORDER BY created_at DESC LIMIT 500`, [t.id, month]);
    const { rows: tot } = await pool.query(
      `SELECT
         COALESCE(SUM(amount) FILTER (WHERE (created_at AT TIME ZONE ${TZ})::date = (now() AT TIME ZONE ${TZ})::date), 0) AS day,
         COUNT(*) FILTER (WHERE (created_at AT TIME ZONE ${TZ})::date = (now() AT TIME ZONE ${TZ})::date) AS day_n,
         COALESCE(SUM(amount) FILTER (WHERE (created_at AT TIME ZONE ${TZ}) >= date_trunc('week', now() AT TIME ZONE ${TZ})), 0) AS week,
         COUNT(*) FILTER (WHERE (created_at AT TIME ZONE ${TZ}) >= date_trunc('week', now() AT TIME ZONE ${TZ})) AS week_n
         FROM tech_payments WHERE tech_id = $1`, [t.id]);
    const { rows: byMethod } = await pool.query(
      `SELECT method_name, SUM(amount) AS total, COUNT(*) AS n FROM tech_payments
        WHERE tech_id = $1 AND to_char(created_at AT TIME ZONE ${TZ}, 'YYYY-MM') = $2
        GROUP BY method_name ORDER BY total DESC`, [t.id, month]);
    const { rows: months } = await pool.query(
      `SELECT to_char(created_at AT TIME ZONE ${TZ}, 'YYYY-MM') AS m FROM tech_payments WHERE tech_id = $1 GROUP BY 1 ORDER BY 1 DESC LIMIT 24`, [t.id]);
    const monthTotal = items.reduce((a: number, r: any) => a + Number(r.amount), 0);
    res.json({
      data: {
        month,
        months: months.map((r: any) => r.m),
        totals: {
          day: Number(tot[0].day), day_n: Number(tot[0].day_n),
          week: Number(tot[0].week), week_n: Number(tot[0].week_n),
          month: monthTotal, month_n: items.length,
        },
        by_method: byMethod.map((r: any) => ({ method: r.method_name, total: Number(r.total), n: Number(r.n) })),
        items: items.map((r: any) => ({ ref: r.ref, client: r.client_name, ident: r.client_ident, amount: Number(r.amount), method: r.method_name, at: r.at })),
      },
    });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// ─── Kits que crea el técnico (con permiso) ────────────────────────────
techPublicRouter.post('/kits', techAuth, async (req: TechReq, res: Response) => {
  try {
    const t = req.tech;
    if (!t.can_kits) return res.status(403).json({ error: 'No tienes permiso para crear kits' });
    const b = req.body || {};
    const cl = cleanKitClient(b.client || {}, true);
    if (!cl.ok) return res.status(400).json({ error: (cl as { error: string }).error });
    const c = (cl as { client: any }).client;
    // El mismo kit enviado dos veces (misma cédula en 10 minutos)
    const { rows: dup } = await pool.query(
      `SELECT k.code, r.ref, r.last_error FROM tech_registrations r JOIN install_kits k ON k.id = r.kit_id
        WHERE r.tech_id = $1 AND r.source = 'kit' AND r.client->>'cedula' = $2 AND r.created_at > now() - interval '10 minutes'
        ORDER BY r.created_at DESC LIMIT 1`, [t.id, c.cedula]);
    const out = dup[0]
      ? { kit: { code: dup[0].code }, ref: dup[0].ref, error: dup[0].last_error }
      : await createClientKit({ tech: t, orgId: b.org_id ? Number(b.org_id) : null, planId: Number(b.plan_id), client: c,
          brand: b.brand === 'mikrotik' ? 'mikrotik' : 'ubiquiti', createdBy: null });
    if (out.error) notifyIsp(t.tenant_id, `⚠️ Kit de ${t.name} para ${c.first_name} ${c.last_name} (${out.ref}) quedó incompleto: ${out.error}. Revísalo en Omnisync → Técnicos.`).catch(() => undefined);
    const { rows: isp } = await pool.query(`SELECT name FROM tenants WHERE id = $1`, [t.tenant_id]);
    res.json({ data: { code: out.kit?.code || null, ref: out.ref, ok: !out.error, client: `${c.first_name} ${c.last_name}`, phone: c.phone, isp: isp[0]?.name || '' } });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

/** Fallas de la app: el técnico solo ve el código; el detalle queda en Kits → Referencias. */
techPublicRouter.post('/errors', techAuth, async (req: TechReq, res: Response) => {
  try {
    if (tooMany(`err|${req.tech.id}`, 60)) return res.status(429).json({ error: 'Demasiados avisos' });
    if (!(await saveTechError(req.tech, req.body || {}))) return res.status(400).json({ error: 'Código inválido' });
    res.json({ data: { ok: true } });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

techPublicRouter.get('/kits', techAuth, async (req: TechReq, res: Response) => {
  try {
    const { rows } = await pool.query(
      `SELECT k.code, k.status, k.client_name, k.created_at, k.started_at, k.done_at, k.progress, k.result,
              r.ref, r.plan_name, r.status AS reg_status, (r.last_error IS NOT NULL) AS reg_issue
         FROM install_kits k LEFT JOIN tech_registrations r ON r.id = k.reg_id
        WHERE k.tech_id = $1 AND k.status <> 'cancelled' ORDER BY k.created_at DESC LIMIT 40`, [req.tech.id]);
    // Al técnico solo lo que necesita: estado, paso, señal, sector y fecha (sin PPPoE ni MAC)
    const items = rows.map((k: any) => {
      const info = (k.status === 'done' ? k.result : k.progress) || {};
      return {
        code: k.code, status: k.status, client: k.client_name || '', plan: k.plan_name || '', ref: k.ref || null,
        step: k.status === 'installing' ? info.step || null : null, signal: info.signal ?? null, sector: info.sector || null,
        located: info.lat != null && info.lng != null, created_at: k.created_at, done_at: k.done_at,
        issue: !!k.reg_issue,
      };
    });
    res.json({ data: { items } });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});
