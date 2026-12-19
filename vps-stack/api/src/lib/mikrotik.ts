/**
 * MikroTik REST API Client + Native API v6 support
 * Supports RouterOS v7 REST API and v6 via native binary protocol
 */
import { Socket } from 'net';
import * as tls from 'tls';
import * as crypto from 'crypto';

interface MikroTikConfig {
  host: string;
  port: number;
  username: string;
  password: string;
  useTls?: boolean;
}

function normalizePort(port: number | string): number {
  const normalized = typeof port === 'string' ? Number(port) : port;
  if (!Number.isFinite(normalized)) {
    throw new Error(`Puerto de MikroTik inválido: ${String(port)}`);
  }
  return normalized;
}

type NativeAuthMode = 'plain' | 'challenge-first';

const authCooldowns = new Map<string, number>();
const authFailureCounts = new Map<string, number>();
const AUTH_COOLDOWN_MS = 60_000;
const nativeApiQueues = new Map<string, Promise<void>>();


export function isAuthenticationError(error: Error): boolean {
  return /login failed|invalid user|invalid password|authentication failed|not logged in|cannot log in/i.test(error.message);
}

function authKey(config: MikroTikConfig): string {
  const passwordFingerprint = crypto.createHash('sha256').update(config.password).digest('hex').slice(0, 12);
  return `${config.host}:${config.port}:${config.username}:${passwordFingerprint}`;
}

/**
 * RouterOS puede rechazar autenticaciones válidas cuando varias pantallas y
 * cron jobs abren sesiones API al mismo router exactamente al mismo tiempo.
 * Serializar por dispositivo evita que un rechazo transitorio active el
 * cooldown global y parezca una contraseña incorrecta.
 */
async function serializeNativeApi<T>(config: MikroTikConfig, operation: () => Promise<T>): Promise<T> {
  const key = authKey(config);
  const previous = nativeApiQueues.get(key) || Promise.resolve();
  let release = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const queueTail = previous.catch(() => undefined).then(() => gate);
  nativeApiQueues.set(key, queueTail);

  await previous.catch(() => undefined);
  try {
    return await operation();
  } finally {
    release();
    if (nativeApiQueues.get(key) === queueTail) nativeApiQueues.delete(key);
  }
}

async function tryNativeApiWithFallback(
  config: MikroTikConfig,
  path: string,
  method: string = 'GET',
  body?: Record<string, unknown>
): Promise<unknown> {
  return serializeNativeApi(config, () => tryNativeApiWithFallbackUnlocked(config, path, method, body));
}

async function tryNativeApiWithFallbackUnlocked(
  config: MikroTikConfig,
  path: string,
  method: string = 'GET',
  body?: Record<string, unknown>
): Promise<unknown> {
  const port = normalizePort(config.port);
  const cooldownKey = authKey({ ...config, port });
  const blockedUntil = authCooldowns.get(cooldownKey) || 0;
  if (blockedUntil > Date.now()) {
    throw new Error('Credenciales MikroTik rechazadas. Corrige el usuario o la contraseña antes de reintentar.');
  }
  const tlsCandidates: boolean[] = [];

  if (typeof config.useTls === 'boolean') tlsCandidates.push(config.useTls);
  if (!tlsCandidates.includes(port === 8729)) tlsCandidates.push(port === 8729);
  if (!tlsCandidates.includes(false)) tlsCandidates.push(false);
  if (!tlsCandidates.includes(true)) tlsCandidates.push(true);

  const authModes: NativeAuthMode[] = ['plain', 'challenge-first'];

  let lastError: Error | null = null;
  let authFailures = 0;

  for (const authMode of authModes) {
    for (const useTls of tlsCandidates) {
      try {
        const result = await nativeApiCommand({ ...config, port, useTls }, path, method, body, authMode, 7000);
        authCooldowns.delete(cooldownKey);
        authFailureCounts.delete(cooldownKey);
        return result;
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
        // Una credencial rechazada no se arregla probando otro TLS, pero sí
        // puede resolverse con el otro modo de login (RouterOS v6 antiguo usa
        // challenge MD5). Por eso pasamos al siguiente modo en lugar de abortar.
        if (isAuthenticationError(lastError)) {
          authFailures++;
          break;
        }

        // La sesión ya autenticó y MikroTik respondió al comando. No pruebes
        // nuevamente con TLS u otro modo de login: eso genera falsos
        // "login failure" en el log y termina ocultando el error real de set.
        if (/MikroTik API error:|Fatal:/i.test(lastError.message)) {
          throw lastError;
        }
      }
    }
  }

  if (lastError && isAuthenticationError(lastError) && authFailures >= authModes.length) {
    const streak = (authFailureCounts.get(cooldownKey) || 0) + 1;
    authFailureCounts.set(cooldownKey, streak);
    // Solo enfriamos tras varios rechazos seguidos, para no bloquear la UI por
    // un rechazo transitorio de RouterOS ante conexiones simultáneas.
    if (streak >= 3) authCooldowns.set(cooldownKey, Date.now() + AUTH_COOLDOWN_MS);
    throw lastError;
  }

  throw lastError || new Error('No fue posible conectar por API nativa MikroTik');

}

