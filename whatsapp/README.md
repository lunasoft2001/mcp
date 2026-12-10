# whatsapp-mcp-server

Servidor MCP (Model Context Protocol) para administrar grupos y contactos de WhatsApp desde clientes como **GitHub Copilot**, **Cursor** o **Claude Desktop**.

Basado en [whatsapp-web.js](https://github.com/pedroslopez/whatsapp-web.js) y el [SDK oficial de MCP para TypeScript](https://github.com/modelcontextprotocol/typescript-sdk).

> ⚠️ **Aviso importante**: `whatsapp-web.js` automatiza WhatsApp Web mediante Puppeteer. WhatsApp no ofrece una API oficial para esto y puede cambiar su protocolo en cualquier momento, lo que requeriría actualizar la librería. Úsalo con responsabilidad y solo con números que controles.

---

## Qué hace este proyecto

- Expone 10 tools MCP para gestionar grupos y contactos de WhatsApp
- Autentica con WhatsApp Web mediante QR (una sola vez; la sesión se persiste localmente)
- Se conecta a cualquier cliente MCP compatible via **stdio**
- Código modular en TypeScript estricto, listo para extenderse

---

## Requisitos previos

- **Node.js** >= 18
- **npm** >= 9
- **Google Chrome** o **Chromium** instalado (Puppeteer lo usa internamente)
  - macOS: `brew install --cask google-chrome`
  - Linux: `apt install chromium-browser`
- Un número de WhatsApp activo para autenticar

---

## Instalación

```bash
git clone <url-del-repo>
cd whatsapp-mcp-server
npm install
```

---

## Configuración del .env

Copia el fichero de ejemplo y ajusta los valores:

```bash
cp .env.example .env
```

> **⚠️ Lo primero que debes cambiar**: `DEFAULT_COUNTRY_CODE` — ponlo al código de tu país (ej: `43` para Austria, `49` para Alemania, `1` para USA). El servidor usa este valor para completar números locales que no llevan prefijo internacional.

| Variable | Descripción | Por defecto |
|---|---|---|
| `DEFAULT_COUNTRY_CODE` | Prefijo de país para números locales (`0…` o ≤ 9 dígitos) | `43` (en `.env.example`: `34`) |
| `LOG_LEVEL` | Nivel de log: `debug`, `info`, `warn`, `error` | `info` |
| `WA_SESSION_PATH` | Ruta de la sesión. Relativa = relativa a esta carpeta `whatsapp/`, no al directorio actual | `.wwebjs_auth` |
| `WA_SESSION_NAME` | Nombre de la sesión (permite múltiples) | `mcp-session` |
| `WA_READY_TIMEOUT_MS` | Tiempo máx. que una tool espera a que WhatsApp esté listo | `60000` |
| `WA_CHROME_PATH` | Ruta a un Chrome/Chromium propio (opcional) | Chrome de puppeteer |
| `WA_QR_MAX_RETRIES` | Renovaciones del QR (cada ~20 s) antes de pausar si nadie lo escanea | `5` |
| `WA_QR_TERMINAL` | `1` = imprimir también el QR en ASCII en el log | `0` |
| `WA_QR_OPEN` | macOS: `get_whatsapp_qr` abre el QR en Vista Previa | `1` |
| `WA_AUTH_TIMEOUT_MS` | Máximo entre "sesión aceptada" y "listo" antes de reiniciar solo | `120000` |
| `WA_AUTH_MAX_RESTARTS` | Reinicios automáticos por ese atasco antes de parar (`auth_stuck`) | `2` |

---

## Arranque en modo desarrollo

```bash
npm run dev
```

> ⚠️ **Nota**: El servidor usa `stdio` para comunicarse con el cliente MCP, así que el QR no se ve en la terminal cuando lo arranca VS Code. Usa la tool `get_whatsapp_qr` o el script `authenticate.mjs` (ver sección siguiente).

---

## Compilación

```bash
npm run build
# Los archivos compilados quedan en dist/
```

---

## Cómo autenticar WhatsApp

**Opción A — Desde el propio agente (recomendada):**
con el servidor arrancado, pide al agente que ejecute `get_whatsapp_qr`. Devuelve el QR como imagen; también se guarda en `.wwebjs_auth/qr.png`.

**Opción B — Desde la terminal** (con VS Code / Claude Desktop cerrados, porque dos Chrome no pueden abrir la misma sesión):

```bash
../start.sh --kill        # cierra instancias anteriores
node authenticate.mjs     # funciona desde cualquier carpeta
```

En ambos casos: WhatsApp en el móvil → **Dispositivos vinculados** → **Vincular un dispositivo** → escanear.

### Cómo se comporta el QR y la reconexión

| Situación | Qué hace el servidor |
|---|---|
| Hay sesión guardada | Conecta sin QR |
| No hay sesión | Genera QR (sin imprimirlo en bucle). Se renueva `WA_QR_MAX_RETRIES` veces y luego **se pausa** (`qr_expired`) |
| Caída de red / Chrome | **Reconecta solo** (5 s, 10 s, 20 s… hasta 2 min) |
| Sesión cerrada desde el móvil | **Se pausa** (`logged_out`) |
| Sesión corrupta | **Se pausa** (`auth_failure`) |
| Se queda en "Cargando WhatsApp..." tras aceptar la sesión | Se reinicia solo conservando la sesión (hasta `WA_AUTH_MAX_RESTARTS` veces) y luego **se pausa** (`auth_stuck`) |

En pausa no se generan QR ni reintentos. Para salir: `get_whatsapp_qr` (genera un QR nuevo) o `reconnect_whatsapp` (reconexión manual; con `resetSession: true` archiva la sesión y obliga a vincular de nuevo).

---

## Cómo conectar a un cliente MCP

### GitHub Copilot (VS Code)

Añade esto en tu `settings.json` de VS Code o en `.vscode/mcp.json`:

```json
{
  "mcp": {
    "servers": {
      "whatsapp": {
        "type": "stdio",
        "command": "node",
        "args": ["/ruta/absoluta/whatsapp-mcp-server/dist/index.js"],
        "env": {
          "DEFAULT_COUNTRY_CODE": "43",
          "LOG_LEVEL": "info"
        }
      }
    }
  }
}
```

O con `tsx` para desarrollo sin compilar:

```json
{
  "mcp": {
    "servers": {
      "whatsapp": {
        "type": "stdio",
        "command": "npx",
        "args": ["tsx", "/ruta/absoluta/whatsapp-mcp-server/src/index.ts"],
        "env": {
          "DEFAULT_COUNTRY_CODE": "43"
        }
      }
    }
  }
}
```

### Claude Desktop

Edita `~/Library/Application Support/Claude/claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "whatsapp": {
      "command": "node",
      "args": ["/ruta/absoluta/whatsapp-mcp-server/dist/index.js"],
      "env": {
        "DEFAULT_COUNTRY_CODE": "43",
        "LOG_LEVEL": "info"
      }
    }
  }
}
```

### Cursor

En la configuración de MCP de Cursor, añade un servidor con:
- **type**: `stdio`
- **command**: `node /ruta/absoluta/whatsapp-mcp-server/dist/index.js`

---

## Tools disponibles

| Tool | Descripción | Requiere admin |
|---|---|---|
| `healthcheck_whatsapp` | Estado del servidor y WhatsApp | No |
| `list_whatsapp_groups` | Lista todos los grupos | No |
| `find_whatsapp_group` | Busca grupos por nombre | No |
| `list_group_members` | Lista miembros de un grupo | No |
| `add_group_participant` | Añade un participante | Sí |
| `remove_group_participant` | Elimina un participante ⚠️ | Sí |
| `get_group_invite_link` | Obtiene enlace de invitación | Sí |
| `send_group_message` | Envía mensaje al grupo | No |
| `find_whatsapp_contact` | Busca contactos por nombre/número | No |
| `send_direct_message` | Envía mensaje privado | No |
| `get_chat_messages` | Lee los últimos mensajes de un chat o grupo | No |

---

## Ejemplos de uso

Una vez conectado desde un cliente MCP:

```
"Lista todos mis grupos de WhatsApp"
→ list_whatsapp_groups

"Busca el grupo de trabajo"
→ find_whatsapp_group { groupName: "trabajo" }

"Quién está en el grupo 120363XXXXXX@g.us"
→ list_group_members { groupId: "120363XXXXXX@g.us" }

"Añade el +43600111222 al grupo 120363XXXXXX@g.us"
→ add_group_participant { groupId: "120363XXXXXX@g.us", phoneNumber: "+43600111222" }

"Manda 'Reunión a las 10' al grupo de trabajo"
→ send_group_message { groupId: "...", message: "Reunión a las 10" }

"Comprueba si WhatsApp está conectado"
→ healthcheck_whatsapp

"Lee los últimos 20 mensajes del grupo de trabajo"
→ get_chat_messages { chatId: "120363XXXXXX@g.us", limit: 20 }
```

---

## Normalización de números de teléfono

El servidor acepta estos formatos:

| Entrada | Con `DEFAULT_COUNTRY_CODE=34` | WA ID |
|---|---|---|
| `+34600111222` | — | `34600111222@c.us` |
| `34600111222` | — | `34600111222@c.us` |
| `600111222` | Se añade prefijo 34 | `34600111222@c.us` |
| `+43600111222` | — | `43600111222@c.us` |

---

## Limitaciones conocidas

- **whatsapp-web.js no es una API oficial**: puede romperse con actualizaciones de WhatsApp Web. Mantén la librería actualizada.
- **Añadir participantes**: si el contacto tiene privacidad activada, no se puede añadir directamente. La tool devolverá un enlace de invitación si está disponible.
- **Nombres en miembros de grupo**: `whatsapp-web.js` no expone el nombre directamente en la lista de participantes. Usa `find_whatsapp_contact` con el número para obtenerlo.
- **Requiere sesión activa**: el móvil con WhatsApp debe permanecer conectado (WhatsApp Web no funciona si el móvil lleva mucho tiempo apagado).
- **Un solo número autenticado**: este servidor gestiona una sesión. Para múltiples números, levanta varias instancias con `WA_SESSION_NAME` distinto.

---

## Siguientes mejoras recomendadas

- [ ] Añadir capa de autorización (token/secret) antes de ejecutar tools destructivas
- [ ] Tool `promote_to_admin` / `demote_from_admin`
- [ ] Tool `get_group_info` con descripción y foto del grupo
- [ ] Soporte para mensajes multimedia (imágenes, documentos)
- [ ] Modo HTTP/SSE para despliegue remoto (en lugar de solo stdio)
- [ ] Tests unitarios con mocks de whatsapp-web.js

---

## Estructura del proyecto

```
whatsapp-mcp-server/
├── src/
│   ├── index.ts              # Entry point — conecta WhatsApp + MCP stdio
│   ├── config/
│   │   └── env.ts            # Variables de entorno tipadas
│   ├── types/
│   │   └── index.ts          # Interfaces y tipos compartidos
│   ├── utils/
│   │   └── logger.ts         # Logger simple con niveles
│   ├── whatsapp/
│   │   └── client.ts         # Cliente WhatsApp (singleton, gestión de estado)
│   ├── mcp/
│   │   └── server.ts         # Creación del McpServer y registro de tools
│   └── tools/
│       ├── groups.ts         # Tools de grupos
│       ├── contacts.ts       # Tools de contactos
│       └── messages.ts       # Tools de mensajes + healthcheck
├── .env.example
├── .gitignore
├── package.json
├── tsconfig.json
└── README.md
```
