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

# La carpeta de sesión se le pide al propio servidor (dist/config/env.js), que usa dotenv:
# misma prioridad (entorno → whatsapp/.env → .wwebjs_auth), mismas comillas, comentarios,
# espacios y rutas relativas a whatsapp/. Así start.sh nunca limpia una carpeta distinta.
# Si aún no está compilado, se usa el valor por defecto.
SESSION_DIR="$(cd "$APP" 2>/dev/null && node -e 'process.stdout.write(require("./dist/config/env.js").config.wa.sessionPath)' 2>/dev/null)"
[ -n "$SESSION_DIR" ] || SESSION_DIR="$APP/.wwebjs_auth"

pkill -f "$APP/dist/index.js" 2>/dev/null
pkill -f "user-data-dir=$SESSION_DIR" 2>/dev/null
sleep 1
# Si Chrome murió mal, deja un candado que impide reabrir el perfil.
find "$SESSION_DIR" -maxdepth 2 -name 'Singleton*' -exec rm -f {} + 2>/dev/null

if [ "$1" = "--kill" ]; then
  echo "Limpieza hecha. Sesión: $SESSION_DIR" >&2
  exit 0
fi

if [ ! -f "$APP/dist/index.js" ]; then
  echo "Falta $APP/dist/index.js — ejecuta: cd \"$APP\" && npm install && npm run build" >&2
  exit 1
fi

exec node "$APP/dist/index.js"