// ─── REST API Client ─────────────────────────────────────

function isRetryableConnectionError(error: Error): boolean {
  const msg = error.message.toLowerCase();
  return (
    msg.includes('timeout') ||
    msg.includes('timed out') ||
    msg.includes('econnrefused') ||
    msg.includes('ehostunreach') ||
    msg.includes('enetunreach') ||
    msg.includes('econnreset') ||
    msg.includes('socket hang up') ||
    msg.includes('aborterror') ||
    msg.includes('connection closed') ||
    msg.includes('client network socket disconnected') ||
    msg.includes('before secure tls connection was established') ||
    msg.includes('self-signed certificate') ||
    msg.includes('wrong version number') ||
    msg.includes('ssl') ||
    msg.includes('tls')
  );
}

function isLikelyTlsNegotiationError(error: Error): boolean {
  const msg = error.message.toLowerCase();
  return (
    msg.includes('tls') ||
    msg.includes('ssl') ||
    msg.includes('certificate') ||
    msg.includes('before secure tls connection was established') ||
    msg.includes('wrong version number') ||
    msg.includes('self-signed')
  );
}

async function executeRestRequest(
  config: MikroTikConfig,
  path: string,
  method: string,
  body: Record<string, unknown> | undefined,
  useTls: boolean,
  timeoutMs = 15000
): Promise<unknown> {
  const protocol = useTls ? 'https' : 'http';
  const url = `${protocol}://${config.host}:${config.port}${path}`;
  const authString = Buffer.from(`${config.username}:${config.password}`).toString('base64');

  const options: RequestInit = {
    method,
    headers: {
      'Authorization': `Basic ${authString}`,
      'Content-Type': 'application/json',
    },
  };

  if (body && method !== 'GET') {
    options.body = JSON.stringify(body);
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  options.signal = controller.signal;

  if (useTls) {
    try {
      const { Agent } = require('undici');
      (options as any).dispatcher = new Agent({
        connect: { rejectUnauthorized: false },
      });
    } catch {
      // noop: en Node 20+ undici está disponible por defecto
    }
  }

  try {
    const response = await fetch(url, options);
    clearTimeout(timeout);

    if (!response.ok) {
      const text = await response.text();
      throw new Error(`MikroTik HTTP ${response.status}: ${text}`);
    }

    const contentType = response.headers.get('content-type') || '';
    if (contentType.includes('json')) {
      return await response.json();
    }

    const text = await response.text();
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  } catch (error: unknown) {
    clearTimeout(timeout);
    if (error instanceof Error && error.name === 'AbortError') {
      throw new Error(`MikroTik connection timeout (${timeoutMs}ms)`);
    }
    throw error;
  }
}

export async function mikrotikRequest(
  config: MikroTikConfig,
  path: string,
  method: string = 'GET',
  body?: Record<string, unknown>
): Promise<unknown> {
  const port = normalizePort(config.port);
  const normalizedConfig: MikroTikConfig = { ...config, port };

  if (isNativeApiPort(port)) {
    return tryNativeApiWithFallback(normalizedConfig, path, method, body);
  }

  const primaryUseTls = normalizedConfig.useTls ?? (port === 443 || port === 8729);

  try {
    return await executeRestRequest(normalizedConfig, path, method, body, primaryUseTls);
  } catch (primaryError) {
    const firstError = primaryError instanceof Error ? primaryError : new Error(String(primaryError));

    // No hacemos fallback para errores de credenciales/permisos.
    if (!isRetryableConnectionError(firstError) || /401|403/.test(firstError.message)) {
      throw firstError;
    }

    let lastError: Error = firstError;

    // Intento rápido: mismo puerto con protocolo opuesto (HTTP <-> HTTPS)
    try {
      return await executeRestRequest(normalizedConfig, path, method, body, !primaryUseTls, 8000);
    } catch (flipError) {
      lastError = flipError instanceof Error ? flipError : new Error(String(flipError));
    }

    // Fallback por puertos comunes
    const fallbackPorts = [443, 80, 8728, 8729, 8730];

    for (const fallbackPort of fallbackPorts) {
      if (fallbackPort === port) continue;

      const fallbackConfig: MikroTikConfig = {
        ...normalizedConfig,
        port: fallbackPort,
        useTls: fallbackPort === 443 || fallbackPort === 8729,
      };

      try {
        if (isNativeApiPort(fallbackPort)) {
          return await tryNativeApiWithFallback(fallbackConfig, path, method, body);
        }

        return await executeRestRequest(fallbackConfig, path, method, body, !!fallbackConfig.useTls, 8000);
      } catch (fallbackError) {
        lastError = fallbackError instanceof Error ? fallbackError : new Error(String(fallbackError));

        // Si es un error TLS en este puerto REST, intentamos protocolo opuesto una vez.
        if (!isNativeApiPort(fallbackPort) && isLikelyTlsNegotiationError(lastError)) {
          try {
            return await executeRestRequest(fallbackConfig, path, method, body, !fallbackConfig.useTls, 7000);
          } catch (oppositeProtocolError) {
            lastError = oppositeProtocolError instanceof Error
              ? oppositeProtocolError
              : new Error(String(oppositeProtocolError));
          }
        }
      }
    }

    throw new Error(`MikroTik no respondió en puerto ${port} ni en fallback automático. Último error: ${lastError.message}`);
  }
}


// ─── Native Binary API Client (v6/v6.x/v7 API port) ─────

/**
 * Convert a REST API path to native API command
 * e.g. /rest/system/resource -> /system/resource/print
 * e.g. /rest/interface -> /interface/print
 * e.g. /rest/ip/hotspot/active -> /ip/hotspot/active/print
 */
function restPathToNativeCommand(path: string, method: string): { command: string; idWords: string[] } {
  // Strip /rest prefix
  let cmd = path.replace(/^\/rest/, '');
  const idWords: string[] = [];

  // Extraer el ID interno (.id, ej. *1A) que en REST viaja en la URL pero
  // en la API nativa debe enviarse como atributo =.id=
  const segments = cmd.split('/').filter(Boolean).map((s) => {
    try { return decodeURIComponent(s); } catch { return s; }
  });
  const knownActions = new Set(['print', 'add', 'set', 'remove', 'enable', 'disable', 'getall']);
  const isId = (s?: string) => !!s && /^\*[0-9A-Fa-f]+$/.test(s);
  const last = segments[segments.length - 1];
  if (isId(last)) {
    idWords.push(`=.id=${segments.pop()}`);
  } else if (last && knownActions.has(last) && isId(segments[segments.length - 2])) {
    const action = segments.pop() as string;
    idWords.push(`=.id=${segments.pop()}`);
    segments.push(action);
  }
  cmd = '/' + segments.join('/');


  // Map HTTP methods to API actions
  if (method === 'GET' || method === 'get') {
    // GET = print
    if (!cmd.endsWith('/print')) cmd += '/print';
    if (idWords.length) {
      idWords[0] = `?.id=${idWords[0].split('=.id=')[1]}`;
    }
  } else if (method === 'POST' || method === 'post') {
    // POST with body usually = add; si la ruta ya termina en una acción
    // (make-static, enable, disable…) se ejecuta tal cual.
    if (!/\/(add|set|remove|make-static|enable|disable|reset-counters|monitor|monitor-traffic|ping|export|read|save|create-and-activate-profile)$/.test(cmd)) {
      cmd += idWords.length ? '/set' : '/add';
    }
  } else if (method === 'PUT' || method === 'put' || method === 'PATCH') {
    if (!cmd.endsWith('/set')) cmd += '/set';
  } else if (method === 'DELETE' || method === 'delete') {
    if (!cmd.endsWith('/remove')) cmd += '/remove';
  }

  return { command: cmd, idWords };
}


/**
 * Convert REST API body to native API attribute words
 * e.g. { name: "test", password: "123" } -> ["=name=test", "=password=123"]
 */
function bodyToApiWords(body?: Record<string, unknown>): string[] {
  if (!body) return [];
  const words: string[] = [];
  for (const [key, value] of Object.entries(body)) {
    if (value !== undefined && value !== null) {
      // Convert camelCase to kebab-case for MikroTik
      const apiKey = key.replace(/([A-Z])/g, '-$1').toLowerCase();
      words.push(`=${apiKey}=${String(value)}`);
    }
  }
  return words;
}

/**
 * Execute a command via native MikroTik API protocol
 * Automatically converts REST-style paths to native commands
 */
export async function nativeApiCommand(
  config: MikroTikConfig,
  path: string,
  method: string = 'GET',
  body?: Record<string, unknown>,
  authMode: NativeAuthMode = 'plain',
  timeoutMs = 15000
): Promise<unknown> {
  const { command, idWords } = restPathToNativeCommand(path, method);
  const attrWords = [...idWords, ...bodyToApiWords(body)];

  const sentences = await nativeApiExecute(config, command, attrWords, timeoutMs, authMode);

  
  // Parse response sentences into objects
  const results: Record<string, string>[] = [];
  for (const sentence of sentences) {
    if (sentence.type === '!re') {
      results.push(sentence.attrs);
    } else if (sentence.type === '!trap') {
      const msg = sentence.attrs['message'] || 'Unknown error';
      throw new Error(`MikroTik API error: ${msg}`);
    }
  }
  
  return results;
}

interface ApiSentence {
  type: string; // !re, !done, !trap, !fatal
  attrs: Record<string, string>;
}

/**
 * Low-level native API execution
 */
function nativeApiExecute(
  config: MikroTikConfig,
  command: string,
  extraWords: string[] = [],
  timeoutMs = 15000,
  authMode: NativeAuthMode = 'plain'
): Promise<ApiSentence[]> {
  return new Promise((resolve, reject) => {
    const useTls = config.useTls ?? config.port === 8729;
    let socket: Socket;
    let settled = false;
    let buffer = Buffer.alloc(0);
    let loginDone = false;
    let challengeRequested = false;
    let plainFallbackSent = false;
    const sentences: ApiSentence[] = [];

    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket.destroy(); } catch {}
      if (err) reject(err);
      else resolve(sentences);
    };

    const timer = setTimeout(() => finish(new Error('MikroTik API timeout')), timeoutMs);

    const sendSentence = (words: string[]) => {
      const chunks: Buffer[] = [];
      for (const word of words) {
        const wb = Buffer.from(word, 'utf-8');
        chunks.push(encodeLength(wb.length));
        chunks.push(wb);
      }
      chunks.push(Buffer.from([0])); // end of sentence
      socket.write(Buffer.concat(chunks));
    };

    const sendLogin = () => {
      if (authMode === 'challenge-first') {
        sendSentence(['/login']);
        return;
      }
      sendSentence(['/login', `=name=${config.username}`, `=password=${config.password}`]);
    };

    const sendLoginChallenge = (challenge: string) => {
      // MD5 challenge-response for older RouterOS
      const challengeBuf = Buffer.from(challenge, 'hex');
      const hash = crypto.createHash('md5');
      hash.update(Buffer.from([0]));
      hash.update(Buffer.from(config.password, 'utf-8'));
      hash.update(challengeBuf);
      const response = '00' + hash.digest('hex');
      sendSentence(['/login', `=name=${config.username}`, `=response=${response}`]);
    };

    const sendPlainLogin = () => {
      sendSentence(['/login', `=name=${config.username}`, `=password=${config.password}`]);
    };

    const sendCommand = () => {
      sendSentence([command, ...extraWords]);
    };

    const processBuffer = () => {
      while (buffer.length > 0) {
        const result = tryReadSentence();
        if (!result) break;

        const { sentence, bytesConsumed } = result;
        buffer = buffer.slice(bytesConsumed);

        if (!loginDone) {
          // Handle login response
          if (sentence.type === '!done') {
            const challenge = sentence.attrs['ret'];

            if (challenge) {
              challengeRequested = true;
              sendLoginChallenge(challenge);
              continue;
            }

            // Some routers may not return challenge when doing /login only.
            // Fall back to plain credentials once.
            if (authMode === 'challenge-first' && !plainFallbackSent && !challengeRequested) {
              plainFallbackSent = true;
              sendPlainLogin();
              continue;
            }

            // Login successful, send actual command
            loginDone = true;
            sendCommand();
          } else if (sentence.type === '!trap' || sentence.type === '!fatal') {
            const message = sentence.attrs['message'] || 'unknown';
            finish(new Error(`Login failed (${authMode}): ${message}`));
            return;
          }
        } else {
          // Command response
          if (sentence.type === '!re') {
            sentences.push(sentence);
          } else if (sentence.type === '!done') {
            finish();
            return;
          } else if (sentence.type === '!trap') {
            sentences.push(sentence);
            // Don't finish yet - wait for !done
          } else if (sentence.type === '!fatal') {
            finish(new Error(`Fatal: ${sentence.attrs['message'] || 'unknown'}`));
            return;
          }
        }
      }
    };

    const tryReadSentence = (): { sentence: ApiSentence; bytesConsumed: number } | null => {
      let offset = 0;
      const words: string[] = [];

      while (offset < buffer.length) {
        const lenResult = decodeLength(buffer, offset);
        if (!lenResult) return null; // incomplete
        
        const { length: wordLen, bytesRead } = lenResult;
        offset += bytesRead;

        if (wordLen === 0) {
          // End of sentence
          if (words.length === 0) continue;
          
          const type = words[0];
          const attrs: Record<string, string> = {};
          for (let i = 1; i < words.length; i++) {
            const w = words[i];
            if (w.startsWith('=')) {
              const eqIdx = w.indexOf('=', 1);
              if (eqIdx > 0) {
                attrs[w.substring(1, eqIdx)] = w.substring(eqIdx + 1);
              }
            }
          }
          return { sentence: { type, attrs }, bytesConsumed: offset };
        }

        if (offset + wordLen > buffer.length) return null; // incomplete
        
        words.push(buffer.slice(offset, offset + wordLen).toString('utf-8'));
        offset += wordLen;
      }

      return null; // incomplete
    };

    const onConnect = () => {
      sendLogin();
    };

    const onData = (data: Buffer) => {
      buffer = Buffer.concat([buffer, data]);
      processBuffer();
    };

    const onError = (err: Error) => {
      finish(err);
    };

    if (useTls) {
      socket = tls.connect({ host: config.host, port: config.port, rejectUnauthorized: false }, onConnect);
    } else {
      socket = new Socket();
      socket.connect(config.port, config.host, onConnect);
    }

    socket.on('data', onData);
    socket.on('error', onError);
    socket.on('timeout', () => {
      finish(new Error(`MikroTik API socket timeout (${authMode})`));
    });
    socket.on('close', () => {
      if (!settled) finish(new Error('Connection closed'));
    });
    socket.setTimeout(timeoutMs);
  });
}

