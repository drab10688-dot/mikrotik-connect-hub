import express from 'express';
import cors from 'cors';
import { execSync } from 'child_process';
import helmet from 'helmet';
import { pool } from './lib/db';
import cron from 'node-cron';
import { authRouter } from './routes/auth';
import { devicesRouter } from './routes/devices';
import { pppoeRouter } from './routes/pppoe';
import { systemRouter } from './routes/system';
import { usersRouter } from './routes/users';
import { onuRouter } from './routes/onu';
import { genieacsRouter } from './routes/genieacs';
import { vpnRouter } from './routes/vpn';
import { netAccessRouter } from './routes/netaccess';
import { browserRouter, authorizeBrowserAccess, authorizeUserVnc } from './routes/browser';
import { winboxRouter, authorizeUserWinbox } from './routes/winbox';
import { prefetchBrowserImage } from './lib/user-browser';
import { tenantsRouter, tenantsPublicRouter } from './routes/tenants';
import { ispRouter, ispPublicRouter, requireSection, requireModule } from './routes/isp';
import { mailRouter } from './routes/mail';
import { backupRouter, runScheduledBackups } from './routes/backup';
import { sslRouter, renewSslIfNeeded } from './routes/ssl';
import { securityRouter } from './routes/security';
import { cpeRouter, refreshCpeSignals } from './routes/cpe';
import { monitorRouter } from './routes/monitor';
import { runNetMonitor } from './lib/net-monitor';
import { runPortMonitor } from './lib/port-monitor';
import { routerConfigRouter } from './routes/router-config';
import { assistRouter, assistPublicRouter, assistGateway } from './routes/assist';
import { sweepAssist } from './lib/assist';
import { installRouter, installPublicRouter } from './routes/install';
import { techsRouter } from './routes/techs';
import { techPublicRouter, sweepPending } from './routes/tech-public';
import { antennaSetupRouter, pcPublicRouter } from './routes/antenna-setup';
import { runRouterBackups, runChangeWatch } from './lib/router-config';
import { runUmBackups } from './lib/um-backup';
import { ensureIspSchema } from './lib/ensure-isp-schema';
import { authMiddleware, requireRole } from './middleware/auth';
import { runSignalCollectCron, runSignalCleanupCron } from './cron/signal-collect';
import { runPppoeMonitor, cleanupPppoeEvents } from './cron/pppoe-monitor';
import { collectAcsSignals, cleanupAcsSignals } from './lib/acs-signal';
import { syncAcsOwnership } from './lib/acs-tenant';
import { runAcsFaultWatcher } from './lib/acs-safe';
import { whatsappRouter, whatsappPublicRouter } from './routes/whatsapp';
import { runWhatsappDispatcher, cleanupWhatsapp, ensureEvolutionDatabase } from './lib/whatsapp';

// Re-export pool for backward compatibility with cron jobs
export { pool };

const app = express();
const PORT = process.env.PORT || 3000;

// Middleware
// Asistencia remota (puerto 8083 vía nginx): la página del router del cliente va
// ANTES de helmet/cors/parsers, con el cuerpo crudo, porque trae sus propios
// scripts y formularios. nginx 443 no deja llegar a esta ruta.
app.use('/api/assist-gw', express.raw({ type: () => true, limit: '9mb' }), assistGateway);

