import type { Pool } from 'pg';

/**
 * Crea/actualiza el esquema multi-ISP para gestión de ONUs.
 * Idempotente: se ejecuta en cada arranque del API.
 */
export async function ensureIspSchema(pool: Pool): Promise<void> {
  const statements: string[] = [
    `CREATE EXTENSION IF NOT EXISTS pgcrypto`,

    // ISP: token TR-069 propio + subred VPN
    `ALTER TABLE tenants ADD COLUMN IF NOT EXISTS acs_token TEXT`,
    `ALTER TABLE tenants ADD COLUMN IF NOT EXISTS vpn_subnet TEXT`,
    `ALTER TABLE tenants ADD COLUMN IF NOT EXISTS onu_networks TEXT`,
    // Límite comercial de ONUs por ISP (NULL o 0 = ilimitado)
    `ALTER TABLE tenants ADD COLUMN IF NOT EXISTS onu_limit INTEGER`,
    `ALTER TABLE tenants ADD COLUMN IF NOT EXISTS user_limit INTEGER`,

    // Módulos habilitados por ISP y puertos web por marca
    `ALTER TABLE tenants ADD COLUMN IF NOT EXISTS enable_onus BOOLEAN NOT NULL DEFAULT true`,
    `ALTER TABLE tenants ADD COLUMN IF NOT EXISTS enable_mikrotik BOOLEAN NOT NULL DEFAULT true`,
    `ALTER TABLE tenants ADD COLUMN IF NOT EXISTS web_ports JSONB`,
    // Publicidad editable de la página de inicio (login público del ISP)
    `ALTER TABLE tenants ADD COLUMN IF NOT EXISTS landing JSONB`,

    `ALTER TABLE tenants ADD COLUMN IF NOT EXISTS acs_username TEXT`,
    `ALTER TABLE tenants ADD COLUMN IF NOT EXISTS acs_password TEXT`,
    `ALTER TABLE tenants ADD COLUMN IF NOT EXISTS cr_username TEXT`,
    `ALTER TABLE tenants ADD COLUMN IF NOT EXISTS cr_password TEXT`,
    `ALTER TABLE tenants ADD COLUMN IF NOT EXISTS stun_host TEXT`,
    `ALTER TABLE tenants ADD COLUMN IF NOT EXISTS stun_port INTEGER`,
    `ALTER TABLE tenants ADD COLUMN IF NOT EXISTS stun_username TEXT`,
    `ALTER TABLE tenants ADD COLUMN IF NOT EXISTS stun_password TEXT`,
    `ALTER TABLE tenants ADD COLUMN IF NOT EXISTS inform_interval INTEGER`,
    `UPDATE tenants SET acs_token = encode(gen_random_bytes(8), 'hex') WHERE acs_token IS NULL`,
    `CREATE UNIQUE INDEX IF NOT EXISTS tenants_acs_token_key ON tenants(acs_token)`,
    `WITH numbered AS (
       SELECT id, 13 + (row_number() OVER (ORDER BY created_at))::int AS octet
       FROM tenants WHERE vpn_subnet IS NULL
     )
     UPDATE tenants t SET vpn_subnet = '10.13.' || n.octet || '.0/24'
     FROM numbered n WHERE t.id = n.id`,

    // ONUs por ISP + alias editable
    `ALTER TABLE onu_devices ADD COLUMN IF NOT EXISTS tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE`,
    `ALTER TABLE onu_devices ADD COLUMN IF NOT EXISTS alias TEXT`,
    `ALTER TABLE onu_devices ADD COLUMN IF NOT EXISTS last_inform TIMESTAMPTZ`,
    `ALTER TABLE onu_devices ADD COLUMN IF NOT EXISTS rx_power NUMERIC`,
    `ALTER TABLE onu_devices ADD COLUMN IF NOT EXISTS tx_power NUMERIC`,
    `CREATE INDEX IF NOT EXISTS onu_devices_tenant_idx ON onu_devices(tenant_id)`,
    `CREATE INDEX IF NOT EXISTS onu_devices_acs_idx ON onu_devices(acs_device_id)`,
    `UPDATE onu_devices o SET tenant_id = d.tenant_id
       FROM mikrotik_devices d
      WHERE o.mikrotik_id = d.id AND o.tenant_id IS NULL AND d.tenant_id IS NOT NULL`,

    // Permisos por rol y sección
    `CREATE TABLE IF NOT EXISTS role_permissions (
       id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
       tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
       role TEXT NOT NULL,
       section TEXT NOT NULL,
       can_view BOOLEAN NOT NULL DEFAULT false,
       can_edit BOOLEAN NOT NULL DEFAULT false,
       created_at TIMESTAMPTZ DEFAULT now(),
       updated_at TIMESTAMPTZ DEFAULT now(),
       UNIQUE (tenant_id, role, section)
     )`,
    `INSERT INTO role_permissions (tenant_id, role, section, can_view, can_edit)
     SELECT t.id, r.role, s.section, true, r.role = 'admin'
       FROM tenants t
       CROSS JOIN (VALUES ('admin'), ('user')) AS r(role)
       CROSS JOIN (VALUES ('onus'),('wifi'),('pppoe'),('red'),('firmware'),('vpn'),('usuarios')) AS s(section)
     ON CONFLICT (tenant_id, role, section) DO NOTHING`,

    // Túnel VPN por ISP
    `CREATE TABLE IF NOT EXISTS tenant_vpn_peers (
       id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
       tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
       name TEXT NOT NULL,
       vpn_type TEXT NOT NULL DEFAULT 'l2tp',
       tunnel_ip TEXT,
       psk TEXT,
       username TEXT,
       password TEXT,
       public_key TEXT,
       private_key TEXT,
       onu_networks TEXT,
       last_handshake TIMESTAMPTZ,
       is_active BOOLEAN NOT NULL DEFAULT true,
       created_at TIMESTAMPTZ DEFAULT now(),
       updated_at TIMESTAMPTZ DEFAULT now(),
       UNIQUE (tenant_id, name)
     )`,
    `ALTER TABLE mikrotik_devices ADD COLUMN IF NOT EXISTS direct_host TEXT`,
    `ALTER TABLE mikrotik_devices ADD COLUMN IF NOT EXISTS l2tp_peer_id UUID REFERENCES tenant_vpn_peers(id) ON DELETE SET NULL`,
    `UPDATE mikrotik_devices SET direct_host = host WHERE direct_host IS NULL`,
    `CREATE INDEX IF NOT EXISTS mikrotik_devices_l2tp_peer_idx ON mikrotik_devices(l2tp_peer_id)`,

    // Historial de la ONU
    `CREATE TABLE IF NOT EXISTS onu_events (
       id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
       tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
       acs_device_id TEXT,
       event_type TEXT NOT NULL,
       detail TEXT,
       created_by UUID REFERENCES users(id) ON DELETE SET NULL,
       created_at TIMESTAMPTZ DEFAULT now()
     )`,
    `CREATE INDEX IF NOT EXISTS onu_events_tenant_idx ON onu_events(tenant_id, created_at DESC)`,

    // Propiedad de cada ONU del ACS: define qué ISP la ve (aislamiento real)
    `CREATE TABLE IF NOT EXISTS acs_device_owners (
       acs_device_id TEXT PRIMARY KEY,
       tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
       serial_number TEXT,
       source TEXT,
       status TEXT NOT NULL DEFAULT 'active',
       claimed_at TIMESTAMPTZ DEFAULT now(),
       updated_at TIMESTAMPTZ DEFAULT now()
     )`,
    `CREATE INDEX IF NOT EXISTS acs_device_owners_tenant_idx ON acs_device_owners(tenant_id, status)`,

    // Credenciales de los APs/antenas detrás del router (por ISP)
    `CREATE TABLE IF NOT EXISTS ap_credentials (
       id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
       tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
       ip TEXT NOT NULL,
       name TEXT,
       brand TEXT NOT NULL DEFAULT 'otro',
       username TEXT,
       password TEXT,
       port INTEGER,
       protocol TEXT NOT NULL DEFAULT 'http',
       created_at TIMESTAMPTZ DEFAULT now(),
       updated_at TIMESTAMPTZ DEFAULT now(),
       UNIQUE (tenant_id, ip)
     )`,
    `CREATE INDEX IF NOT EXISTS ap_credentials_tenant_idx ON ap_credentials(tenant_id)`,

    // Estado actual de cada sesión PPPoE (para detectar caídas)
    `CREATE TABLE IF NOT EXISTS pppoe_sessions (
       mikrotik_id UUID NOT NULL,
       username TEXT NOT NULL,
       is_online BOOLEAN NOT NULL DEFAULT false,
       address TEXT,
       caller_id TEXT,
       service TEXT,
       session_id TEXT,
       last_up TIMESTAMPTZ,
       last_down TIMESTAMPTZ,
       last_seen TIMESTAMPTZ DEFAULT now(),
       PRIMARY KEY (mikrotik_id, username)
     )`,

    // Historial de conexiones/desconexiones PPPoE
    `CREATE TABLE IF NOT EXISTS pppoe_events (
       id BIGSERIAL PRIMARY KEY,
       mikrotik_id UUID NOT NULL,
       username TEXT NOT NULL,
       event TEXT NOT NULL,
       address TEXT,
       caller_id TEXT,
       uptime TEXT,
       created_at TIMESTAMPTZ NOT NULL DEFAULT now()
     )`,
    `CREATE INDEX IF NOT EXISTS pppoe_events_idx ON pppoe_events(mikrotik_id, created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS pppoe_events_user_idx ON pppoe_events(mikrotik_id, username, created_at DESC)`,

    // Módulos conmutables por ISP: TR-069 y acceso web directo a la ONU
    `ALTER TABLE tenants ADD COLUMN IF NOT EXISTS enable_tr069 BOOLEAN NOT NULL DEFAULT true`,
    `ALTER TABLE tenants ADD COLUMN IF NOT EXISTS enable_onu_web BOOLEAN NOT NULL DEFAULT true`,

    // Perfiles web aprendidos por modelo de ONU (reutilizables)
    `CREATE TABLE IF NOT EXISTS onu_web_profiles (
       id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
       tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
       name TEXT NOT NULL,
       brand TEXT NOT NULL DEFAULT 'desconocida',
       model_match TEXT,
       login_type TEXT NOT NULL DEFAULT 'form',
       login_path TEXT,
       login_method TEXT NOT NULL DEFAULT 'post',
       user_field TEXT DEFAULT 'username',
       pass_field TEXT DEFAULT 'password',
       login_extra JSONB,
       wifi_path TEXT,
       wifi_method TEXT DEFAULT 'post',
       wifi_fields JSONB,
       pppoe_path TEXT,
       pppoe_method TEXT DEFAULT 'post',
       pppoe_fields JSONB,
       success_hint TEXT,
       verified BOOLEAN NOT NULL DEFAULT false,
       times_used INTEGER NOT NULL DEFAULT 0,
       learned_from TEXT,
       created_at TIMESTAMPTZ DEFAULT now(),
       updated_at TIMESTAMPTZ DEFAULT now()
     )`,
    `CREATE INDEX IF NOT EXISTS onu_web_profiles_tenant_idx ON onu_web_profiles(tenant_id)`,

    // Credenciales web de las ONUs (ip NULL = credencial global del ISP)
    `CREATE TABLE IF NOT EXISTS onu_web_credentials (
       id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
       tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
       ip TEXT,
       name TEXT,
       username TEXT NOT NULL DEFAULT 'admin',
       password TEXT,
       port INTEGER,
       protocol TEXT NOT NULL DEFAULT 'http',
       profile_id UUID REFERENCES onu_web_profiles(id) ON DELETE SET NULL,
       model TEXT,
       created_at TIMESTAMPTZ DEFAULT now(),
       updated_at TIMESTAMPTZ DEFAULT now()
     )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS onu_web_credentials_key
       ON onu_web_credentials(tenant_id, COALESCE(ip, ''))`,

    // Historial de accesos web a ONUs
    `CREATE TABLE IF NOT EXISTS onu_web_events (
       id BIGSERIAL PRIMARY KEY,
       tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
       ip TEXT,
       event_type TEXT NOT NULL,
       detail TEXT,
       created_by UUID REFERENCES users(id) ON DELETE SET NULL,
       created_at TIMESTAMPTZ DEFAULT now()
     )`,
    `CREATE INDEX IF NOT EXISTS onu_web_events_idx ON onu_web_events(tenant_id, created_at DESC)`,

    // Permisos individuales por usuario (anulan los del rol)
    `CREATE TABLE IF NOT EXISTS user_permissions (
       id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
       user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
       tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
       section TEXT NOT NULL,
       can_view BOOLEAN NOT NULL DEFAULT false,
       can_edit BOOLEAN NOT NULL DEFAULT false,
       created_at TIMESTAMPTZ DEFAULT now(),
       updated_at TIMESTAMPTZ DEFAULT now(),
       UNIQUE (user_id, section)
     )`,
    `CREATE INDEX IF NOT EXISTS user_permissions_user_idx ON user_permissions(user_id)`,

    // Nuevas secciones de permisos para los roles existentes
    `INSERT INTO role_permissions (tenant_id, role, section, can_view, can_edit)
     SELECT t.id, r.role, s.section, r.role IN ('admin','user'), r.role = 'admin'
       FROM tenants t
       CROSS JOIN (VALUES ('admin'), ('user'), ('secretary'), ('reseller')) AS r(role)
       CROSS JOIN (VALUES ('onu_web'),('acs')) AS s(section)
     ON CONFLICT (tenant_id, role, section) DO NOTHING`,

    // Sectorización de antenas/APs para el árbol de topología
    `ALTER TABLE ap_credentials ADD COLUMN IF NOT EXISTS sector TEXT`,
    `ALTER TABLE ap_credentials ADD COLUMN IF NOT EXISTS notes TEXT`,
    `ALTER TABLE ap_credentials ADD COLUMN IF NOT EXISTS access_method TEXT NOT NULL DEFAULT 'auto'`,
    `ALTER TABLE ap_credentials ADD COLUMN IF NOT EXISTS ssh_port INTEGER NOT NULL DEFAULT 22`,
    // Cada AP pertenece a una sede (MikroTik) y se reconoce por su MAC: con
    // IP por DHCP la IP puede cambiar. role: sector | ptp. tower: torre/nodo.
    `ALTER TABLE ap_credentials ADD COLUMN IF NOT EXISTS mikrotik_id UUID REFERENCES mikrotik_devices(id) ON DELETE CASCADE`,
    `ALTER TABLE ap_credentials ADD COLUMN IF NOT EXISTS mac TEXT`,
    `ALTER TABLE ap_credentials ADD COLUMN IF NOT EXISTS role TEXT NOT NULL DEFAULT 'sector'`,
    `ALTER TABLE ap_credentials ADD COLUMN IF NOT EXISTS tower TEXT`,
    `CREATE INDEX IF NOT EXISTS ap_credentials_device_idx ON ap_credentials(tenant_id, mikrotik_id)`,

    // Antenas de los clientes (CPE en modo router) por sede
    // Credenciales por sede y marca: varias claves posibles, se prueban en orden
    `CREATE TABLE IF NOT EXISTS cpe_credentials (
       id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
       tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
       mikrotik_id UUID NOT NULL REFERENCES mikrotik_devices(id) ON DELETE CASCADE,
       brand TEXT NOT NULL,
       username TEXT NOT NULL,
       passwords TEXT[] NOT NULL DEFAULT '{}',
       ssh_port INTEGER NOT NULL DEFAULT 22,
       updated_at TIMESTAMPTZ DEFAULT now(),
       UNIQUE (mikrotik_id, brand)
     )`,
    // Puerto de la API de RouterOS en las antenas MikroTik de la sede (8728 de fábrica)
    `ALTER TABLE cpe_credentials ADD COLUMN IF NOT EXISTS api_port INTEGER NOT NULL DEFAULT 8728`,
    // Puerto web de las antenas de la sede (WebFig / airOS). NULL = el de "Puertos web" del ISP
    `ALTER TABLE cpe_credentials ADD COLUMN IF NOT EXISTS web_port INTEGER`,
    // Lo aprendido de cada antena (por MAC): marca, modelo y qué clave entró
    `CREATE TABLE IF NOT EXISTS cpe_devices (
       mikrotik_id UUID NOT NULL REFERENCES mikrotik_devices(id) ON DELETE CASCADE,
       mac TEXT NOT NULL,
       ip TEXT,
       pppoe_user TEXT,
       brand TEXT,
       model TEXT,
       version TEXT,
       login_hash TEXT,
       last_ok_at TIMESTAMPTZ,
       last_error TEXT,
       updated_at TIMESTAMPTZ DEFAULT now(),
       PRIMARY KEY (mikrotik_id, mac)
     )`,
    // Enlace leído DESDE la antena del cliente: su señal hacia el AP y a qué AP está conectada
    `ALTER TABLE cpe_devices ADD COLUMN IF NOT EXISTS signal INTEGER`,
    `ALTER TABLE cpe_devices ADD COLUMN IF NOT EXISTS snr INTEGER`,
    `ALTER TABLE cpe_devices ADD COLUMN IF NOT EXISTS ccq INTEGER`,
    `ALTER TABLE cpe_devices ADD COLUMN IF NOT EXISTS tx_rate TEXT`,
    `ALTER TABLE cpe_devices ADD COLUMN IF NOT EXISTS rx_rate TEXT`,
    `ALTER TABLE cpe_devices ADD COLUMN IF NOT EXISTS ap_mac TEXT`,
    `ALTER TABLE cpe_devices ADD COLUMN IF NOT EXISTS ap_name TEXT`,
    `ALTER TABLE cpe_devices ADD COLUMN IF NOT EXISTS signal_at TIMESTAMPTZ`,
    // Salud del lado del cliente (lib/cpe-health.ts): LAN, velocidad, caídas, encendido
    `ALTER TABLE cpe_devices ADD COLUMN IF NOT EXISTS lan_iface TEXT`,
    `ALTER TABLE cpe_devices ADD COLUMN IF NOT EXISTS lan_up BOOLEAN`,
    `ALTER TABLE cpe_devices ADD COLUMN IF NOT EXISTS lan_mbps INTEGER`,
    `ALTER TABLE cpe_devices ADD COLUMN IF NOT EXISTS lan_full BOOLEAN`,
    `ALTER TABLE cpe_devices ADD COLUMN IF NOT EXISTS lan_downs INTEGER`,
    `ALTER TABLE cpe_devices ADD COLUMN IF NOT EXISTS cpe_uptime_s INTEGER`,
    `ALTER TABLE cpe_devices ADD COLUMN IF NOT EXISTS health_at TIMESTAMPTZ`,
    // Monitor de red (lib/net-monitor.ts): ping por MikroTik cada minuto, 7 días
    `CREATE TABLE IF NOT EXISTS net_monitor_samples (
       id BIGSERIAL PRIMARY KEY,
       mikrotik_id UUID NOT NULL,
       at TIMESTAMPTZ NOT NULL DEFAULT now(),
       vpn_rtt REAL,
       vpn_loss SMALLINT,
       inet_rtt REAL,
       inet_loss SMALLINT,
       status TEXT NOT NULL
     )`,
    `CREATE INDEX IF NOT EXISTS net_monitor_samples_dev_at ON net_monitor_samples(mikrotik_id, at DESC)`,
    `CREATE TABLE IF NOT EXISTS net_monitor_state (
       mikrotik_id UUID PRIMARY KEY,
       status TEXT NOT NULL,
       streak INTEGER NOT NULL DEFAULT 0,
       since TIMESTAMPTZ NOT NULL DEFAULT now(),
       alerted_status TEXT,
       alerted_at TIMESTAMPTZ,
       updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
     )`,
    // Alertas por ISP (tenant_id NULL = super admin: recibe las de todos)
    `CREATE TABLE IF NOT EXISTS monitor_settings (
       id SERIAL PRIMARY KEY,
       tenant_id UUID UNIQUE,
       enabled BOOLEAN NOT NULL DEFAULT false,
       telegram_token TEXT,
       telegram_chat TEXT,
       rtt_ms INTEGER NOT NULL DEFAULT 150,
       loss_pct INTEGER NOT NULL DEFAULT 20,
       updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
     )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS monitor_settings_global ON monitor_settings ((tenant_id IS NULL)) WHERE tenant_id IS NULL`,
    // Puertos Ethernet de routers y APs (lib/port-monitor.ts, cada 5 min)
    `CREATE TABLE IF NOT EXISTS net_port_state (
       mikrotik_id UUID NOT NULL,
       kind TEXT NOT NULL,
       device TEXT,
       ip TEXT NOT NULL,
       port TEXT NOT NULL,
       rate_mbps INTEGER,
       full_duplex BOOLEAN,
       gigabit BOOLEAN,
       rx_bps BIGINT,
       tx_bps BIGINT,
       problem TEXT,
       detail TEXT,
       streak INTEGER NOT NULL DEFAULT 0,
       alerted TEXT,
       updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
       PRIMARY KEY (mikrotik_id, ip, port)
     )`,
    // Copia de la configuración antes de cada cambio (se guardan las 3 últimas)
    `CREATE TABLE IF NOT EXISTS cpe_backups (
       id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
       mikrotik_id UUID NOT NULL REFERENCES mikrotik_devices(id) ON DELETE CASCADE,
       mac TEXT NOT NULL,
       ip TEXT,
       pppoe_user TEXT,
       brand TEXT,
       content TEXT NOT NULL,
       created_at TIMESTAMPTZ DEFAULT now()
     )`,
    `CREATE INDEX IF NOT EXISTS cpe_backups_idx ON cpe_backups(mikrotik_id, mac, created_at DESC)`,
    // Registro de cambios en lote: quién, qué y resultado por antena (sin claves)
    `CREATE TABLE IF NOT EXISTS cpe_jobs (
       id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
       tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
       mikrotik_id UUID NOT NULL REFERENCES mikrotik_devices(id) ON DELETE CASCADE,
       user_id UUID REFERENCES users(id) ON DELETE SET NULL,
       action TEXT NOT NULL,
       status TEXT NOT NULL DEFAULT 'running',
       results JSONB NOT NULL DEFAULT '[]',
       created_at TIMESTAMPTZ DEFAULT now(),
       finished_at TIMESTAMPTZ
     )`,
    `CREATE INDEX IF NOT EXISTS cpe_jobs_idx ON cpe_jobs(mikrotik_id, created_at DESC)`,

    // Servidor de correo (SMTP): tenant_id NULL = configuración global del sistema
    `CREATE TABLE IF NOT EXISTS smtp_settings (
       id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
       tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
       host TEXT NOT NULL DEFAULT '',
       port INTEGER NOT NULL DEFAULT 587,
       secure BOOLEAN NOT NULL DEFAULT false,
       username TEXT,
       password TEXT,
       from_email TEXT NOT NULL DEFAULT '',
       from_name TEXT,
       domain TEXT,
       is_active BOOLEAN NOT NULL DEFAULT true,
       created_at TIMESTAMPTZ DEFAULT now(),
       updated_at TIMESTAMPTZ DEFAULT now()
     )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS smtp_settings_tenant_key
       ON smtp_settings(COALESCE(tenant_id, '00000000-0000-0000-0000-000000000000'::uuid))`,

    // Tokens de restablecimiento de contraseña (un solo uso, 60 minutos)
    `CREATE TABLE IF NOT EXISTS password_resets (
       id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
       user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
       token_hash TEXT NOT NULL UNIQUE,
       expires_at TIMESTAMPTZ NOT NULL,
       used_at TIMESTAMPTZ,
       created_at TIMESTAMPTZ DEFAULT now()
     )`,
    `CREATE INDEX IF NOT EXISTS password_resets_user_idx ON password_resets(user_id)`,

    // Historial de copias de seguridad (por ISP o del sistema completo)
    `CREATE TABLE IF NOT EXISTS backup_jobs (
       id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
       tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
       scope TEXT NOT NULL DEFAULT 'tenant',
       filename TEXT NOT NULL,
       size_bytes BIGINT NOT NULL DEFAULT 0,
       status TEXT NOT NULL DEFAULT 'ok',
       error TEXT,
       created_by UUID REFERENCES users(id) ON DELETE SET NULL,
       created_at TIMESTAMPTZ DEFAULT now()
     )`,
    `CREATE INDEX IF NOT EXISTS backup_jobs_idx ON backup_jobs(tenant_id, created_at DESC)`,

    // Destino remoto de las copias (Dropbox) y rastro del archivo subido
    `ALTER TABLE backup_jobs ADD COLUMN IF NOT EXISTS remote_path TEXT`,
    `ALTER TABLE backup_jobs ADD COLUMN IF NOT EXISTS remote_provider TEXT`,
    `CREATE TABLE IF NOT EXISTS backup_settings (
       id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
       tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
       tenant_key UUID GENERATED ALWAYS AS (COALESCE(tenant_id, '00000000-0000-0000-0000-000000000000'::uuid)) STORED,
       dropbox_enabled BOOLEAN NOT NULL DEFAULT false,
       auto_upload BOOLEAN NOT NULL DEFAULT true,
       dropbox_app_key TEXT,
       dropbox_app_secret TEXT,
       dropbox_refresh_token TEXT,
       dropbox_folder TEXT DEFAULT '/OmniSync',
       keep_remote INTEGER DEFAULT 10,
       created_at TIMESTAMPTZ DEFAULT now(),
       updated_at TIMESTAMPTZ DEFAULT now()
     )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS backup_settings_tenant_key ON backup_settings(tenant_key)`,
    // Roles: Asistente y Revendedor se retiraron → pasan a Técnico (user)
    `INSERT INTO user_roles (user_id, role)
       SELECT DISTINCT user_id, 'user'::app_role FROM user_roles WHERE role::text IN ('secretary', 'reseller')
     ON CONFLICT DO NOTHING`,
    `DELETE FROM user_roles WHERE role::text IN ('secretary', 'reseller')`,

    // Copia automática programada (se sube a Dropbox)
    `ALTER TABLE backup_settings ADD COLUMN IF NOT EXISTS schedule_enabled BOOLEAN NOT NULL DEFAULT false`,
    `ALTER TABLE backup_settings ADD COLUMN IF NOT EXISTS schedule_frequency TEXT NOT NULL DEFAULT 'daily'`,
    `ALTER TABLE backup_settings ADD COLUMN IF NOT EXISTS schedule_hour INTEGER NOT NULL DEFAULT 2`,
    `ALTER TABLE backup_settings ADD COLUMN IF NOT EXISTS schedule_weekday INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE backup_settings ADD COLUMN IF NOT EXISTS last_scheduled_at TIMESTAMPTZ`,
    `ALTER TABLE backup_settings ADD COLUMN IF NOT EXISTS last_scheduled_error TEXT`,

    // Nuevas secciones de permisos: correo y respaldos (solo admin por defecto)
    `INSERT INTO role_permissions (tenant_id, role, section, can_view, can_edit)
     SELECT t.id, r.role, s.section, r.role = 'admin', r.role = 'admin'
       FROM tenants t
       CROSS JOIN (VALUES ('admin'), ('user'), ('secretary'), ('reseller')) AS r(role)
       CROSS JOIN (VALUES ('correo'),('respaldos')) AS s(section)
     ON CONFLICT (tenant_id, role, section) DO NOTHING`,

    // Dominio + certificado HTTPS del panel (una sola fila, global del sistema)
    `CREATE TABLE IF NOT EXISTS ssl_settings (
       id INTEGER PRIMARY KEY DEFAULT 1,
       domain TEXT,
       email TEXT,
       status TEXT DEFAULT 'none',
       last_message TEXT,
       last_issued_at TIMESTAMPTZ,
       expires_at TIMESTAMPTZ,
       updated_at TIMESTAMPTZ DEFAULT now()
     )`,
    `INSERT INTO ssl_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING`,

    // Parámetros TR-069 que un modelo + firmware no sabe leer o escribir
    // (aprendidos de los faults por lib/acs-safe.ts; índices en '*')
    `CREATE TABLE IF NOT EXISTS acs_param_blocks (
       id SERIAL PRIMARY KEY,
       oui TEXT NOT NULL,
       product_class TEXT NOT NULL,
       firmware TEXT NOT NULL DEFAULT '',
       param TEXT NOT NULL,
       kind TEXT NOT NULL CHECK (kind IN ('read', 'write')),
       fault_code TEXT,
       fault_message TEXT,
       example_device TEXT,
       hits INTEGER NOT NULL DEFAULT 1,
       first_seen TIMESTAMPTZ NOT NULL DEFAULT now(),
       last_seen TIMESTAMPTZ NOT NULL DEFAULT now(),
       UNIQUE (oui, product_class, firmware, param, kind)
     )`,

    // ── WhatsApp (Evolution API, lib/whatsapp.ts) ──
    // Módulo apagado por defecto: el super admin lo activa y fija cuántos números tiene el ISP.
    `ALTER TABLE tenants ADD COLUMN IF NOT EXISTS enable_whatsapp BOOLEAN NOT NULL DEFAULT false`,
    `ALTER TABLE tenants ADD COLUMN IF NOT EXISTS wa_max_numbers INTEGER NOT NULL DEFAULT 1`,
    // Reglas comunes del ISP (horario, prioridades, palabras de respuesta, clave del plugin)
    `CREATE TABLE IF NOT EXISTS wa_settings (
       tenant_id UUID PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
       enabled BOOLEAN NOT NULL DEFAULT false,
       paused BOOLEAN NOT NULL DEFAULT false,
       hour_start SMALLINT NOT NULL DEFAULT 7,
       hour_end SMALLINT NOT NULL DEFAULT 20,
       days TEXT NOT NULL DEFAULT '1,2,3,4,5,6,0',
       priorities JSONB NOT NULL DEFAULT '{}'::jsonb,
       alert_disconnect BOOLEAN NOT NULL DEFAULT true,
       api_key_hash TEXT,
       api_key_hint TEXT,
       updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
     )`,
    `ALTER TABLE wa_settings ADD COLUMN IF NOT EXISTS optout_word TEXT NOT NULL DEFAULT 'BAJA'`,
    `ALTER TABLE wa_settings ADD COLUMN IF NOT EXISTS optin_words TEXT NOT NULL DEFAULT 'SI,ALTA,ACEPTO'`,
    `ALTER TABLE wa_settings ADD COLUMN IF NOT EXISTS decline_words TEXT NOT NULL DEFAULT 'NO'`,
    `ALTER TABLE wa_settings ADD COLUMN IF NOT EXISTS optin_any_message BOOLEAN NOT NULL DEFAULT false`,
    `ALTER TABLE wa_settings ADD COLUMN IF NOT EXISTS invite_wait_days SMALLINT NOT NULL DEFAULT 3`,
    `ALTER TABLE wa_settings ADD COLUMN IF NOT EXISTS footer TEXT NOT NULL DEFAULT 'Para no recibir más avisos responde {baja}.'`,
    `CREATE UNIQUE INDEX IF NOT EXISTS wa_settings_api_key ON wa_settings (api_key_hash) WHERE api_key_hash IS NOT NULL`,
    // Un número de WhatsApp (sesión de Evolution) por organización; uno es el por defecto
    `CREATE TABLE IF NOT EXISTS wa_numbers (
       id SERIAL PRIMARY KEY,
       tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
       label TEXT NOT NULL,
       display_name TEXT,
       instance_name TEXT NOT NULL UNIQUE,
       is_default BOOLEAN NOT NULL DEFAULT false,
       paused BOOLEAN NOT NULL DEFAULT false,
       interval_sec INTEGER NOT NULL DEFAULT 120,
       jitter_sec INTEGER NOT NULL DEFAULT 30,
       daily_cap INTEGER NOT NULL DEFAULT 300,
       invite_daily_cap INTEGER NOT NULL DEFAULT 25,
       signature TEXT,
       invite_template TEXT,
       invoice_template TEXT,
       menu JSONB,
       payment_link TEXT,
       payment_info TEXT,
       qr_image TEXT,
       webhook_secret TEXT NOT NULL DEFAULT encode(gen_random_bytes(24), 'hex'),
       connection_state TEXT NOT NULL DEFAULT 'close',
       connected_number TEXT,
       state_changed_at TIMESTAMPTZ,
       alerted_state TEXT,
       last_sent_at TIMESTAMPTZ,
       next_send_at TIMESTAMPTZ,
       created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
       updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
     )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS wa_numbers_default ON wa_numbers (tenant_id) WHERE is_default`,
    `ALTER TABLE wa_numbers ADD COLUMN IF NOT EXISTS welcome_template TEXT`,
    `ALTER TABLE wa_numbers ADD COLUMN IF NOT EXISTS support_phone TEXT`,
    // Organizaciones de UISP vistas en los avisos (source = UISP de origen) y su número asignado
    `CREATE TABLE IF NOT EXISTS wa_orgs (
       id SERIAL PRIMARY KEY,
       tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
       source TEXT NOT NULL DEFAULT '',
       org_id TEXT NOT NULL,
       name TEXT,
       number_id INTEGER REFERENCES wa_numbers(id) ON DELETE SET NULL,
       first_seen TIMESTAMPTZ NOT NULL DEFAULT now(),
       last_seen TIMESTAMPTZ NOT NULL DEFAULT now(),
       UNIQUE (tenant_id, source, org_id)
     )`,
    // Suscripción por número: new → invited → subscribed | declined | no_reply; opted_out = BAJA.
    // context = datos de la última factura/saldo que mandó el plugin (para el menú).
    `CREATE TABLE IF NOT EXISTS wa_subscribers (
       number_id INTEGER NOT NULL REFERENCES wa_numbers(id) ON DELETE CASCADE,
       phone TEXT NOT NULL,
       tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
       status TEXT NOT NULL DEFAULT 'new'
         CHECK (status IN ('new', 'invited', 'subscribed', 'declined', 'no_reply', 'opted_out')),
       client_ref TEXT,
       client_name TEXT,
       invited_at TIMESTAMPTZ,
       responded_at TIMESTAMPTZ,
       last_inbound_at TIMESTAMPTZ,
       not_on_whatsapp BOOLEAN NOT NULL DEFAULT false,
       context JSONB,
       context_at TIMESTAMPTZ,
       created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
       PRIMARY KEY (number_id, phone)
     )`,
    `CREATE INDEX IF NOT EXISTS wa_subscribers_status ON wa_subscribers (number_id, status)`,
    // Vinculación con el CRM de quien escribe: crm (vino en un aviso), phone (su teléfono está
    // en el CRM), id (dio su ID de cliente), manual (lo vinculó el admin); asked/failed = pendiente
    `ALTER TABLE wa_subscribers ADD COLUMN IF NOT EXISTS link_state TEXT`,
    `ALTER TABLE wa_subscribers ADD COLUMN IF NOT EXISTS link_attempts SMALLINT NOT NULL DEFAULT 0`,
    `ALTER TABLE wa_subscribers ADD COLUMN IF NOT EXISTS linked_at TIMESTAMPTZ`,
    `CREATE INDEX IF NOT EXISTS wa_subscribers_client ON wa_subscribers (number_id, client_ref) WHERE client_ref IS NOT NULL`,
    `ALTER TABLE wa_settings ADD COLUMN IF NOT EXISTS require_crm_link BOOLEAN NOT NULL DEFAULT true`,
    `ALTER TABLE wa_settings ADD COLUMN IF NOT EXISTS admin_phone TEXT`,
    // "No enviar": la organización no manda avisos hasta asignarle un número
    `ALTER TABLE wa_orgs ADD COLUMN IF NOT EXISTS muted BOOLEAN NOT NULL DEFAULT false`,
    `ALTER TABLE wa_settings ADD COLUMN IF NOT EXISTS new_orgs_muted BOOLEAN NOT NULL DEFAULT false`,
    // Dirección de consulta de cada plugin UISP (la manda el plugin en cada aviso)
    `CREATE TABLE IF NOT EXISTS wa_lookup_sources (
       tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
       source TEXT NOT NULL DEFAULT '',
       url TEXT NOT NULL,
       updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
       PRIMARY KEY (tenant_id, source)
     )`,
    // Cola: un mensaje por fila; dedupe_key evita repetir si UISP reenvía el webhook.
    // kind: notice (aviso de UISP) | invite (presentación) | reply (menú) | system | test.
    // waiting = aviso esperando que el cliente acepte la presentación.
    `CREATE TABLE IF NOT EXISTS wa_queue (
       id BIGSERIAL PRIMARY KEY,
       tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
       phone TEXT NOT NULL,
       message TEXT NOT NULL,
       event_type TEXT NOT NULL DEFAULT 'manual',
       priority SMALLINT NOT NULL DEFAULT 5,
       status TEXT NOT NULL DEFAULT 'pending',
       attempts SMALLINT NOT NULL DEFAULT 0,
       last_error TEXT,
       source TEXT,
       client_ref TEXT,
       dedupe_key TEXT,
       not_before TIMESTAMPTZ NOT NULL DEFAULT now(),
       created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
       sent_at TIMESTAMPTZ,
       updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
     )`,
    `ALTER TABLE wa_queue ADD COLUMN IF NOT EXISTS number_id INTEGER REFERENCES wa_numbers(id) ON DELETE CASCADE`,
    `ALTER TABLE wa_queue ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'notice'`,
    `ALTER TABLE wa_queue ADD COLUMN IF NOT EXISTS media TEXT`,
    `ALTER TABLE wa_queue DROP CONSTRAINT IF EXISTS wa_queue_status_check`,
    `ALTER TABLE wa_queue ADD CONSTRAINT wa_queue_status_check
       CHECK (status IN ('pending', 'waiting', 'sending', 'sent', 'failed', 'cancelled', 'skipped'))`,
    `DROP INDEX IF EXISTS wa_queue_next`,
    `CREATE INDEX IF NOT EXISTS wa_queue_next_n ON wa_queue (number_id, priority, created_at) WHERE status = 'pending'`,
    `CREATE INDEX IF NOT EXISTS wa_queue_wait ON wa_queue (number_id, phone) WHERE status = 'waiting'`,
    `CREATE INDEX IF NOT EXISTS wa_queue_stats ON wa_queue (tenant_id, created_at)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS wa_queue_dedupe ON wa_queue (tenant_id, dedupe_key) WHERE dedupe_key IS NOT NULL`,
    // Qué responden los clientes (SÍ/NO/BAJA y opciones del menú): mide la interacción
    `CREATE TABLE IF NOT EXISTS wa_interactions (
       id BIGSERIAL PRIMARY KEY,
       tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
       number_id INTEGER REFERENCES wa_numbers(id) ON DELETE CASCADE,
       phone TEXT NOT NULL,
       action TEXT NOT NULL,
       at TIMESTAMPTZ NOT NULL DEFAULT now()
     )`,
    `CREATE INDEX IF NOT EXISTS wa_interactions_t ON wa_interactions (number_id, at)`,
    // Historial de conexión de cada número (caídas = señal de riesgo)
    `CREATE TABLE IF NOT EXISTS wa_session_events (
       id BIGSERIAL PRIMARY KEY,
       tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
       state TEXT NOT NULL,
       detail TEXT,
       at TIMESTAMPTZ NOT NULL DEFAULT now()
     )`,
    `ALTER TABLE wa_session_events ADD COLUMN IF NOT EXISTS number_id INTEGER REFERENCES wa_numbers(id) ON DELETE CASCADE`,
    `CREATE INDEX IF NOT EXISTS wa_session_events_t ON wa_session_events (tenant_id, at)`,

    // ─── Respaldos de configuración y cambios de los MikroTik (lib/router-config.ts) ───
    `CREATE TABLE IF NOT EXISTS router_backups (
       id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
       mikrotik_id UUID NOT NULL REFERENCES mikrotik_devices(id) ON DELETE CASCADE,
       tenant_id UUID,
       created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
       reason TEXT NOT NULL,
       method TEXT,
       ros_version TEXT,
       size INTEGER,
       line_count INTEGER,
       hash TEXT NOT NULL,
       content TEXT NOT NULL,
       added INTEGER NOT NULL DEFAULT 0,
       removed INTEGER NOT NULL DEFAULT 0,
       sections TEXT[] NOT NULL DEFAULT '{}'
     )`,
    `CREATE INDEX IF NOT EXISTS router_backups_dev ON router_backups (mikrotik_id, created_at DESC)`,
    `CREATE TABLE IF NOT EXISTS router_backup_state (
       mikrotik_id UUID PRIMARY KEY REFERENCES mikrotik_devices(id) ON DELETE CASCADE,
       last_try_at TIMESTAMPTZ,
       last_ok_at TIMESTAMPTZ,
       last_error TEXT,
       last_method TEXT,
       ros_version TEXT,
       last_unchanged BOOLEAN,
       dirty_since TIMESTAMPTZ
     )`,
    // ─── Registro de clientes por técnicos (lib/uisp.ts, routes/techs.ts) ───
    `CREATE TABLE IF NOT EXISTS uisp_connections (
       tenant_id UUID PRIMARY KEY,
       base_url TEXT NOT NULL,
       crm_key_enc TEXT,
       nms_token_enc TEXT,
       last_test JSONB,
       updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
     )`,
    `CREATE TABLE IF NOT EXISTS tech_installers (
       id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
       tenant_id UUID NOT NULL,
       name TEXT NOT NULL,
       username TEXT NOT NULL,
       pass_hash TEXT NOT NULL,
       active BOOLEAN NOT NULL DEFAULT true,
       um_device_id UUID REFERENCES mikrotik_devices(id) ON DELETE SET NULL,
       um_customer TEXT,
       ip_ranges TEXT NOT NULL DEFAULT '',
       crm_org_id INTEGER,
       crm_org_name TEXT,
       plan_map JSONB NOT NULL DEFAULT '[]',
       created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
       last_login_at TIMESTAMPTZ
     )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS tech_installers_user ON tech_installers (lower(username))`,
    `ALTER TABLE tech_installers ADD COLUMN IF NOT EXISTS pppoe_pass_enc TEXT`,
    `ALTER TABLE tech_installers ADD COLUMN IF NOT EXISTS logo BYTEA`,
    `ALTER TABLE tech_installers ADD COLUMN IF NOT EXISTS antennas JSONB NOT NULL DEFAULT '[]'`,
    `ALTER TABLE tech_installers ADD COLUMN IF NOT EXISTS can_payments BOOLEAN NOT NULL DEFAULT false`,
    // Varias organizaciones del CRM por técnico, cada una con sus planes y perfiles del User Manager
    `ALTER TABLE tech_installers ADD COLUMN IF NOT EXISTS orgs JSONB NOT NULL DEFAULT '[]'`,
    `ALTER TABLE tech_installers ADD COLUMN IF NOT EXISTS can_kits BOOLEAN NOT NULL DEFAULT false`,
    `UPDATE tech_installers SET orgs = jsonb_build_array(jsonb_build_object('org_id', crm_org_id, 'org_name', crm_org_name, 'plan_map', plan_map))
      WHERE orgs = '[]'::jsonb AND (crm_org_id IS NOT NULL OR plan_map <> '[]'::jsonb)`,
    `ALTER TABLE tech_installers ADD COLUMN IF NOT EXISTS payment_orgs INTEGER[] NOT NULL DEFAULT '{}'`,
    // Programa de Windows: firmware aprobado y configuración estándar de las antenas (cifrada, lleva claves)
    `CREATE TABLE IF NOT EXISTS antenna_files (
       id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
       tenant_id UUID NOT NULL,
       kind TEXT NOT NULL,
       brand TEXT NOT NULL,
       name TEXT NOT NULL,
       arch TEXT,
       version TEXT,
       size INTEGER NOT NULL,
       sha256 TEXT NOT NULL,
       content BYTEA,
       sealed TEXT,
       approved BOOLEAN NOT NULL DEFAULT false,
       created_at TIMESTAMPTZ NOT NULL DEFAULT now()
     )`,
    `CREATE INDEX IF NOT EXISTS antenna_files_t ON antenna_files (tenant_id, kind, brand)`,
    `ALTER TABLE tech_installers ADD COLUMN IF NOT EXISTS pc_mk_config UUID REFERENCES antenna_files(id) ON DELETE SET NULL`,
    `ALTER TABLE tech_installers ADD COLUMN IF NOT EXISTS pc_ubnt_config UUID REFERENCES antenna_files(id) ON DELETE SET NULL`,
    `ALTER TABLE tech_installers ADD COLUMN IF NOT EXISTS pc_last_at TIMESTAMPTZ`,
    `CREATE TABLE IF NOT EXISTS antenna_setups (
       id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
       tenant_id UUID NOT NULL,
       tech_id UUID REFERENCES tech_installers(id) ON DELETE SET NULL,
       tech_name TEXT,
       brand TEXT NOT NULL,
       model TEXT,
       mac TEXT NOT NULL,
       serial TEXT,
       version TEXT,
       factory_version TEXT,
       status TEXT NOT NULL,
       detail TEXT,
       created_at TIMESTAMPTZ NOT NULL DEFAULT now()
     )`,
    `ALTER TABLE antenna_setups ADD COLUMN IF NOT EXISTS mac_kind TEXT`,
    `CREATE INDEX IF NOT EXISTS antenna_setups_t ON antenna_setups (tenant_id, created_at DESC)`,
    `CREATE TABLE IF NOT EXISTS tech_payments (
       id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
       tenant_id UUID NOT NULL,
       tech_id UUID REFERENCES tech_installers(id) ON DELETE SET NULL,
       tech_name TEXT,
       ref TEXT NOT NULL UNIQUE,
       crm_client_id INTEGER NOT NULL,
       client_name TEXT,
       client_ident TEXT,
       amount NUMERIC(14,2) NOT NULL,
       method_id TEXT,
       method_name TEXT,
       note TEXT,
       crm_payment_id INTEGER,
       outstanding_after NUMERIC(14,2),
       created_at TIMESTAMPTZ NOT NULL DEFAULT now()
     )`,
    `CREATE INDEX IF NOT EXISTS tech_payments_t ON tech_payments (tenant_id, created_at DESC)`,
    `ALTER TABLE tech_installers ADD COLUMN IF NOT EXISTS logo_mime TEXT`,
    `ALTER TABLE tech_installers ADD COLUMN IF NOT EXISTS logo_updated TIMESTAMPTZ`,
    // Última vez que la app bajó sus datos y huella de cada sector que tiene (sin claves)
    `ALTER TABLE tech_installers ADD COLUMN IF NOT EXISTS synced_at TIMESTAMPTZ`,
    `ALTER TABLE tech_installers ADD COLUMN IF NOT EXISTS synced_sectors JSONB`,
    `CREATE TABLE IF NOT EXISTS tech_registrations (
       id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
       tenant_id UUID NOT NULL,
       tech_id UUID REFERENCES tech_installers(id) ON DELETE SET NULL,
       tech_name TEXT,
       ref TEXT NOT NULL UNIQUE,
       status TEXT NOT NULL DEFAULT 'creating',
       client JSONB NOT NULL,
       plan_id INTEGER,
       plan_name TEXT,
       profile TEXT,
       um_device_id UUID,
       um_customer TEXT,
       pppoe_user TEXT,
       pppoe_pass_enc TEXT,
       ip TEXT,
       mac TEXT,
       macs TEXT[] NOT NULL DEFAULT '{}',
       brand TEXT,
       model TEXT,
       signal INTEGER,
       sector TEXT,
       crm_client_id INTEGER,
       crm_service_id INTEGER,
       site_id TEXT,
       nms_device_id TEXT,
       steps JSONB NOT NULL DEFAULT '{}',
       last_error TEXT,
       created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
       online_at TIMESTAMPTZ
     )`,
    `CREATE INDEX IF NOT EXISTS tech_registrations_t ON tech_registrations (tenant_id, created_at DESC)`,
    `CREATE TABLE IF NOT EXISTS tech_reg_photos (
       id BIGSERIAL PRIMARY KEY,
       reg_id UUID NOT NULL REFERENCES tech_registrations(id) ON DELETE CASCADE,
       kind TEXT NOT NULL,
       mime TEXT NOT NULL,
       data BYTEA NOT NULL,
       uploaded BOOLEAN NOT NULL DEFAULT false,
       created_at TIMESTAMPTZ NOT NULL DEFAULT now()
     )`,
    // ─── Respaldos del User Manager v6 (lib/um-backup.ts) ───
    `CREATE TABLE IF NOT EXISTS um_backups (
       id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
       mikrotik_id UUID NOT NULL REFERENCES mikrotik_devices(id) ON DELETE CASCADE,
       tenant_id UUID,
       created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
       reason TEXT NOT NULL,
       ros_version TEXT,
       umb_gz BYTEA NOT NULL,
       umb_size INTEGER NOT NULL,
       inventory TEXT NOT NULL,
       inv_hash TEXT NOT NULL,
       users INTEGER NOT NULL DEFAULT 0,
       customers INTEGER NOT NULL DEFAULT 0,
       profiles INTEGER NOT NULL DEFAULT 0,
       added INTEGER NOT NULL DEFAULT 0,
       removed INTEGER NOT NULL DEFAULT 0,
       changed INTEGER NOT NULL DEFAULT 0
     )`,
    `CREATE INDEX IF NOT EXISTS um_backups_dev ON um_backups (mikrotik_id, created_at DESC)`,
    `ALTER TABLE um_backups ADD COLUMN IF NOT EXISTS remote_path TEXT`,
    `ALTER TABLE um_backups ADD COLUMN IF NOT EXISTS remote_error TEXT`,
    `CREATE TABLE IF NOT EXISTS um_backup_state (
       mikrotik_id UUID PRIMARY KEY REFERENCES mikrotik_devices(id) ON DELETE CASCADE,
       has_um BOOLEAN,
       checked_at TIMESTAMPTZ,
       last_try_at TIMESTAMPTZ,
       last_ok_at TIMESTAMPTZ,
       last_error TEXT,
       alerted_day TEXT
     )`,
    `CREATE TABLE IF NOT EXISTS router_changes (
       id BIGSERIAL PRIMARY KEY,
       mikrotik_id UUID NOT NULL REFERENCES mikrotik_devices(id) ON DELETE CASCADE,
       tenant_id UUID,
       entry_key TEXT NOT NULL,
       at_text TEXT,
       action TEXT NOT NULL,
       by_user TEXT,
       trace TEXT,
       redo TEXT,
       ignored TEXT,
       baseline BOOLEAN NOT NULL DEFAULT false,
       seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
       UNIQUE (mikrotik_id, entry_key)
     )`,
    `CREATE INDEX IF NOT EXISTS router_changes_dev ON router_changes (mikrotik_id, seen_at DESC)`,
    `CREATE TABLE IF NOT EXISTS router_watch_state (
       mikrotik_id UUID PRIMARY KEY REFERENCES mikrotik_devices(id) ON DELETE CASCADE,
       seeded BOOLEAN NOT NULL DEFAULT false,
       updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
     )`,
    // Ajustes por ISP (tenant_id NULL = globales del super admin)
    `CREATE TABLE IF NOT EXISTS router_config_settings (
       id SERIAL PRIMARY KEY,
       tenant_id UUID UNIQUE,
       backup_enabled BOOLEAN NOT NULL DEFAULT true,
       backup_hour INTEGER NOT NULL DEFAULT 3,
       keep_days INTEGER NOT NULL DEFAULT 90,
       alerts_enabled BOOLEAN NOT NULL DEFAULT true,
       ignore_address_lists BOOLEAN NOT NULL DEFAULT true,
       ignore_omnisync BOOLEAN NOT NULL DEFAULT true,
       ignore_users TEXT NOT NULL DEFAULT '',
       updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
     )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS router_config_settings_global ON router_config_settings ((tenant_id IS NULL)) WHERE tenant_id IS NULL`,
    // Autoinstalación de antenas por el cliente (routes/install.ts)
    // Ajustes por ISP: usuario/clave/IP con que la app entra a las antenas de los kits
    // y la clave WiFi general de los sectores por marca.
    `CREATE TABLE IF NOT EXISTS install_settings (
       id SERIAL PRIMARY KEY,
       tenant_id UUID UNIQUE,
       ubnt_ip TEXT NOT NULL DEFAULT '192.168.1.20',
       ubnt_user TEXT,
       ubnt_pass TEXT,
       ubnt_wifi_key TEXT,
       mk_ip TEXT NOT NULL DEFAULT '192.168.88.1',
       mk_user TEXT,
       mk_pass TEXT,
       mk_api_port INTEGER NOT NULL DEFAULT 8728,
       mk_wifi_key TEXT,
       support_phone TEXT,
       updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
     )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS install_settings_global ON install_settings ((tenant_id IS NULL)) WHERE tenant_id IS NULL`,
    // Sectores a los que se puede conectar un kit (kind: airmax = Ubiquiti, mikrotik)
    `CREATE TABLE IF NOT EXISTS install_sectors (
       id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
       tenant_id UUID,
       name TEXT NOT NULL,
       ssid TEXT NOT NULL,
       kind TEXT NOT NULL,
       wifi_key TEXT,
       tower TEXT,
       latitude DOUBLE PRECISION,
       longitude DOUBLE PRECISION,
       azimuth INTEGER,
       enabled BOOLEAN NOT NULL DEFAULT true,
       created_at TIMESTAMPTZ NOT NULL DEFAULT now()
     )`,
    `CREATE INDEX IF NOT EXISTS install_sectors_t ON install_sectors (tenant_id)`,
    // Técnicos que usan el sector (vacío = todos): el cliente de un kit solo ve los sectores de su técnico
    `ALTER TABLE install_sectors ADD COLUMN IF NOT EXISTS tech_ids UUID[] NOT NULL DEFAULT '{}'`,
    // Clave NV2 (solo MikroTik): va aparte de la WPA2; vacía = la que trae la antena
    `ALTER TABLE install_sectors ADD COLUMN IF NOT EXISTS nv2_key TEXT`,
    `ALTER TABLE install_settings ADD COLUMN IF NOT EXISTS mk_nv2_key TEXT`,
    // Kits entregados al cliente: el QR lleva solo el código
    `CREATE TABLE IF NOT EXISTS install_kits (
       id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
       tenant_id UUID,
       code TEXT NOT NULL UNIQUE,
       brand TEXT NOT NULL,
       model TEXT,
       mac TEXT,
       antenna_ip TEXT,
       pppoe_user TEXT,
       client_name TEXT,
       client_phone TEXT,
       notes TEXT,
       status TEXT NOT NULL DEFAULT 'ready',
       created_by UUID,
       created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
       assigned_at TIMESTAMPTZ,
       started_at TIMESTAMPTZ,
       done_at TIMESTAMPTZ,
       progress JSONB,
       result JSONB
     )`,
    `CREATE INDEX IF NOT EXISTS install_kits_t ON install_kits (tenant_id, created_at DESC)`,
    // Clave PPPoE del kit, cifrada (la app la escribe en la antena; nunca se muestra)
    `ALTER TABLE install_kits ADD COLUMN IF NOT EXISTS pppoe_pass_enc TEXT`,
    `ALTER TABLE tech_registrations ADD COLUMN IF NOT EXISTS crm_org_id INTEGER`,
    `ALTER TABLE tech_registrations ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'tech'`,
    `ALTER TABLE tech_registrations ADD COLUMN IF NOT EXISTS kit_id UUID`,
    `ALTER TABLE install_kits ADD COLUMN IF NOT EXISTS reg_id UUID`,
    `ALTER TABLE install_kits ADD COLUMN IF NOT EXISTS tech_id UUID`,
    `ALTER TABLE install_kits ADD COLUMN IF NOT EXISTS require_gps BOOLEAN NOT NULL DEFAULT false`,
    // Un kit sin instalar vence a los 30 días: deja de entregar los datos de la antena y el PPPoE
    `ALTER TABLE install_kits ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ DEFAULT (now() + interval '30 days')`,
    // Comisión por instalar (lib/kit-fee.ts): valores generales, propios del técnico y los que quedaron en cada kit
    `ALTER TABLE install_settings ADD COLUMN IF NOT EXISTS fee_price INTEGER`,
    `ALTER TABLE install_settings ADD COLUMN IF NOT EXISTS fee_pct NUMERIC(5,2) NOT NULL DEFAULT 25`,
    `ALTER TABLE install_settings ADD COLUMN IF NOT EXISTS fee_days INTEGER NOT NULL DEFAULT 8`,
    `ALTER TABLE install_settings ADD COLUMN IF NOT EXISTS fee_min_signal INTEGER NOT NULL DEFAULT -75`,
    `ALTER TABLE tech_installers ADD COLUMN IF NOT EXISTS fee_pct NUMERIC(5,2)`,
    `ALTER TABLE install_kits ADD COLUMN IF NOT EXISTS installer_kind TEXT NOT NULL DEFAULT 'client'`,
    `ALTER TABLE install_kits ADD COLUMN IF NOT EXISTS installer_tech_id UUID`,
    `ALTER TABLE install_kits ADD COLUMN IF NOT EXISTS installer_name TEXT`,
    `ALTER TABLE install_kits ADD COLUMN IF NOT EXISTS installer_phone TEXT`,
    `ALTER TABLE install_kits ADD COLUMN IF NOT EXISTS fee_price INTEGER`,
    `ALTER TABLE install_kits ADD COLUMN IF NOT EXISTS fee_pct NUMERIC(5,2)`,
    `ALTER TABLE install_kits ADD COLUMN IF NOT EXISTS fee_status TEXT NOT NULL DEFAULT 'auto'`,
    `ALTER TABLE install_kits ADD COLUMN IF NOT EXISTS fee_at TIMESTAMPTZ`,
    // Antena en préstamo: estado, nota y dónde se devuelve (por técnico o zona)
    `ALTER TABLE install_kits ADD COLUMN IF NOT EXISTS loan_state TEXT NOT NULL DEFAULT 'loaned'`,
    `ALTER TABLE install_kits ADD COLUMN IF NOT EXISTS loan_note TEXT`,
    `ALTER TABLE install_kits ADD COLUMN IF NOT EXISTS loan_at TIMESTAMPTZ`,
    `ALTER TABLE tech_installers ADD COLUMN IF NOT EXISTS return_point TEXT`,
    // Pantallazo o foto con la MAC de la antena que se entregó
    `CREATE TABLE IF NOT EXISTS install_kit_photos (
       kit_id UUID PRIMARY KEY REFERENCES install_kits(id) ON DELETE CASCADE,
       mime TEXT NOT NULL,
       data BYTEA NOT NULL,
       created_at TIMESTAMPTZ NOT NULL DEFAULT now()
     )`,
    // Acuerdo firmado por el cliente (lib/kit-sign.ts): datos del ISP, texto y si los kits nuevos lo piden
    `ALTER TABLE install_settings ADD COLUMN IF NOT EXISTS sign_required BOOLEAN NOT NULL DEFAULT false`,
    `ALTER TABLE install_settings ADD COLUMN IF NOT EXISTS agreement_text TEXT`,
    `ALTER TABLE install_settings ADD COLUMN IF NOT EXISTS legal_name TEXT`,
    `ALTER TABLE install_settings ADD COLUMN IF NOT EXISTS legal_id TEXT`,
    `ALTER TABLE install_settings ADD COLUMN IF NOT EXISTS legal_address TEXT`,
    `ALTER TABLE install_settings ADD COLUMN IF NOT EXISTS legal_phone TEXT`,
    `ALTER TABLE install_settings ADD COLUMN IF NOT EXISTS legal_email TEXT`,
    `ALTER TABLE install_kits ADD COLUMN IF NOT EXISTS sign_required BOOLEAN NOT NULL DEFAULT false`,
    // Cuándo bajó la app los datos del kit (ya puede instalar sin internet)
    `ALTER TABLE install_kits ADD COLUMN IF NOT EXISTS downloaded_at TIMESTAMPTZ`,
    `CREATE TABLE IF NOT EXISTS install_kit_signatures (
       id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
       kit_id UUID NOT NULL REFERENCES install_kits(id) ON DELETE CASCADE,
       tenant_id UUID,
       name TEXT NOT NULL,
       cedula TEXT NOT NULL,
       text TEXT NOT NULL,
       mac TEXT,
       signature BYTEA NOT NULL,
       ip TEXT,
       agent TEXT,
       hash TEXT NOT NULL,
       pdf BYTEA NOT NULL,
       signed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
       voided_at TIMESTAMPTZ
     )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS install_kit_signatures_one ON install_kit_signatures (kit_id) WHERE voided_at IS NULL`,
    // Códigos de 6 números para que un cliente con servicio alinee su antena
    `CREATE TABLE IF NOT EXISTS install_align_codes (
       id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
       tenant_id UUID,
       code TEXT NOT NULL,
       client_name TEXT,
       client_phone TEXT,
       pppoe_user TEXT,
       status TEXT NOT NULL DEFAULT 'open',
       created_by UUID,
       created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
       expires_at TIMESTAMPTZ NOT NULL,
       started_at TIMESTAMPTZ,
       used_at TIMESTAMPTZ,
       identity JSONB,
       progress JSONB,
       result JSONB
     )`,
    // Técnico o zona cuya configuración tiene la antena (vacío = Ajustes generales)
    `ALTER TABLE install_align_codes ADD COLUMN IF NOT EXISTS tech_id UUID`,
    `CREATE INDEX IF NOT EXISTS install_align_codes_t ON install_align_codes (tenant_id, created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS install_align_codes_c ON install_align_codes (code) WHERE status = 'open'`,
    // Códigos de referencia (R-XXXX) de las fallas que ve el cliente; el detalle solo en el panel
    `CREATE TABLE IF NOT EXISTS install_refs (
       ref TEXT PRIMARY KEY,
       tenant_id UUID,
       kind TEXT NOT NULL,
       kit_id UUID,
       align_id UUID,
       code TEXT,
       client_name TEXT,
       pppoe_user TEXT,
       step TEXT,
       reason TEXT NOT NULL,
       detail TEXT,
       data JSONB,
       created_at TIMESTAMPTZ NOT NULL DEFAULT now()
     )`,
    `CREATE INDEX IF NOT EXISTS install_refs_t ON install_refs (tenant_id, created_at DESC)`,
    // Asistencia remota del router del cliente (lib/assist.ts): registro de cada sesión
    `CREATE TABLE IF NOT EXISTS assist_sessions (
       id UUID PRIMARY KEY,
       tenant_id UUID,
       created_by UUID,
       code TEXT NOT NULL,
       status TEXT NOT NULL,
       created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
       connected_at TIMESTAMPTZ,
       ended_at TIMESTAMPTZ,
       end_reason TEXT,
       gateway TEXT,
       device TEXT,
       client_ip TEXT,
       opened_count INTEGER NOT NULL DEFAULT 0,
       opened_by UUID
     )`,
    `CREATE INDEX IF NOT EXISTS assist_sessions_t ON assist_sessions (tenant_id, created_at DESC)`,
    // Si la API se reinicia, las asistencias en memoria se pierden: se cierran en el registro
    `UPDATE assist_sessions SET status = 'ended', ended_at = now(), end_reason = 'Omnisync se reinició' WHERE status <> 'ended'`,
  ];


  for (const sql of statements) {
    try {
      await pool.query(sql);
    } catch (error: any) {
      console.warn('[SCHEMA] isp:', error.message);
    }
  }
}
