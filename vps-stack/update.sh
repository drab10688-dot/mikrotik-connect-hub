#!/bin/bash
# ============================================
# OmniSync - Actualización COMPLETA (API + Frontend)
# Ejecutar DESDE EL VPS:  bash update.sh
# ============================================
set -e

GREEN='\033[0;32m'; YELLOW='\033[1;33m'; RED='\033[0;31m'; CYAN='\033[0;36m'; NC='\033[0m'

INSTALL_DIR="/opt/omnisync"
FRONTEND_DIR="$INSTALL_DIR/frontend/dist"
REPO_URL="${REPO_URL:-https://github.com/drab10688-dot/mikrotik-connect-hub.git}"
BRANCH="${BRANCH:-main}"

echo -e "${CYAN}=== OmniSync :: Actualización completa ===${NC}"

command -v git >/dev/null || { apt-get update && apt-get install -y git; }
if ! command -v node &>/dev/null; then
  curl -fsSL https://deb.nodesource.com/setup_20.x | bash -
  apt-get install -y nodejs
fi

TEMP_DIR=$(mktemp -d)
echo -e "${YELLOW}1/5 Descargando código (${BRANCH})...${NC}"
# Descarga por codeload para evitar proxies o configuraciones Git que intentan
# autenticar incluso cuando el repositorio es público.
ARCHIVE_URL="https://codeload.github.com/drab10688-dot/mikrotik-connect-hub/tar.gz/refs/heads/${BRANCH}"
ARCHIVE_FILE=$(mktemp)
if ! curl -fL --retry 3 --connect-timeout 15 "$ARCHIVE_URL" -o "$ARCHIVE_FILE" || \
   ! tar -xzf "$ARCHIVE_FILE" --strip-components=1 -C "$TEMP_DIR"; then
  rm -f "$ARCHIVE_FILE"
  echo -e "${RED}✗ No se pudo descargar el código del repositorio público.${NC}"
  echo -e "${RED}  Verifica conexión a internet y acceso a codeload.github.com.${NC}"
  exit 1
fi
rm -f "$ARCHIVE_FILE"
cd "$TEMP_DIR"
COMMIT="${BRANCH} $(date -u +%Y-%m-%dT%H:%M:%SZ)"
echo -e "${GREEN}Commit descargado: ${COMMIT}${NC}"

echo -e "${YELLOW}2/5 Sincronizando stack (preservando .env y datos)...${NC}"
mkdir -p "$INSTALL_DIR"
rsync -a --delete \
  --exclude '.env' \
  --exclude 'frontend' \
  --exclude 'data' \
  --exclude 'nginx/certs' \
  --exclude '*.log' \
  "$TEMP_DIR/vps-stack/" "$INSTALL_DIR/"
chmod 700 "$INSTALL_DIR/recover-super-admin.sh" 2>/dev/null || true