// ─── Encoding/Decoding helpers ───────────────────────────

/** Encode MikroTik API word length prefix */
function encodeLength(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len]);
  if (len < 0x4000) return Buffer.from([0x80 | (len >> 8), len & 0xff]);
  if (len < 0x200000) return Buffer.from([0xc0 | (len >> 16), (len >> 8) & 0xff, len & 0xff]);
  if (len < 0x10000000) return Buffer.from([0xe0 | (len >> 24), (len >> 16) & 0xff, (len >> 8) & 0xff, len & 0xff]);
  return Buffer.from([0xf0, (len >> 24) & 0xff, (len >> 16) & 0xff, (len >> 8) & 0xff, len & 0xff]);
}

/** Decode MikroTik API word length prefix */
function decodeLength(buf: Buffer, offset: number): { length: number; bytesRead: number } | null {
  if (offset >= buf.length) return null;
  
  const b = buf[offset];
  
  if ((b & 0x80) === 0) {
    return { length: b, bytesRead: 1 };
  }
  
  if ((b & 0xc0) === 0x80) {
    if (offset + 1 >= buf.length) return null;
    return { length: ((b & 0x3f) << 8) | buf[offset + 1], bytesRead: 2 };
  }
  
  if ((b & 0xe0) === 0xc0) {
    if (offset + 2 >= buf.length) return null;
    return { length: ((b & 0x1f) << 16) | (buf[offset + 1] << 8) | buf[offset + 2], bytesRead: 3 };
  }
  
  if ((b & 0xf0) === 0xe0) {
    if (offset + 3 >= buf.length) return null;
    return { length: ((b & 0x0f) << 24) | (buf[offset + 1] << 16) | (buf[offset + 2] << 8) | buf[offset + 3], bytesRead: 4 };
  }
  
  if (offset + 4 >= buf.length) return null;
  return { length: (buf[offset + 1] << 24) | (buf[offset + 2] << 16) | (buf[offset + 3] << 8) | buf[offset + 4], bytesRead: 5 };
}

