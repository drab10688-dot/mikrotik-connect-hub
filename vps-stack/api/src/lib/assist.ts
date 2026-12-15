import crypto from 'crypto';
import { pool } from './db';

/**
 * Asistencia remota del router del cliente (app "Cambio contraseña WiFi").
 *
 * 1. El técnico crea una asistencia en Omnisync → código de 6 dígitos (10 min).
 * 2. El cliente escribe el código en la app, ve el nombre del ISP y acepta.
 * 3. La app (en el WiFi de la casa) consulta Omnisync en espera larga (poll):
 *    recibe peticiones HTTP, las hace a la IP de su router y devuelve la
 *    respuesta. Nada se abre en el router ni en la antena.
 * 4. El técnico abre https://<panel>:8083 con un pase de un solo uso; ese
 *    origen solo muestra la página del router de ESA asistencia.
 * Máximo 30 min conectada; el cliente o el técnico la terminan cuando quieran.
 * Las sesiones viven en memoria (son cortas); la tabla assist_sessions es el
 * registro de quién, cuándo y con qué ISP.
 */

export const CODE_TTL_MS = 10 * 60_000;
export const SESSION_MAX_MS = 30 * 60_000;
const POLL_WAIT_MS = 25_000;
const REQUEST_TIMEOUT_MS = 45_000;
const APP_OFFLINE_MS = 60_000;
const TICKET_TTL_MS = 60_000;
export const MAX_BODY = 8 * 1024 * 1024;

export type AssistStatus = 'waiting' | 'connected' | 'ended';

export interface ProxyRequest {
  id: string;
  method: string;
  path: string;
  headers: Record<string, string>;
  body_b64: string;
}

export interface ProxyReply {
  id: string;
  status: number;
  headers: Record<string, string | string[]>;
  body_b64: string;
  error?: string;
}

interface Inflight { resolve: (r: ProxyReply) => void; timer: NodeJS.Timeout }

export interface AssistSession {
  id: string;
  tenantId: string | null;
  createdBy: string;
  code: string;
  status: AssistStatus;
  createdAt: number;
  connectedAt: number | null;
  appToken: string | null;
  gateway: string | null;
  device: string | null;
  lastAppSeen: number;
  queue: ProxyRequest[];
  waiter: (() => void) | null;
  inflight: Map<string, Inflight>;
  gwTokens: Set<string>;
  endReason: string | null;
}

const sessions = new Map<string, AssistSession>();
const byCode = new Map<string, string>();
const byAppToken = new Map<string, string>();
const byGwToken = new Map<string, string>();
const tickets = new Map<string, { sessionId: string; userId: string; exp: number }>();

const rand = (bytes = 24) => crypto.randomBytes(bytes).toString('base64url');

function newCode(): string {
  for (let i = 0; i < 50; i++) {
    const c = String(crypto.randomInt(100000, 1000000));
    if (!byCode.has(c)) return c;
  }
  throw new Error('No se pudo generar el código');
}

async function audit(s: AssistSession, fields: Record<string, unknown>): Promise<void> {
  const keys = Object.keys(fields);
  if (!keys.length) return;
  const set = keys.map((k, i) => `${k} = $${i + 2}`).join(', ');
  await pool.query(`UPDATE assist_sessions SET ${set} WHERE id = $1`, [s.id, ...keys.map((k) => fields[k])])
    .catch((e) => console.warn('[ASISTENCIA] registro:', e.message));
}

export async function createSession(tenantId: string | null, userId: string): Promise<AssistSession> {
  const s: AssistSession = {
    id: crypto.randomUUID(), tenantId, createdBy: userId, code: newCode(), status: 'waiting',
    createdAt: Date.now(), connectedAt: null, appToken: null, gateway: null, device: null,
    lastAppSeen: 0, queue: [], waiter: null, inflight: new Map(), gwTokens: new Set(), endReason: null,
  };
  sessions.set(s.id, s);
  byCode.set(s.code, s.id);
  await pool.query(
    `INSERT INTO assist_sessions (id, tenant_id, created_by, code, status) VALUES ($1,$2,$3,$4,'waiting')`,
    [s.id, tenantId, userId, s.code]
  );
  return s;
}

export function getSession(id: string): AssistSession | null {
  return sessions.get(id) || null;
}

/** Asistencia aún esperando al cliente con este código (o null). */
export function findWaitingByCode(code: string): AssistSession | null {
  const id = byCode.get(String(code || '').replace(/\D/g, ''));
  const s = id ? sessions.get(id) : null;
  if (!s || s.status !== 'waiting') return null;
  if (Date.now() - s.createdAt > CODE_TTL_MS) {
    endSession(s, 'el código venció sin que el cliente lo usara');
    return null;
  }
  return s;
}

