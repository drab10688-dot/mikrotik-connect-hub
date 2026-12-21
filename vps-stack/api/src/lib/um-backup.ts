import crypto from 'crypto';
import zlib from 'zlib';
import fs from 'fs';
import os from 'os';
import path from 'path';
import * as dropbox from './dropbox';
import { pool } from './db';
import { getDeviceConfig } from './mikrotik';
import { sftpGet } from './cpe-ssh';
import { runner, parseVersion, settingsFor, localHourAndDay, RouterConfigSettings } from './router-config';
import { notifyTelegram } from './net-monitor';
import { notifyAdmin } from './whatsapp';

/**
 * Respaldos del User Manager de RouterOS 6.
 *
 * El `/export` del router NO trae la base del User Manager (usuarios, claves,
 * IP fijas, perfiles y limitaciones). Por eso, aparte del respaldo normal:
 *  1. `/tool user-manager database save name=omnisync-um` crea un .umb en el
 *     router; se baja por SFTP (el usuario de Omnisync necesita ssh+ftp y el
 *     servicio SSH activo para la VPN) y el archivo temporal siempre se borra.
 *     El .umb se guarda comprimido: es el que sirve para restaurar
 *     (`/tool user-manager database load name=…`).
 *  2. Un inventario legible SIN claves (customers, perfiles, limitaciones y
 *     usuarios con su customer, perfil e IP) para ver qué cambió entre días.
 *
 * Solo routers v6 con el paquete user-manager activo. Diario a la misma hora
 * que los respaldos de configuración; si falla, reintenta cada hora ese día.
 */

const TMP_NAME = 'omnisync-um';
const TMP_FILE = `${TMP_NAME}.umb`;
const KEEP_MIN = 5;
const BIG_DROP = 20; // usuarios menos de un respaldo al siguiente → aviso

type Cfg = Awaited<ReturnType<typeof getDeviceConfig>>;

export class UmUnavailable extends Error {}

const v = (x: unknown) => String(x ?? '').trim();
const q = (x: unknown) => {
  const s = v(x);
  return /^[A-Za-z0-9._:@/-]+$/.test(s) ? s : JSON.stringify(s);
};

/** ¿Tiene User Manager v6 activo? */
export async function detectUserManager(cfg: Cfg): Promise<{ has: boolean; version: string }> {
  const run = runner(cfg);
  const res = (await run('/rest/system/resource'))[0] || {};
  const version = v(res.version);
  if ((parseVersion(version)[0] || 0) !== 6) return { has: false, version };
  const pkgs = await run('/rest/system/package');
  const um = pkgs.find((p: any) => p.name === 'user-manager');
  return { has: Boolean(um) && v(um.disabled) !== 'true', version };
}

// ─── Inventario sin claves ─────────────────────────────────────────────
export async function readInventory(cfg: Cfg): Promise<{ text: string; users: number; customers: number; profiles: number }> {
  const run = runner(cfg);
  const get = (p: string) => run(p, 'GET', undefined, 90_000);
  const [customers, profiles, limits, links, users] = await Promise.all([
    get('/rest/tool/user-manager/customer'),
    get('/rest/tool/user-manager/profile'),
    get('/rest/tool/user-manager/profile/limitation').catch(() => []),
    get('/rest/tool/user-manager/profile/profile-limitation').catch(() => []),
    get('/rest/tool/user-manager/user'),
  ]);
  const lines: string[] = [];
  for (const c of customers) lines.push(`customer ${q(c.login)} permisos=${q(c.permissions || '-')}`);
  for (const p of profiles) lines.push(`perfil ${q(p.name)} dueño=${q(p.owner || '-')} validez=${q(p.validity || '-')}`);
  for (const l of limits) {
    lines.push(`limitacion ${q(l.name)} dueño=${q(l.owner || '-')} rx=${q(l['rate-limit-rx'] || '0')} tx=${q(l['rate-limit-tx'] || '0')}`);
  }
  for (const k of links) lines.push(`perfil-limitacion ${q(k.profile)} → ${q(k.limitation)}`);
  for (const u of users) {
    const ip = v(u['ip-address']);
    lines.push(
      `usuario ${q(u.username)} customer=${q(u.customer || '-')} perfil=${q(u['actual-profile'] || '-')} ` +
      `ip=${ip && ip !== '0.0.0.0' ? ip : '-'}${v(u.disabled) === 'true' ? ' APAGADO' : ''}`
    );
  }
  lines.sort((a, b) => a.localeCompare(b));
  return { text: lines.join('\n'), users: users.length, customers: customers.length, profiles: profiles.length };
}

/** "usuario juan …" → "usuario juan" (para saber si es el mismo con otros datos). */
const keyOf = (l: string) => l.split(' ').slice(0, 2).join(' ');

