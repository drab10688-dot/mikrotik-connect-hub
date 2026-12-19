import crypto from 'crypto';
import { pool } from './db';
import { mikrotikRequest, nativeApiCommand, isNativeApiPort, getDeviceConfig } from './mikrotik';
import { sshRun } from './cpe-ssh';
import { notifyTelegram } from './net-monitor';
import { notifyAdmin } from './whatsapp';

type MikroTikConfig = Parameters<typeof mikrotikRequest>[0];

/**
 * Respaldos de configuración y alertas de cambios de los MikroTik.
 *
 * Respaldo = `/export terse` (una orden completa por línea, fácil de comparar),
 * con claves (v7: show-sensitive) porque sirve para restaurar el router.
 *  1. SSH activo → `/export terse` por SSH (no deja archivos en el router).
 *  2. Si no: `/export file=` por API y se lee con /file/read (RouterOS ≥ 7.13).
 *     El archivo temporal siempre se borra. En versiones sin /file/read no se
 *     crea nada en el router.
 *  3. Si nada de eso sirve, se guarda el motivo (activar SSH solo para la VPN
 *     o actualizar RouterOS) y el panel lo muestra.
 *
 * Cambios = /system/history del router (cada 5 min). Trae acción, usuario,
 * origen (winbox/api/ssh + IP, en v7) y la orden exacta (redo). Las entradas
 * nuevas se guardan, se avisa por Telegram/WhatsApp y, pasados 10 min sin más
 * cambios, se toma un respaldo nuevo.
 */

const TZ = process.env.TZ || 'America/Bogota';
const TMP_FILE = 'omnisync-respaldo';
const CHUNK = 32768; // máximo que acepta /file/read
const QUIET_MIN = 10; // minutos sin cambios antes de respaldar tras un cambio
const KEEP_MIN_BACKUPS = 5;

// ─── Ajustes ───────────────────────────────────────────────────────────
export interface RouterConfigSettings {
  backup_enabled: boolean;
  backup_hour: number;
  keep_days: number;
  alerts_enabled: boolean;
  ignore_address_lists: boolean;
  ignore_omnisync: boolean;
  ignore_users: string;
}

export const DEFAULT_SETTINGS: RouterConfigSettings = {
  backup_enabled: true,
  backup_hour: 3,
  keep_days: 90,
  alerts_enabled: true,
  ignore_address_lists: true,
  ignore_omnisync: true,
  ignore_users: '',
};

/** Ajustes del ISP; si no tiene, los globales (super admin); si no, los de fábrica. */
export async function settingsFor(tenantId: string | null): Promise<RouterConfigSettings> {
  const { rows } = await pool.query(
    `SELECT * FROM router_config_settings WHERE tenant_id IS NOT DISTINCT FROM $1 OR tenant_id IS NULL
      ORDER BY (tenant_id IS NULL) LIMIT 1`,
    [tenantId]
  ).catch(() => ({ rows: [] as any[] }));
  const r = rows[0];
  if (!r) return { ...DEFAULT_SETTINGS };
  return {
    backup_enabled: r.backup_enabled,
    backup_hour: r.backup_hour,
    keep_days: r.keep_days,
    alerts_enabled: r.alerts_enabled,
    ignore_address_lists: r.ignore_address_lists,
    ignore_omnisync: r.ignore_omnisync,
    ignore_users: r.ignore_users || '',
  };
}

// ─── Texto del export ──────────────────────────────────────────────────
const SECRET_RE = /\b((?:[a-z-]*-)?(?:password|passwd|secret|passphrase|pre-shared-key|private-key|authentication-key|auth-key|key))=("(?:[^"\\]|\\.)*"|\S+)/gi;

/** Oculta claves en una línea (para mostrar diferencias y avisos). */
export function maskSecrets(line: string): string {
  return line.replace(SECRET_RE, (_m, k) => `${k}=••••`);
}

