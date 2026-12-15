import { Router, Request, Response, NextFunction } from 'express';
import zlib from 'zlib';
import { pool } from '../lib/db';
import { AuthRequest } from '../middleware/auth';
import {
  createSession, getSession, findWaitingByCode, acceptSession, sessionByAppToken, endSession, pollRequests,
  deliverReply, forwardToApp, issueTicket, redeemTicket, sessionByGwToken, liveState, requestHeadersForRouter,
  rewriteBody, rewriteResponseHeaders, GW_COOKIE, MAX_BODY, ProxyReply,
} from '../lib/assist';

/**
 * Asistencia remota del router del cliente.
 *  - assistRouter (panel, con sesión): crear, ver, abrir y terminar asistencias.
 *  - assistPublicRouter (app del cliente, sin sesión): código → aceptar → poll/reply.
 *  - assistGateway (puerto 8083 vía nginx): la página del router de la asistencia.
 */
export const assistRouter = Router();
export const assistPublicRouter = Router();

// ─── Panel ─────────────────────────────────────────────────────────────
function mine(req: AuthRequest, id: string) {
  const s = getSession(id);
  if (!s) return null;
  if (req.userRole === 'super_admin' && !req.tenantId) return s;
  return (s.tenantId || null) === (req.tenantId || null) ? s : null;
}