export async function acceptSession(s: AssistSession, gateway: string, device: string, clientIp: string): Promise<string> {
  s.status = 'connected';
  s.connectedAt = Date.now();
  s.gateway = gateway;
  s.device = device.slice(0, 120);
  s.lastAppSeen = Date.now();
  s.appToken = rand(32);
  byAppToken.set(s.appToken, s.id);
  byCode.delete(s.code);
  await audit(s, { status: 'connected', connected_at: new Date(), gateway, device: s.device, client_ip: clientIp });
  return s.appToken;
}

export function sessionByAppToken(token: string): AssistSession | null {
  const id = byAppToken.get(String(token || ''));
  return id ? sessions.get(id) || null : null;
}

export function endSession(s: AssistSession, reason: string): void {
  if (s.status === 'ended') return;
  s.status = 'ended';
  s.endReason = reason;
  byCode.delete(s.code);
  for (const [, f] of s.inflight) {
    clearTimeout(f.timer);
    f.resolve({ id: '', status: 502, headers: {}, body_b64: '', error: 'La asistencia terminó' });
  }
  s.inflight.clear();
  s.queue = [];
  s.waiter?.();
  for (const t of s.gwTokens) byGwToken.delete(t);
  s.gwTokens.clear();
  audit(s, { status: 'ended', ended_at: new Date(), end_reason: reason.slice(0, 200) });
  // Se conserva un rato en memoria para que la app y el panel vean "terminada"
  setTimeout(() => {
    sessions.delete(s.id);
    if (s.appToken) byAppToken.delete(s.appToken);
  }, 10 * 60_000).unref();
}

/** Espera larga de la app: devuelve las peticiones pendientes (o vacío al vencer). */
export async function pollRequests(s: AssistSession): Promise<ProxyRequest[]> {
  s.lastAppSeen = Date.now();
  if (s.status !== 'connected') return [];
  if (!s.queue.length) {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => { s.waiter = null; resolve(); }, POLL_WAIT_MS);
      s.waiter = () => { clearTimeout(timer); s.waiter = null; resolve(); };
    });
  }
  s.lastAppSeen = Date.now();
  return s.queue.splice(0, 20);
}

export function deliverReply(s: AssistSession, r: ProxyReply): void {
  s.lastAppSeen = Date.now();
  const f = s.inflight.get(r.id);
  if (!f) return;
  clearTimeout(f.timer);
  s.inflight.delete(r.id);
  f.resolve(r);
}

/** Petición del técnico hacia el router del cliente, a través de la app. */
export function forwardToApp(s: AssistSession, req: Omit<ProxyRequest, 'id'>): Promise<ProxyReply> {
  if (s.status !== 'connected') return Promise.resolve({ id: '', status: 410, headers: {}, body_b64: '', error: 'La asistencia terminó' });
  if (Date.now() - s.lastAppSeen > APP_OFFLINE_MS) {
    return Promise.resolve({ id: '', status: 504, headers: {}, body_b64: '', error: 'La app del cliente no responde (¿la cerró o perdió el WiFi?)' });
  }
  const id = rand(9);
  return new Promise<ProxyReply>((resolve) => {
    const timer = setTimeout(() => {
      s.inflight.delete(id);
      resolve({ id, status: 504, headers: {}, body_b64: '', error: 'El router del cliente no respondió a tiempo' });
    }, REQUEST_TIMEOUT_MS);
    s.inflight.set(id, { resolve, timer });
    s.queue.push({ id, ...req });
    s.waiter?.();
  });
}

// ─── Pase de un solo uso para abrir el puerto 8083 ─────────────────────
export function issueTicket(s: AssistSession, userId: string): string {
  const t = rand(24);
  tickets.set(t, { sessionId: s.id, userId, exp: Date.now() + TICKET_TTL_MS });
  return t;
}

export function redeemTicket(t: string): { session: AssistSession; gwToken: string } | null {
  const tk = tickets.get(String(t || ''));
  tickets.delete(String(t || ''));
  if (!tk || tk.exp < Date.now()) return null;
  const s = sessions.get(tk.sessionId);
  if (!s || s.status !== 'connected') return null;
  const gwToken = rand(32);
  s.gwTokens.add(gwToken);
  byGwToken.set(gwToken, s.id);
  pool.query(`UPDATE assist_sessions SET opened_count = opened_count + 1, opened_by = $2 WHERE id = $1`, [s.id, tk.userId])
    .catch(() => undefined);
  return { session: s, gwToken };
}