/** Une las líneas cortadas con "\" y quita la cabecera con fecha. */
export function exportLines(text: string): string[] {
  const joined = String(text || '').replace(/\r/g, '').replace(/\\\n\s*/g, '');
  return joined.split('\n').map((l) => l.trimEnd()).filter((l) => l.trim() && !l.startsWith('#'));
}

export const exportHash = (text: string) =>
  crypto.createHash('sha256').update(exportLines(text).join('\n')).digest('hex');

/** "/ip firewall filter add chain=…" → "/ip firewall filter" */
export function sectionOf(line: string): string {
  const m = line.match(/^(\/[^=]*?)\s+(?:add|set|remove|enable|disable|unset|edit|print|move)\b/);
  if (m) return m[1].trim();
  const parts = line.split(/\s+/);
  const out: string[] = [];
  for (const p of parts) {
    if (p.includes('=') || p.startsWith('[')) break;
    out.push(p);
  }
  return out.join(' ') || line.slice(0, 40);
}

/** Diferencia por líneas (como multiconjunto: el orden de las reglas no cuenta). */
export function diffExports(oldText: string, newText: string): { added: string[]; removed: string[] } {
  const count = (lines: string[]) => {
    const m = new Map<string, number>();
    for (const l of lines) m.set(l, (m.get(l) || 0) + 1);
    return m;
  };
  const a = exportLines(oldText);
  const b = exportLines(newText);
  const ca = count(a);
  const cb = count(b);
  const added: string[] = [];
  const removed: string[] = [];
  const restA = new Map(ca);
  for (const l of b) {
    const n = restA.get(l) || 0;
    if (n > 0) restA.set(l, n - 1);
    else added.push(l);
  }
  const restB = new Map(cb);
  for (const l of a) {
    const n = restB.get(l) || 0;
    if (n > 0) restB.set(l, n - 1);
    else removed.push(l);
  }
  return { added, removed };
}

function changedSections(d: { added: string[]; removed: string[] }): string[] {
  const s = new Set<string>();
  for (const l of [...d.added, ...d.removed]) s.add(sectionOf(l));
  return [...s].slice(0, 30);
}

// ─── Lectura del export desde el router ────────────────────────────────
const asArray = (d: unknown): any[] => (Array.isArray(d) ? d : d ? [d] : []);

export function runner(cfg: MikroTikConfig) {
  return (path: string, method = 'GET', body?: Record<string, unknown>, timeout = 30_000): Promise<any[]> =>
    (isNativeApiPort(cfg.port)
      ? nativeApiCommand(cfg, path, method, body, 'plain', timeout)
      : mikrotikRequest(cfg, path, method, body)
    ).then(asArray);
}

/** "7.12.1 (stable)" → [7, 12, 1] */
export function parseVersion(v: string): number[] {
  return (String(v || '').match(/\d+/g) || []).slice(0, 3).map(Number);
}
const atLeast = (v: number[], min: number[]) => {
  for (let i = 0; i < min.length; i++) {
    const a = v[i] || 0;
    if (a !== min[i]) return a > min[i];
  }
  return true;
};

export class BackupUnavailable extends Error {}

export interface ExportResult { content: string; method: 'ssh' | 'api-file-read'; version: string }

