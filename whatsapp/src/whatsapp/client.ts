import fs from "node:fs";
import path from "node:path";
import { Client, LocalAuth, MessageMedia } from "whatsapp-web.js";
import qrcodeTerminal from "qrcode-terminal";
import QRCode from "qrcode";
import { config, QR_PNG_PATH } from "../config/env.js";
import { logger } from "../utils/logger.js";
import type { WhatsAppStatus, GroupInfo, GroupMember, ContactInfo } from "../types/index.js";

const startTime = Date.now();

/** Reintentos tras una desconexión: 5s, 10s, 20s… hasta 2 min. */
const RECONNECT_BASE_MS = 5_000;
const RECONNECT_MAX_MS = 120_000;

type GroupChatLike = {
  isGroup: boolean;
  participants?: Array<{ id: { _serialized: string; user: string }; isAdmin: boolean; isSuperAdmin?: boolean }>;
  addParticipants: (ids: string[]) => Promise<
    Record<string, { code: number; message: string; isInviteV4Sent?: boolean }> | string
  >;
  removeParticipants: (ids: string[]) => Promise<unknown>;
  getInviteCode: () => Promise<string>;
};

class WhatsAppClient {
  private client: Client | null = null;
  private status: WhatsAppStatus = "initializing";
  private readySince: Date | null = null;
  private lastError: string | null = null;
  private lastQr: string | null = null;
  private reconnectAttempts = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private shuttingDown = false;

  // Promesas pendientes de waitUntilReady(). Se resuelven en cada evento "ready",
  // también después de una reconexión (la versión anterior usaba una única promesa
  // que, tras desconectarse, ya estaba resuelta y dejaba pasar operaciones sin conexión).
  private waiters = new Set<{ resolve: () => void; reject: (e: Error) => void }>();

  private createClient(): Client {
    fs.mkdirSync(config.wa.sessionPath, { recursive: true });
    const client = new Client({
      authStrategy: new LocalAuth({
        clientId: config.wa.sessionName,
        dataPath: config.wa.sessionPath,
      }),
      puppeteer: {
        headless: true,
        executablePath: config.wa.chromePath,
        args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage"],
      },
    });
    this.registerEvents(client);
    return client;
  }

  private registerEvents(client: Client): void {
    client.on("qr", (qr) => {
      this.status = "qr_pending";
      this.lastQr = qr;
      // El QR va a stderr y a un PNG. Nunca a stdout: es el canal del protocolo MCP.
      QRCode.toFile(QR_PNG_PATH, qr, { width: 400, margin: 2 })
        .then(() => logger.info(`QR pendiente de escanear. Imagen en: ${QR_PNG_PATH} (o usa la tool get_whatsapp_qr).`))
        .catch((err) => logger.warn("No se pudo guardar el QR como PNG.", { err: String(err) }));
      qrcodeTerminal.generate(qr, { small: true }, (s) => process.stderr.write(s + "\n"));
    });

    client.on("authenticated", () => {
      this.status = "authenticating";
      this.lastQr = null;
      fs.rm(QR_PNG_PATH, { force: true }, () => undefined);
      logger.info("QR aceptado. Cargando sesión...");
    });

    client.on("ready", () => {
      this.status = "ready";
      this.readySince = new Date();
      this.lastError = null;
      this.reconnectAttempts = 0;
      logger.info("WhatsApp listo.", { session: config.wa.sessionName, user: client.info?.wid?.user });
      for (const w of this.waiters) w.resolve();
      this.waiters.clear();
    });

    client.on("auth_failure", (msg) => {
      this.status = "auth_failure";
      this.lastError = `Fallo de autenticación: ${msg}`;
      logger.error("Fallo de autenticación WhatsApp. Borra la carpeta de sesión y vuelve a escanear el QR.", { msg });
      this.rejectWaiters(new Error(this.lastError));
    });

    client.on("disconnected", (reason) => {
      this.readySince = null;
      if (reason === "LOGOUT") {
        // El usuario quitó el dispositivo vinculado desde el móvil: hace falta un QR nuevo.
        this.status = "logged_out";
        this.lastError = "Sesión cerrada desde el móvil. Hace falta escanear un QR nuevo.";
      } else {
        this.status = "disconnected";
        this.lastError = `Desconectado: ${String(reason)}`;
      }
      logger.warn("WhatsApp desconectado.", { reason });
      this.scheduleReconnect();
    });
  }

  /** Arranca el cliente. Si falla (Chrome bloqueado, red…), reintenta con espera creciente. */
  async initialize(): Promise<void> {
    if (this.shuttingDown) return;
    this.status = "initializing";
    logger.info("Inicializando cliente WhatsApp...", { sessionPath: config.wa.sessionPath });
    this.client = this.createClient();
    try {
      await this.client.initialize();
    } catch (err) {
      this.status = "disconnected";
      this.lastError = explainInitError(err);
      logger.error("No se pudo iniciar WhatsApp.", { err: this.lastError });
      this.scheduleReconnect();
    }
  }