export function diffInventory(oldText: string, newText: string) {
  const a = new Map(oldText.split('\n').filter(Boolean).map((l) => [keyOf(l), l] as [string, string]));
  const b = new Map(newText.split('\n').filter(Boolean).map((l) => [keyOf(l), l] as [string, string]));
  const added: string[] = [], removed: string[] = [], changed: { before: string; after: string }[] = [];
  for (const [k, l] of b) {
    const o = a.get(k);
    if (o === undefined) added.push(l);
    else if (o !== l) changed.push({ before: o, after: l });
  }
  for (const [k, l] of a) if (!b.has(k)) removed.push(l);
  return { added, removed, changed };
}

// ─── Base .umb ─────────────────────────────────────────────────────────
async function removeTmp(run: ReturnType<typeof runner>) {
  const files = await run('/rest/file').catch(() => []);
  for (const f of files.filter((x: any) => x.name === TMP_FILE)) {
    if (f['.id']) await run(`/rest/file/${f['.id']}`, 'DELETE').catch(() => undefined);
  }
}

export async function readUmb(cfg: Cfg): Promise<Buffer> {
  const run = runner(cfg);
  const services = await run('/rest/ip/service').catch(() => []);
  const ssh = services.find((s: any) => s.name === 'ssh');
  if (!ssh || v(ssh.disabled) === 'true') {
    throw new UmUnavailable(
      'El SSH del router está apagado y RouterOS 6 no deja bajar archivos por la API. Actívalo solo para la VPN: ' +
      '/ip service set ssh disabled=no address=192.168.42.0/24 (y agrega ahí tus propias IP si entras por SSH).'
    );
  }
  await removeTmp(run);
  try {
    await run('/rest/tool/user-manager/database/save', 'POST', { name: TMP_NAME }, 180_000);
    let file: any = null;
    let last = -1;
    for (let i = 0; i < 90; i++) {
      file = (await run('/rest/file')).find((f: any) => f.name === TMP_FILE) || null;
      const size = file ? Number(file.size) : -1;
      if (size > 0 && size === last) break;
      last = size;
      await new Promise((r) => setTimeout(r, 1000));
    }
    if (!file) throw new Error('El router no creó el archivo de la base del User Manager');
    const buf = await sftpGet(cfg.host, { username: cfg.username, password: cfg.password, port: Number(ssh.port) || 22 }, TMP_FILE);
    if (buf.length < 1024) throw new Error(`La base llegó incompleta (${buf.length} bytes)`);
    return buf;
  } catch (e: any) {
    if (/authentication|clave incorrect/i.test(e?.message || '')) {
      throw new Error('SSH rechazó el usuario de Omnisync: su grupo necesita las políticas ssh y ftp');
    }
    if (/ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH/.test(e?.message || '')) {
      throw new Error(`No se pudo entrar por SSH (${e.message}). Revisa que la lista de IP del servicio ssh incluya 192.168.42.0/24`);
    }
    throw e;
  } finally {
    await removeTmp(run);
  }
}

// ─── Copia en Dropbox (la misma cuenta de Respaldos del sistema) ─────────
const DROPBOX_KEEP = 60; // archivos por router en Dropbox