export async function readExport(cfg: MikroTikConfig): Promise<ExportResult> {
  const run = runner(cfg);
  const res = (await run('/rest/system/resource'))[0] || {};
  const version = String(res.version || '');
  const v7 = (parseVersion(version)[0] || 0) >= 7;
  const exportCmd = v7 ? '/export terse show-sensitive' : '/export terse';

  // 1) SSH, si está activo (no escribe nada en el router)
  const services = await run('/rest/ip/service').catch(() => []);
  const ssh = services.find((s: any) => s.name === 'ssh');
  let sshError: string | null = null;
  if (ssh && String(ssh.disabled) !== 'true') {
    try {
      const out = await sshRun(cfg.host, { username: cfg.username, password: cfg.password, port: Number(ssh.port) || 22 }, exportCmd, 180_000);
      if (/^\/\w/m.test(out)) return { content: out, method: 'ssh', version };
      sshError = 'SSH respondió sin configuración';
    } catch (e: any) {
      sshError = `SSH: ${e.message}`;
    }
  }

  // 2) Export a archivo por API, solo si se puede leer (RouterOS ≥ 7.13): si no, ni se crea
  const canRead = v7 && atLeast(parseVersion(version), [7, 13]);
  if (!canRead) {
    throw new BackupUnavailable(
      `RouterOS ${version.split(' ')[0] || '?'} no deja leer archivos por la API. Activa SSH solo para la VPN ` +
      `(/ip service set ssh disabled=no address=192.168.42.0/24) o actualiza a RouterOS 7.13 o superior` +
      (sshError ? ` (${sshError})` : '')
    );
  }
  const body: Record<string, unknown> = { file: TMP_FILE, terse: '', 'show-sensitive': '' };
  const fileName = `${TMP_FILE}.rsc`;
  let file: any = null;
  try {
    await run('/rest/export', 'POST', body, 180_000);
    let lastSize = -1;
    for (let i = 0; i < 30; i++) {
      file = (await run('/rest/file')).find((f: any) => f.name === fileName) || null;
      // Espera a que el tamaño deje de crecer
      if (file && Number(file.size) === lastSize) break;
      lastSize = file ? Number(file.size) : -1;
      await new Promise((r) => setTimeout(r, 1000));
    }
    if (!file) throw new Error('El router no creó el archivo del respaldo');
    let out = '';
    let offset = 0;
    for (let i = 0; i < 400; i++) {
      const chunk = (await run('/rest/file/read', 'POST', { file: fileName, 'chunk-size': CHUNK, offset }, 60_000))[0] || {};
      const data = String(chunk.data ?? '');
      out += data;
      offset += Buffer.byteLength(data);
      if (!data || Buffer.byteLength(data) < CHUNK) break;
    }
    return { content: out, method: 'api-file-read', version };
  } finally {
    // Siempre se borra el archivo temporal (aunque algo falle a mitad)
    const f = file || (await run('/rest/file').catch(() => [])).find((x: any) => x.name === fileName);
    if (f?.['.id']) await run(`/rest/file/${f['.id']}`, 'DELETE').catch(() => undefined);
  }
}

// ─── Respaldo de un router ─────────────────────────────────────────────
export interface BackupOutcome { saved: boolean; unchanged: boolean; id?: string; added?: number; removed?: number; error?: string }

export async function backupRouter(mikrotikId: string, reason: 'daily' | 'change' | 'manual'): Promise<BackupOutcome> {
  const { rows } = await pool.query(`SELECT id, name, tenant_id FROM mikrotik_devices WHERE id = $1`, [mikrotikId]);
  const d = rows[0];
  if (!d) throw new Error('Router no encontrado');
  await pool.query(
    `INSERT INTO router_backup_state (mikrotik_id, last_try_at) VALUES ($1, now())
     ON CONFLICT (mikrotik_id) DO UPDATE SET last_try_at = now()`,
    [mikrotikId]
  );
  try {
    const cfg = await getDeviceConfig(pool, mikrotikId);
    const exp = await readExport(cfg);
    const lines = exportLines(exp.content);
    if (lines.length < 3) throw new Error('El export llegó vacío');
    const hash = exportHash(exp.content);
    const { rows: lastRows } = await pool.query(
      `SELECT id, hash, content FROM router_backups WHERE mikrotik_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [mikrotikId]
    );
    const last = lastRows[0];
    const markOk = (unchanged: boolean) => pool.query(
      `UPDATE router_backup_state SET last_ok_at = now(), last_error = NULL, last_method = $2, ros_version = $3,
              dirty_since = NULL, last_unchanged = $4 WHERE mikrotik_id = $1`,
      [mikrotikId, exp.method, exp.version, unchanged]
    );
    if (last && last.hash === hash) {
      await markOk(true);
      return { saved: false, unchanged: true, id: last.id };
    }
    const diff = last ? diffExports(last.content, exp.content) : { added: [], removed: [] };
    const { rows: ins } = await pool.query(
      `INSERT INTO router_backups (mikrotik_id, tenant_id, reason, method, ros_version, size, line_count, hash, content, added, removed, sections)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
      [mikrotikId, d.tenant_id, reason, exp.method, exp.version, Buffer.byteLength(exp.content), lines.length, hash, exp.content,
        diff.added.length, diff.removed.length, last ? changedSections(diff) : []]
    );
    await markOk(false);
    return { saved: true, unchanged: false, id: ins[0].id, added: diff.added.length, removed: diff.removed.length };
  } catch (e: any) {
    const msg = String(e?.message || e).slice(0, 500);
    await pool.query(`UPDATE router_backup_state SET last_error = $2 WHERE mikrotik_id = $1`, [mikrotikId, msg]).catch(() => undefined);
    return { saved: false, unchanged: false, error: msg };
  }
}