  private scheduleReconnect(): void {
    if (this.shuttingDown || this.reconnectTimer) return;
    const delay = Math.min(RECONNECT_BASE_MS * 2 ** this.reconnectAttempts, RECONNECT_MAX_MS);
    this.reconnectAttempts++;
    logger.info(`Reintentando conexión en ${Math.round(delay / 1000)}s (intento ${this.reconnectAttempts}).`);
    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null;
      await this.destroyClient();
      await this.initialize();
    }, delay);
    this.reconnectTimer.unref();
  }

  private async destroyClient(): Promise<void> {
    const c = this.client;
    this.client = null;
    if (!c) return;
    try {
      await c.destroy();
    } catch (err) {
      logger.debug("Error cerrando el cliente anterior (ignorado).", { err: String(err) });
    }
  }

  /** Cierra Chrome limpiamente. Sin esto quedan procesos Chrome huérfanos que bloquean la sesión. */
  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.rejectWaiters(new Error("El servidor se está cerrando."));
    await this.destroyClient();
  }

  private rejectWaiters(err: Error): void {
    for (const w of this.waiters) w.reject(err);
    this.waiters.clear();
  }

  /** Espera a que WhatsApp esté listo, con un mensaje de error útil si no lo está. */
  async waitUntilReady(): Promise<Client> {
    if (this.status === "ready" && this.client) return this.client;
    if (this.status === "auth_failure" || this.status === "logged_out" || this.status === "qr_pending") {
      throw new Error(this.notReadyMessage());
    }
    await new Promise<void>((resolve, reject) => {
      const waiter = {
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
        reject: (e: Error) => {
          clearTimeout(timer);
          reject(e);
        },
      };
      const timer = setTimeout(() => {
        this.waiters.delete(waiter);
        reject(new Error(this.notReadyMessage()));
      }, config.wa.readyTimeoutMs);
      this.waiters.add(waiter);
    });
    if (!this.client) throw new Error(this.notReadyMessage());
    return this.client;
  }

  private notReadyMessage(): string {
    switch (this.status) {
      case "qr_pending":
        return "WhatsApp no está vinculado. Escanea el QR: usa la tool get_whatsapp_qr o abre " + QR_PNG_PATH;
      case "logged_out":
      case "auth_failure":
        return `${this.lastError ?? "Sesión no válida."} Usa get_whatsapp_qr cuando aparezca el QR nuevo.`;
      default:
        return `WhatsApp no está listo (estado: ${this.status}).${this.lastError ? ` Último error: ${this.lastError}` : ""}`;
    }
  }

  getStatus(): WhatsAppStatus {
    return this.status;
  }
  getLastError(): string | null {
    return this.lastError;
  }
  getReadySince(): string | null {
    return this.readySince?.toISOString() ?? null;
  }
  getUptimeSeconds(): number {
    return Math.floor((Date.now() - startTime) / 1000);
  }
  getMe(): string | null {
    return this.status === "ready" ? (this.client?.info?.wid?.user ?? null) : null;
  }

  /** Devuelve el QR pendiente como PNG en base64, o null si no hay QR pendiente. */
  async getQrPngBase64(): Promise<string | null> {
    if (!this.lastQr) return null;
    const dataUrl = await QRCode.toDataURL(this.lastQr, { width: 400, margin: 2 });
    return dataUrl.replace(/^data:image\/png;base64,/, "");
  }

  // ─── Grupos ─────────────────────────────────────────────────────────────────

  private async getGroupChat(groupId: string): Promise<GroupChatLike> {
    const client = await this.waitUntilReady();
    validateGroupId(groupId);
    const chat = (await client.getChatById(groupId)) as unknown as GroupChatLike;
    if (!chat?.isGroup) throw new Error(`El ID ${groupId} no corresponde a un grupo.`);
    return chat;
  }

  async getGroups(): Promise<GroupInfo[]> {
    const client = await this.waitUntilReady();
    const chats = await client.getChats();
    return chats
      .filter((c) => c.isGroup)
      .map((c) => ({
        id: c.id._serialized,
        name: c.name,
        participantCount: (c as unknown as GroupChatLike).participants?.length ?? 0,
      }));
  }

  async getGroupMembers(groupId: string): Promise<GroupMember[]> {
    const chat = await this.getGroupChat(groupId);
    const client = await this.waitUntilReady();
    const participants = chat.participants ?? [];
    // Resolver nombres de la agenda (en paralelo; si un contacto falla, se deja sin nombre).
    return Promise.all(
      participants.map(async (p) => {
        let name: string | null = null;
        try {
          const contact = await client.getContactById(p.id._serialized);
          name = contact.name ?? contact.pushname ?? null;
        } catch {
          /* sin nombre */
        }
        return { id: p.id._serialized, number: p.id.user, name, isAdmin: p.isAdmin || !!p.isSuperAdmin };
      })
    );
  }

  async addParticipant(groupId: string, phoneNumber: string): Promise<string> {
    const chat = await this.getGroupChat(groupId);
    const waId = await this.resolveWaId(phoneNumber);
    const result = await chat.addParticipants([waId]);
    if (typeof result === "string") return `Resultado: ${result}`;
    const entry = result[waId];
    if (!entry) return `Participante ${waId} procesado (sin respuesta detallada).`;
    if (entry.code === 200) return `Participante ${waId} añadido correctamente.`;
    if (entry.code === 403) {
      return entry.isInviteV4Sent
        ? `${waId} no permite que le añadan directamente; WhatsApp le ha enviado una invitación privada.`
        : `${waId} no permite que le añadan directamente. Envíale el enlace de get_group_invite_link.`;
    }
    if (entry.code === 409) return `${waId} ya es miembro del grupo.`;
    return `Resultado para ${waId}: código ${entry.code} — ${entry.message}`;
  }

  async removeParticipant(groupId: string, phoneNumber: string): Promise<string> {
    // OPERACIÓN DESTRUCTIVA. Requiere que la cuenta vinculada sea administradora del grupo.
    const chat = await this.getGroupChat(groupId);
    const waId = normalizePhoneToWaId(phoneNumber);
    const isMember = chat.participants?.some((p) => p.id._serialized === waId);
    if (chat.participants && !isMember) throw new Error(`${waId} no es miembro de este grupo.`);
    await chat.removeParticipants([waId]);
    return `Participante ${waId} eliminado del grupo.`;
  }

  async getInviteLink(groupId: string): Promise<string> {
    const chat = await this.getGroupChat(groupId);
    const code = await chat.getInviteCode();
    return `https://chat.whatsapp.com/${code}`;
  }

  // ─── Mensajes ────────────────────────────────────────────────────────────────

  /**
   * Convierte un número a su ID real de WhatsApp comprobando que existe.
   * getNumberId() es lo que recomienda whatsapp-web.js: enviar a un número que no
   * tiene WhatsApp, o con el formato mal, falla sin un error claro.
   */
  async resolveWaId(phoneNumber: string): Promise<string> {
    const client = await this.waitUntilReady();
    const waId = normalizePhoneToWaId(phoneNumber);
    const numberId = await client.getNumberId(waId.replace("@c.us", ""));
    if (!numberId) {
      throw new Error(
        `El número ${waId.replace("@c.us", "")} no tiene WhatsApp. Revisa el prefijo de país (DEFAULT_COUNTRY_CODE=${config.defaultCountryCode}).`
      );
    }
    return numberId._serialized;
  }

  async sendMessage(chatId: string, message: string): Promise<string> {
    const client = await this.waitUntilReady();
    validateChatId(chatId);
    const sent = await client.sendMessage(chatId, message);
    return sent.id._serialized;
  }

  async sendDirectMessage(phoneNumber: string, message: string): Promise<{ to: string; id: string }> {
    const client = await this.waitUntilReady();
    const to = await this.resolveWaId(phoneNumber);
    const sent = await client.sendMessage(to, message);
    return { to, id: sent.id._serialized };
  }

  async sendMediaMessage(chatId: string, filePath: string, caption?: string): Promise<string> {
    const client = await this.waitUntilReady();
    validateChatId(chatId);
    const absPath = checkFile(filePath);
    const media = MessageMedia.fromFilePath(absPath);
    // Las imágenes se envían como foto; el resto (PDF, VCF, docx…) como documento.
    const isImage = /\.(jpe?g|png|gif|webp)$/i.test(absPath);
    const sent = await client.sendMessage(chatId, media, { caption, sendMediaAsDocument: !isImage });
    return sent.id._serialized;
  }

  async fetchMessages(
    chatId: string,
    limit: number
  ): Promise<
    Array<{ id: string; from: string; author: string | null; body: string; timestamp: string; isMe: boolean; type: string; hasMedia: boolean }>
  > {
    const client = await this.waitUntilReady();
    validateChatId(chatId);
    const chat = await client.getChatById(chatId);
    const messages = await chat.fetchMessages({ limit });
    return messages.map((m) => ({
      id: m.id._serialized,
      from: m.from,
      author: m.author ?? null, // en grupos: quién lo escribió
      body: m.body,
      timestamp: new Date(m.timestamp * 1000).toISOString(),
      isMe: m.fromMe,
      type: m.type,
      hasMedia: m.hasMedia,
    }));
  }

  // ─── Contactos ───────────────────────────────────────────────────────────────

  async findContacts(search: string): Promise<ContactInfo[]> {
    const client = await this.waitUntilReady();
    const contacts = await client.getContacts();
    const q = fold(search);
    const qDigits = search.replace(/\D/g, "");
    return contacts
      .filter((c) => c.id.server === "c.us")
      .filter((c) => {
        const names = fold(`${c.name ?? ""} ${c.pushname ?? ""} ${c.shortName ?? ""}`);
        const byDigits = qDigits.length >= 4 && (c.number ?? "").includes(qDigits);
        return names.includes(q) || byDigits;
      })
      .sort((a, b) => Number(b.isMyContact) - Number(a.isMyContact))
      .slice(0, 50)
      .map((c) => ({
        id: c.id._serialized,
        number: c.number ?? "",
        name: c.name ?? null,
        pushname: c.pushname ?? null,
        isMyContact: c.isMyContact,
      }));
  }
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