// ─── Utility functions ──────────────────────────────────

/**
 * Test MikroTik native API login (v6 protocol on ports 8728/8729/8730+)
 */
export function testNativeApiLogin(
  host: string,
  port: number,
  username: string,
  password: string,
  timeoutMs = 10000
): Promise<{ success: boolean; error?: string }> {
  return new Promise((resolve) => {
    const useTls = port === 8729;
    let socket: Socket;
    let settled = false;
    let buffer = Buffer.alloc(0);

    const finish = (result: { success: boolean; error?: string }) => {
      if (settled) return;
      settled = true;
      try { socket.destroy(); } catch {}
      resolve(result);
    };

    const timer = setTimeout(() => finish({ success: false, error: 'Timeout de conexión API nativa' }), timeoutMs);

    const onConnect = () => {
      const words = [`/login`, `=name=${username}`, `=password=${password}`];
      const chunks: Buffer[] = [];
      for (const word of words) {
        const wb = Buffer.from(word, 'utf-8');
        chunks.push(encodeLength(wb.length));
        chunks.push(wb);
      }
      chunks.push(Buffer.from([0]));
      socket.write(Buffer.concat(chunks));
    };

    const onData = (data: Buffer) => {
      buffer = Buffer.concat([buffer, data]);
      const str = buffer.toString('utf-8');
      if (str.includes('!done')) {
        clearTimeout(timer);
        finish({ success: true });
      } else if (str.includes('!trap')) {
        clearTimeout(timer);
        const msgMatch = str.match(/=message=([^\x00]+)/);
        finish({ success: false, error: msgMatch ? msgMatch[1] : 'Login rechazado por el router' });
      }
    };

    const onError = (err: Error) => {
      clearTimeout(timer);
      finish({ success: false, error: err.message });
    };

    if (useTls) {
      socket = tls.connect({ host, port, rejectUnauthorized: false }, onConnect);
    } else {
      socket = new Socket();
      socket.connect(port, host, onConnect);
    }

    socket.on('data', onData);
    socket.on('error', onError);
    socket.on('timeout', () => { clearTimeout(timer); finish({ success: false, error: 'Socket timeout' }); });
    socket.setTimeout(timeoutMs);
  });
}

