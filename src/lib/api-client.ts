/**
 * VPS API Client - Configurable HTTP client for the self-hosted VPS backend.
 * Replaces Supabase client calls with direct API calls to the VPS.
 * 
 * Configure the API_BASE_URL via environment variable or localStorage.
 */

const normalizeApiBaseUrl = (url: string): string => {
  const trimmed = url.trim().replace(/\/$/, '');
  if (!trimmed) return '/api';

  // Si solo pasan host/base, forzamos sufijo /api
  if (/\/api$/i.test(trimmed)) return trimmed;
  return `${trimmed}/api`;
};

const getBaseUrl = (): string => {
  // Priority: 1) env var, 2) localStorage, 3) same-origin /api
  const envBase = import.meta.env.VITE_API_BASE_URL;
  if (envBase) return normalizeApiBaseUrl(envBase);

  const storedBase = localStorage.getItem('vps_api_url');
  if (storedBase) return normalizeApiBaseUrl(storedBase);

  return '/api';
};

export const setApiBaseUrl = (url: string) => {
  localStorage.setItem('vps_api_url', normalizeApiBaseUrl(url));
};

export const getApiBaseUrl = () => getBaseUrl();

// Token management
const TOKEN_KEY = 'vps_auth_token';
const USER_KEY = 'vps_auth_user';

export const getToken = (): string | null => localStorage.getItem(TOKEN_KEY);
export const setToken = (token: string) => localStorage.setItem(TOKEN_KEY, token);
export const clearToken = () => {
  localStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(USER_KEY);
};

/**
 * Añade el token a una URL del proxy web (iframe o pestaña nueva), donde el
 * navegador no puede enviar la cabecera Authorization.
 */
export const withAuthToken = (path?: string | null): string => {
  if (!path) return '';
  const token = getToken();
  if (!token) return path;
  return `${path}${path.includes('?') ? '&' : '?'}token=${encodeURIComponent(token)}`;
};

/**
 * URL de los escritorios remotos (KasmVNC). Van en puerto dedicado porque
 * KasmVNC usa rutas absolutas y no funciona bajo un subpath (/browser/).
 */
export const remoteDesktopUrl = (
  port: number | 'browser' | 'winbox',
  creds?: { user?: string; password?: string } | null,
): string => {
  const p = typeof port === 'number' ? port : port === 'winbox' ? 8082 : 8081;
  const host = window.location.hostname;
  // KasmVNC sólo funciona en contexto seguro: los escritorios se sirven por HTTPS
  // (certificado autofirmado; la primera vez hay que aceptar el aviso del navegador).
  // Cada usuario tiene su propio escritorio con credenciales temporales.
  const auth =
    creds?.user && creds?.password
      ? `${encodeURIComponent(creds.user)}:${encodeURIComponent(creds.password)}@`
      : '';
  // Barra de control y gestos táctiles activos: en celular permite pellizcar
  // para zoom, arrastrar para desplazar y abrir el teclado en pantalla.
  const base =
    `https://${auth}${host}:${p}/?autoconnect=true&reconnect=true&reconnect_delay=1000` +
    `&resize=scale&quality=4&compression=9&show_control_bar=true&show_dot=true` +
    `&toolbar=true&clipboard_up=true&clipboard_down=true&enable_perf_stats=false`;
  return auth ? base : withAuthToken(base);

};

/** ¿El visor se está abriendo desde un celular/tablet táctil? */
export const isMobileDevice = (): boolean => {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  return /Android|iPhone|iPad|iPod|Mobile|Silk|Kindle/i.test(ua) ||
    (typeof window !== 'undefined' && window.matchMedia?.('(pointer: coarse)').matches && window.innerWidth < 1024);
};

/**
 * Variante MÓVIL del escritorio remoto (Android/iPhone). No toca la versión de
 * escritorio: usa el mismo KasmVNC pero con la resolución adaptada al celular,
 * gestos táctiles, barra de control siempre visible y teclado en pantalla.
 */
export const remoteDesktopMobileUrl = (
  port: number | 'browser' | 'winbox' = 'browser',
): string => {
  const p = typeof port === 'number' ? port : port === 'winbox' ? 8082 : 8081;
  const host = window.location.hostname;
  const base =
    `https://${host}:${p}/?autoconnect=true&reconnect=true&reconnect_delay=1000` +
    // resize=scale: el escritorio (que arranca en resolución de celular) se
    // ajusta a la pantalla y permite pellizcar para acercar/alejar.
    `&resize=scale&quality=3&compression=9&video_quality=1` +
    // Barra de control, puntito de gestos y teclado en pantalla siempre a mano.
    `&show_control_bar=true&show_dot=true&toolbar=true&keyboard=true` +
    // Cursor y gestos táctiles nativos de KasmVNC (arrastrar = desplazar,
    // pellizcar = zoom, doble toque = clic).
    `&cursor_alphacrop=false&local_cursor=true&idle_disconnect=false` +
    `&clipboard_up=true&clipboard_down=true&enable_perf_stats=false`;
  return withAuthToken(base);
};


/** Visor interno con controles táctiles (zoom, teclado, pantalla completa). */
export const remoteDesktopViewerUrl = (
  port: number | 'browser' | 'winbox',
  title?: string,
  creds?: { user?: string; password?: string } | null,
): string => {
  const p = typeof port === 'number' ? port : port === 'winbox' ? 8082 : 8081;
  const q = new URLSearchParams({ port: String(p) });
  if (title) q.set('title', title);
  if (creds?.user) q.set('u', creds.user);
  if (creds?.password) q.set('p', creds.password);
  return `/vnc?${q.toString()}`;
};

export const getStoredUser = () => {
  const raw = localStorage.getItem(USER_KEY);
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
};

