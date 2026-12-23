import express, { Router, Request, Response, NextFunction } from 'express';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { pool } from '../lib/db';
import { AuthRequest } from '../middleware/auth';
import { sealSecret, unsealSecret } from '../lib/uisp';
import { checkTechLogin } from './tech-public';
import { techOrgs } from '../lib/tech-orgs';

/**
 * Programa de Windows "Omnisync Antenas": el admin sube el firmware aprobado y
 * la configuración estándar de cada marca, y la asigna a cada técnico. El
 * programa entra con el usuario del técnico y su sesión solo sirve para esto.
 */
export const antennaSetupRouter = Router();
export const pcPublicRouter = Router();

/** Versión publicada en public/descargas/omnisync-antenas.exe */
const PC_VERSION = '0.2.1';
const PC_URL = '/descargas/omnisync-antenas.exe';

const UUID = /^[0-9a-f-]{36}$/i;
const BRANDS = new Set(['mikrotik', 'ubiquiti']);
const MAX_FIRMWARE = 40 * 1024 * 1024;
const MAX_CONFIG = 256 * 1024;
const MAX_FILES = 40;
const s = (x: unknown, max: number) => String(x ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max) || null;
const fail = (res: Response, e: any) => { console.error('[antenna-setup]', e?.message || e); res.status(500).json({ error: 'No se pudo completar. Intenta de nuevo.' }); };
const tenantOf = (req: AuthRequest, res: Response): string | null => {
  if (req.tenantId) return req.tenantId;
  res.status(400).json({ error: 'Elige primero el ISP en el selector de arriba' });
  return null;
};

/** Para qué equipos sirve un firmware, según el nombre que le pone el fabricante. */
export function firmwareInfo(brand: string, name: string): { arch: string; version: string } | null {
  if (brand === 'mikrotik') {
    // routeros-mipsbe-6.49.18.npk (v6) · routeros-7.16-arm.npk (v7)
    const a = /^routeros-(mipsbe|arm64|arm|mmips|smips|tile|ppc|x86)-(\d+\.\d+(?:\.\d+)?)\.npk$/i.exec(name);
    if (a) return { arch: a[1].toLowerCase(), version: a[2] };
    const b = /^routeros-(\d+\.\d+(?:\.\d+)?)-(mipsbe|arm64|arm|mmips|smips|tile|ppc|x86)\.npk$/i.exec(name);
    return b ? { arch: b[2].toLowerCase(), version: b[1] } : null;
  }
  // XW.v6.3.11-cs.33396.230425.1742.bin · WA.v8.7.11.46972.220614.0419.bin
  const u = /^(XM|XW|TI|XC|WA|2XC|2WA|GMC)[.-]v?(\d+\.\d+(?:\.\d+)?)[^/\\]*\.bin$/i.exec(name);
  return u ? { arch: u[1].toUpperCase(), version: u[2] } : null;
}

/** Revisa que la configuración sea de esa marca; devuelve el problema o null. */
export function configProblem(brand: string, text: string): string | null {
  if (text.includes('\u0000')) return 'El archivo no es de texto. Sube la configuración, no una copia .backup';
  if (brand === 'mikrotik') return /^\s*\/[a-z]/m.test(text) ? null : 'No parece una configuración de MikroTik (.rsc)';
  return /^radio\.1\./m.test(text) && /^users\.1\./m.test(text) ? null : 'No parece una configuración de Ubiquiti (.cfg)';
}

const FILE_COLS = 'id, kind, brand, name, arch, version, size, sha256, approved, created_at';

// ─── Panel ─────────────────────────────────────────────────────────────
antennaSetupRouter.get('/', async (req: AuthRequest, res: Response) => {
  const t = tenantOf(req, res); if (!t) return;
  try {
    const [files, techs, setups] = await Promise.all([
      pool.query(`SELECT ${FILE_COLS} FROM antenna_files WHERE tenant_id = $1 ORDER BY kind, brand, created_at DESC`, [t]),
      pool.query(`SELECT id, name, active, pc_mk_config, pc_ubnt_config, pc_last_at FROM tech_installers WHERE tenant_id = $1 ORDER BY name`, [t]),
      pool.query(`SELECT id, tech_name, brand, model, mac, mac_kind, serial, version, factory_version, status, detail, created_at
                    FROM antenna_setups WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT 100`, [t]),
    ]);
    res.json({ data: { files: files.rows, techs: techs.rows, setups: setups.rows, app: { version: PC_VERSION, url: PC_URL } } });
  } catch (e) { fail(res, e); }
});

