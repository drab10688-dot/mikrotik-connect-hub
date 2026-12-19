import crypto from 'crypto';
import { pool } from './db';

/**
 * Conexión directa de Omnisync con UISP (CRM + NMS) por ISP.
 *
 * Claves propias de Omnisync, creadas por el ISP en su UISP:
 *  - Clave de aplicación del CRM (tipo escritura) → cabecera X-Auth-App-Key
 *  - Token de API del NMS → cabecera x-auth-token
 * Se guardan cifradas (AES-256-GCM con una clave derivada de JWT_SECRET) y
 * nunca se devuelven al panel.
 */

function key(): Buffer {
  const s = process.env.JWT_SECRET;
  if (!s) throw new Error('Falta JWT_SECRET en el servidor');
  return crypto.createHash('sha256').update('omnisync-uisp:' + s).digest();
}

export function sealSecret(plain: string): string {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const enc = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return 'v1:' + Buffer.concat([iv, c.getAuthTag(), enc]).toString('base64');
}

export function unsealSecret(v: string | null | undefined): string | null {
  if (!v || !v.startsWith('v1:')) return null;
  try {
    const b = Buffer.from(v.slice(3), 'base64');
    const d = crypto.createDecipheriv('aes-256-gcm', key(), b.subarray(0, 12));
    d.setAuthTag(b.subarray(12, 28));
    return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
  } catch { return null; }
}

export interface UispConn { tenantId: string; baseUrl: string; crmKey: string | null; nmsToken: string | null }

/** "suros.xyz/" → "https://suros.xyz" (sin /crm ni /nms al final). */
export function normalizeBaseUrl(raw: string): string | null {
  let s = String(raw || '').trim();
  if (!s) return null;
  if (!/^https?:\/\//i.test(s)) s = 'https://' + s;
  try {
    const u = new URL(s);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    const path = u.pathname.replace(/\/+$/, '').replace(/\/(crm|nms)(\/.*)?$/i, '');
    return `${u.protocol}//${u.host}${path}`;
  } catch { return null; }
}

export async function getUispConn(tenantId: string): Promise<UispConn | null> {
  const { rows } = await pool.query(`SELECT * FROM uisp_connections WHERE tenant_id = $1`, [tenantId]);
  const r = rows[0];
  if (!r) return null;
  return { tenantId, baseUrl: r.base_url, crmKey: unsealSecret(r.crm_key_enc), nmsToken: unsealSecret(r.nms_token_enc) };
}

export class UispError extends Error {
  constructor(message: string, public status = 0, public body: any = null) { super(message); }
}

async function call(url: string, headers: Record<string, string>, method: string, body?: unknown, timeoutMs = 25_000): Promise<any> {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method,
      headers: { Accept: 'application/json', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: ctl.signal,
    });
    const text = await res.text();
    let json: any = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = null; }
    if (!res.ok) {
      const detail = json?.message || json?.error || (json?.errors ? JSON.stringify(json.errors) : '') || text.slice(0, 200);
      const hint = res.status === 401 || res.status === 403 ? ' (clave o token inválido, o sin permiso de escritura)' : '';
      throw new UispError(`UISP respondió ${res.status}${hint}${detail ? ': ' + String(detail).slice(0, 300) : ''}`, res.status, json);
    }
    return json;
  } catch (e: any) {
    if (e instanceof UispError) throw e;
    if (e?.name === 'AbortError') throw new UispError('UISP no respondió a tiempo');
    throw new UispError(`No se pudo conectar con UISP: ${e?.cause?.code || e?.message || e}`);
  } finally {
    clearTimeout(t);
  }
}

export function crm(c: UispConn, method: string, path: string, body?: unknown) {
  if (!c.crmKey) throw new UispError('Falta la clave API del CRM en Conexión UISP');
  return call(`${c.baseUrl}/crm/api/v1.0${path}`, { 'X-Auth-App-Key': c.crmKey }, method, body);
}

export function nms(c: UispConn, method: string, path: string, body?: unknown) {
  if (!c.nmsToken) throw new UispError('Falta el token del NMS en Conexión UISP');
  return call(`${c.baseUrl}/nms/api/v2.1${path}`, { 'x-auth-token': c.nmsToken }, method, body);
}

export async function testUisp(c: UispConn): Promise<{ crm: string; nms: string }> {
  const out = { crm: '', nms: '' };
  try {
    const orgs = await crm(c, 'GET', '/organizations');
    out.crm = `OK · ${Array.isArray(orgs) ? orgs.length : 0} organizaciones`;
  } catch (e: any) { out.crm = e.message; }
  try {
    const sites = await nms(c, 'GET', '/sites?type=site');
    out.nms = `OK · ${Array.isArray(sites) ? sites.length : 0} sitios`;
  } catch (e: any) { out.nms = e.message; }
  return out;
}

export async function listOrganizations(c: UispConn): Promise<{ id: number; name: string }[]> {
  const rows = await crm(c, 'GET', '/organizations');
  return (Array.isArray(rows) ? rows : []).map((o: any) => ({ id: Number(o.id), name: String(o.name || `#${o.id}`) }));
}

export interface CrmPlan { id: number; name: string; organizationId: number | null; download: number | null; upload: number | null; price: number | null }

export async function listInternetPlans(c: UispConn): Promise<CrmPlan[]> {
  const rows = await crm(c, 'GET', '/service-plans?servicePlanType=Internet');
  return (Array.isArray(rows) ? rows : [])
    .filter((p: any) => !p.archived)
    .map((p: any) => ({
      id: Number(p.id),
      name: String(p.name || `#${p.id}`),
      organizationId: p.organizationId != null ? Number(p.organizationId) : null,
      download: p.downloadSpeed != null ? Number(p.downloadSpeed) : null,
      upload: p.uploadSpeed != null ? Number(p.uploadSpeed) : null,
      price: Array.isArray(p.periods) && p.periods[0]?.price != null ? Number(p.periods[0].price) : null,
    }));
}
