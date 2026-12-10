import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { whatsappClient } from "../whatsapp/client.js";
import { logger } from "../utils/logger.js";
import type { HealthStatus } from "../types/index.js";
import { QR_PNG_PATH } from "../config/env.js";

/** Registra las tools de mensajes y healthcheck en el servidor MCP. */
export function registerMessageTools(server: McpServer): void {

  // ─── send_group_message ────────────────────────────────────────────────────
  server.registerTool(
    "send_group_message",
    {
      title: "Enviar mensaje a un grupo de WhatsApp",
      description: `Envía un mensaje de texto a un grupo de WhatsApp.
El mensaje se envía desde el número autenticado y es visible para todos los miembros.

IMPORTANTE: Usar siempre dryRun=true primero para mostrar la preview al usuario y pedir confirmación antes de enviar.

Args:
  - groupId: ID del grupo (termina en @g.us). Obtener con list_whatsapp_groups.
  - message: texto del mensaje a enviar
  - dryRun: true = solo preview sin enviar. false = enviar realmente.

Error si el grupo no existe o WhatsApp no está autenticado.`,
      inputSchema: {
        groupId: z.string().endsWith("@g.us").describe("ID del grupo de destino"),
        message: z.string().min(1).max(4096).describe("Texto del mensaje"),
        dryRun: z.boolean().optional().default(true).describe("Por defecto true: solo muestra la preview. Llama de nuevo con dryRun=false, tras la confirmación del usuario, para enviar de verdad."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async ({ groupId, message, dryRun }) => {
      if (dryRun) {
        return { content: [{ type: "text", text: `📋 PREVIEW (no enviado) — confirma para enviar:\n\nDestino: ${groupId}\nMensaje:\n────────────────────\n${message}\n────────────────────` }] };
      }
      try {
        const id = await whatsappClient.sendMessage(groupId, message);
        return { content: [{ type: "text", text: `✅ Mensaje enviado al grupo ${groupId} (id ${id}).` }] };
      } catch (err) {
        logger.error("send_group_message error", { err: String(err) });
        return { content: [{ type: "text", text: `Error: ${err instanceof Error ? err.message : String(err)}` }], isError: true };
      }
    }
  );

  // ─── send_direct_message ───────────────────────────────────────────────────
  server.registerTool(
    "send_direct_message",
    {
      title: "Enviar mensaje directo a un contacto",
      description: `Envía un mensaje de texto privado a un número de teléfono.
El destinatario debe tener WhatsApp activo en ese número.

Args:
  - phoneNumber: número de teléfono. Formatos aceptados: +43600111222, 43600111222, 600111222
    El código de país por defecto se configura con DEFAULT_COUNTRY_CODE en .env.
  - message: texto del mensaje a enviar
  - dryRun: true = solo preview sin enviar. false = enviar realmente.

IMPORTANTE: Usar siempre dryRun=true primero para mostrar la preview al usuario y pedir confirmación.

Error si el número no existe en WhatsApp o WhatsApp no está autenticado.`,
      inputSchema: {
        phoneNumber: z.string().min(6).describe("Número de teléfono del destinatario"),
        message: z.string().min(1).max(4096).describe("Texto del mensaje"),
        dryRun: z.boolean().optional().default(true).describe("Por defecto true: solo muestra la preview. Llama de nuevo con dryRun=false, tras la confirmación del usuario, para enviar de verdad."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async ({ phoneNumber, message, dryRun }) => {
      if (dryRun) {
        // En la preview también comprobamos que el número existe en WhatsApp, para detectar
        // un prefijo de país equivocado ANTES de que el usuario confirme.
        let to: string;
        try {
          to = await whatsappClient.resolveWaId(phoneNumber);
        } catch (err) {
          return { content: [{ type: "text", text: `Error: ${err instanceof Error ? err.message : String(err)}` }], isError: true };
        }
        return { content: [{ type: "text", text: `📋 PREVIEW (no enviado) — confirma para enviar:\n\nDestinatario: ${phoneNumber} → ${to}\nMensaje:\n────────────────────\n${message}\n────────────────────` }] };
      }
      try {
        const { to, id } = await whatsappClient.sendDirectMessage(phoneNumber, message);
        return { content: [{ type: "text", text: `✅ Mensaje enviado a ${to} (id ${id}).` }] };
      } catch (err) {
        logger.error("send_direct_message error", { err: String(err) });
        return { content: [{ type: "text", text: `Error: ${err instanceof Error ? err.message : String(err)}` }], isError: true };
      }
    }
  );

  // ─── get_chat_messages ──────────────────────────────────────────────────────
  server.registerTool(
    "get_chat_messages",
    {
      title: "Leer mensajes de un chat o grupo",
      description: `Devuelve los últimos mensajes de un chat (grupo o conversación directa).

Args:
  - chatId: ID del chat. Para grupos termina en @g.us, para contactos en @c.us.
            Obtener con list_whatsapp_groups o find_whatsapp_contact.
  - limit: número de mensajes a recuperar (por defecto 20, máximo 100).

Cada mensaje incluye: id, from (número remitente), body (texto), timestamp (unix),
isMe (true si lo envié yo), type (chat, image, video, etc.).`,
      inputSchema: {
        chatId: z.string().describe("ID del chat (termina en @g.us o @c.us)"),
        limit: z.number().int().min(1).max(100).default(20).describe("Número de mensajes a recuperar (máx 100)"),
      },
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async ({ chatId, limit }) => {
      try {
        const messages = await whatsappClient.fetchMessages(chatId, limit);
        return { content: [{ type: "text", text: JSON.stringify(messages, null, 2) }] };
      } catch (err) {
        logger.error("get_chat_messages error", { err: String(err) });
        return { content: [{ type: "text", text: `Error: ${err instanceof Error ? err.message : String(err)}` }], isError: true };
      }
    }
  );

  // ─── send_media_message ────────────────────────────────────────────────────
  server.registerTool(
    "send_media_message",
    {
      title: "Enviar archivo o imagen a un chat de WhatsApp",
      description: `Envía un archivo (VCF, imagen, PDF, etc.) a un grupo o contacto de WhatsApp.
El archivo se lee desde una ruta absoluta del servidor y se envía como adjunto.

Args:
  - chatId: ID del destino. Para grupos termina en @g.us, para contactos en @c.us.
            Obtener con list_whatsapp_groups o find_whatsapp_contact.
  - filePath: ruta absoluta al archivo en el servidor (ej: /home/user/contactos.vcf)
  - caption: texto opcional que acompaña al archivo

Casos de uso típicos:
  - Enviar VCF de contactos al grupo de Mitarbeiter para que los importen
  - Compartir imágenes o documentos por WhatsApp desde un script

Error si el archivo no existe, el destino no existe, o WhatsApp no está autenticado.`,
      inputSchema: {
        chatId: z.string().describe("ID del grupo o contacto destino (@g.us o @c.us)"),
        filePath: z.string().min(1).describe("Ruta absoluta al archivo a enviar"),
        caption: z.string().max(1024).optional().describe("Texto opcional que acompaña al archivo"),
        dryRun: z.boolean().optional().default(true).describe("Por defecto true: solo muestra la preview. Llama de nuevo con dryRun=false, tras la confirmación del usuario, para enviar de verdad."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async ({ chatId, filePath, caption, dryRun }) => {
      if (dryRun) {
        return { content: [{ type: "text", text: `📋 PREVIEW (no enviado) — confirma para enviar:\n\nDestino: ${chatId}\nArchivo: ${filePath}${caption ? `\nCaption: ${caption}` : ""}` }] };
      }
      try {
        const id = await whatsappClient.sendMediaMessage(chatId, filePath, caption);
        return { content: [{ type: "text", text: `✅ Archivo enviado a ${chatId}: ${filePath} (id ${id})` }] };
      } catch (err) {
        logger.error("send_media_message error", { err: String(err) });
        return { content: [{ type: "text", text: `Error: ${err instanceof Error ? err.message : String(err)}` }], isError: true };
      }
    }
  );

  // ─── healthcheck_whatsapp ──────────────────────────────────────────────────
  server.registerTool(
    "healthcheck_whatsapp",
    {
      title: "Estado del servidor MCP y WhatsApp",
      description: `Devuelve el estado actual del servidor MCP y del cliente de WhatsApp.
Útil para comprobar si WhatsApp está autenticado antes de lanzar otras operaciones.

Estados posibles de WhatsApp:
  - initializing: arrancando
  - qr_pending: esperando que escanees el QR
  - authenticating: QR escaneado, procesando sesión
  - ready: listo para operar
  - disconnected: conexión perdida (reintenta solo)
  - logged_out: desvinculado desde el móvil, hace falta QR nuevo
  - auth_failure: fallo de autenticación

Sin parámetros.`,
      inputSchema: {},
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async () => {
      const status = whatsappClient.getStatus();
      const hints: Partial<Record<HealthStatus["whatsapp"], string>> = {
        initializing: "Arrancando Chrome y cargando la sesión. Reintenta en 10-20 s.",
        authenticating: "Cargando chats. Reintenta en 10-20 s.",
        qr_pending: `Hay que vincular el móvil: llama a get_whatsapp_qr o abre ${QR_PNG_PATH}.`,
        disconnected: "Conexión perdida; el servidor reintenta solo.",
        logged_out: "El dispositivo se desvinculó desde el móvil. Espera el QR nuevo y usa get_whatsapp_qr.",
        auth_failure: "Sesión corrupta: cierra el servidor, borra la carpeta .wwebjs_auth y vuelve a vincular.",
      };
      const health: HealthStatus = {
        mcpServer: "ok",
        whatsapp: status,
        uptime: whatsappClient.getUptimeSeconds(),
        readySince: whatsappClient.getReadySince(),
        me: whatsappClient.getMe(),
        lastError: whatsappClient.getLastError(),
        hint: hints[status],
      };
      return { content: [{ type: "text", text: JSON.stringify(health, null, 2) }] };
    }
  );

  // ─── get_whatsapp_qr ───────────────────────────────────────────────────────
  server.registerTool(
    "get_whatsapp_qr",
    {
      title: "Obtener el QR para vincular WhatsApp",
      description: `Devuelve el QR pendiente como imagen para vincular la cuenta
(WhatsApp en el móvil → Dispositivos vinculados → Vincular un dispositivo).
El QR caduca en unos 20 segundos y se renueva solo: si falla el escaneo, vuelve a llamar.
Si ya está vinculado, lo indica. Sin parámetros.`,
      inputSchema: {},
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async () => {
      const status = whatsappClient.getStatus();
      if (status === "ready") {
        return { content: [{ type: "text", text: `WhatsApp ya está vinculado (${whatsappClient.getMe() ?? "?"}). No hace falta QR.` }] };
      }
      const png = await whatsappClient.getQrPngBase64();
      if (!png) {
        return { content: [{ type: "text", text: `No hay QR disponible ahora (estado: ${status}). Reintenta en unos segundos.` }] };
      }
      return {
        content: [
          { type: "text", text: `Escanea este QR con WhatsApp (caduca en ~20 s). También está guardado en: ${QR_PNG_PATH}` },
          { type: "image", data: png, mimeType: "image/png" },
        ],
      };
    }
  );
}
