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

# La carpeta de sesión se calcula igual que en el servidor (src/config/env.ts):
#   1. WA_SESSION_PATH del entorno, si existe
#   2. si no, WA_SESSION_PATH de whatsapp/.env
#   3. si no, .wwebjs_auth
# y una ruta relativa se resuelve respecto a whatsapp/, no al directorio actual.
SESSION_PATH="${WA_SESSION_PATH:-}"
if [ -z "$SESSION_PATH" ] && [ -f "$APP/.env" ]; then
  SESSION_PATH="$(sed -n 's/^[[:space:]]*WA_SESSION_PATH[[:space:]]*=[[:space:]]*//p' "$APP/.env" | tail -n 1 \
    | sed -e 's/[[:space:]]*#.*$//' -e 's/^["'\'']//' -e 's/["'\'']$//')"
fi
SESSION_PATH="${SESSION_PATH:-.wwebjs_auth}"
case "$SESSION_PATH" in
  /*) SESSION_DIR="$SESSION_PATH" ;;
  "~"/*) SESSION_DIR="$HOME/${SESSION_PATH#"~/"}" ;;
  *) SESSION_DIR="$APP/$SESSION_PATH" ;;
esac
# Normalizar (quita ../) si la carpeta existe, para que coincida con la ruta que ve Chrome.
[ -d "$SESSION_DIR" ] && SESSION_DIR="$(cd "$SESSION_DIR" && pwd)"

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