/** Check if a port is likely a native MikroTik API port */
/**
 * API nativa de RouterOS en cualquier puerto (antenas con la API en un puerto
 * propio). mikrotikRequest decide por número de puerto y con uno no estándar
 * intentaría REST.
 */
export function mikrotikNativeRequest(
  config: MikroTikConfig,
  path: string,
  method: string = 'GET',
  body?: Record<string, unknown>
): Promise<unknown> {
  return tryNativeApiWithFallback({ ...config, port: normalizePort(config.port) }, path, method, body);
}

export function isNativeApiPort(port: number | string): boolean {
  const normalizedPort = typeof port === 'string' ? Number(port) : port;
  return Number.isFinite(normalizedPort)
    && (normalizedPort === 8728 || normalizedPort === 8729 || (normalizedPort >= 8730 && normalizedPort <= 8799));
}

function normalizeStringParam(value: string | string[] | undefined, paramName: string): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && typeof value[0] === 'string') return value[0];
  throw new Error(`Parámetro inválido: ${paramName}`);
}

export async function getDeviceConfig(pool: any, mikrotikIdParam: string | string[]): Promise<MikroTikConfig> {
  const mikrotikId = normalizeStringParam(mikrotikIdParam, 'mikrotikId');

  const { rows } = await pool.query(
    'SELECT host, port, username, password FROM mikrotik_devices WHERE id = $1',
    [mikrotikId]
  );

  if (!rows[0]) throw new Error('Dispositivo no encontrado');

  const port = normalizePort(rows[0].port);

  return {
    host: rows[0].host,
    port,
    username: rows[0].username,
    password: rows[0].password,
  };
}

