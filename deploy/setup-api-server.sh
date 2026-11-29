#!/usr/bin/env bash
# =====================================================================
# 🛠  Set up the Let's Speak API server from zero (fresh Ubuntu server)
#
#   1. From the laptop, copy two files to the server:
#        /root/backend.tar   (git archive of lets-talk-backend)
#        /root/backend.env   (the backend .env from the laptop)
#   2. On the server:   bash /root/setup-api-server.sh
#
# Creates:  /opt/letsspeak/{app, api.env, db.env, docker-compose.yml, Caddyfile}
# Runs:     letsspeak-mongo (database), letsspeak-api (backend), letsspeak-caddy (HTTPS)
# Domain:   api.letsspeakglobal.com must already point to THIS server's IP.
# Safe to run again (keeps the database and passwords).
# =====================================================================
set -euo pipefail
DOMAIN="api.letsspeakglobal.com"
APP=/opt/letsspeak

[ -f /root/backend.tar ] || { echo "❌ /root/backend.tar not found (copy it from the laptop first)"; exit 1; }
[ -f /root/backend.env ] || { echo "❌ /root/backend.env not found (copy it from the laptop first)"; exit 1; }

echo "▶ 1/7 Docker…"
if ! command -v docker >/dev/null 2>&1; then
  curl -fsSL https://get.docker.com | sh >/dev/null
fi
systemctl enable --now docker >/dev/null 2>&1 || true
docker --version

echo "▶ 2/7 Firewall (SSH + web only)…"
if command -v ufw >/dev/null 2>&1; then
  ufw allow 22/tcp >/dev/null
  ufw allow 80/tcp >/dev/null
  ufw allow 443/tcp >/dev/null
  ufw allow 443/udp >/dev/null
  ufw --force enable >/dev/null
fi

echo "▶ 3/7 Backend code…"
mkdir -p "$APP/app" "$APP/backups"
tar -xf /root/backend.tar -C "$APP/app"
rm -f "$APP/app/.env" # settings come from api.env, never from the code folder

echo "▶ 4/7 Database password…"
cd "$APP"
if [ ! -f db.env ]; then
  printf 'MONGO_USER=letsspeak\nMONGO_PASS=%s\n' "$(openssl rand -hex 24)" > db.env
  chmod 600 db.env
fi
ln -sf db.env .env # docker compose reads .env by itself → no "empty user" mistakes
set -a; . ./db.env; set +a

echo "▶ 5/7 Backend settings (api.env)…"
# laptop .env → remove Windows line endings and the lines we set ourselves
tr -d '\r' < /root/backend.env \
  | grep -vE '^(MONGO_URI|PORT|NODE_ENV|TZ|ENFORCE_AUTH|LIVE_PROVIDER|LIVEKIT_URL)=' > api.env
cat >> api.env <<EOF

# ---- set by setup-api-server.sh ----
MONGO_URI=mongodb://${MONGO_USER}:${MONGO_PASS}@letsspeak-mongo:27017/lets_talk?authSource=admin
PORT=5000
NODE_ENV=production
TZ=Asia/Kolkata
ENFORCE_AUTH=true
LIVE_PROVIDER=livekit
LIVEKIT_URL=wss://audio.letsspeakglobal.com
EOF
chmod 600 api.env

cat > Caddyfile <<EOF
${DOMAIN} {
  encode gzip
  reverse_proxy letsspeak-api:5000
}
EOF

cat > docker-compose.yml <<'EOF'
services:
  mongo:
    image: mongo:8
    container_name: letsspeak-mongo
    restart: unless-stopped
    command: ["--wiredTigerCacheSizeGB", "3"]
    environment:
      MONGO_INITDB_ROOT_USERNAME: ${MONGO_USER}
      MONGO_INITDB_ROOT_PASSWORD: ${MONGO_PASS}
    volumes:
      - mongo_data:/data/db
  api:
    image: node:22-bookworm-slim
    container_name: letsspeak-api
    restart: unless-stopped
    working_dir: /app
    env_file: api.env
    volumes:
      - ./app:/app
    # install packages only when package-lock.json changed, then start on several CPU cores
    command: ["sh", "-c", "[ node_modules/.package-lock.json -nt package-lock.json ] || npm ci --omit=dev --no-audit --no-fund; exec node cluster.js"]
    depends_on: [mongo]
  caddy:
    image: caddy:2
    container_name: letsspeak-caddy
    restart: unless-stopped
    ports: ["80:80", "443:443", "443:443/udp"]
    volumes:
      - ./Caddyfile:/etc/caddy/Caddyfile
      - caddy_data:/data
      - caddy_config:/config
    depends_on: [api]
volumes:
  mongo_data:
  caddy_data:
  caddy_config:
EOF

echo "▶ 6/7 Starting (first start installs packages, ~1–2 min)…"
docker compose up -d
ok=""
for i in $(seq 1 36); do
  sleep 5
  code=$(curl -s -o /dev/null -w '%{http_code}' "https://${DOMAIN}/api/attendance-rules" || true)
  if [ "$code" = "200" ]; then ok=1; break; fi
  printf '.'
done
echo

echo "▶ 7/7 Daily database backup (2:30 AM, keeps 14 days in $APP/backups)…"
cat > "$APP/backup-db.sh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
cd /opt/letsspeak && set -a && . ./db.env && set +a
F="/opt/letsspeak/backups/lets_talk_$(date +%Y%m%d_%H%M).archive.gz"
docker exec letsspeak-mongo mongodump -u "$MONGO_USER" -p "$MONGO_PASS" --authenticationDatabase admin \
  --db lets_talk --archive --gzip --quiet > "$F"
find /opt/letsspeak/backups -name 'lets_talk_*.archive.gz' -mtime +14 -delete
echo "backup ok: $F ($(du -h "$F" | cut -f1))"
EOF
chmod +x "$APP/backup-db.sh"
echo "30 2 * * * root /opt/letsspeak/backup-db.sh >> /var/log/letsspeak-backup.log 2>&1" > /etc/cron.d/letsspeak-backup

echo
docker ps --format "table {{.Names}}\t{{.Status}}"
KEY=$(grep '^LIVEKIT_API_KEY=' api.env | cut -d= -f2- || true)
SEC=$(grep '^LIVEKIT_API_SECRET=' api.env | cut -d= -f2- || true)
echo "LiveKit key: ${KEY:-MISSING}   secret check: $(printf %s "$SEC" | sha256sum | cut -c1-8)"
if [ -n "$ok" ]; then
  echo "✅ API is running: https://${DOMAIN}"
  echo "   Next: create the admin account:"
  echo "   cd /opt/letsspeak && docker compose exec api node scripts/create-admin.js \"Admin Name\" 9876543210 \"Password\""
else
  echo "⚠️  API not answering yet. Show the logs:"
  echo "   cd /opt/letsspeak && docker compose logs --tail 40 api caddy"
fi