app.use(helmet());
app.use(cors());
// El proxy debe reenviar exactamente los cuerpos de formularios de firmware antiguo,
// incluidos multipart/captcha, antes de que los parsers JSON los transformen.
app.use(/^\/api\/netaccess\/[^/]+\/web\//, express.raw({ type: '*/*', limit: '10mb' }));
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// Health check
app.get('/api/health', (_, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// Public routes
app.use('/api/auth', authRouter);
app.use('/api/tenants/public', tenantsPublicRouter); // branding público por ISP
// WhatsApp: el plugin UISP encola con la clave de su ISP; Evolution avisa por la red interna
app.use('/api/public/whatsapp', whatsappPublicRouter);
// App "Cambio contraseña WiFi" del cliente (código → aceptar → túnel al router)
app.use('/api/public/assist', assistPublicRouter);
// App del cliente: autoinstalación de antenas con el código del kit
app.use('/api/public/kit', installPublicRouter);
app.use('/api/public/tech', techPublicRouter); // app Omnisync Técnico (token propio)
app.use('/api/public/pc', pcPublicRouter); // programa de Windows para antenas (token propio)
app.use('/api/public', ispPublicRouter); // resolución del token TR-069 por ISP



// Protected routes
app.use('/api/tenants', authMiddleware, tenantsRouter);
app.use('/api/isp', authMiddleware, ispRouter);
app.use('/api/devices', authMiddleware, devicesRouter);
app.use('/api/pppoe', authMiddleware, requireSection('pppoe'), requireModule('enable_mikrotik'), pppoeRouter);
app.use('/api/system', authMiddleware, systemRouter);
app.use('/api/auth/users', authMiddleware, requireRole('super_admin', 'admin'), usersRouter);
app.use('/api/onu', authMiddleware, requireSection('onus'), requireModule('enable_onus'), onuRouter);
app.use('/api/genieacs', authMiddleware, requireSection('onus'), requireModule('enable_onus'), requireModule('enable_tr069'), genieacsRouter);
// Acceso web directo a la ONU (sin TR-069), con perfiles aprendidos por modelo
// netaccess decide qué es editar (editRed); el proxy web de equipos es consulta.
app.use('/api/netaccess', authMiddleware, requireSection('red', 'view'), requireModule('enable_mikrotik'), netAccessRouter);
// Autorización del escritorio remoto para Nginx auth_request (sin sesión de Express)
app.get('/api/browser-authz', authorizeBrowserAccess);
// Escritorio PRIVADO por usuario: valida el token y enruta al contenedor propio
app.get('/api/browser-authz-vnc', authorizeUserVnc);
// Escritorio remoto: permiso propio (los técnicos lo reciben solo si el admin lo da)
app.use('/api/browser', authMiddleware, requireSection('escritorio', 'view'), browserRouter);
// WinBox remoto por usuario (Nginx 8082): permiso propio, aparte del escritorio
app.get('/api/winbox-authz-vnc', authorizeUserWinbox);
app.use('/api/winbox', authMiddleware, requireSection('winbox', 'view'), winboxRouter);
// Antenas de clientes por sede (credenciales, señal y cambios en lote por SSH)
app.use('/api/cpe', authMiddleware, requireSection('red', 'view'), requireModule('enable_mikrotik'), cpeRouter);
// Monitor de red: ping por MikroTik y alertas por Telegram del ISP
app.use('/api/monitor', authMiddleware, requireSection('mikrotik', 'view'), requireModule('enable_mikrotik'), monitorRouter);
// Respaldos de configuración y cambios de los MikroTik
app.use('/api/router-config', authMiddleware, requireSection('mikrotik', 'view'), requireModule('enable_mikrotik'), routerConfigRouter);
// Asistencia remota del router del cliente (técnicos con permiso de editar Red)
app.use('/api/assist', authMiddleware, requireSection('red', 'edit'), assistRouter);
// Kits y sectores de autoinstalación
app.use('/api/install', authMiddleware, requireSection('red', 'edit'), installRouter);
// Técnicos que registran clientes (app Omnisync Técnico) y conexión con UISP: solo administradores
app.use('/api/techs', authMiddleware, requireRole('super_admin', 'admin'), techsRouter);
app.use('/api/antenna-setup', authMiddleware, requireRole('super_admin', 'admin'), antennaSetupRouter);
app.use('/api/vpn', authMiddleware, requireSection('vpn'), vpnRouter);
// Servidor de correo (SMTP) y copias de seguridad por ISP / del sistema
app.use('/api/mail', authMiddleware, requireRole('super_admin', 'admin'), mailRouter);
app.use('/api/ssl', authMiddleware, requireRole('super_admin'), sslRouter);
app.use('/api/security', authMiddleware, requireRole('super_admin'), securityRouter);
app.use('/api/backup', authMiddleware, requireRole('super_admin', 'admin'), backupRouter);
// WhatsApp por ISP (Evolution): sesión QR, cola, panel y recomendaciones
app.use('/api/whatsapp', authMiddleware, requireSection('whatsapp'), requireModule('enable_whatsapp'), whatsappRouter);


// Aliases for frontend compatibility
app.use('/api/mikrotik', authMiddleware, (req, res, next) => {
  // Forward /api/mikrotik/command to /api/system/mikrotik/command
  if (req.path === '/command' && req.method === 'POST') {
    req.url = '/mikrotik/command';
    return systemRouter(req, res, next);
  }
  next();
});


// Cron: recolección de señal óptica cada 5 minutos
cron.schedule('*/5 * * * *', () => {
  console.log('[CRON] Running optical signal collection...');
  // ACS-driven: todas las ONUs conectadas a GenieACS (no requiere registro local)
  collectAcsSignals(pool)
    .then(r => console.log(`[CRON] ACS signal: ${r.collected}/${r.total} ONUs, ${r.alertsSent} alertas`))
    .catch(e => console.error('[CRON] ACS signal error:', e.message));
  // Legacy: ONUs registradas localmente y vinculadas a un MikroTik
  runSignalCollectCron(pool);
});

// Cron: limpieza de historial de señal óptica cada día a las 3:00 AM
cron.schedule('0 3 * * *', () => {
  console.log('[CRON] Running signal history cleanup...');
  cleanupAcsSignals(pool)
    .then(n => console.log(`[CRON] ACS signal cleanup: ${n} registros`))
    .catch(e => console.error('[CRON] ACS cleanup error:', e.message));
  runSignalCleanupCron(pool);
  cleanupPppoeEvents(pool)
    .then(n => console.log(`[CRON] PPPoE events cleanup: ${n} registros`))
    .catch(e => console.error('[CRON] PPPoE cleanup error:', e.message));
});

// Cron: señal leída desde las antenas de los clientes (cada 15 min, sin cambiar nada)
cron.schedule('*/15 * * * *', () => {
  refreshCpeSignals().catch((e) => console.error('[CPE] señal:', e.message));
});

// Cron: monitor de red (ping VPS→MikroTik y MikroTik→internet, alertas Telegram)
cron.schedule('* * * * *', () => {
  runNetMonitor().catch((e) => console.error('[MONITOR]', e.message));
});

// Cron: puertos Ethernet de routers y APs (100 Mbps en Gigabit, half-duplex, topados)
cron.schedule('*/5 * * * *', () => {
  runPortMonitor().catch((e) => console.error('[PUERTOS]', e.message));
});

// Asistencias: vencer códigos y sesiones (cada 30 s)
setInterval(() => { try { sweepAssist(); } catch (e: any) { console.error('[ASISTENCIA]', e.message); } }, 30_000).unref();

// Cron: cambios de configuración de los MikroTik (historial del router) cada 5 min
cron.schedule('2-59/5 * * * *', () => {
  runChangeWatch().catch((e) => console.error('[CAMBIOS]', e.message));
});

// Cron: respaldos de configuración (diario a la hora elegida y tras cambios)
cron.schedule('7-59/15 * * * *', () => {
  runRouterBackups().catch((e) => console.error('[RESPALDO]', e.message));
});

// Cron: respaldo diario de la base del User Manager v6 (aparte del /export)
cron.schedule('11-59/15 * * * *', () => {
  runUmBackups().catch((e) => console.error('[USER MANAGER]', e.message));
});

// Cron: copias automáticas programadas desde Respaldos (revisa cada hora)
cron.schedule('5 * * * *', () => {
  runScheduledBackups().catch(e => console.error('[BACKUP] cron error:', e.message));
});

// Cron: renovación del certificado HTTPS del panel (diaria, 4:15 AM)
cron.schedule('15 4 * * *', () => {
  renewSslIfNeeded().catch(e => console.error('[SSL] cron error:', e.message));
});

// Cron: monitor de sesiones PPPoE (detecta desconexiones) cada minuto
cron.schedule('* * * * *', () => {
  runPppoeMonitor(pool).catch(e => console.error('[CRON] PPPoE monitor error:', e.message));
});

// Registros de técnicos que quedaron esperando conexión: cada 2 minutos
cron.schedule('*/2 * * * *', () => {
  sweepPending().catch(e => console.error('[TECNICOS] pendientes:', e.message));
});

// Sincroniza la propiedad multi-ISP aunque ningún usuario tenga una sesión
// abierta. Así un JWT expirado no impide reclamar las ONUs por su enlace TR-069.
cron.schedule('* * * * *', () => {
  syncAcsOwnership(true)
    .then((result) => {
      if (result.created || result.reassigned || result.removed) {
        console.log(
          `[ACS] propiedad: ${result.scanned} revisadas, ${result.matched} con token válido, ` +
          `${result.created} asignadas, ${result.reassigned} reasignadas, ${result.removed} retiradas`
        );
      }
    })
    .catch((e: any) => console.error('[ACS] sincronización:', e.message));
});

// Cron: tareas TR-069 trabadas por un parámetro que la ONU no sabe leer o
// escribir: se aprende el parámetro por modelo y se reintenta sin él.
cron.schedule('* * * * *', () => {
  runAcsFaultWatcher()
    .then((r) => { if (r.handled) console.log(`[ACS-SEGURO] ${r.handled} tarea(s) trabada(s) resueltas`); })
    .catch((e: any) => console.error('[ACS-SEGURO]', e.message));
});

// Cron: WhatsApp — como máximo un mensaje por ISP en cada vuelta (pausa, horario y tope por ISP)
cron.schedule('* * * * *', () => {
  runWhatsappDispatcher().catch((e: any) => console.error('[WA]', e.message));
});

// Cron: limpieza del historial de WhatsApp (90 días), diaria 3:20 AM
cron.schedule('20 3 * * *', () => {
  cleanupWhatsapp()
    .then((n) => { if (n) console.log(`[WA] limpieza: ${n} mensajes viejos`); })
    .catch((e: any) => console.error('[WA] limpieza:', e.message));
});

// Red de seguridad: una promesa rechazada sin capturar en una ruta (Express 4
// no captura errores async) ya no tumba toda la API para todos los ISP.
process.on('unhandledRejection', (reason: any) => {
  console.error('[API] Promesa rechazada sin capturar:', reason?.stack || reason);
});

app.listen(PORT, () => {
  console.log(`🚀 OmniSync API running on port ${PORT}`);

  // Imagen del escritorio remoto lista de antemano (evita esperas al abrir)
  prefetchBrowserImage().catch(() => undefined);

  // Esquema multi-ISP (tokens TR-069, permisos, peers VPN)
  ensureIspSchema(pool)
    .then(async () => {
      const result = await syncAcsOwnership(true);
      console.log(
        `[ACS] propiedad inicial: ${result.scanned} revisadas, ${result.matched} con token válido, ` +
        `${result.created} asignadas, ${result.reassigned} reasignadas, ${result.removed} retiradas`
      );
    })
    .catch((e: any) => console.error('[SCHEMA/ACS] inicio:', e.message));

  // Base "evolution" (WhatsApp) en el mismo Postgres; update.sh ya la crea, esto es respaldo
  ensureEvolutionDatabase(pool).catch((e: any) => console.warn('[WA] base evolution:', e.message));

  // Auto-configure WireGuard route after a short delay (wait for DNS)
  setTimeout(async () => {
    try {
      // Try multiple methods to find WireGuard container IP
      const methods = [
        "getent hosts omnisync-wireguard | awk '{print $1}' | head -1",
        "getent hosts wireguard | awk '{print $1}' | head -1",
        "docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}' omnisync-wireguard 2>/dev/null | awk '{print $NF}'",
      ];
      
      let wgIp = '';
      for (const cmd of methods) {
        try {
          const result = execSync(cmd, { encoding: 'utf-8', timeout: 5000 }).trim();
          if (result && /^\d+\.\d+\.\d+\.\d+$/.test(result)) {
            wgIp = result;
            break;
          }
        } catch {}
      }
      
      if (wgIp) {
        // First ensure WireGuard is on our network
        try {
          execSync(
            `docker network connect omnisync_omnisync-net omnisync-wireguard 2>/dev/null || true`,
            { timeout: 10000 }
          );
        } catch {}
        
        // Re-resolve after network connect
        try {
          const freshIp = execSync(
            `docker inspect omnisync-wireguard --format '{{range $k,$v := .NetworkSettings.Networks}}{{if eq $k "omnisync_omnisync-net"}}{{$v.IPAddress}}{{end}}{{end}}' 2>/dev/null`,
            { encoding: 'utf-8', timeout: 5000 }
          ).trim();
          if (freshIp && /^\d+\.\d+\.\d+\.\d+$/.test(freshIp)) {
            wgIp = freshIp;
          }
        } catch {}
        
        // Add route
        try {
          execSync(`ip route replace 10.13.13.0/24 via ${wgIp}`, { timeout: 5000 });
          console.log(`🔗 WireGuard route configured via ${wgIp}`);
        } catch (routeErr: any) {
          console.log(`⚠️ Could not add WireGuard route: ${routeErr.message}`);
        }
        
        // Setup iptables forwarding on WireGuard container
        try {
          const fwdCmds = [
            'iptables -C FORWARD -i eth0 -o wg0 -j ACCEPT 2>/dev/null || iptables -A FORWARD -i eth0 -o wg0 -j ACCEPT',
            'iptables -C FORWARD -i wg0 -o eth0 -j ACCEPT 2>/dev/null || iptables -A FORWARD -i wg0 -o eth0 -j ACCEPT',
            'iptables -t nat -C POSTROUTING -s 172.16.0.0/12 -o wg0 -j MASQUERADE 2>/dev/null || iptables -t nat -A POSTROUTING -s 172.16.0.0/12 -o wg0 -j MASQUERADE',
          ].join(' && ');
          execSync(`docker exec omnisync-wireguard sh -c '${fwdCmds}'`, { timeout: 10000 });
          console.log(`🔗 WireGuard iptables forwarding configured`);
        } catch (fwErr: any) {
          console.log(`⚠️ Could not configure WireGuard forwarding: ${fwErr.message}`);
        }
      } else {
        console.log('ℹ️ WireGuard container not found, skipping route setup');
      }
    } catch (err: any) {
      console.log(`ℹ️ WireGuard route setup skipped: ${err.message}`);
    }
  }, 5000);
});