/** Sube el .umb a <carpeta>/user-manager/<router>/. Devuelve la ruta o el motivo. */
async function uploadToDropbox(tenantId: string | null, router: string, umb: Buffer): Promise<{ path?: string; error?: string }> {
  const { rows } = await pool.query(
    `SELECT * FROM backup_settings WHERE tenant_id IS NOT DISTINCT FROM $1 OR tenant_id IS NULL
      ORDER BY (tenant_id IS NOT NULL) DESC LIMIT 1`,
    [tenantId]
  ).catch(() => ({ rows: [] as any[] }));
  const c = rows[0];
  if (!c || !c.dropbox_enabled || !c.dropbox_refresh_token) return {};
  const safe = router.replace(/[^A-Za-z0-9_-]+/g, '_');
  const base = String(c.dropbox_folder || '/OmniSync').replace(/\/+$/, '');
  const cfg: dropbox.DropboxConfig = {
    app_key: c.dropbox_app_key, app_secret: c.dropbox_app_secret, refresh_token: c.dropbox_refresh_token,
    folder: `${base}/user-manager/${safe}`,
  };
  const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '');
  const name = `${safe}-usermanager-${stamp}.umb`;
  const tmp = path.join(os.tmpdir(), `um-${crypto.randomBytes(6).toString('hex')}.umb`);
  try {
    fs.writeFileSync(tmp, umb, { mode: 0o600 });
    const remote = await dropbox.uploadFile(cfg, tmp, name);
    await dropbox.pruneRemote(cfg, DROPBOX_KEEP).catch(() => undefined);
    return { path: remote };
  } catch (e: any) {
    return { error: `Dropbox: ${String(e?.message || e).slice(0, 200)}` };
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

// ─── Respaldo ──────────────────────────────────────────────────────────
export interface UmOutcome { saved: boolean; id?: string; remote?: string | null; remoteError?: string; users?: number; added?: number; removed?: number; changed?: number; error?: string }

export async function backupUserManager(mikrotikId: string, reason: 'daily' | 'manual'): Promise<UmOutcome> {
  const { rows } = await pool.query(
    `SELECT d.id, d.name, d.tenant_id, t.name AS tenant_name, COALESCE(t.enable_whatsapp, false) AS wa
       FROM mikrotik_devices d LEFT JOIN tenants t ON t.id = d.tenant_id WHERE d.id = $1`,
    [mikrotikId]
  );
  const d = rows[0];
  if (!d) throw new Error('Router no encontrado');
  await pool.query(
    `INSERT INTO um_backup_state (mikrotik_id, last_try_at) VALUES ($1, now())
     ON CONFLICT (mikrotik_id) DO UPDATE SET last_try_at = now()`,
    [mikrotikId]
  );
  try {
    const cfg = await getDeviceConfig(pool, mikrotikId);
    const det = await detectUserManager(cfg);
    await pool.query(`UPDATE um_backup_state SET has_um = $2, checked_at = now() WHERE mikrotik_id = $1`, [mikrotikId, det.has]);
    if (!det.has) throw new UmUnavailable('Este router no tiene User Manager de RouterOS 6 activo');
    const inv = await readInventory(cfg);
    const umb = await readUmb(cfg);
    const invHash = crypto.createHash('sha256').update(inv.text).digest('hex');
    const { rows: lastRows } = await pool.query(
      `SELECT inventory, users FROM um_backups WHERE mikrotik_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [mikrotikId]
    );
    const last = lastRows[0];
    const diff = last ? diffInventory(last.inventory, inv.text) : { added: [], removed: [], changed: [] };
    const { rows: ins } = await pool.query(
      `INSERT INTO um_backups (mikrotik_id, tenant_id, reason, ros_version, umb_gz, umb_size, inventory, inv_hash,
                               users, customers, profiles, added, removed, changed)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id`,
      [mikrotikId, d.tenant_id, reason, det.version, zlib.gzipSync(umb), umb.length, inv.text, invHash,
        inv.users, inv.customers, inv.profiles, diff.added.length, diff.removed.length, diff.changed.length]
    );
    await pool.query(`UPDATE um_backup_state SET last_ok_at = now(), last_error = NULL WHERE mikrotik_id = $1`, [mikrotikId]);
    const up = await uploadToDropbox(d.tenant_id, d.name, umb);
    await pool.query(`UPDATE um_backups SET remote_path = $2, remote_error = $3 WHERE id = $1`, [ins[0].id, up.path || null, up.error || null]);

    // Muchos usuarios menos de un día a otro: puede ser un borrado por error
    const gone = diff.removed.filter((l) => l.startsWith('usuario ')).length;
    if (last && gone >= BIG_DROP) {
      const msg = `⚠️ ${d.name}: el User Manager tiene ${gone} usuarios menos que en el respaldo anterior ` +
        `(${last.users} → ${inv.users}). El respaldo anterior sigue guardado en Omnisync → Respaldos y cambios.`;
      await notifyTelegram(d.tenant_id, msg).catch(() => undefined);
      if (d.wa && d.tenant_id) await notifyAdmin(d.tenant_id, msg).catch(() => undefined);
    }
    return { saved: true, id: ins[0].id, remote: up.path || null, remoteError: up.error, users: inv.users, added: diff.added.length, removed: diff.removed.length, changed: diff.changed.length };
  } catch (e: any) {
    const msg = String(e?.message || e).replace(/^MikroTik API error: /, '').slice(0, 500);
    await pool.query(`UPDATE um_backup_state SET last_error = $2 WHERE mikrotik_id = $1`, [mikrotikId, msg]).catch(() => undefined);
    return { saved: false, error: msg };
  }
}

/** Aviso de falla, una vez por día y router. */
async function alertFailure(r: any, error: string, s: RouterConfigSettings) {
  if (!s.alerts_enabled) return;
  const day = localHourAndDay().day;
  const { rowCount } = await pool.query(
    `UPDATE um_backup_state SET alerted_day = $2 WHERE mikrotik_id = $1 AND alerted_day IS DISTINCT FROM $2`,
    [r.id, day]
  );
  if (!rowCount) return;
  const msg = `❌ ${r.name}: no se pudo respaldar el User Manager. ${error}`;
  await notifyTelegram(r.tenant_id, msg).catch(() => undefined);
  if (r.wa && r.tenant_id) await notifyAdmin(r.tenant_id, msg).catch(() => undefined);
}

/** Detecta ahora el User Manager en los routers activos de un ISP (botón "Detectar" del panel). */
export async function detectTenantUm(tenantId: string): Promise<{ checked: number; failed: string[] }> {
  const { rows } = await pool.query(
    `SELECT id, name FROM mikrotik_devices WHERE tenant_id = $1 AND host IS NOT NULL AND status = 'active'::device_status`,
    [tenantId]
  );
  const failed: string[] = [];
  await Promise.all(rows.map(async (r) => {
    try {
      const det = await detectUserManager(await getDeviceConfig(pool, r.id));
      await pool.query(
        `INSERT INTO um_backup_state (mikrotik_id, has_um, checked_at) VALUES ($1, $2, now())
         ON CONFLICT (mikrotik_id) DO UPDATE SET has_um = $2, checked_at = now()`,
        [r.id, det.has]
      );
    } catch { failed.push(r.name); }
  }));
  return { checked: rows.length - failed.length, failed };
}

let running = false;

/** Cada 15 min (con los respaldos de configuración): diario a la hora elegida. */
export async function runUmBackups(): Promise<void> {
  if (running) return;
  running = true;
  try {
    const { rows: routers } = await pool.query(
      `SELECT d.id, d.name, d.tenant_id, COALESCE(t.enable_whatsapp, false) AS wa, s.has_um, s.checked_at, s.last_try_at, s.last_ok_at
         FROM mikrotik_devices d LEFT JOIN tenants t ON t.id = d.tenant_id
         LEFT JOIN um_backup_state s ON s.mikrotik_id = d.id
        WHERE d.host IS NOT NULL AND d.status = 'active'::device_status
          AND COALESCE(t.is_active, true) = true AND COALESCE(t.enable_mikrotik, true) = true`
    );
    const now = localHourAndDay();
    const cache = new Map<string, RouterConfigSettings>();
    for (const r of routers) {
      // Detecta el User Manager una vez al día
      if (r.has_um === null || !r.checked_at || localHourAndDay(new Date(r.checked_at)).day !== now.day) {
        try {
          const det = await detectUserManager(await getDeviceConfig(pool, r.id));
          await pool.query(
            `INSERT INTO um_backup_state (mikrotik_id, has_um, checked_at) VALUES ($1, $2, now())
             ON CONFLICT (mikrotik_id) DO UPDATE SET has_um = $2, checked_at = now()`,
            [r.id, det.has]
          );
          r.has_um = det.has;
        } catch { continue; /* sin respuesta: el monitor de red ya avisa */ }
      }
      if (!r.has_um) continue;
      const key = String(r.tenant_id ?? '');
      if (!cache.has(key)) cache.set(key, await settingsFor(r.tenant_id));
      const s = cache.get(key)!;
      if (!s.backup_enabled) continue;
      const okToday = r.last_ok_at && localHourAndDay(new Date(r.last_ok_at)).day === now.day;
      const tried = r.last_try_at ? localHourAndDay(new Date(r.last_try_at)) : null;
      const triedThisHour = tried && tried.day === now.day && tried.hour === now.hour;
      if (now.hour < s.backup_hour || okToday || triedThisHour) continue;
      const out = await backupUserManager(r.id, 'daily').catch((e) => ({ saved: false, error: e.message } as UmOutcome));
      if (!out.saved && out.error) await alertFailure(r, out.error, s);
    }
    await pruneUm(cache);
  } finally {
    running = false;
  }
}

let lastPrune = 0;
async function pruneUm(cache: Map<string, RouterConfigSettings>) {
  if (Date.now() - lastPrune < 6 * 3600_000) return;
  lastPrune = Date.now();
  const { rows } = await pool.query(`SELECT DISTINCT tenant_id FROM um_backups`);
  for (const t of rows) {
    const s = cache.get(String(t.tenant_id ?? '')) || await settingsFor(t.tenant_id);
    await pool.query(
      `DELETE FROM um_backups b WHERE b.tenant_id IS NOT DISTINCT FROM $1 AND b.created_at < now() - make_interval(days => $2)
         AND b.id NOT IN (SELECT id FROM um_backups x WHERE x.mikrotik_id = b.mikrotik_id ORDER BY created_at DESC LIMIT $3)`,
      [t.tenant_id, Math.max(7, s.keep_days), KEEP_MIN]
    ).catch((e) => console.warn('[USER MANAGER] limpieza:', e.message));
  }
}