export function sessionByGwToken(t: string): AssistSession | null {
  const id = byGwToken.get(String(t || ''));
  const s = id ? sessions.get(id) : null;
  return s && s.status === 'connected' ? s : null;
}

/** Estado para el panel. */
export function liveState(id: string) {
  const s = sessions.get(id);
  if (!s) return null;
  const now = Date.now();
  return {
    status: s.status,
    code: s.status === 'waiting' ? s.code : null,
    code_expires_at: s.status === 'waiting' ? new Date(s.createdAt + CODE_TTL_MS).toISOString() : null,
    ends_at: s.connectedAt ? new Date(s.connectedAt + SESSION_MAX_MS).toISOString() : null,
    app_online: s.status === 'connected' && now - s.lastAppSeen < APP_OFFLINE_MS,
    gateway: s.gateway,
    device: s.device,
    end_reason: s.endReason,
  };
}

/** Cada 30 s: vence códigos y sesiones largas, y libera pases viejos. */
export function sweepAssist(): void {
  const now = Date.now();
  for (const s of sessions.values()) {
    if (s.status === 'waiting' && now - s.createdAt > CODE_TTL_MS) endSession(s, 'el código venció sin que el cliente lo usara');
    else if (s.status === 'connected' && s.connectedAt && now - s.connectedAt > SESSION_MAX_MS) endSession(s, 'se cumplieron los 30 minutos');
    else if (s.status === 'connected' && now - s.lastAppSeen > 5 * 60_000) endSession(s, 'la app del cliente se desconectó');
  }
  for (const [t, tk] of tickets) if (tk.exp < now) tickets.delete(t);
}

// ─── Reescritura de la página del router ───────────────────────────────
const HOP = new Set(['connection', 'keep-alive', 'transfer-encoding', 'content-length', 'content-encoding', 'upgrade',
  'proxy-connection', 'te', 'trailer', 'strict-transport-security', 'alt-svc']);

/** Cabeceras que la app enviará al router (sin cosas de Omnisync ni del navegador hacia el VPS). */
export function requestHeadersForRouter(h: Record<string, any>, gateway: string, ourOrigin: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k0, v] of Object.entries(h)) {
    const k = k0.toLowerCase();
    if (v == null || HOP.has(k) || k === 'host' || k.startsWith('x-forwarded') || k === 'x-real-ip' || k === 'accept-encoding') continue;
    let val = Array.isArray(v) ? v.join(', ') : String(v);
    if (k === 'cookie') {
      val = val.split(/;\s*/).filter((c) => c && !c.startsWith(`${GW_COOKIE}=`)).join('; ');
      if (!val) continue;
    }
    if (k === 'origin' || k === 'referer') val = val.split(ourOrigin).join(`http://${gateway}`);
    out[k] = val;
  }
  out['accept-encoding'] = 'identity';
  return out;
}

export const GW_COOKIE = 'omni_assist';

const TEXTUAL = /^(text\/|application\/(javascript|x-javascript|json|xml|xhtml\+xml))/i;

/** Quita la IP del router de enlaces absolutos para que todo siga por el 8083. */
export function rewriteBody(body: Buffer, contentType: string, gateway: string): Buffer {
  if (!TEXTUAL.test(contentType || '')) return body;
  const esc = gateway.replace(/\./g, '\\.');
  const re = new RegExp(`https?://${esc}(:80)?(?=[/"'\\s?#]|$)`, 'g');
  const text = body.toString('latin1');
  if (!re.test(text)) return body;
  return Buffer.from(text.replace(re, ''), 'latin1');
}

export function rewriteResponseHeaders(h: Record<string, string | string[]>, gateway: string): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  const esc = gateway.replace(/\./g, '\\.');
  const abs = new RegExp(`^https?://${esc}(:80)?`, 'i');
  for (const [k0, v] of Object.entries(h || {})) {
    const k = k0.toLowerCase();
    if (!k || HOP.has(k)) continue;
    if (k === 'location') {
      out[k] = String(Array.isArray(v) ? v[0] : v).replace(abs, '') || '/';
    } else if (k === 'set-cookie') {
      const list = Array.isArray(v) ? v : [v];
      out[k] = list.map((c) => String(c).replace(/;\s*domain=[^;]*/gi, ''));
    } else {
      out[k] = v;
    }
  }
  return out;
}