export function localHourAndDay(at = new Date()): { hour: number; day: string } {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' })
    .formatToParts(at);
  const get = (t: string) => parts.find((p) => p.type === t)?.value || '';
  return { hour: Number(get('hour')), day: `${get('year')}-${get('month')}-${get('day')}` };
}

async function activeRouters() {
  const { rows } = await pool.query(
    `SELECT d.id, d.name, d.host, d.username, d.tenant_id, t.name AS tenant_name, COALESCE(t.enable_whatsapp, false) AS wa
       FROM mikrotik_devices d LEFT JOIN tenants t ON t.id = d.tenant_id
      WHERE d.host IS NOT NULL AND d.status = 'active'::device_status
        AND COALESCE(t.is_active, true) = true AND COALESCE(t.enable_mikrotik, true) = true`
  );
  return rows;
}

let backupRunning = false;

/** Cada 15 min: respaldo diario a la hora elegida y respaldo tras cambios (10 min de calma). */
export async function runRouterBackups(): Promise<void> {
  if (backupRunning) return;
  backupRunning = true;
  try {
    const routers = await activeRouters();
    const { rows: states } = await pool.query(`SELECT * FROM router_backup_state`);
    const st = new Map<string, any>(states.map((s: any) => [s.mikrotik_id, s]));
    const now = localHourAndDay();
    const cache = new Map<string, RouterConfigSettings>();
    const due: { id: string; reason: 'daily' | 'change' }[] = [];
    for (const r of routers) {
      const key = String(r.tenant_id ?? '');
      if (!cache.has(key)) cache.set(key, await settingsFor(r.tenant_id));
      const s = cache.get(key)!;
      if (!s.backup_enabled) continue;
      const state = st.get(r.id);
      if (state?.dirty_since && Date.now() - new Date(state.dirty_since).getTime() > QUIET_MIN * 60_000) {
        due.push({ id: r.id, reason: 'change' });
        continue;
      }
      const triedToday = state?.last_try_at && localHourAndDay(new Date(state.last_try_at)).day === now.day;
      const okToday = state?.last_ok_at && localHourAndDay(new Date(state.last_ok_at)).day === now.day;
      // A la hora elegida; si falló, reintenta en las horas siguientes del mismo día
      if (now.hour >= s.backup_hour && !okToday && (!triedToday || now.hour > localHourAndDay(new Date(state.last_try_at)).hour)) {
        due.push({ id: r.id, reason: 'daily' });
      }
    }
    let next = 0;
    const worker = async () => {
      while (next < due.length) {
        const job = due[next++];
        await backupRouter(job.id, job.reason).catch((e) => console.warn(`[RESPALDO] ${job.id}: ${e.message}`));
      }
    };
    await Promise.all(Array.from({ length: Math.min(3, due.length) }, worker));
    await pruneBackups(cache);
  } finally {
    backupRunning = false;
  }
}

