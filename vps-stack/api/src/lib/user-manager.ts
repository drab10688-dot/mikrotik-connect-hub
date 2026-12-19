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
  for (const c of customers) by.set(v(c.login), { login: v(c.login), users: 0, profiles: [], nets: [] });
  const nets = new Map<string, Map<string, number>>();
  for (const u of users) {
    const c = by.get(v(u.customer));
    if (!c) continue;
    c.users++;
    const ip = v(u['ip-address']);
    if (!/^\d+\.\d+\.\d+\.\d+$/.test(ip) || ip === '0.0.0.0') continue;
    const n = ip.split('.').slice(0, 3).join('.');
    if (!nets.has(c.login)) nets.set(c.login, new Map());
    const m = nets.get(c.login)!;
    m.set(n, (m.get(n) || 0) + 1);
  }
  for (const p of profiles) by.get(v(p.owner))?.profiles.push(v(p.name));
  for (const c of by.values()) {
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
