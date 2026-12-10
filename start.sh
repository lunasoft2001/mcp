#!/bin/sh
# Lanzador del servidor MCP de WhatsApp.
#  - Usa rutas relativas a este script (funciona clones donde se clone).
#  - Antes de arrancar, cierra una instancia anterior y su Chrome huérfano, que
#    bloquearía la sesión ("The browser is already running").
#  - ./start.sh --kill  → solo limpia y sale (útil antes de authenticate.mjs).
#
# Config: whatsapp/.env (DEFAULT_COUNTRY_CODE, WA_SESSION_PATH…). Las variables
# definidas en el "env" del cliente MCP tienen prioridad.

DIR="$(cd "$(dirname "$0")" && pwd)"
APP="$DIR/whatsapp"
SESSION_DIR="${WA_SESSION_PATH:-$APP/.wwebjs_auth}"

pkill -f "$APP/dist/index.js" 2>/dev/null
pkill -f "user-data-dir=$SESSION_DIR" 2>/dev/null
sleep 1
# Si Chrome murió mal, deja un candado que impide reabrir el perfil.
find "$SESSION_DIR" -maxdepth 2 -name 'Singleton*' -exec rm -f {} + 2>/dev/null

[ "$1" = "--kill" ] && exit 0

if [ ! -f "$APP/dist/index.js" ]; then
  echo "Falta $APP/dist/index.js — ejecuta: cd \"$APP\" && npm install && npm run build" >&2
  exit 1
fi

exec node "$APP/dist/index.js"