antennaSetupRouter.post('/files', express.raw({ type: 'application/octet-stream', limit: MAX_FIRMWARE }), async (req: AuthRequest, res: Response) => {
  const t = tenantOf(req, res); if (!t) return;
  try {
    const kind = req.query.kind === 'firmware' ? 'firmware' : req.query.kind === 'config' ? 'config' : null;
    const brand = String(req.query.brand || '');
    const name = String(req.query.name || '').trim();
    if (!kind || !BRANDS.has(brand)) return res.status(400).json({ error: 'Elige la marca y el tipo de archivo' });
    if (!name || name.length > 120 || /[\\/:*?"<>|\u0000-\u001f]/.test(name)) return res.status(400).json({ error: 'El nombre del archivo no es válido' });
    const buf: Buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (!buf.length) return res.status(400).json({ error: 'El archivo llegó vacío' });
    const { rows: n } = await pool.query(`SELECT count(*)::int AS n FROM antenna_files WHERE tenant_id = $1`, [t]);
    if (n[0].n >= MAX_FILES) return res.status(400).json({ error: `Máximo ${MAX_FILES} archivos. Borra los que ya no uses.` });

    let info: { arch: string; version: string } | null = null;
    let content: Buffer | null = null, sealed: string | null = null;
    if (kind === 'firmware') {
      info = firmwareInfo(brand, name);
      if (!info) return res.status(400).json({ error: brand === 'mikrotik'
        ? 'Usa el archivo original de MikroTik sin cambiarle el nombre, por ejemplo routeros-mipsbe-6.49.18.npk'
        : 'Usa el archivo original de Ubiquiti sin cambiarle el nombre, por ejemplo XW.v6.3.11.bin' });
      if (brand === 'mikrotik' && buf.readUInt32BE(0) !== 0x1ef1d0ba) return res.status(400).json({ error: 'El archivo no es un paquete de MikroTik o está dañado' });
      if (buf.length < 1024 * 1024) return res.status(400).json({ error: 'El firmware está incompleto. Descárgalo de nuevo.' });
      content = buf;
    } else {
      if (buf.length > MAX_CONFIG) return res.status(400).json({ error: 'La configuración pesa demasiado' });
      const text = buf.toString('utf8');
      const bad = configProblem(brand, text);
      if (bad) return res.status(400).json({ error: bad });
      sealed = sealSecret(buf.toString('base64')); // lleva claves: se guarda cifrada y el panel no la devuelve
    }
    const { rows } = await pool.query(
      `INSERT INTO antenna_files (tenant_id, kind, brand, name, arch, version, size, sha256, content, sealed, approved)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,
         $2 = 'firmware' AND NOT EXISTS (SELECT 1 FROM antenna_files WHERE tenant_id = $1 AND kind = 'firmware' AND brand = $3 AND arch = $5 AND approved))
       RETURNING ${FILE_COLS}`,
      [t, kind, brand, name, info?.arch ?? null, info?.version ?? null, buf.length, crypto.createHash('sha256').update(buf).digest('hex'), content, sealed]);
    res.json({ data: rows[0] });
  } catch (e) { fail(res, e); }
});

/** Un solo firmware aprobado por marca y tipo de equipo. */
antennaSetupRouter.put('/files/:id/approve', async (req: AuthRequest, res: Response) => {
  const t = tenantOf(req, res); if (!t) return;
  try {
    if (!UUID.test(req.params.id)) return res.status(400).json({ error: 'Archivo inválido' });
    const { rowCount } = await pool.query(
      `UPDATE antenna_files f SET approved = (f.id = x.id) FROM antenna_files x
        WHERE x.id = $1 AND x.tenant_id = $2 AND x.kind = 'firmware'
          AND f.tenant_id = x.tenant_id AND f.kind = 'firmware' AND f.brand = x.brand AND f.arch = x.arch`, [req.params.id, t]);
    if (!rowCount) return res.status(404).json({ error: 'Ese firmware ya no existe' });
    res.json({ data: { ok: true } });
  } catch (e) { fail(res, e); }
});

antennaSetupRouter.delete('/files/:id', async (req: AuthRequest, res: Response) => {
  const t = tenantOf(req, res); if (!t) return;
  try {
    if (!UUID.test(req.params.id)) return res.status(400).json({ error: 'Archivo inválido' });
    const { rows: used } = await pool.query(
      `SELECT name FROM tech_installers WHERE tenant_id = $2 AND $1::uuid IN (pc_mk_config, pc_ubnt_config) ORDER BY name`, [req.params.id, t]);
    if (used.length) return res.status(400).json({ error: `La usa ${used.map((x) => x.name).join(', ')}. Asígnale otra antes de borrarla.` });
    const { rowCount } = await pool.query(`DELETE FROM antenna_files WHERE id = $1 AND tenant_id = $2`, [req.params.id, t]);
    if (!rowCount) return res.status(404).json({ error: 'Ese archivo ya no existe' });
    res.json({ data: { ok: true } });
  } catch (e) { fail(res, e); }
});

antennaSetupRouter.put('/techs/:id', async (req: AuthRequest, res: Response) => {
  const t = tenantOf(req, res); if (!t) return;
  try {
    if (!UUID.test(req.params.id)) return res.status(400).json({ error: 'Técnico inválido' });
    const ids: (string | null)[] = [];
    for (const [key, brand] of [['mikrotik', 'mikrotik'], ['ubiquiti', 'ubiquiti']]) {
      const id = req.body?.[key] ? String(req.body[key]) : null;
      if (id) {
        const { rows } = UUID.test(id)
          ? await pool.query(`SELECT 1 FROM antenna_files WHERE id = $1 AND tenant_id = $2 AND kind = 'config' AND brand = $3`, [id, t, brand]) : { rows: [] };
        if (!rows[0]) return res.status(400).json({ error: 'Esa configuración ya no existe o es de otra marca' });
      }
      ids.push(id);
    }
    const { rowCount } = await pool.query(`UPDATE tech_installers SET pc_mk_config = $3, pc_ubnt_config = $4 WHERE id = $1 AND tenant_id = $2`, [req.params.id, t, ...ids]);
    if (!rowCount) return res.status(404).json({ error: 'Técnico no encontrado' });
    res.json({ data: { ok: true } });
  } catch (e) { fail(res, e); }
});

// ─── Programa de Windows ───────────────────────────────────────────────
interface PcReq extends Request { tech?: any }
const SECRET = () => process.env.JWT_SECRET || 'changeme';

async function pcAuth(req: PcReq, res: Response, next: NextFunction) {
  try {
    const h = String(req.headers.authorization || '');
    const d: any = jwt.verify(h.startsWith('Bearer ') ? h.slice(7) : '', SECRET());
    if (d?.typ !== 'tech_pc' || !d.tid) throw new Error('token'); // la sesión de la app no sirve aquí, ni al revés
    const { rows } = await pool.query(`SELECT id, tenant_id, name, pc_mk_config, pc_ubnt_config, orgs, crm_org_id, crm_org_name, plan_map, logo_mime, logo_updated FROM tech_installers WHERE id = $1 AND active`, [d.tid]);
    if (!rows[0]) return res.status(401).json({ error: 'Tu usuario ya no está activo. Habla con el administrador.' });
    req.tech = rows[0];
    next();
  } catch { res.status(401).json({ error: 'Vuelve a iniciar sesión' }); }
}

pcPublicRouter.post('/login', async (req: Request, res: Response) => {
  try {
    const t = await checkTechLogin(req, res);
    if (!t) return;
    if (!t.pc_mk_config && !t.pc_ubnt_config) return res.status(403).json({ error: 'Todavía no tienes configuraciones asignadas. Pídelas a tu administrador.' });
    res.json({ data: { token: jwt.sign({ tid: t.id, typ: 'tech_pc' }, SECRET(), { expiresIn: '30d' }), name: t.name } });
  } catch (e) { fail(res, e); }
});

/** Lo que este técnico puede usar: sus configuraciones y los firmware aprobados. */
pcPublicRouter.get('/manifest', pcAuth, async (req: PcReq, res: Response) => {
  try {
    const t = req.tech;
    const { rows } = await pool.query(
      `SELECT id, kind, brand, name, arch, version, size, sha256 FROM antenna_files
        WHERE tenant_id = $1 AND ((kind = 'firmware' AND approved) OR (kind = 'config' AND id IN ($2, $3))) ORDER BY kind, brand, arch`,
      [t.tenant_id, t.pc_mk_config, t.pc_ubnt_config]);
    const { rows: isp } = await pool.query(`SELECT name FROM tenants WHERE id = $1`, [t.tenant_id]);
    await pool.query(`UPDATE tech_installers SET pc_last_at = now() WHERE id = $1`, [t.id]);
    // Cambio de dominio: el programa pasa solo al nuevo cuando se define esta variable
    const next = /^https:\/\/[a-z0-9.-]+$/i.test(process.env.PC_NEXT_SERVER || '') ? process.env.PC_NEXT_SERVER : null;
    // Con varias organizaciones no se sabe cuál mostrar: queda el nombre del ISP
    const orgs = techOrgs(t).map((o) => o.org_name).filter(Boolean);
    const logo = t.logo_mime ? String(new Date(t.logo_updated || 0).getTime()) : null;
    res.json({ data: { name: t.name, isp: (orgs.length === 1 && orgs[0]) || isp[0]?.name || '', logo, files: rows, app: { version: PC_VERSION, url: PC_URL }, next_server: next } });
  } catch (e) { fail(res, e); }
});

/** Logo del técnico, para la pantalla del programa. */
pcPublicRouter.get('/logo', pcAuth, async (req: PcReq, res: Response) => {
  try {
    const { rows } = await pool.query(`SELECT logo, logo_mime FROM tech_installers WHERE id = $1 AND logo IS NOT NULL`, [req.tech.id]);
    if (!rows[0]) return res.status(404).json({ error: 'Sin logo' });
    res.setHeader('Content-Type', rows[0].logo_mime);
    res.end(rows[0].logo);
  } catch (e) { fail(res, e); }
});

pcPublicRouter.get('/files/:id', pcAuth, async (req: PcReq, res: Response) => {
  try {
    if (!UUID.test(req.params.id)) return res.status(404).json({ error: 'Archivo no encontrado' });
    const t = req.tech;
    const { rows } = await pool.query(
      `SELECT content, sealed, sha256 FROM antenna_files
        WHERE id = $1 AND tenant_id = $2 AND ((kind = 'firmware' AND approved) OR (kind = 'config' AND id IN ($3, $4)))`,
      [req.params.id, t.tenant_id, t.pc_mk_config, t.pc_ubnt_config]);
    if (!rows[0]) return res.status(404).json({ error: 'Archivo no encontrado' });
    const buf: Buffer | null = rows[0].content || (rows[0].sealed ? Buffer.from(unsealSecret(rows[0].sealed) || '', 'base64') : null);
    if (!buf?.length) return res.status(500).json({ error: 'El administrador debe subir de nuevo ese archivo' });
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Cache-Control', 'no-store');
    res.end(buf);
  } catch (e) { fail(res, e); }
});

const STATUS = new Set(['seen', 'blocked', 'done', 'error']);

/** Antena revisada o configurada. La misma antena no se repite en 10 minutos con el mismo resultado. */
pcPublicRouter.post('/antennas', pcAuth, async (req: PcReq, res: Response) => {
  try {
    const t = req.tech, b = req.body || {};
    const mac = String(b.mac || '').toUpperCase().replace(/[^0-9A-F]/g, '');
    if (mac.length !== 12 || !BRANDS.has(b.brand) || !STATUS.has(b.status)) return res.status(400).json({ error: 'Datos de la antena incompletos' });
    const pretty = mac.match(/../g)!.join(':');
    const { rows: dup } = await pool.query(
      `UPDATE antenna_setups SET created_at = now() WHERE id = (SELECT id FROM antenna_setups WHERE tenant_id = $1 AND tech_id = $2 AND mac = $3 AND status = $4
          AND created_at > now() - interval '10 minutes' ORDER BY created_at DESC LIMIT 1) RETURNING id`, [t.tenant_id, t.id, pretty, b.status]);
    if (dup[0]) return res.json({ data: { ok: true } });
    const { rows: n } = await pool.query(`SELECT count(*)::int AS n FROM antenna_setups WHERE tech_id = $1 AND created_at > now() - interval '1 day'`, [t.id]);
    if (n[0].n >= 500) return res.status(429).json({ error: 'Demasiados registros hoy' });
    await pool.query(
      `INSERT INTO antenna_setups (tenant_id, tech_id, tech_name, brand, model, mac, serial, version, factory_version, status, detail, mac_kind)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [t.tenant_id, t.id, t.name, b.brand, s(b.model, 80), pretty, s(b.serial, 60), s(b.version, 40), s(b.factory_version, 40), b.status, s(b.detail, 300),
        b.mac_kind === 'wifi' ? 'wifi' : b.mac_kind === 'cable' ? 'cable' : null]);
    res.json({ data: { ok: true } });
  } catch (e) { fail(res, e); }
});