let lastPrune = 0;
async function pruneBackups(cache: Map<string, RouterConfigSettings>): Promise<void> {
  if (Date.now() - lastPrune < 6 * 3600_000) return;
  lastPrune = Date.now();
  const { rows: tenants } = await pool.query(`SELECT DISTINCT tenant_id FROM router_backups`);
  for (const t of tenants) {
    const s = cache.get(String(t.tenant_id ?? '')) || await settingsFor(t.tenant_id);
    await pool.query(
      `DELETE FROM router_backups b WHERE b.tenant_id IS NOT DISTINCT FROM $1 AND b.created_at < now() - make_interval(days => $2)
         AND b.id NOT IN (SELECT id FROM router_backups x WHERE x.mikrotik_id = b.mikrotik_id ORDER BY created_at DESC LIMIT $3)`,
      [t.tenant_id, Math.max(7, s.keep_days), KEEP_MIN_BACKUPS]
    ).catch((e) => console.warn('[RESPALDO] limpieza:', e.message));
  }
  await pool.query(`DELETE FROM router_changes WHERE seen_at < now() - interval '180 days'`).catch(() => undefined);
}

// ─── Cambios (historial del router) ────────────────────────────────────
export interface HistoryEntry { action: string; by: string; time: string; trace: string; redo: string; policy: string }

const entryKey = (e: HistoryEntry) =>
  crypto.createHash('sha1').update([e.time, e.action, e.by, e.redo.slice(0, 500)].join('|')).digest('hex');

export function isIgnored(e: HistoryEntry, s: RouterConfigSettings, apiUser: string): string | null {
  if (s.ignore_address_lists && /address[ -]list (entry|item)/i.test(e.action)) return 'address-list';
  const users = s.ignore_users.split(/[\s,;]+/).map((u) => u.trim().toLowerCase()).filter(Boolean);
  if (e.by && users.includes(e.by.toLowerCase())) return 'usuario ignorado';
  // Hechos por Omnisync: por la API y con el usuario que Omnisync usa en ese router
  if (s.ignore_omnisync && e.by === apiUser && /\bapi\b/i.test(e.trace)) return 'Omnisync';
  return null;
}

/** "tcp-msg(winbox):admin@11.11.11.1" → "winbox desde 11.11.11.1" */
export function describeTrace(trace: string): string {
  const t = String(trace || '');
  if (!t) return '';
  const via = t.match(/\((\w+)\)/)?.[1] || t.match(/^(\w+)/)?.[1] || '';
  const ip = t.match(/@([\d.]+|[0-9a-f:]+)/i)?.[1] || '';
  return [via, ip ? `desde ${ip}` : ''].filter(Boolean).join(' ');
}

const cleanRedo = (redo: string) => maskSecrets(String(redo || '').replace(/\r/g, '').replace(/\\\n\s*/g, '').trim());

function shortTime(t: string): string {
  // v7 "2026-12-11 08:51:27" / v6 "dec/11/2026 15:23:14" → "08:51"
  return t.match(/(\d{1,2}:\d{2}):\d{2}/)?.[1] || t;
}

const esc = (s: string) => s.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]!));

function buildAlert(r: any, items: { e: HistoryEntry }[]): { html: string; plain: string } {
  const isp = String(r.tenant_name || '').trim();
  const head = `${items.length} cambio${items.length === 1 ? '' : 's'} de configuración`;
  const shown = items.slice(0, 8);
  const html = [
    `🛠 <b>${esc(r.name)}</b>${isp ? ` (${esc(isp)})` : ''}: ${head}`,
    ...shown.map(({ e }) => {
      const who = [e.by, describeTrace(e.trace)].filter(Boolean).join(' por ');
      const cmd = cleanRedo(e.redo);
      return `• ${esc(shortTime(e.time))} ${esc(e.action)}${who ? ` — ${esc(who)}` : ''}${cmd ? `\n  <code>${esc(cmd.slice(0, 200))}</code>` : ''}`;
    }),
    items.length > shown.length ? `…y ${items.length - shown.length} más (ver en Omnisync → Respaldos y cambios)` : '',
  ].filter(Boolean).join('\n');
  const plain = [
    `🛠 *${r.name}*${isp ? ` (${isp})` : ''}: ${head}`,
    ...shown.map(({ e }) => {
      const who = [e.by, describeTrace(e.trace)].filter(Boolean).join(' por ');
      const cmd = cleanRedo(e.redo);
      return `• ${shortTime(e.time)} ${e.action}${who ? ` — ${who}` : ''}${cmd ? `\n  ${cmd.slice(0, 160)}` : ''}`;
    }),
    items.length > shown.length ? `…y ${items.length - shown.length} más (ver en Omnisync → Respaldos y cambios)` : '',
  ].filter(Boolean).join('\n');
  return { html, plain };
}

