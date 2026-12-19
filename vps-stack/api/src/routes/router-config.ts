import { Router, Response } from 'express';
import { pool } from '../lib/db';
import { AuthRequest, requireRole, getAccessibleDeviceIds, verifyDeviceAccess } from '../middleware/auth';
import { requireSection } from './isp';
import {
  backupRouter, diffExports, maskSecrets, sectionOf, describeTrace, settingsFor, DEFAULT_SETTINGS,
} from '../lib/router-config';
import zlib from 'zlib';
import { backupUserManager, diffInventory } from '../lib/um-backup';

/**
 * Respaldos de configuración y cambios de los MikroTik.
 * Ver: routers del usuario. Respaldar ahora: permiso de edición en MikroTik.
 * Descargar el respaldo completo (lleva claves) y ajustes: solo administradores.
 */
export const routerConfigRouter = Router();

async function visibleDevices(req: AuthRequest) {
  const ids = await getAccessibleDeviceIds(req);
  const { rows } = await pool.query(
    `SELECT d.id, d.name, d.host, t.name AS tenant_name
       FROM mikrotik_devices d LEFT JOIN tenants t ON t.id = d.tenant_id
      WHERE d.status = 'active'::device_status AND ($1::uuid[] IS NULL OR d.id = ANY($1::uuid[]))
        AND ($2::uuid IS NULL OR d.tenant_id = $2::uuid)
      ORDER BY t.name NULLS FIRST, d.name`,
    [ids, req.tenantId || null]
  );
  return rows;
}

async function canSee(req: AuthRequest, id: string): Promise<boolean> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return false;
  if (!(await verifyDeviceAccess(req.userId!, req.userRole!, id))) return false;
  if (req.tenantId) {
    const { rows } = await pool.query(`SELECT 1 FROM mikrotik_devices WHERE id = $1 AND tenant_id = $2`, [id, req.tenantId]);
    return rows.length > 0;
  }
  return true;
}

