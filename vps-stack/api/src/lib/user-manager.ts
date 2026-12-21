import { pool } from './db';
import { getDeviceConfig } from './mikrotik';
import { runner } from './router-config';

/**
 * User Manager de RouterOS 6 (/tool user-manager) para el registro de clientes.
 * Cada técnico es un "customer": sus usuarios PPPoE y sus perfiles cuelgan de él.
 */

const v = (x: unknown) => String(x ?? '').trim();

export interface UmCustomer {
  login: string;
  users: number;
  profiles: string[];
  /** Perfiles que usan sus usuarios (aunque sean de otro customer), del más usado al menos. */
  used: { name: string; count: number }[];
  /** Redes /24 usadas por sus usuarios con IP fija: "192.168.90" → cantidad */
  nets: { net: string; count: number }[];
}

export interface UmCatalog { customers: UmCustomer[]; profiles: { name: string; owner: string }[] }

export async function umCatalog(deviceId: string): Promise<UmCatalog> {
  const run = runner(await getDeviceConfig(pool, deviceId));
  const [customers, profiles, users] = await Promise.all([
    run('/rest/tool/user-manager/customer', 'GET', undefined, 60_000),
    run('/rest/tool/user-manager/profile', 'GET', undefined, 60_000),
    run('/rest/tool/user-manager/user', 'GET', undefined, 90_000),
  ]);
  const by = new Map<string, UmCustomer>();
  for (const c of customers) by.set(v(c.login), { login: v(c.login), users: 0, profiles: [], used: [], nets: [] });
  const nets = new Map<string, Map<string, number>>();
  const usedBy = new Map<string, Map<string, number>>();
  for (const u of users) {
    const c = by.get(v(u.customer));
    if (!c) continue;
    c.users++;
    const prof = v(u['actual-profile']);
    if (prof) {
      if (!usedBy.has(c.login)) usedBy.set(c.login, new Map());
      const um = usedBy.get(c.login)!;
      um.set(prof, (um.get(prof) || 0) + 1);
    }
    const ip = v(u['ip-address']);
    if (!/^\d+\.\d+\.\d+\.\d+$/.test(ip) || ip === '0.0.0.0') continue;
    const n = ip.split('.').slice(0, 3).join('.');
    if (!nets.has(c.login)) nets.set(c.login, new Map());
    const m = nets.get(c.login)!;
    m.set(n, (m.get(n) || 0) + 1);
  }
  for (const p of profiles) by.get(v(p.owner))?.profiles.push(v(p.name));
  for (const c of by.values()) {
    c.used = [...(usedBy.get(c.login)?.entries() || [])].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count);
    c.nets = [...(nets.get(c.login)?.entries() || [])].map(([net, count]) => ({ net, count })).sort((a, b) => b.count - a.count);
  }
  return {
    customers: [...by.values()].sort((a, b) => b.users - a.users),
    profiles: profiles.map((p: any) => ({ name: v(p.name), owner: v(p.owner) })),
  };
}

/** Routers del ISP con User Manager v6 detectado por el respaldo diario. */
export async function umDevices(tenantId: string): Promise<{ id: string; name: string }[]> {
  const { rows } = await pool.query(
    `SELECT d.id, d.name FROM mikrotik_devices d JOIN um_backup_state s ON s.mikrotik_id = d.id
      WHERE s.has_um AND d.tenant_id = $1 AND d.status = 'active'::device_status ORDER BY d.name`,
    [tenantId]
  );
  return rows;
}

// ─── Rangos de IP de un técnico ────────────────────────────────────────
export interface IpRange { net: number; prefix: number; text: string }

const toInt = (ip: string) => ip.split('.').reduce((a, o) => (a << 8) + Number(o), 0) >>> 0;
export const intToIp = (n: number) => [24, 16, 8, 0].map((s) => (n >>> s) & 255).join('.');

/** "192.168.90.0/24, 192.168.91.0/24" → rangos validados (privados, /16 a /30). */
export function parseRanges(text: string): { ok: true; ranges: IpRange[]; text: string } | { ok: false; error: string } {
  const items = String(text || '').split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean);
  if (items.length > 16) return { ok: false, error: 'Máximo 16 rangos por técnico' };
  const ranges: IpRange[] = [];
  for (const it of items) {
    const m = it.match(/^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/);
    if (!m || m[1].split('.').some((o) => Number(o) > 255)) return { ok: false, error: `"${it}" no es una red válida (ejemplo: 192.168.90.0/24)` };
    const prefix = Number(m[2]);
    if (prefix < 16 || prefix > 30) return { ok: false, error: `"${it}": usa una máscara entre /16 y /30` };
    const ip = toInt(m[1]);
    const private_ = (ip >>> 24) === 10 || (ip >>> 20) === 0xac1 || (ip >>> 16) === 0xc0a8 || (ip >>> 22) === (100 << 2 | 1);
    if (!private_) return { ok: false, error: `"${it}" no es una red privada` };
    const mask = (0xffffffff << (32 - prefix)) >>> 0;
    const net = (ip & mask) >>> 0;
    ranges.push({ net, prefix, text: `${intToIp(net)}/${prefix}` });
  }
  return { ok: true, ranges, text: ranges.map((r) => r.text).join(', ') };
}

// ─── Crear usuarios PPPoE ──────────────────────────────────────────────
const locks = new Map<string, Promise<unknown>>();
/** Una creación a la vez por User Manager (para no repetir IP ni usuario). */
export function withUmLock<T>(deviceId: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(deviceId) || Promise.resolve();
  const next = prev.catch(() => undefined).then(fn);
  locks.set(deviceId, next.catch(() => undefined));
  return next;
}