/** Minúsculas y sin acentos, para que "jose" encuentre "José". */
function fold(s: string): string {
  return s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
}

function validateGroupId(groupId: string): void {
  if (!groupId.endsWith("@g.us")) {
    throw new Error(`ID de grupo inválido: "${groupId}". Debe terminar en @g.us. Usa list_whatsapp_groups.`);
  }
}

function validateChatId(chatId: string): void {
  if (!/@(c|g)\.us$|@lid$/.test(chatId)) {
    throw new Error(
      `ID de chat inválido: "${chatId}". Debe terminar en @c.us (contacto) o @g.us (grupo). Usa find_whatsapp_contact o list_whatsapp_groups.`
    );
  }
}

function checkFile(filePath: string): string {
  if (!path.isAbsolute(filePath)) throw new Error(`filePath debe ser una ruta absoluta: "${filePath}"`);
  const abs = path.resolve(filePath);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(abs);
  } catch {
    throw new Error(`El archivo no existe: ${abs}`);
  }
  if (!stat.isFile()) throw new Error(`No es un archivo: ${abs}`);
  // Límite de WhatsApp para documentos: 2 GB; whatsapp-web.js lo carga entero en memoria.
  if (stat.size > 100 * 1024 * 1024) throw new Error(`Archivo demasiado grande (${Math.round(stat.size / 1e6)} MB). Máximo 100 MB.`);
  return abs;
}