assistRouter.post('/sessions', async (req: AuthRequest, res: Response) => {
  try {
    const s = await createSession(req.tenantId || null, req.userId!);
    res.json({ data: { id: s.id, ...liveState(s.id) } });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

/** Asistencias recientes del ISP (registro) con su estado en vivo. */
assistRouter.get('/sessions', async (req: AuthRequest, res: Response) => {
  try {
    const all = req.userRole === 'super_admin' && !req.tenantId;
    const { rows } = await pool.query(
      `SELECT a.id, a.code, a.status, a.created_at, a.connected_at, a.ended_at, a.end_reason, a.gateway, a.device,
              a.opened_count, u.email AS created_by_email, t.name AS tenant_name
         FROM assist_sessions a
         LEFT JOIN users u ON u.id = a.created_by
         LEFT JOIN tenants t ON t.id = a.tenant_id
        WHERE ($1 OR a.tenant_id IS NOT DISTINCT FROM $2) AND a.created_at > now() - interval '7 days'
        ORDER BY a.created_at DESC LIMIT 50`,
      [all, req.tenantId || null]
    );
    res.json({
      data: rows.map((r: any) => {
        const live = liveState(r.id);
        return { ...r, ...(live || { status: r.status === 'ended' ? 'ended' : 'ended', code: null }), live: Boolean(live) };
      }),
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

assistRouter.get('/sessions/:id', (req: AuthRequest, res: Response) => {
  const s = mine(req, req.params.id);
  if (!s) return res.status(404).json({ error: 'Asistencia no encontrada' });
  res.json({ data: { id: s.id, ...liveState(s.id) } });
});

/** Pase de un solo uso para abrir el router en el puerto 8083. */
assistRouter.post('/sessions/:id/open', (req: AuthRequest, res: Response) => {
  const s = mine(req, req.params.id);
  if (!s) return res.status(404).json({ error: 'Asistencia no encontrada' });
  if (s.status !== 'connected') return res.status(400).json({ error: 'El cliente todavía no aceptó la asistencia' });
  res.json({ data: { path: `/__omni/enter?t=${issueTicket(s, req.userId!)}`, port: 8083 } });
});

assistRouter.post('/sessions/:id/end', (req: AuthRequest, res: Response) => {
  const s = mine(req, req.params.id);
  if (!s) return res.status(404).json({ error: 'Asistencia no encontrada' });
  endSession(s, 'el técnico la terminó');
  res.json({ data: { ended: true } });
});

// ─── App del cliente (pública) ─────────────────────────────────────────
// Freno a quien pruebe códigos al azar: 20 intentos por minuto por IP.
const tries = new Map<string, { n: number; t: number }>();
function tooMany(ip: string): boolean {
  const now = Date.now();
  const e = tries.get(ip);
  if (!e || now - e.t > 60_000) { tries.set(ip, { n: 1, t: now }); return false; }
  e.n++;
  return e.n > 20;
}
const clientIp = (req: Request) => String(req.headers['x-real-ip'] || req.ip || '');
const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const isPrivateGateway = (ip: string) => {
  const m = ip.match(IPV4);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
};

async function ispOf(tenantId: string | null) {
  if (!tenantId) return { name: 'Omnisync', logo_url: null, primary_color: null };
  const { rows } = await pool.query(`SELECT name, logo_url, primary_color FROM tenants WHERE id = $1`, [tenantId]);
  const t = rows[0] || {};
  // Logos guardados como data: muy grandes no se mandan a la app
  const logo = typeof t.logo_url === 'string' && t.logo_url.length < 400_000 ? t.logo_url : null;
  return { name: t.name || 'Tu proveedor de internet', logo_url: logo, primary_color: t.primary_color || null };
}

/** Paso 1: ¿de quién es este código? (no cambia nada; la app muestra el ISP antes de aceptar) */
assistPublicRouter.get('/lookup', async (req: Request, res: Response) => {
  if (tooMany(clientIp(req))) return res.status(429).json({ error: 'Demasiados intentos. Espera un minuto.' });
  const s = findWaitingByCode(String(req.query.code || ''));
  if (!s) return res.status(404).json({ error: 'Código no válido o vencido. Pídele uno nuevo al técnico.' });
  res.json({ data: { isp: await ispOf(s.tenantId), minutes: 30 } });
});

/** Paso 2: el cliente acepta. */
assistPublicRouter.post('/accept', async (req: Request, res: Response) => {
  try {
    if (tooMany(clientIp(req))) return res.status(429).json({ error: 'Demasiados intentos. Espera un minuto.' });
    const s = findWaitingByCode(String(req.body?.code || ''));
    if (!s) return res.status(404).json({ error: 'Código no válido o vencido. Pídele uno nuevo al técnico.' });
    const gateway = String(req.body?.gateway || '').trim();
    if (!isPrivateGateway(gateway)) {
      return res.status(400).json({ error: 'No se encontró el router. Conéctate al WiFi de tu casa e inténtalo de nuevo.' });
    }
    const token = await acceptSession(s, gateway, String(req.body?.device || ''), clientIp(req));
    res.json({ data: { token, isp: await ispOf(s.tenantId), minutes: 30 } });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

function appSession(req: Request, res: Response) {
  const s = sessionByAppToken(String(req.headers['x-assist-token'] || ''));
  if (!s) { res.status(404).json({ error: 'La asistencia no existe o ya terminó' }); return null; }
  return s;
}

/** Espera larga: peticiones del técnico para el router. */
assistPublicRouter.get('/poll', async (req: Request, res: Response) => {
  const s = appSession(req, res);
  if (!s) return;
  const requests = await pollRequests(s);
  res.json({ data: { status: s.status, end_reason: s.endReason, requests } });
});

assistPublicRouter.post('/reply', (req: Request, res: Response) => {
  const s = appSession(req, res);
  if (!s) return;
  const list = Array.isArray(req.body?.replies) ? req.body.replies : [];
  for (const r of list.slice(0, 20)) {
    if (!r || typeof r.id !== 'string') continue;
    deliverReply(s, {
      id: r.id, status: Number(r.status) || 502, headers: r.headers && typeof r.headers === 'object' ? r.headers : {},
      body_b64: typeof r.body_b64 === 'string' ? r.body_b64 : '', error: r.error ? String(r.error).slice(0, 300) : undefined,
    });
  }
  res.json({ data: { ok: true, status: s.status } });
});

assistPublicRouter.post('/end', (req: Request, res: Response) => {
  const s = appSession(req, res);
  if (!s) return;
  endSession(s, 'el cliente la terminó');
  res.json({ data: { ended: true } });
});

// ─── Puerto 8083: la página del router ─────────────────────────────────
function readCookie(req: Request, name: string): string {
  const raw = String(req.headers.cookie || '');
  for (const part of raw.split(/;\s*/)) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i) === name) return decodeURIComponent(part.slice(i + 1));
  }
  return '';
}

function page(res: Response, status: number, title: string, text: string) {
  res.status(status).type('html').send(
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<title>${title}</title><body style="font-family:system-ui,sans-serif;max-width:520px;margin:15vh auto;padding:0 20px;color:#334">` +
    `<h2>${title}</h2><p>${text}</p></body>`
  );
}

/**
 * Montado ANTES de helmet/cors/parsers (la página del router trae sus propios
 * scripts y formularios). nginx 8083 pasa todo a /api/assist-gw<uri original>.
 */
export async function assistGateway(req: Request, res: Response, _next: NextFunction) {
  try {
    const url = req.url || '/';
    if (url.startsWith('/__omni/enter')) {
      const t = new URL(url, 'http://x').searchParams.get('t') || '';
      const r = redeemTicket(t);
      if (!r) return page(res, 403, 'Enlace vencido', 'Vuelve a pulsar "Abrir router" en Omnisync.');
      res.setHeader('Set-Cookie', `${GW_COOKIE}=${encodeURIComponent(r.gwToken)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=1800`);
      res.setHeader('Cache-Control', 'no-store');
      return res.redirect(302, '/');
    }
    const s = sessionByGwToken(readCookie(req, GW_COOKIE));
    if (!s || !s.gateway) {
      return page(res, 401, 'Sin asistencia activa', 'La asistencia terminó o este navegador no la abrió. Vuelve a pulsar "Abrir router" en Omnisync.');
    }
    const body: Buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (body.length > MAX_BODY) return page(res, 413, 'Archivo muy grande', 'La asistencia no envía archivos de más de 8 MB.');
    const ourOrigin = `https://${req.headers['x-assist-host'] || req.headers.host}`;
    const reply: ProxyReply = await forwardToApp(s, {
      method: req.method,
      path: url,
      headers: requestHeadersForRouter(req.headers as any, s.gateway, ourOrigin),
      body_b64: body.length ? body.toString('base64') : '',
    });
    if (reply.error) return page(res, reply.status || 502, 'No se pudo llegar al router', reply.error);
    let out: Buffer = Buffer.from(reply.body_b64 || '', 'base64');
    // Algunos routers (Tenda) mandan sus archivos ya comprimidos aunque se pida
    // "identity". Se descomprimen aquí: el navegador recibe texto normal y se
    // pueden reescribir los enlaces a la IP del router.
    const enc = String(Object.entries(reply.headers || {}).find(([k]) => k.toLowerCase() === 'content-encoding')?.[1] || '').toLowerCase();
    let encodingKept = '';
    if (enc && enc !== 'identity' && out.length) {
      try {
        if (enc.includes('br')) out = zlib.brotliDecompressSync(out);
        else if (enc.includes('deflate')) {
          try { out = zlib.inflateSync(out); } catch { out = zlib.inflateRawSync(out); }
        } else if (enc.includes('gzip')) out = zlib.gunzipSync(out);
        else encodingKept = enc;
      } catch {
        encodingKept = enc; // no se pudo: se entrega tal cual con su cabecera
      }
    }
    const headers = rewriteResponseHeaders(reply.headers, s.gateway);
    if (encodingKept) headers['content-encoding'] = encodingKept;
    if (!encodingKept) out = rewriteBody(out, String(headers['content-type'] || ''), s.gateway);
    for (const [k, v] of Object.entries(headers)) res.setHeader(k, v as any);
    res.setHeader('Cache-Control', 'no-store');
    res.status(reply.status || 200).end(out);
  } catch (error: any) {
    if (!res.headersSent) page(res, 500, 'Error', String(error?.message || error));
  }
}