# Migraciones idempotentes de base de datos (multi-ISP, permisos, PPPoE)
if [ -d "$INSTALL_DIR/db/migrations" ]; then
  for f in "$INSTALL_DIR"/db/migrations/*.sql; do
    [ -f "$f" ] || continue
    docker exec -i omnisync-postgres psql -U "${DB_USER:-omnisync}" -d "${DB_NAME:-omnisync}" < "$f" >/dev/null 2>&1 \
      && echo -e "${GREEN}✓ Migración $(basename "$f")${NC}" \
      || echo -e "${YELLOW}⚠ Migración $(basename "$f") omitida${NC}"
  done
fi

echo -e "${YELLOW}3/5 Reconstruyendo API (sin caché)...${NC}"
cd "$INSTALL_DIR"
# WhatsApp (Evolution API): clave interna API↔Evolution y su base en el mismo Postgres
grep -q '^EVOLUTION_API_KEY=.' "$INSTALL_DIR/.env" || echo "EVOLUTION_API_KEY=$(openssl rand -hex 24)" >> "$INSTALL_DIR/.env"
docker exec omnisync-postgres psql -U "${DB_USER:-omnisync}" -d "${DB_NAME:-omnisync}" -tAc \
  "SELECT 1 FROM pg_database WHERE datname = 'evolution'" 2>/dev/null | grep -q 1 \
  || docker exec omnisync-postgres psql -U "${DB_USER:-omnisync}" -d "${DB_NAME:-omnisync}" -c "CREATE DATABASE evolution" >/dev/null 2>&1 \
  || echo -e "${YELLOW}⚠ No se pudo crear la base de Evolution (WhatsApp)${NC}"
docker compose build --no-cache api
docker compose up -d api
docker compose pull evolution >/dev/null 2>&1 || true
docker compose up -d evolution >/dev/null 2>&1 || \
  echo -e "${YELLOW}⚠ Evolution (WhatsApp) no arrancó: docker logs omnisync-evolution${NC}"
# Navegador remoto: se actualiza/levanta SIN tocar el túnel L2TP.
docker compose pull remote-browser >/dev/null 2>&1 || true
# --force-recreate aplica cambios de seguridad/red aunque la imagen sea la misma.
docker compose up -d --force-recreate remote-browser >/dev/null 2>&1 || \
  echo -e "${YELLOW}⚠ Navegador remoto no disponible; se creará al primer uso${NC}"
# WinBox remoto por usuario (WinBox 4 nativo, vps-stack/winbox). El contenedor
# global omnisync-winbox (WinBox 3 + Wine) de versiones viejas se retira.
docker rm -f omnisync-winbox >/dev/null 2>&1 || true
echo -e "${YELLOW}Construyendo WinBox remoto (1-2 min la primera vez)...${NC}"
bash "$INSTALL_DIR/build-winbox.sh" || true
# Certificado autofirmado para los escritorios remotos (KasmVNC exige HTTPS)
mkdir -p "$INSTALL_DIR/nginx/certs"
if [ ! -f "$INSTALL_DIR/nginx/certs/remote.crt" ]; then
  openssl req -x509 -nodes -newkey rsa:2048 -days 3650 \
    -keyout "$INSTALL_DIR/nginx/certs/remote.key" \
    -out "$INSTALL_DIR/nginx/certs/remote.crt" \
    -subj "/CN=omnisync-remote" >/dev/null 2>&1
fi

bash "$INSTALL_DIR/configure-browser-routing.sh"

# Conserva el servidor L2TP existente. El instalador ahora es idempotente:
# actualiza usuarios/hooks/rutas sin eliminar el contenedor ni cortar ppp0.
set -a
. "$INSTALL_DIR/.env"
set +a
bash "$INSTALL_DIR/install-l2tp.sh" --onu-nets "${ONU_NETS:-10.0.0.0/8,172.16.0.0/12,192.168.0.0/16}"

# No confundir un contenedor L2TP encendido con una MikroTik conectada.
if ! ip -o -4 addr show 2>/dev/null | grep -qE ' ppp[0-9]+ .* peer 192\.168\.42\.'; then
  echo -e "${YELLOW}⚠ El servidor VPN está activo, pero no hay sesión PPP de MikroTik.${NC}"
  echo -e "${YELLOW}  Pega nuevamente el script actual: /opt/omnisync-l2tp/mikrotik-l2tp.rsc${NC}"
  echo -e "${YELLOW}  Diagnóstico: docker logs --tail=100 omnisync-l2tp${NC}"
fi

echo -e "${YELLOW}4/5 Compilando frontend...${NC}"
cd "$TEMP_DIR"
echo "VITE_API_BASE_URL=/api" > .env.production
npm install --legacy-peer-deps 2>/dev/null || npm install
npm run build
mkdir -p "$FRONTEND_DIR"
rm -rf "${FRONTEND_DIR:?}"/*
cp -r dist/* "$FRONTEND_DIR"/
echo "$COMMIT" > "$FRONTEND_DIR/VERSION.txt"
echo "$COMMIT" > "$INSTALL_DIR/VERSION.txt"

echo -e "${YELLOW}5/5 Validando y reiniciando Nginx...${NC}"
cd "$INSTALL_DIR"
# Directorio reservado para futuras rutas de escritorios aislados.
mkdir -p /opt/omnisync/nginx-dyn
# Elimina bloques dinámicos anteriores: podían dejar Nginx caído si un
# contenedor/puerto de ISP ya no existía o estaba ocupado.
rm -f /opt/omnisync/nginx-dyn/browser-*.conf

# Garantiza el certificado TLS justo antes de validar (los escritorios 8081/8082 lo exigen)
mkdir -p "$INSTALL_DIR/nginx/certs"
if [ ! -s "$INSTALL_DIR/nginx/certs/remote.crt" ] || [ ! -s "$INSTALL_DIR/nginx/certs/remote.key" ]; then
  openssl req -x509 -nodes -newkey rsa:2048 -days 3650 \
    -keyout "$INSTALL_DIR/nginx/certs/remote.key" \
    -out "$INSTALL_DIR/nginx/certs/remote.crt" \
    -subj "/CN=omnisync-remote" >/dev/null 2>&1
fi
# Validación aislada: `docker compose run` intentaba recrear redes y fallaba
# con "network has active endpoints". Usamos un contenedor efímero conectado a
# la MISMA red del stack para que resuelvan los upstreams (api, browser...).
NET_NAME="$(docker inspect -f '{{range $k,$v := .NetworkSettings.Networks}}{{$k}}{{"\n"}}{{end}}' omnisync-api 2>/dev/null | head -1)"
[ -z "$NET_NAME" ] && NET_NAME="omnisync_default"
if ! docker network inspect "$NET_NAME" >/dev/null 2>&1; then
  NET_NAME=""
fi
NGINX_TEST_OUT="$(docker run --rm ${NET_NAME:+--network "$NET_NAME"} \
  -v "$INSTALL_DIR/nginx/nginx.conf:/etc/nginx/nginx.conf:ro" \
  -v "$INSTALL_DIR/nginx-dyn:/etc/nginx/conf.d:ro" \
  -v "$INSTALL_DIR/nginx/certs:/etc/nginx/certs:ro" \
  -v "$FRONTEND_DIR:/usr/share/nginx/html:ro" \
  nginx:alpine nginx -t 2>&1)" || NGINX_TEST_FAILED=1
echo "$NGINX_TEST_OUT"
if [ "${NGINX_TEST_FAILED:-0}" = "1" ]; then
  if echo "$NGINX_TEST_OUT" | grep -q "host not found in upstream"; then
    echo -e "${YELLOW}⚠ No se pudo resolver un upstream durante la validación (DNS del test). Continuando: Nginx se verifica tras reiniciar.${NC}"
  else
    echo -e "${RED}✗ Configuración Nginx inválida. No se reinició el proxy.${NC}"
    exit 1
  fi
fi

# --force-recreate: los cambios de mapeo de puertos (8081) sólo se
# aplican si el contenedor se recrea; un simple `up -d` lo deja igual.
# Recrear ambos a la vez libera :7547 de GenieACS y lo asigna a Nginx sin
# dejar el despliegue con el mapeo antiguo.
docker compose up -d --force-recreate genieacs nginx
# Reaplicar config CWMP (Connection Request inmediato, tiempos e Inform rápido)
if [ -f "./genieacs-config.sh" ]; then
  sleep 8
  ACS_CR_USER="${ACS_CR_USER:-omnisync}" ACS_CR_PASS="${ACS_CR_PASS:-OmniSync2026}" \
    bash ./genieacs-config.sh 2>&1 | tail -6
fi
# Reaplica rutas/NAT después de recrear GenieACS: su subred Docker puede cambiar
# y debe alcanzar las ONUs por las interfaces PPP del túnel.
if [ -x "/opt/omnisync-l2tp/l2tp-routes.sh" ]; then
  /opt/omnisync-l2tp/l2tp-routes.sh
fi
# Aprende las redes reales de las ONU desde GenieACS y crea rutas/NAT hacia
# ellas: sin esto el Connection Request falla y los cambios tardan minutos.
if [ -f "./sync-onu-routes.sh" ]; then
  bash ./sync-onu-routes.sh --install 2>&1 | tail -12
fi

# TR-069 TCP entra por Nginx para procesar /tr069/<token>/.
if command -v ufw >/dev/null 2>&1; then
  ufw allow 7547/tcp >/dev/null 2>&1 || true
fi
# Firewall: escritorio remoto (Chromium 8081) y WinBox (8082), HTTPS + token del panel.
# Los escritorios por usuario no publican puertos: van por Nginx.
if command -v ufw >/dev/null 2>&1; then
  ufw allow 8081/tcp >/dev/null 2>&1 || true
  ufw allow 8082/tcp >/dev/null 2>&1 || true
  ufw allow 8083/tcp >/dev/null 2>&1 || true
  ufw delete allow 8100:8129/tcp >/dev/null 2>&1 || true
  echo -e "${GREEN}✓ Puertos 8081 y 8082 abiertos en UFW (8100-8129 retirados)${NC}"
fi

# Recrea el navegador remoto para aplicar perfil efímero / incógnito forzado
docker compose -f "$INSTALL_DIR/docker-compose.yml" up -d --force-recreate remote-browser >/dev/null 2>&1 || true

# Aislamiento del navegador remoto (sin salida a internet, sólo redes privadas)
if [ -f "$INSTALL_DIR/browser-firewall.sh" ]; then
  bash "$INSTALL_DIR/browser-firewall.sh" || true
fi

# Las copias se programan en el panel (Respaldos → Copia automática → Dropbox).
# Retira la copia local diaria de una versión anterior (quedaba en el mismo VPS).
rm -f /etc/cron.d/omnisync-backup /etc/logrotate.d/omnisync-backup
# fail2ban/firewall en servidores existentes: sudo bash $INSTALL_DIR/seguridad.sh fail2ban

# Comprobación real del escritorio remoto (HTTPS autofirmado)
for P in 8081 8082; do
  CODE=$(curl -sk -o /dev/null -w '%{http_code}' --max-time 5 "https://localhost:$P/" || echo 000)
  if [ "$CODE" = "000" ]; then
    echo -e "${RED}✗ Puerto $P no responde. Mapeo publicado:${NC}"
    docker port omnisync-nginx || true
  else
    echo -e "${GREEN}✓ Puerto $P responde (HTTP $CODE)${NC}"
  fi
done


cd /root && rm -rf "$TEMP_DIR"

echo -e "${GREEN}=== Actualizado ✓  (${COMMIT}) ===${NC}"
echo "Verifica versión desplegada:  curl -s http://localhost/VERSION.txt"
echo "Logs API:                     docker compose -f $INSTALL_DIR/docker-compose.yml logs --tail=50 api"
echo "Recuperar superadministrador: sudo $INSTALL_DIR/recover-super-admin.sh"

echo "Probar navegador/ONU:         sudo bash $INSTALL_DIR/test-browser.sh 10.82.0.29 80"
echo -e "${CYAN}Recuerda en el navegador: Ctrl+Shift+R (recarga forzada)${NC}"