/**
 * Try multiple connection strategies for MikroTik REST API
 */
export async function mikrotikRequestWithFallback(
  config: MikroTikConfig,
  path: string,
  method: string = 'GET',
  body?: Record<string, unknown>
): Promise<{ data: unknown; usedConfig: { protocol: string; port: number } }> {
  // If native port, use native API directly
  if (isNativeApiPort(config.port)) {
    const data = await tryNativeApiWithFallback(config, path, method, body);
    return { data, usedConfig: { protocol: 'native-api', port: normalizePort(config.port) } };
  }

  const strategies: Array<{ useTls: boolean; port: number; label: string }> = [];

  strategies.push({ useTls: true, port: config.port, label: `HTTPS:${config.port}` });
  strategies.push({ useTls: false, port: config.port, label: `HTTP:${config.port}` });

  const fallbackPorts = [443, 80, 8728, 8729];
  for (const port of fallbackPorts) {
    if (port === config.port) continue;
    const t = port === 443 || port === 8729;
    strategies.push({ useTls: t, port, label: `${t ? 'HTTPS' : 'HTTP'}:${port}` });
  }

  let lastError: Error | null = null;

  for (const strategy of strategies) {
    try {
      const data = await mikrotikRequest(
        { ...config, port: strategy.port, useTls: strategy.useTls },
        path, method, body
      );
      return {
        data,
        usedConfig: { protocol: strategy.useTls ? 'https' : 'http', port: strategy.port },
      };
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
      const msg = lastError.message.toLowerCase();
      if (msg.includes('401') || msg.includes('403')) throw lastError;
    }
  }

  throw lastError || new Error('Todas las estrategias de conexión fallaron');
}
