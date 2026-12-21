import crypto from 'crypto';
import { pool } from './db';

/**
 * Sectores tal como los recibe la app de un técnico (con las claves que va a
 * escribir en la antena) y qué versión de cada uno tiene ya en su celular.
 */
export interface TechSector {
  name: string; ssid: string; kind: string; tower: string | null; latitude: number | null; longitude: number | null;
  wifi_key_ubnt: string; wifi_key_mk: string; nv2_key_mk: string;
}

/** Sectores activos del ISP agrupados por técnico. */
export async function sectorsByTech(tenantId: string | null, techIds: string[]): Promise<Map<string, TechSector[]>> {
  const out = new Map<string, TechSector[]>(techIds.map((id) => [id, []]));
  const [{ rows: st }, { rows }] = await Promise.all([
    pool.query(`SELECT ubnt_wifi_key, mk_wifi_key, mk_nv2_key FROM install_settings WHERE tenant_id IS NOT DISTINCT FROM $1 LIMIT 1`, [tenantId]),
    pool.query(
      `SELECT name, ssid, kind, tower, latitude, longitude, wifi_key, nv2_key, tech_ids FROM install_sectors
        WHERE tenant_id IS NOT DISTINCT FROM $1 AND enabled AND tech_ids && $2::uuid[]
        ORDER BY tower NULLS LAST, name`, [tenantId, techIds]),
  ]);
  const s = st[0];
  for (const x of rows) {
    const sector: TechSector = {
      name: x.name, ssid: x.ssid, kind: x.kind, tower: x.tower, latitude: x.latitude, longitude: x.longitude,
      wifi_key_ubnt: x.wifi_key || s?.ubnt_wifi_key || '', wifi_key_mk: x.wifi_key || s?.mk_wifi_key || '',
      nv2_key_mk: x.kind === 'mikrotik' ? x.nv2_key || s?.mk_nv2_key || '' : '',
    };
    for (const id of x.tech_ids) out.get(id)?.push(sector);
  }
  return out;
}

const sig = (x: TechSector) => crypto.createHmac('sha256', process.env.JWT_SECRET || 'changeme').update(JSON.stringify(x)).digest('hex').slice(0, 16);

/** Huella de cada sector (por SSID): sirve para saber si el celular tiene la última versión sin guardar claves. */
export const sectorSigs = (list: TechSector[]): Record<string, string> => Object.fromEntries(list.map((x) => [x.ssid, sig(x)]));

/** Sectores nuevos o cambiados que el celular todavía no ha bajado. */
export function pendingSectors(list: TechSector[], synced: Record<string, string> | null): string[] {
  return list.filter((x) => synced?.[x.ssid] !== sig(x)).map((x) => x.name);
}

export async function markSynced(techId: string, list: TechSector[]) {
  await pool.query(`UPDATE tech_installers SET synced_at = now(), synced_sectors = $2 WHERE id = $1`, [techId, JSON.stringify(sectorSigs(list))]);
}