export const setStoredUser = (user: any) => {
  localStorage.setItem(USER_KEY, JSON.stringify(user));
};

// Generic fetch wrapper
interface ApiOptions {
  method?: string;
  body?: any;
  headers?: Record<string, string>;
  noAuth?: boolean;
  timeoutMs?: number;
}

export class ApiError extends Error {
  status: number;
  data: any;
  constructor(message: string, status: number, data?: any) {
    super(message);
    this.status = status;
    this.data = data;
    this.name = 'ApiError';
  }
}

export const api = async <T = any>(
  endpoint: string,
  options: ApiOptions = {}
): Promise<T> => {
  const { method = 'GET', body, headers = {}, noAuth = false, timeoutMs = method === 'GET' ? 15000 : 30000 } = options;
  const baseUrl = getBaseUrl();
  const url = `${baseUrl}${endpoint}`;

  const reqHeaders: Record<string, string> = {
    'Content-Type': 'application/json',
    ...headers,
  };

  if (!noAuth) {
    const token = getToken();
    if (token) {
      reqHeaders['Authorization'] = `Bearer ${token}`;
    }
  }

  const config: RequestInit = {
    method,
    headers: reqHeaders,
  };

  if (body && method !== 'GET') {
    config.body = JSON.stringify(body);
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

  let response: Response;
  try {
    response = await fetch(url, {
      ...config,
      signal: controller.signal,
    });
  } catch (error: any) {
    if (error?.name === 'AbortError') {
      throw new ApiError(
        `La solicitud tardó demasiado (${Math.ceil(timeoutMs / 1000)}s). Verifica la conexión del servidor.`,
        408
      );
    }
    throw new ApiError(error?.message || 'Error de conexión con la API', 0);
  } finally {
    clearTimeout(timeoutId);
  }

  if (!response.ok) {
    let errorData: any;
    try { errorData = await response.json(); } catch { errorData = null; }

    const isMissingLocalApi = response.status === 404 && baseUrl === '/api';
    const message = isMissingLocalApi
      ? 'API VPS no encontrada en este dominio. Configura la URL de tu VPS para continuar.'
      : (errorData?.error || errorData?.message || `Error ${response.status}`);

    throw new ApiError(message, response.status, errorData);
  }

  // Handle empty responses
  const text = await response.text();
  if (!text) return {} as T;

  try {
    return JSON.parse(text) as T;
  } catch {
    return text as T;
  }
};

// Convenience methods
export const apiGet = <T = any>(endpoint: string, options?: Omit<ApiOptions, 'method'>) =>
  api<T>(endpoint, { ...options, method: 'GET' });

export const apiPost = <T = any>(endpoint: string, body?: any, options?: Omit<ApiOptions, 'method' | 'body'>) =>
  api<T>(endpoint, { ...options, method: 'POST', body });

export const apiPut = <T = any>(endpoint: string, body?: any, options?: Omit<ApiOptions, 'method' | 'body'>) =>
  api<T>(endpoint, { ...options, method: 'PUT', body });

export const apiDelete = <T = any>(endpoint: string, options?: Omit<ApiOptions, 'method'>) =>
  api<T>(endpoint, { ...options, method: 'DELETE' });

// ─── Auth API ─────────────────────────────────────────────
export const authApi = {
  login: (email: string, password: string) =>
    apiPost<{ token: string; user: any }>('/auth/login', { email, password }, { noAuth: true }),

  signup: (email: string, password: string, fullName: string) =>
    apiPost<{ token: string; user: any }>('/auth/register', { email, password, full_name: fullName }, { noAuth: true }),

  me: () => apiGet<{ user: any }>('/auth/me'),

  /** Envía el correo con el enlace para crear una nueva contraseña. */
  forgotPassword: (email: string) =>
    apiPost<{ success: boolean; message?: string }>(
      '/auth/forgot-password',
      { email, origin: window.location.origin },
      { noAuth: true },
    ),

  /** Guarda la nueva contraseña usando el token del correo. */
  resetPassword: (token: string, password: string) =>
    apiPost<{ success: boolean }>('/auth/reset-password', { token, password }, { noAuth: true }),

  /** Cambio de contraseña del usuario con sesión activa. */
  changePassword: (currentPassword: string, newPassword: string) =>
    apiPost<{ success: boolean }>('/auth/change-password', {
      current_password: currentPassword,
      new_password: newPassword,
    }),
};

// ─── Correo (SMTP) por ISP o global del sistema ───────────
export const mailApi = {
  getSettings: async () =>
    unwrapData<any>(await apiGet<any>('/mail/settings')),
  saveSettings: async (payload: any) =>
    unwrapData<any>(await apiPut<any>('/mail/settings', payload)),
  test: (to: string) =>
    apiPost<any>('/mail/test', { to }),
};

// ─── Dominio propio y certificado HTTPS (solo super admin) ─
export const sslApi = {
  get: async () => unwrapData<any>(await apiGet<any>('/ssl')),
  check: async (domain: string) => unwrapData<any>(await apiPost<any>('/ssl/check', { domain })),
  issue: async (domain: string, email?: string) =>
    unwrapData<any>(await apiPost<any>('/ssl/issue', { domain, email })),
};

// ─── Antenas de clientes por sede (SSH) ─────────
export const cpeApi = {
  credentials: async (mikrotikId: string) => unwrapArray<any>(await apiGet<any>(`/cpe/${mikrotikId}/credentials`)),
  saveCredentials: async (mikrotikId: string, data: { brand: string; username: string; ssh_port?: number; api_port?: number; web_port?: number | null; add_password?: string; clear_passwords?: boolean }) =>
    apiPut<any>(`/cpe/${mikrotikId}/credentials`, data),
  /** Contadores de clientes de una sede, o de todas las sedes visibles. */
  summary: async (mikrotikId: string) => unwrapData<any>(await apiGet<any>(`/cpe/${mikrotikId}/summary`)),
  summaryAll: async () => unwrapData<any>(await apiGet<any>(`/cpe/summary`)),
  /** Clientes de la sede: sesiones PPPoE o concesiones DHCP. */
  list: async (mikrotikId: string, kind: "pppoe" | "dhcp" = "pppoe") =>
    unwrapData<any>(await apiGet<any>(`/cpe/${mikrotikId}/cpes?kind=${kind}`)),
  /** Prueba cada forma de entrar (API, SSH, web) a una antena por su IP. */
  probe: async (mikrotikId: string, ip: string) => unwrapData<any>(await apiPost<any>(`/cpe/${mikrotikId}/probe`, { ip })),
  startJob: async (mikrotikId: string, body: { action: string; targets: any[]; new_password?: string; allow_from?: string; webfig_port?: number }) =>
    unwrapData<any>(await apiPost<any>(`/cpe/${mikrotikId}/jobs`, body)),
  job: async (mikrotikId: string, jobId: string) => unwrapData<any>(await apiGet<any>(`/cpe/${mikrotikId}/jobs/${jobId}`)),
  jobs: async (mikrotikId: string) => unwrapArray<any>(await apiGet<any>(`/cpe/${mikrotikId}/jobs`)),
};

// ─── Seguridad del servidor (fail2ban SSH, solo superadmin) ─────────
export const securityApi = {
  fail2ban: async () => unwrapData<any>(await apiGet<any>('/security/fail2ban')),
  setFail2ban: async (enabled: boolean, admin_ips: string) =>
    unwrapData<any>(await apiPost<any>('/security/fail2ban', { enabled, admin_ips })),
  unban: async (ip: string) => apiPost<any>('/security/fail2ban/unban', { ip }),
};

// ─── Copias de seguridad (ISP y sistema completo) ─────────
export const backupApi = {
  list: async () => unwrapArray<any>(await apiGet<any>('/backup')),
  runTenant: async (tenantId?: string) =>
    unwrapData<any>(await apiPost<any>('/backup/tenant', tenantId ? { tenant_id: tenantId } : {})),
  runSystem: async () => unwrapData<any>(await apiPost<any>('/backup/system', {})),
  /** Clave que cifra la configuración del servidor dentro de la copia total. */
  systemKey: async () => unwrapData<any>(await apiGet<any>('/backup/system-key')),
  setSystemKey: async (passphrase: string) => unwrapData<any>(await apiPost<any>('/backup/system-key', { passphrase })),
  remove: (filename: string) => apiDelete(`/backup/${encodeURIComponent(filename)}`),
  downloadUrl: (filename: string) =>
    `${getApiBaseUrl()}/backup/download/${encodeURIComponent(filename)}?token=${encodeURIComponent(getToken() || '')}`,

  // Restauración
  restore: async (filename: string) =>
    unwrapData<any>(await apiPost<any>(`/backup/restore/${encodeURIComponent(filename)}`, {})),
  restoreUpload: async (file: File) => {
    const form = new FormData();
    form.append('file', file);
    const res = await fetch(`${getApiBaseUrl()}/backup/restore-upload`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${getToken() || ''}` },
      body: form,
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error((json as any)?.error || 'No se pudo restaurar la copia');
    return unwrapData<any>(json);
  },

  // Dropbox
  getSettings: async () => unwrapData<any>(await apiGet<any>('/backup/settings')),
  saveSettings: async (settings: any) => unwrapData<any>(await apiPut<any>('/backup/settings', settings)),
  testSettings: async () => unwrapData<any>(await apiPost<any>('/backup/settings/test', {})),
  remoteList: async () => unwrapArray<any>(await apiGet<any>('/backup/remote')),
  pushRemote: async (filename: string) =>
    unwrapData<any>(await apiPost<any>(`/backup/remote/${encodeURIComponent(filename)}`, {})),
  pullRemote: async (filename: string) =>
    unwrapData<any>(await apiPost<any>(`/backup/remote/${encodeURIComponent(filename)}/pull`, {})),
};


// Helpers para normalizar respuestas del backend VPS
const unwrapData = <T = any>(payload: any): T => {
  if (payload && typeof payload === 'object' && 'data' in payload) {
    return payload.data as T;
  }
  return payload as T;
};

const unwrapArray = <T = any>(payload: any): T[] => {
  const data = unwrapData<any>(payload);
  return Array.isArray(data) ? data : [];
};

const getSelectedMikrotikId = () => localStorage.getItem('mikrotik_device_id');

// ─── Devices API ──────────────────────────────────────────
export const devicesApi = {
  list: async () => unwrapArray(await apiGet<any>('/devices')),
  get: async (id: string) => unwrapData(await apiGet<any>(`/devices/${id}`)),
  create: async (device: any) => unwrapData(await apiPost('/devices', device)),
  update: async (id: string, device: any) => unwrapData(await apiPut(`/devices/${id}`, device)),
  delete: (id: string) => apiDelete(`/devices/${id}`),
  testConnection: (id: string) => apiPost<any>(`/devices/${id}/connect`),
  diagnoseConnection: (id: string) => apiPost<any>(`/devices/${id}/connect/diagnose`),
};

// ─── PPPoE: usuarios y contraseña global por ISP ──────────
export const pppoeApi = {
  secrets: async (mikrotikId: string) => unwrapArray(await apiGet<any>(`/pppoe/${mikrotikId}/secrets`)),
  active: async (mikrotikId: string) => unwrapArray(await apiGet<any>(`/pppoe/${mikrotikId}/active`)),
  profiles: async (mikrotikId: string) => unwrapArray(await apiGet<any>(`/pppoe/${mikrotikId}/profiles`)),
  getSettings: async (mikrotikId: string) => unwrapData<any>(await apiGet<any>(`/pppoe/${mikrotikId}/settings`)),
  saveSettings: async (mikrotikId: string, payload: any) =>
    unwrapData<any>(await apiPut<any>(`/pppoe/${mikrotikId}/settings`, payload)),
  createUsers: async (mikrotikId: string, users: any[]) =>
    unwrapData<any>(await apiPost<any>(`/pppoe/${mikrotikId}/users`, { users })),
  deleteSecret: (mikrotikId: string, secretId: string) =>
    apiDelete(`/pppoe/${mikrotikId}/secrets/${encodeURIComponent(secretId)}`),
  audit: async (mikrotikId: string) => unwrapArray(await apiGet<any>(`/pppoe/${mikrotikId}/audit`)),
  logShare: (mikrotikId: string, usernames: string[], via: string) =>
    apiPost<any>(`/pppoe/${mikrotikId}/audit/share`, { usernames, via }).catch(() => null),
};


// ─── Permisos por usuario dentro del ISP ──────────────────
export const permissionsApi = {
  forUser: async (userId: string) => unwrapData<any>(await apiGet<any>(`/isp/user-permissions/${userId}`)),
  saveForUser: async (userId: string, permissions: any[]) =>
    unwrapData<any>(await apiPut<any>(`/isp/user-permissions/${userId}`, { permissions })),
  resetForUser: async (userId: string) => apiDelete<any>(`/isp/user-permissions/${userId}`),
};


// ─── System API ───────────────────────────────────────────
export const systemApi = {
  resources: async (mikrotikId: string) => unwrapData(await apiGet<any>(`/system/${mikrotikId}/resource`)),
  interfaces: async (mikrotikId: string) => unwrapArray(await apiGet<any>(`/system/${mikrotikId}/interfaces`)),
  testConnection: (mikrotikId: string) => apiPost<any>(`/devices/${mikrotikId}/connect`),
};

// ─── Users/Admin API ──────────────────────────────────────
export const usersApi = {
  list: async () => unwrapArray(await apiGet<any>('/auth/users')),
  updateRole: (userId: string, role: string) => apiPut(`/auth/users/${userId}/role`, { role }),
  delete: (userId: string) => apiDelete(`/auth/users/${userId}`),
  createUser: async (data: any) => apiPost('/auth/users', data),
};


// ─── Cloudflare Tunnel API (estilo Stream Player Pro) ─────
export const vpsApi = {
  tunnelStatus: () => apiGet<any>('/system/tunnel/status'),
  tunnelInstall: () => apiPost<any>('/system/tunnel/install'),
  tunnelStart: (port?: number) => apiPost<any>('/system/tunnel/start', { port: port || 80 }),
  tunnelStop: () => apiPost<any>('/system/tunnel/stop'),

  // Compatibilidad con componentes que esperan cloudflare_config de DB
  getCloudflareConfig: async (_mikrotikId: string) => {
    const status = await apiGet<any>('/system/tunnel/status');
    return {
      id: 'quick-tunnel',
      mode: 'free',
      is_active: status?.status === 'running',
      tunnel_url: status?.url || null,
      tunnel_name: null,
      domain: null,
      api_token: null,
      status: status?.status || 'stopped',
      installed: status?.installed || false,
      error: status?.error || null,
    };
  },
  updateCloudflareConfig: async (_config: any) => {
    throw new Error('El modo Pro de Cloudflare aún no está disponible en esta instalación VPS');
  },
  tunnelAgent: (mikrotikId: string, action: string, params?: any) => apiPost('/system/tunnel/agent', { mikrotik_id: mikrotikId, action, ...params }),
  status: async (mikrotikId: string) => unwrapData(await apiGet<any>(`/system/vps/status?mikrotik_id=${mikrotikId}`)),
  docker: (mikrotikId: string, action: string, service?: string) => apiPost('/system/vps/docker', { mikrotik_id: mikrotikId, action, service }),
};

// ─── Monitor de red (ping por MikroTik + alertas Telegram) ─
export const monitorApi = {
  status: async () => unwrapData<any>(await apiGet<any>('/monitor/status')),
  ports: async () => unwrapArray<any>(await apiGet<any>('/monitor/ports')),
  history: async (mikrotikId: string, hours = 24) =>
    unwrapArray<any>(await apiGet<any>(`/monitor/${mikrotikId}/history?hours=${hours}`)),
  settings: async () => unwrapData<any>(await apiGet<any>('/monitor/settings')),
  saveSettings: async (data: { enabled: boolean; telegram_token?: string; telegram_chat: string; rtt_ms: number; loss_pct: number }) =>
    unwrapData<any>(await apiPut<any>('/monitor/settings', data)),
  test: async () => unwrapData<any>(await apiPost<any>('/monitor/settings/test', {})),
  detectChat: async (telegram_token?: string) =>
    unwrapArray<any>(await apiPost<any>('/monitor/settings/detect-chat', telegram_token ? { telegram_token } : {})),
};

// ─── Respaldos de configuración y cambios de los MikroTik ───────────
/** Programa de Windows para antenas: archivos, asignación por técnico y antenas vistas. */
export const antennaSetupApi = {
  get: async () => unwrapData<any>(await apiGet<any>('/antenna-setup')),
  upload: async (kind: 'config' | 'firmware', brand: string, file: File) => {
    const q = new URLSearchParams({ kind, brand, name: file.name });
    const r = await fetch(`${getBaseUrl()}/antenna-setup/files?${q}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${getToken() || ''}`, 'Content-Type': 'application/octet-stream' },
      body: file,
    });
    const j = await r.json().catch(() => null);
    if (!r.ok) throw new Error(j?.error || (r.status === 413 ? 'El archivo pesa demasiado (máximo 40 MB)' : 'No se pudo subir el archivo'));
    return j.data;
  },
  approve: async (id: string) => unwrapData<any>(await apiPut<any>(`/antenna-setup/files/${id}/approve`, {})),
  remove: async (id: string) => unwrapData<any>(await apiDelete<any>(`/antenna-setup/files/${id}`)),
  assign: async (techId: string, v: { mikrotik: string | null; ubiquiti: string | null }) => unwrapData<any>(await apiPut<any>(`/antenna-setup/techs/${techId}`, v)),
};

export const techsApi = {
  uisp: async () => unwrapData<any>(await apiGet<any>('/techs/uisp')),
  saveUisp: async (data: { base_url: string; crm_key?: string; nms_token?: string }) => unwrapData<any>(await apiPut<any>('/techs/uisp', data)),
  testUisp: async () => unwrapData<any>(await apiPost<any>('/techs/uisp/test', {})),
  options: async (umDeviceId?: string) =>
    unwrapData<any>(await apiGet<any>(`/techs/options${umDeviceId ? `?um_device_id=${encodeURIComponent(umDeviceId)}` : ''}`)),
  detectUm: async () => unwrapData<any>(await apiPost<any>('/techs/detect-um', {})),
  list: async () => unwrapArray<any>(await apiGet<any>('/techs')),
  create: async (data: any) => unwrapData<any>(await apiPost<any>('/techs', data)),
  update: async (id: string, data: any) => unwrapData<any>(await apiPut<any>(`/techs/${id}`, data)),
  remove: async (id: string) => unwrapData<any>(await apiDelete<any>(`/techs/${id}`)),
  registrations: async () => unwrapArray<any>(await apiGet<any>('/techs/registrations/list')),
  retry: async (id: string) => unwrapData<any>(await apiPost<any>(`/techs/registrations/${id}/retry`, {})),
  removeRegistration: async (id: string) => unwrapData<any>(await apiDelete<any>(`/techs/registrations/${id}`)),
  setLogo: async (id: string, data: { data: string; mime: string }) => unwrapData<any>(await apiPut<any>(`/techs/${id}/logo`, data)),
  removeLogo: async (id: string) => unwrapData<any>(await apiDelete<any>(`/techs/${id}/logo`)),
  payments: async () => unwrapArray<any>(await apiGet<any>('/techs/payments/list')),
};

export const installApi = {
  settings: async () => unwrapData<any>(await apiGet<any>('/install/settings')),
  saveSettings: async (d: any) => unwrapData<any>(await apiPut<any>('/install/settings', d)),
  sectors: async () => unwrapArray<any>(await apiGet<any>('/install/sectors')),
  createSector: async (d: any) => unwrapData<any>(await apiPost<any>('/install/sectors', d)),
  updateSector: async (id: string, d: any) => unwrapData<any>(await apiPut<any>(`/install/sectors/${id}`, d)),
  deleteSector: async (id: string) => unwrapData<any>(await apiDelete<any>(`/install/sectors/${id}`)),
  kits: async () => unwrapArray<any>(await apiGet<any>('/install/kits')),
  createKit: async (d: any) => unwrapData<any>(await apiPost<any>('/install/kits', d)),
  updateKit: async (id: string, d: any) => unwrapData<any>(await apiPut<any>(`/install/kits/${id}`, d)),
  kitStatus: async (id: string, status: string) => unwrapData<any>(await apiPost<any>(`/install/kits/${id}/status`, { status })),
  extendKit: async (id: string) => unwrapData<any>(await apiPost<any>(`/install/kits/${id}/extend`, {})),
  deleteKit: async (id: string) => unwrapData<any>(await apiDelete<any>(`/install/kits/${id}`)),
  fees: async () => unwrapArray<any>(await apiGet<any>('/install/fees')),
  kitFee: async (id: string, status: string) => unwrapData<any>(await apiPost<any>(`/install/kits/${id}/fee`, { status })),
  kitLoan: async (id: string, state: string, note: string) => unwrapData<any>(await apiPost<any>(`/install/kits/${id}/loan`, { state, note })),
  kitPhoto: async (id: string) => unwrapData<{ mime: string; data: string }>(await apiGet<any>(`/install/kits/${id}/photo`)),
  kitAgreement: async (id: string) => unwrapData<{ mime: string; data: string }>(await apiGet<any>(`/install/kits/${id}/agreement`)),
  kitUnsign: async (id: string) => unwrapData<any>(await apiPost<any>(`/install/kits/${id}/unsign`, {})),
  saveKitPhoto: async (id: string, data: string) => unwrapData<any>(await apiPut<any>(`/install/kits/${id}/photo`, { data })),
  createClientKit: async (d: any) => unwrapData<any>(await apiPost<any>('/install/kits/with-client', d)),
  alignCodes: async () => unwrapArray<any>(await apiGet<any>('/install/align')),
  createAlign: async (d: any) => unwrapData<any>(await apiPost<any>('/install/align', d)),
  extendAlign: async (id: string, hours: number) => unwrapData<any>(await apiPost<any>(`/install/align/${id}/extend`, { hours })),
  cancelAlign: async (id: string) => unwrapData<any>(await apiPost<any>(`/install/align/${id}/cancel`, {})),
  deleteAlign: async (id: string) => unwrapData<any>(await apiDelete<any>(`/install/align/${id}`)),
  refs: async (q = '') => unwrapArray<any>(await apiGet<any>(`/install/refs${q ? `?q=${encodeURIComponent(q)}` : ''}`)),
  tenantName: async (): Promise<string | null> => {
    try { const r: any = await apiGet<any>('/tenants/me'); return r?.data?.name || r?.name || null; } catch { return null; }
  },
};

export const assistApi = {
  list: async () => unwrapArray<any>(await apiGet<any>('/assist/sessions')),
  create: async () => unwrapData<any>(await apiPost<any>('/assist/sessions', {})),
  get: async (id: string) => unwrapData<any>(await apiGet<any>(`/assist/sessions/${id}`)),
  open: async (id: string) => unwrapData<{ path: string; port: number }>(await apiPost<any>(`/assist/sessions/${id}/open`, {})),
  end: async (id: string) => unwrapData<any>(await apiPost<any>(`/assist/sessions/${id}/end`, {})),
};

export const routerConfigApi = {
  overview: async () => unwrapArray<any>(await apiGet<any>('/router-config/overview')),
  changes: async (id: string, days = 30, all = false) =>
    unwrapArray<any>(await apiGet<any>(`/router-config/${id}/changes?days=${days}${all ? '&all=1' : ''}`)),
  backups: async (id: string) => unwrapArray<any>(await apiGet<any>(`/router-config/${id}/backups`)),
  diff: async (id: string, backupId: string) => unwrapData<any>(await apiGet<any>(`/router-config/${id}/backups/${backupId}/diff`)),
  backupNow: async (id: string) => unwrapData<any>(await apiPost<any>(`/router-config/${id}/backup-now`, {})),
  settings: async () => unwrapData<any>(await apiGet<any>('/router-config/settings/current')),
  saveSettings: async (data: any) => unwrapData<any>(await apiPut<any>('/router-config/settings/current', data)),
  /** Descarga el .rsc completo (lleva claves) con la sesión actual, sin poner el token en la URL. */
  download: async (id: string, backupId: string) => downloadWithSession(`/router-config/${id}/backups/${backupId}/download`, 'respaldo.rsc'),
  umOverview: async () => unwrapArray<any>(await apiGet<any>('/router-config/um/overview')),
  umDiff: async (id: string, backupId: string) => unwrapData<any>(await apiGet<any>(`/router-config/${id}/um/${backupId}/diff`)),
  umBackupNow: async (id: string) => unwrapData<any>(await apiPost<any>(`/router-config/${id}/um/backup-now`, {})),
  /** .umb = base completa con claves (para restaurar); txt = lista sin claves. */
  umDownload: async (id: string, backupId: string, kind: 'umb' | 'txt') =>
    downloadWithSession(`/router-config/${id}/um/${backupId}/download?kind=${kind}`, `usermanager.${kind}`),
};

async function downloadWithSession(path: string, fallbackName: string) {
  {
    const res = await fetch(`${getApiBaseUrl()}${path}`, {
      headers: { Authorization: `Bearer ${getToken() || ''}` },
    });
    if (!res.ok) {
      const j = await res.json().catch(() => ({}));
      throw new Error((j as any)?.error || 'No se pudo descargar el respaldo');
    }
    const name = res.headers.get('Content-Disposition')?.match(/filename="([^"]+)"/)?.[1] || fallbackName;
    const url = URL.createObjectURL(await res.blob());
    const a = document.createElement('a');
    a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }
}

// ─── WhatsApp por ISP (Evolution: QR, cola, panel y recomendaciones) ─
// tenantId solo lo usa el super admin para elegir un ISP; el resto usa el suyo.
const waQs = (tenantId?: string | null, extra: Record<string, any> = {}) => {
  const p = new URLSearchParams();
  if (tenantId) p.set('tenant_id', tenantId);
  Object.entries(extra).forEach(([k, v]) => { if (v !== undefined && v !== null && v !== '') p.set(k, String(v)); });
  const s = p.toString();
  return s ? `?${s}` : '';
};
export const whatsappApi = {
  overview: async () => unwrapArray<any>(await apiGet<any>('/whatsapp/overview')),
  settings: async (t?: string | null) => unwrapData<any>(await apiGet<any>(`/whatsapp/settings${waQs(t)}`)),
  saveSettings: async (data: any, t?: string | null) => unwrapData<any>(await apiPut<any>(`/whatsapp/settings${waQs(t)}`, data)),
  pause: async (paused: boolean, t?: string | null) => unwrapData<any>(await apiPost<any>(`/whatsapp/pause${waQs(t)}`, { paused })),
  regenerateKey: async (t?: string | null) => unwrapData<any>(await apiPost<any>(`/whatsapp/api-key${waQs(t)}`, {})),
  numbers: async (t?: string | null) => unwrapArray<any>(await apiGet<any>(`/whatsapp/numbers${waQs(t)}`)),
  createNumber: async (data: any, t?: string | null) => unwrapData<any>(await apiPost<any>(`/whatsapp/numbers${waQs(t)}`, data)),
  updateNumber: async (id: number, data: any, t?: string | null) => unwrapData<any>(await apiPut<any>(`/whatsapp/numbers/${id}${waQs(t)}`, data)),
  deleteNumber: async (id: number, t?: string | null) => unwrapData<any>(await apiDelete<any>(`/whatsapp/numbers/${id}${waQs(t)}`)),
  setDefault: async (id: number, t?: string | null) => unwrapData<any>(await apiPost<any>(`/whatsapp/numbers/${id}/default${waQs(t)}`, {})),
  pauseNumber: async (id: number, paused: boolean, t?: string | null) => unwrapData<any>(await apiPost<any>(`/whatsapp/numbers/${id}/pause${waQs(t)}`, { paused })),
  getQr: async (id: number, t?: string | null) => unwrapData<any>(await apiGet<any>(`/whatsapp/numbers/${id}/qr${waQs(t)}`)),
  setQr: async (id: number, image: string | null, t?: string | null) => unwrapData<any>(await apiPut<any>(`/whatsapp/numbers/${id}/qr${waQs(t)}`, { image })),
  session: async (id: number, t?: string | null) => unwrapData<any>(await apiGet<any>(`/whatsapp/numbers/${id}/session${waQs(t)}`)),
  connect: async (id: number, t?: string | null) => unwrapData<any>(await apiPost<any>(`/whatsapp/numbers/${id}/connect${waQs(t)}`, {}, { timeoutMs: 60000 })),
  logout: async (id: number, t?: string | null) => unwrapData<any>(await apiPost<any>(`/whatsapp/numbers/${id}/logout${waQs(t)}`, {})),
  test: async (id: number, phone: string, message: string, t?: string | null) =>
    unwrapData<any>(await apiPost<any>(`/whatsapp/numbers/${id}/test${waQs(t)}`, { phone, message })),
  orgs: async (t?: string | null) => unwrapArray<any>(await apiGet<any>(`/whatsapp/orgs${waQs(t)}`)),
  assignOrg: async (id: number, number_id: number | null, t?: string | null) =>
    unwrapData<any>(await apiPut<any>(`/whatsapp/orgs/${id}${waQs(t)}`, { number_id })),
  subscribers: async (params: { number_id?: number; status?: string; q?: string; limit?: number; offset?: number }, t?: string | null) =>
    unwrapData<any>(await apiGet<any>(`/whatsapp/subscribers${waQs(t, params)}`)),
  linkSubscriber: async (number_id: number, phone: string, client_id: number, t?: string | null) =>
    unwrapData<any>(await apiPost<any>(`/whatsapp/subscribers/link${waQs(t)}`, { number_id, phone, client_id })),
  unlinkSubscriber: async (number_id: number, phone: string, t?: string | null) =>
    unwrapData<any>(await apiPost<any>(`/whatsapp/subscribers/unlink${waQs(t)}`, { number_id, phone })),
  resetSubscriber: async (number_id: number, phone: string, t?: string | null) =>
    unwrapData<any>(await apiPost<any>(`/whatsapp/subscribers/reset${waQs(t)}`, { number_id, phone })),
  setOrgMuted: async (id: number, muted: boolean, t?: string | null) =>
    unwrapData<any>(await apiPut<any>(`/whatsapp/orgs/${id}${waQs(t)}`, { muted })),
  syncOrgs: async (t?: string | null) => unwrapData<any>(await apiPost<any>(`/whatsapp/orgs/sync${waQs(t)}`, {}, { timeoutMs: 60000 })),
  setNumberOrgs: async (id: number, org_ids: number[], t?: string | null) =>
    unwrapData<any>(await apiPut<any>(`/whatsapp/numbers/${id}/orgs${waQs(t)}`, { org_ids })),
  announce: async (id: number, message: string, t?: string | null) =>
    unwrapData<any>(await apiPost<any>(`/whatsapp/numbers/${id}/announce${waQs(t)}`, { message })),
  queue: async (params: { status?: string; q?: string; number_id?: number; limit?: number; offset?: number }, t?: string | null) =>
    unwrapData<any>(await apiGet<any>(`/whatsapp/queue${waQs(t, params)}`)),
  retry: async (id: number, t?: string | null) => unwrapData<any>(await apiPost<any>(`/whatsapp/queue/${id}/retry${waQs(t)}`, {})),
  cancel: async (id: number, t?: string | null) => unwrapData<any>(await apiPost<any>(`/whatsapp/queue/${id}/cancel${waQs(t)}`, {})),
  cancelPending: async (event_type: string | null, number_id: number | null, t?: string | null) =>
    unwrapData<any>(await apiPost<any>(`/whatsapp/queue/cancel-pending${waQs(t)}`, { event_type, number_id })),
  stats: async (days: number, numberId: number | null, t?: string | null) =>
    unwrapData<any>(await apiGet<any>(`/whatsapp/stats${waQs(t, { days, number_id: numberId })}`)),
};

// ─── Recursos del servidor (super admin) ─────────────────
export const systemResourcesApi = {
  get: async () => unwrapData<any>(await apiGet<any>('/system/resources')),
};

// ─── MikroTik Command API (generic) ──────────────────────
export const mikrotikCommandApi = {
  exec: (mikrotikId: string, command: string, params?: any) =>
    apiPost<any>('/mikrotik/command', { mikrotik_id: mikrotikId, command, params }),
};

// ─── Diagnostics API ─────────────────────────────────────
export const diagnosticsApi = {
  run: (host: string, port: number) =>
    apiPost<any>('/system/diagnostics', { host, port, action: 'full-diagnostic' }),
};

// ─── Tenants (Multi-ISP) API ──────────────────────────────
export const tenantsApi = {
  publicBySlug: async (slug: string) => {
    const res = await apiGet<any>(`/tenants/public/${slug}`, { noAuth: true });
    return res?.data ?? res ?? null;
  },
  me: async () => {
    const res = await apiGet<any>('/tenants/me');
    return res?.data ?? null;
  },
  updateMine: async (data: any) => {
    const res = await apiPut<any>('/tenants/me', data);
    return res?.data ?? null;
  },
  list: async () => unwrapArray(await apiGet<any>('/tenants')),
  create: (data: any) => apiPost('/tenants', data),
  update: (id: string, data: any) => apiPut(`/tenants/${id}`, data),
  remove: (id: string) => apiDelete(`/tenants/${id}`),
};

// ─── Acceso a red: PPPoE, equipos y web embebida (WebFig / antenas) ───
export const netAccessApi = {
  pppoe: async (mikrotikId: string) =>
    unwrapData<any>(await apiGet<any>(`/netaccess/${mikrotikId}/pppoe`)),
  setPppoePassword: async (mikrotikId: string, secretId: string, password: string, kick = true) =>
    unwrapData<any>(
      await apiPut<any>(`/netaccess/${mikrotikId}/pppoe/${encodeURIComponent(secretId)}/password`, { password, kick })
    ),
  updatePppoeSecret: async (mikrotikId: string, secretId: string, data: { comment?: string; profile?: string }) =>
    unwrapData<any>(
      await apiPut<any>(`/netaccess/${mikrotikId}/pppoe/${encodeURIComponent(secretId)}`, data)
    ),
  updatePppoeComment: async (mikrotikId: string, secretId: string, comment: string) =>
    unwrapData<any>(
      await apiPut<any>(`/netaccess/${mikrotikId}/pppoe/${encodeURIComponent(secretId)}/comment`, { comment })
    ),
  updatePppoeProfile: async (mikrotikId: string, secretId: string, profile: string) =>
    unwrapData<any>(
      await apiPut<any>(`/netaccess/${mikrotikId}/pppoe/${encodeURIComponent(secretId)}/profile`, { profile })
    ),
  devices: async (mikrotikId: string) =>
    unwrapData<any>(await apiGet<any>(`/netaccess/${mikrotikId}/devices`)),
  webfig: async (mikrotikId: string, port?: number) =>
    unwrapData<any>(await apiGet<any>(`/netaccess/${mikrotikId}/webfig${port ? `?port=${port}` : ''}`)),
  webCheck: async (mikrotikId: string, ip: string, port: number) =>
    unwrapData<any>(await apiGet<any>(`/netaccess/${mikrotikId}/web-check/${ip}/${port}`)),
  getWebPorts: async () => unwrapData<any>(await apiGet<any>('/netaccess/web-ports')),
  setWebPorts: async (web_ports: any) =>
    unwrapData<any>(await apiPut<any>('/netaccess/web-ports', { web_ports })),
  wireless: async (mikrotikId: string) =>
    unwrapData<any>(await apiGet<any>(`/netaccess/${mikrotikId}/wireless`)),
  ethernet: async (mikrotikId: string) =>
    unwrapData<any>(await apiGet<any>(`/netaccess/${mikrotikId}/ethernet`)),
  pppoeEvents: async (mikrotikId: string, days = 7) =>
    unwrapData<any>(await apiGet<any>(`/netaccess/${mikrotikId}/pppoe-events?days=${days}`)),
  topology: async (mikrotikId: string) =>
    unwrapData<any>(await apiGet<any>(`/netaccess/${mikrotikId}/topology`)),
  lanAlerts: async (mikrotikId: string) =>
    unwrapData<any>(await apiGet<any>(`/netaccess/${mikrotikId}/lan-alerts`)),
  apClients: async (mikrotikId: string, ip: string, brand?: string) =>
    unwrapData<any>(
      await apiGet<any>(`/netaccess/${mikrotikId}/ap/${ip}/clients${brand ? `?brand=${brand}` : ''}`)
    ),
  /** Lectura automática de todos los APs detectados (sin registrar credenciales). */
  apsAuto: async (mikrotikId: string) =>
    unwrapData<any>(await apiGet<any>(`/netaccess/${mikrotikId}/aps-auto`)),

  /** Vincula la antena (MAC de la estación) con su cliente PPPoE. */
  saveApLink: async (mikrotikId: string, mac: string, pppoeUser: string) =>
    unwrapData<any>(await apiPut<any>(`/netaccess/${mikrotikId}/ap-links`, { mac, pppoe_user: pppoeUser })),
  deleteApLink: async (mikrotikId: string, mac: string) =>
    unwrapData<any>(await apiDelete<any>(`/netaccess/${mikrotikId}/ap-links/${encodeURIComponent(mac)}`)),

  /** APs guardados; con mikrotikId, solo los de esa sede. */
  listApCredentials: async (mikrotikId?: string) =>
    unwrapData<any>(await apiGet<any>(`/netaccess/ap-credentials${mikrotikId ? `?mikrotik_id=${mikrotikId}` : ''}`)),
  /** Guarda en el mapa los APs detectados que respondieron (todos o los indicados). */
  saveDetectedAps: async (mikrotikId: string, ips?: string[]) =>
    unwrapData<any>(await apiPost<any>(`/netaccess/${mikrotikId}/aps/save-detected`, ips ? { ips } : {})),
  /** Convierte la IP DHCP dinámica del AP en estática en el MikroTik. */
  fixApIp: async (mikrotikId: string, ip: string) =>
    unwrapData<any>(await apiPost<any>(`/netaccess/${mikrotikId}/ap/${ip}/static-lease`, {})),
  saveApCredentials: async (payload: any) =>
    unwrapData<any>(await apiPut<any>('/netaccess/ap-credentials', payload)),
  deleteApCredentials: async (id: string) =>
    unwrapData<any>(await apiDelete<any>(`/netaccess/ap-credentials/${id}`)),
};

// ─── Navegador remoto (Firefox real en el VPS) ───
export const browserApi = {
  /** Escritorio privado del usuario (se crea bajo demanda en el VPS). */
  status: async () => unwrapData<any>(await apiGet<any>('/browser/status')),
  /** Crea/reutiliza el escritorio propio y devuelve puerto y credenciales. */
  session: async () => unwrapData<any>(await apiPost<any>('/browser/session', {})),
  open: async (url: string, mikrotikId?: string, mobile?: boolean) =>
    unwrapData<any>(await apiPost<any>('/browser/open', { url, mikrotikId, mobile: !!mobile })),
  /** Latido del visor: evita que se cierren las pestañas mientras se usa. */
  ping: async () => unwrapData<any>(await apiPost<any>('/browser/ping', {})),
  /** Cierra todas las pestañas y borra cookies/historial del escritorio. */
  close: async () => unwrapData<any>(await apiPost<any>('/browser/close', {})),
};