const strip = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '');

/**
 * Usuario con el ID del cliente del CRM al final, como los que ya hay:
 * "Jhonatan Camilo" + "Guerra López" + 709 → "Jhonatan_Camilo_Guerra709".
 * Si ya existe (no debería, el ID es único) se agrega una letra: …709b.
 */
export function makeUsernameWithId(first: string, last: string, clientId: number | string, taken: Set<string>): string {
  const word = (w: string) => { const x = strip(w); return x ? x[0].toUpperCase() + x.slice(1) : ''; };
  const names = first.split(/\s+/).map(word).filter(Boolean).slice(0, 2);
  const lastName = last.split(/\s+/).map(word).filter(Boolean)[0];
  const base = [...(names.length ? names : ['Cliente']), ...(lastName ? [lastName] : [])].join('_').slice(0, 40) + String(clientId);
  if (!taken.has(base)) return base;
  for (const suf of 'bcdefghijk') if (!taken.has(base + suf)) return base + suf;
  return `${base}_${Date.now() % 1000}`;
}

/** "José Pérez" → "jose.perez" (sin repetir uno existente: jose.perez2…). */
export function makeUsername(first: string, last: string, taken: Set<string>): string {
  const f = strip(first.split(/\s+/)[0] || '') || 'cliente';
  const l = strip(last.split(/\s+/)[0] || '');
  const base = (l ? `${f}.${l}` : f).slice(0, 28);
  if (!taken.has(base)) return base;
  for (let i = 2; i < 1000; i++) if (!taken.has(`${base}${i}`)) return `${base}${i}`;
  return `${base}${Date.now() % 100000}`;
}

export function makePassword(len = 10): string {
  const abc = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const b = require('crypto').randomBytes(len);
  let out = '';
  for (let i = 0; i < len; i++) out += abc[b[i] % abc.length];
  return out;
}

/** Siguiente IP libre en los rangos (salta red, .1 y difusión). */
export function nextFreeIp(ranges: IpRange[], used: Set<string>): string | null {
  for (const r of ranges) {
    const size = 2 ** (32 - r.prefix);
    for (let i = 2; i < size - 1; i++) {
      const ip = intToIp(r.net + i);
      if (!used.has(ip)) return ip;
    }
  }
  return null;
}

export interface UmState { usernames: Set<string>; ips: Set<string>; exists: (u: string) => boolean }

export async function umState(deviceId: string): Promise<UmState> {
  const run = runner(await getDeviceConfig(pool, deviceId));
  const users = await run('/rest/tool/user-manager/user', 'GET', undefined, 90_000);
  const usernames = new Set<string>(users.map((u: any) => v(u.username).toLowerCase()));
  const ips = new Set<string>(users.map((u: any) => v(u['ip-address'])).filter((ip: string) => ip && ip !== '0.0.0.0'));
  return { usernames, ips, exists: (u) => usernames.has(u.toLowerCase()) };
}

/** Texto sin tildes, ñ ni símbolos raros (el User Manager v6 falla con ellos). */
export const umText = (s: unknown, max = 80) => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .replace(/ñ/g, 'n').replace(/Ñ/g, 'N').replace(/[^A-Za-z0-9 @._#,\-+]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

export interface UmPrivate { first?: string; last?: string; phone?: string; email?: string; location?: string }

export async function umCreateUser(deviceId: string, o: { customer: string; username: string; password: string; ip: string; profile: string; comment?: string; info?: UmPrivate }) {
  const run = runner(await getDeviceConfig(pool, deviceId));
  const body: Record<string, unknown> = { customer: o.customer, username: o.username, password: o.password, 'ip-address': o.ip };
  if (o.comment) body.comment = umText(o.comment, 120);
  await run('/rest/tool/user-manager/user/add', 'POST', body, 30_000);
  // "Información privada" aparte: si el router rechaza algún campo, el usuario igual queda creado
  if (o.info) {
    const i = o.info;
    const priv: Record<string, string> = {};
    if (umText(i.first)) priv['first-name'] = umText(i.first);
    if (umText(i.last)) priv['last-name'] = umText(i.last);
    if (umText(i.phone, 40)) priv.phone = umText(i.phone, 40);
    if (umText(i.email, 120)) priv.email = umText(i.email, 120);
    if (umText(i.location, 120)) priv.location = umText(i.location, 120);
    if (Object.keys(priv).length) {
      await run('/rest/tool/user-manager/user/set', 'POST', { numbers: o.username, ...priv }, 30_000)
        .catch((e: any) => console.warn(`[user-manager] información privada de ${o.username}: ${e?.message || e}`));
    }
  }
  await umActivateProfile(deviceId, o.customer, o.username, o.profile);
}

export async function umActivateProfile(deviceId: string, customer: string, username: string, profile: string) {
  const run = runner(await getDeviceConfig(pool, deviceId));
  await run('/rest/tool/user-manager/user/create-and-activate-profile', 'POST', { numbers: username, customer, profile }, 30_000);
}

export async function umUserProfile(deviceId: string, username: string): Promise<{ exists: boolean; profile: string | null }> {
  const run = runner(await getDeviceConfig(pool, deviceId));
  const rows = await run('/rest/tool/user-manager/user', 'GET', undefined, 90_000);
  const u = rows.find((x: any) => v(x.username).toLowerCase() === username.toLowerCase());
  return { exists: !!u, profile: u ? v(u['actual-profile']) || null : null };
}