let watchRunning = false;

/** Cada 5 min: lee /system/history de cada router y registra/avisa los cambios nuevos. */
export async function runChangeWatch(): Promise<void> {
  if (watchRunning) return;
  watchRunning = true;
  try {
    const routers = await activeRouters();
    const cache = new Map<string, RouterConfigSettings>();
    let next = 0;
    const worker = async () => {
      while (next < routers.length) {
        const r = routers[next++];
        try {
          const key = String(r.tenant_id ?? '');
          if (!cache.has(key)) cache.set(key, await settingsFor(r.tenant_id));
          await watchRouter(r, cache.get(key)!);
        } catch { /* sin respuesta: el monitor de red ya avisa */ }
      }
    };
    await Promise.all(Array.from({ length: Math.min(6, routers.length) }, worker));
  } finally {
    watchRunning = false;
  }
}

async function watchRouter(r: any, s: RouterConfigSettings): Promise<void> {
  const cfg = await getDeviceConfig(pool, r.id);
  const rows = await runner(cfg)('/rest/system/history', 'GET', undefined, 20_000);
  const entries: HistoryEntry[] = rows.map((h: any) => ({
    action: String(h.action || ''), by: String(h.by || ''), time: String(h.time || ''),
    trace: String(h.trace || ''), redo: String(h.redo || ''), policy: String(h.policy || ''),
  })).filter((e) => e.action);

  const { rows: ws } = await pool.query(`SELECT seeded FROM router_watch_state WHERE mikrotik_id = $1`, [r.id]);
  const seeded = Boolean(ws[0]?.seeded);
  const fresh: { e: HistoryEntry; ignored: string | null }[] = [];
  for (const e of entries) {
    const ignored = isIgnored(e, s, String(cfg.username || ''));
    // Las entradas de address-list (scripts, timeouts) son cientos por hora: ni se guardan
    if (ignored === 'address-list') continue;
    const { rowCount } = await pool.query(
      `INSERT INTO router_changes (mikrotik_id, tenant_id, entry_key, at_text, action, by_user, trace, redo, ignored, baseline)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (mikrotik_id, entry_key) DO NOTHING`,
      [r.id, r.tenant_id, entryKey(e), e.time, e.action, e.by, e.trace, cleanRedo(e.redo).slice(0, 4000), ignored, !seeded]
    );
    if (rowCount && seeded && !ignored) fresh.push({ e, ignored });
  }
  await pool.query(
    `INSERT INTO router_watch_state (mikrotik_id, seeded, updated_at) VALUES ($1, true, now())
     ON CONFLICT (mikrotik_id) DO UPDATE SET seeded = true, updated_at = now()`,
    [r.id]
  );
  if (!fresh.length) return;

  // Respaldo después de 10 min sin más cambios (cuenta desde el último)
  await pool.query(
    `INSERT INTO router_backup_state (mikrotik_id, dirty_since) VALUES ($1, now())
     ON CONFLICT (mikrotik_id) DO UPDATE SET dirty_since = now()`,
    [r.id]
  );
  if (!s.alerts_enabled) return;
  // Del más viejo al más nuevo (el historial viene del más nuevo al más viejo)
  const items = [...fresh].reverse();
  const { html, plain } = buildAlert(r, items);
  await notifyTelegram(r.tenant_id, html).catch(() => undefined);
  if (r.wa && r.tenant_id) await notifyAdmin(r.tenant_id, plain).catch(() => undefined);
}