/** Resumen por router: último respaldo, error, cambios recientes. */
routerConfigRouter.get('/overview', async (req: AuthRequest, res: Response) => {
  try {
    const devices = await visibleDevices(req);
    const ids = devices.map((d: any) => d.id);
    if (!ids.length) return res.json({ data: [] });
    const [state, counts, changes] = await Promise.all([
      pool.query(`SELECT * FROM router_backup_state WHERE mikrotik_id = ANY($1::uuid[])`, [ids]),
      pool.query(
        `SELECT mikrotik_id, count(*)::int AS n, max(created_at) AS last_saved FROM router_backups
          WHERE mikrotik_id = ANY($1::uuid[]) GROUP BY mikrotik_id`,
        [ids]
      ),
      pool.query(
        `SELECT mikrotik_id, count(*) FILTER (WHERE seen_at > now() - interval '24 hours')::int AS day,
                count(*) FILTER (WHERE seen_at > now() - interval '7 days')::int AS week, max(seen_at) AS last_change
           FROM router_changes WHERE mikrotik_id = ANY($1::uuid[]) AND NOT baseline AND ignored IS NULL GROUP BY mikrotik_id`,
        [ids]
      ),
    ]);
    const by = (rows: any[]) => new Map<string, any>(rows.map((r) => [r.mikrotik_id, r]));
    const st = by(state.rows), ct = by(counts.rows), ch = by(changes.rows);
    res.json({
      data: devices.map((d: any) => {
        const s = st.get(d.id), c = ct.get(d.id), x = ch.get(d.id);
        return {
          id: d.id, name: d.name, host: d.host, tenant_name: d.tenant_name,
          ros_version: s?.ros_version || null,
          last_ok_at: s?.last_ok_at || null, last_try_at: s?.last_try_at || null, last_error: s?.last_error || null,
          last_method: s?.last_method || null, pending_after_change: Boolean(s?.dirty_since),
          backups: c?.n || 0, last_saved: c?.last_saved || null,
          changes_day: x?.day || 0, changes_week: x?.week || 0, last_change: x?.last_change || null,
        };
      }),
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

/** Cambios detectados en el historial del router. */
routerConfigRouter.get('/:id/changes', async (req: AuthRequest, res: Response) => {
  try {
    const id = req.params.id;
    if (!(await canSee(req, id))) return res.status(403).json({ error: 'Sin acceso al router' });
    const days = Math.min(180, Math.max(1, Number(req.query.days) || 30));
    const withIgnored = req.query.all === '1';
    const { rows } = await pool.query(
      `SELECT id, at_text, action, by_user, trace, redo, ignored, baseline, seen_at FROM router_changes
        WHERE mikrotik_id = $1 AND seen_at > now() - make_interval(days => $2) AND ($3 OR ignored IS NULL)
        ORDER BY seen_at DESC, id DESC LIMIT 500`,
      [id, days, withIgnored]
    );
    res.json({
      data: rows.map((r: any) => ({
        id: r.id, at: r.at_text, seen_at: r.seen_at, action: r.action, by: r.by_user,
        via: describeTrace(r.trace), redo: r.redo ? maskSecrets(r.redo) : '', ignored: r.ignored, baseline: r.baseline,
      })),
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

/** Lista de respaldos guardados (sin contenido). */
routerConfigRouter.get('/:id/backups', async (req: AuthRequest, res: Response) => {
  try {
    const id = req.params.id;
    if (!(await canSee(req, id))) return res.status(403).json({ error: 'Sin acceso al router' });
    const { rows } = await pool.query(
      `SELECT id, created_at, reason, method, ros_version, size, line_count, added, removed, sections
         FROM router_backups WHERE mikrotik_id = $1 ORDER BY created_at DESC LIMIT 200`,
      [id]
    );
    res.json({ data: rows });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

/** Diferencias de un respaldo contra el anterior (claves ocultas). */
routerConfigRouter.get('/:id/backups/:bid/diff', async (req: AuthRequest, res: Response) => {
  try {
    const { id, bid } = req.params;
    if (!(await canSee(req, id)) || !/^[0-9a-f-]{36}$/i.test(bid)) return res.status(403).json({ error: 'Sin acceso al router' });
    const { rows } = await pool.query(`SELECT id, created_at, content FROM router_backups WHERE id = $1 AND mikrotik_id = $2`, [bid, id]);
    const cur = rows[0];
    if (!cur) return res.status(404).json({ error: 'Respaldo no encontrado' });
    const { rows: prevRows } = await pool.query(
      `SELECT id, created_at, content FROM router_backups WHERE mikrotik_id = $1 AND created_at < $2 ORDER BY created_at DESC LIMIT 1`,
      [id, cur.created_at]
    );
    const prev = prevRows[0];
    if (!prev) return res.json({ data: { first: true, previous_at: null, sections: [] } });
    const d = diffExports(prev.content, cur.content);
    const group = new Map<string, { added: string[]; removed: string[] }>();
    const put = (l: string, k: 'added' | 'removed') => {
      const s = sectionOf(l);
      if (!group.has(s)) group.set(s, { added: [], removed: [] });
      group.get(s)![k].push(maskSecrets(l));
    };
    d.removed.forEach((l) => put(l, 'removed'));
    d.added.forEach((l) => put(l, 'added'));
    res.json({
      data: {
        first: false,
        previous_at: prev.created_at,
        sections: [...group.entries()].map(([section, v]) => ({ section, ...v })).sort((a, b) => a.section.localeCompare(b.section)),
      },
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

/** Descarga del respaldo completo (.rsc, con claves): solo administradores. */
routerConfigRouter.get('/:id/backups/:bid/download', requireRole('super_admin', 'admin'), async (req: AuthRequest, res: Response) => {
  try {
    const { id, bid } = req.params;
    if (!(await canSee(req, id)) || !/^[0-9a-f-]{36}$/i.test(bid)) return res.status(403).json({ error: 'Sin acceso al router' });
    const { rows } = await pool.query(
      `SELECT b.created_at, b.content, d.name FROM router_backups b JOIN mikrotik_devices d ON d.id = b.mikrotik_id
        WHERE b.id = $1 AND b.mikrotik_id = $2`,
      [bid, id]
    );
    if (!rows[0]) return res.status(404).json({ error: 'Respaldo no encontrado' });
    const stamp = new Date(rows[0].created_at).toISOString().slice(0, 16).replace(/[-:T]/g, '');
    const name = `${String(rows[0].name).replace(/[^A-Za-z0-9_-]+/g, '_')}-${stamp}.rsc`;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
    res.send(rows[0].content);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

/** Respaldo inmediato. */
routerConfigRouter.post('/:id/backup-now', requireSection('mikrotik', 'edit'), async (req: AuthRequest, res: Response) => {
  try {
    const id = req.params.id;
    if (!(await canSee(req, id))) return res.status(403).json({ error: 'Sin acceso al router' });
    const out = await backupRouter(id, 'manual');
    if (out.error) return res.status(400).json({ error: out.error });
    res.json({ data: out });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// ─── User Manager v6 (lib/um-backup.ts) ────────────────────────────────

/** Routers con User Manager y sus respaldos (sin contenido). */
routerConfigRouter.get('/um/overview', async (req: AuthRequest, res: Response) => {
  try {
    const devices = await visibleDevices(req);
    const ids = devices.map((d: any) => d.id);
    if (!ids.length) return res.json({ data: [] });
    const [state, backups] = await Promise.all([
      pool.query(`SELECT * FROM um_backup_state WHERE mikrotik_id = ANY($1::uuid[]) AND has_um`, [ids]),
      pool.query(
        `SELECT id, mikrotik_id, created_at, reason, ros_version, umb_size, users, customers, profiles, added, removed, changed, remote_path, remote_error
           FROM um_backups WHERE mikrotik_id = ANY($1::uuid[]) ORDER BY created_at DESC LIMIT 400`,
        [ids]
      ),
    ]);
    const data = state.rows.map((s: any) => {
      const d = devices.find((x: any) => x.id === s.mikrotik_id);
      return {
        id: s.mikrotik_id, name: d?.name, tenant_name: d?.tenant_name,
        last_try_at: s.last_try_at, last_ok_at: s.last_ok_at, last_error: s.last_error,
        backups: backups.rows.filter((b: any) => b.mikrotik_id === s.mikrotik_id).slice(0, 60),
      };
    });
    res.json({ data });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

/** Qué cambió en el User Manager contra el respaldo anterior (sin claves). */
routerConfigRouter.get('/:id/um/:bid/diff', async (req: AuthRequest, res: Response) => {
  try {
    const { id, bid } = req.params;
    if (!(await canSee(req, id)) || !/^[0-9a-f-]{36}$/i.test(bid)) return res.status(403).json({ error: 'Sin acceso al router' });
    const { rows } = await pool.query(`SELECT created_at, inventory FROM um_backups WHERE id = $1 AND mikrotik_id = $2`, [bid, id]);
    if (!rows[0]) return res.status(404).json({ error: 'Respaldo no encontrado' });
    const { rows: prev } = await pool.query(
      `SELECT created_at, inventory FROM um_backups WHERE mikrotik_id = $1 AND created_at < $2 ORDER BY created_at DESC LIMIT 1`,
      [id, rows[0].created_at]
    );
    if (!prev[0]) return res.json({ data: { first: true, previous_at: null, added: [], removed: [], changed: [] } });
    const d = diffInventory(prev[0].inventory, rows[0].inventory);
    const cap = <T,>(a: T[]) => a.slice(0, 500);
    res.json({ data: { first: false, previous_at: prev[0].created_at, added: cap(d.added), removed: cap(d.removed), changed: cap(d.changed),
      totals: { added: d.added.length, removed: d.removed.length, changed: d.changed.length } } });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

/** Descarga: .umb (base completa, con claves) o el inventario .txt (sin claves). Solo administradores. */
routerConfigRouter.get('/:id/um/:bid/download', requireRole('super_admin', 'admin'), async (req: AuthRequest, res: Response) => {
  try {
    const { id, bid } = req.params;
    if (!(await canSee(req, id)) || !/^[0-9a-f-]{36}$/i.test(bid)) return res.status(403).json({ error: 'Sin acceso al router' });
    const kind = req.query.kind === 'txt' ? 'txt' : 'umb';
    const { rows } = await pool.query(
      `SELECT b.created_at, ${kind === 'txt' ? 'b.inventory' : 'b.umb_gz'} AS body, d.name
         FROM um_backups b JOIN mikrotik_devices d ON d.id = b.mikrotik_id WHERE b.id = $1 AND b.mikrotik_id = $2`,
      [bid, id]
    );
    if (!rows[0]) return res.status(404).json({ error: 'Respaldo no encontrado' });
    const stamp = new Date(rows[0].created_at).toISOString().slice(0, 16).replace(/[-:T]/g, '');
    const base = `${String(rows[0].name).replace(/[^A-Za-z0-9_-]+/g, '_')}-usermanager-${stamp}`;
    if (kind === 'txt') {
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${base}.txt"`);
      return res.send(rows[0].body);
    }
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${base}.umb"`);
    res.send(zlib.gunzipSync(rows[0].body));
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

/** Respaldo del User Manager ahora. */
routerConfigRouter.post('/:id/um/backup-now', requireSection('mikrotik', 'edit'), async (req: AuthRequest, res: Response) => {
  try {
    const id = req.params.id;
    if (!(await canSee(req, id))) return res.status(403).json({ error: 'Sin acceso al router' });
    const out = await backupUserManager(id, 'manual');
    if (out.error) return res.status(400).json({ error: out.error });
    res.json({ data: out });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// ─── Ajustes (admin del ISP; super admin sin ISP = globales) ───────────
const scopeOf = (req: AuthRequest) => req.tenantId || null;

routerConfigRouter.get('/settings/current', requireRole('super_admin', 'admin'), async (req: AuthRequest, res: Response) => {
  try {
    const tenantId = scopeOf(req);
    const { rows } = await pool.query(`SELECT 1 FROM router_config_settings WHERE tenant_id IS NOT DISTINCT FROM $1`, [tenantId]);
    res.json({ data: { scope: tenantId ? 'isp' : 'global', own: rows.length > 0, ...(await settingsFor(tenantId)) } });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

routerConfigRouter.put('/settings/current', requireRole('super_admin', 'admin'), async (req: AuthRequest, res: Response) => {
  try {
    const tenantId = scopeOf(req);
    const b = req.body || {};
    const bool = (v: any, d: boolean) => (typeof v === 'boolean' ? v : d);
    const s = {
      backup_enabled: bool(b.backup_enabled, DEFAULT_SETTINGS.backup_enabled),
      backup_hour: Math.min(23, Math.max(0, Math.round(Number(b.backup_hour ?? DEFAULT_SETTINGS.backup_hour)))),
      keep_days: Math.min(730, Math.max(7, Math.round(Number(b.keep_days ?? DEFAULT_SETTINGS.keep_days)))),
      alerts_enabled: bool(b.alerts_enabled, DEFAULT_SETTINGS.alerts_enabled),
      ignore_address_lists: bool(b.ignore_address_lists, DEFAULT_SETTINGS.ignore_address_lists),
      ignore_omnisync: bool(b.ignore_omnisync, DEFAULT_SETTINGS.ignore_omnisync),
      ignore_users: String(b.ignore_users ?? '').split(/[\s,;]+/).map((u) => u.trim()).filter((u) => /^[A-Za-z0-9._@-]{1,64}$/.test(u)).slice(0, 30).join(', '),
    };
    if (!Number.isFinite(s.backup_hour) || !Number.isFinite(s.keep_days)) return res.status(400).json({ error: 'Valores inválidos' });
    const vals = [s.backup_enabled, s.backup_hour, s.keep_days, s.alerts_enabled, s.ignore_address_lists, s.ignore_omnisync, s.ignore_users];
    const { rowCount } = await pool.query(
      `UPDATE router_config_settings SET backup_enabled = $2, backup_hour = $3, keep_days = $4, alerts_enabled = $5,
              ignore_address_lists = $6, ignore_omnisync = $7, ignore_users = $8, updated_at = now()
        WHERE tenant_id IS NOT DISTINCT FROM $1`,
      [tenantId, ...vals]
    );
    if (!rowCount) {
      await pool.query(
        `INSERT INTO router_config_settings (tenant_id, backup_enabled, backup_hour, keep_days, alerts_enabled, ignore_address_lists, ignore_omnisync, ignore_users)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [tenantId, ...vals]
      );
    }
    res.json({ data: { saved: true, ...s } });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});