function explainInitError(err: unknown): string {
  const msg = String(err instanceof Error ? err.message : err);
  if (/already running|SingletonLock|userDataDir/i.test(msg)) {
    return `${msg} — Hay otro Chrome usando la misma sesión (otra ventana de VS Code, authenticate.mjs o un proceso huérfano). Ciérralo o ejecuta start.sh, que lo limpia.`;
  }
  if (/Could not find Chrome|Browser was not found|executablePath/i.test(msg)) {
    return `${msg} — Falta Chrome. Ejecuta "npx puppeteer browsers install chrome" o define WA_CHROME_PATH.`;
  }
  return msg;
}

/**
 * Normaliza un número de teléfono al formato WA: {códigoPaís}{número}@c.us
 *
 *   +43 699 1234567  → 436991234567    (internacional con +)
 *   0043 699 1234567 → 436991234567    (internacional con 00)
 *   0699 1234567     → 43 + 6991234567 (local con 0 → DEFAULT_COUNTRY_CODE)
 *   34619880445      → 34619880445     (ya lleva código de país)
 *   619880445        → 34619880445 si DEFAULT_COUNTRY_CODE=34 (local sin 0, ≤ 9 dígitos)
 *
 * Si ya viene como ID (…@c.us) se devuelve tal cual.
 */
export function normalizePhoneToWaId(phone: string): string {
  const trimmed = phone.trim();
  if (/^\d+@c\.us$/.test(trimmed)) return trimmed;

  let clean = trimmed.replace(/[\s\-().\/]/g, "");
  if (!/^\+?\d+$/.test(clean)) {
    throw new Error(`Número de teléfono inválido: "${phone}". Solo dígitos, espacios, guiones y un + inicial.`);
  }

  if (clean.startsWith("+")) {
    clean = clean.slice(1);
  } else if (clean.startsWith("00")) {
    clean = clean.slice(2); // prefijo internacional europeo
  } else if (clean.startsWith("0")) {
    clean = config.defaultCountryCode + clean.replace(/^0+/, ""); // número local con 0
  } else if (clean.length <= 9) {
    // Demasiado corto para llevar código de país (p.ej. móvil español 6xxxxxxxx).
    clean = config.defaultCountryCode + clean;
  }

  if (clean.length < 8 || clean.length > 15) {
    throw new Error(`Número de teléfono inválido tras normalizar: "${clean}" (debe tener entre 8 y 15 dígitos).`);
  }
  return `${clean}@c.us`;
}

export const whatsappClient = new WhatsAppClient();
