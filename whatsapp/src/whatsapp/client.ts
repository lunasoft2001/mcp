import fs from "node:fs";
import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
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

/** Estados en los que NO se reintenta solo: hace falta que el usuario actúe (QR o reconnect_whatsapp). */
const PAUSED_STATES: WhatsAppStatus[] = ["qr_expired", "logged_out", "auth_failure", "auth_stuck"];

class WhatsAppClient {
  private client: Client | null = null;
  private status: WhatsAppStatus = "initializing";
  private readySince: Date | null = null;
  private lastError: string | null = null;
  private lastQr: string | null = null;
  private qrCount = 0;
  private reconnectAttempts = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;
  // Cada arranque tiene un número; los resultados de arranques anteriores se ignoran.
  // (Sustituye al antiguo flag "starting", que podía quedarse bloqueado y descartar reconexiones.)
  private generation = 0;
  private watchedBrowsers = new WeakSet<object>();
  // Vigilante del paso "authenticated" → "ready" (ver startAuthWatchdog).
  private authWatchdog: NodeJS.Timeout | null = null;
  // Vigilante del arranque: Chrome abierto pero WhatsApp Web nunca termina de cargar (ver startInitWatchdog).
  private initWatchdog: NodeJS.Timeout | null = null;
  private initStuckCount = 0;
  private authStuckCount = 0;
  private lastLoadingPercent = -1;
  private shuttingDown = false;
  // Avisa de cada cambio de estado (lo usan waitUntilReady y requestQr).
  private events = new EventEmitter();

  private setStatus(status: WhatsAppStatus): void {
    // Cualquier avance (QR, autenticando, listo, error) desactiva el vigilante de arranque.
    if (status !== "initializing") this.clearInitWatchdog();
    if (status === "ready") this.initStuckCount = 0;
    this.status = status;
    this.events.emit("status", status);
  }

  private createClient(): Client {
    fs.mkdirSync(config.wa.sessionPath, { recursive: true });
    const client = new Client({
      authStrategy: new LocalAuth({
        clientId: config.wa.sessionName,
        dataPath: config.wa.sessionPath,
      }),
      // WhatsApp renueva el QR cada ~20 s indefinidamente. Con este límite, si nadie lo
      // escanea, el cliente se detiene (estado qr_expired) en vez de quedarse en bucle.
      qrMaxRetries: config.wa.qrMaxRetries,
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
    // Mensajes nuevos (recibidos y enviados desde cualquier dispositivo) para el puente local.
    client.on("message_create", (msg) => {
      if (client !== this.client) return;
      try {
        this.events.emit("message", toBridgeMessage(msg));
      } catch (err) {
        logger.debug("No se pudo convertir un mensaje para el puente.", { err: String(err) });
      }
    });

    client.on("qr", (qr) => {
      if (client !== this.client) return; // evento de un cliente antiguo
      this.watchBrowser(client);
      this.lastQr = qr;
      this.qrCount++;
      // El PNG se sobrescribe en silencio con cada renovación.
      QRCode.toFile(QR_PNG_PATH, qr, { width: 400, margin: 2 }).catch((err) =>
        logger.warn("No se pudo guardar el QR como PNG.", { err: String(err) })
      );
      if (this.qrCount === 1) {
        // Una sola línea de log por emparejamiento, no un QR nuevo cada 20 s.
        logger.info(
          `Hace falta vincular WhatsApp. Usa la tool get_whatsapp_qr (o abre ${QR_PNG_PATH}). ` +
            `El QR se renueva ${config.wa.qrMaxRetries} veces y después se detiene.`
        );
      }
      if (config.wa.qrTerminal) {
        // Opcional (WA_QR_TERMINAL=1): QR en ASCII por stderr. Nunca en stdout: es el canal MCP.
        qrcodeTerminal.generate(qr, { small: true }, (q) => process.stderr.write(q + "\n"));
      }
      this.setStatus("qr_pending");
    });

    client.on("authenticated", () => {
      if (client !== this.client) return;
      this.watchBrowser(client);
      this.clearQr();
      // whatsapp-web.js puede emitir "authenticated" varias veces: solo se registra la primera.
      if (this.status !== "authenticating") {
        logger.info("Sesión aceptada. Cargando WhatsApp...");
        this.setStatus("authenticating");
      }
      this.startAuthWatchdog(client);
    });

    client.on("loading_screen", (percent: number | string) => {
      if (client !== this.client) return;
      const p = Number(percent);
      // Una línea cada 25 % para ver si avanza o está atascado, sin llenar el log.
      if (p === 100 || Math.floor(p / 25) > Math.floor(this.lastLoadingPercent / 25)) {
        logger.info(`Cargando WhatsApp: ${p}%`);
      }
      this.lastLoadingPercent = p;
    });

    client.on("ready", () => {
      if (client !== this.client) return;
      this.clearAuthWatchdog();
      this.authStuckCount = 0;
      this.readySince = new Date();
      this.lastError = null;
      this.reconnectAttempts = 0;
      logger.info("WhatsApp listo.", { session: config.wa.sessionName, user: client.info?.wid?.user });
      this.setStatus("ready");
    });

    client.on("auth_failure", (msg) => {
      if (client !== this.client) return;
      this.lastError = `Fallo de autenticación: ${msg}`;
      logger.error("Fallo de autenticación. Usa reconnect_whatsapp con resetSession=true para vincular de nuevo.", { msg });
      this.setStatus("auth_failure");
    });

    client.on("disconnected", (reason) => {
      if (client !== this.client) return;
      this.readySince = null;
      const r = String(reason);
      if (r === "Max qrcode retries reached") {
        // Nadie escaneó el QR: paramos y esperamos a que el usuario lo pida.
        // whatsapp-web.js ya destruye el cliente él mismo tras este evento.
        this.client = null;
        this.clearQr();
        this.lastError = "El QR caducó sin escanearse.";
        logger.info("QR caducado sin escanear. En pausa hasta que se llame a get_whatsapp_qr.");
        this.setStatus("qr_expired");
        return;
      }
      if (r === "LOGOUT") {
        // Dispositivo desvinculado desde el móvil (la librería borra la sesión).
        // No reconectamos solos: eso volvería a generar QR sin que nadie los mire.
        this.lastError = "Sesión cerrada desde el móvil.";
        logger.warn("Sesión cerrada desde el móvil. En pausa hasta que se llame a get_whatsapp_qr.");
        this.setStatus("logged_out");
        void this.destroyClient();
        return;
      }
      // Caída de red, conflicto, etc.: la sesión sigue siendo válida → reconectar solo.
      this.lastError = `Desconectado: ${r}`;
      logger.warn("WhatsApp desconectado.", { reason: r });
      this.setStatus("disconnected");
      this.scheduleReconnect();
    });
  }

  /**
   * whatsapp-web.js a veces se queda para siempre entre "authenticated" y "ready"
   * (cambios en WhatsApp Web que rompen la inyección). Si pasa más de WA_AUTH_TIMEOUT_MS,
   * se reinicia conservando la sesión. Tras WA_AUTH_MAX_RESTARTS intentos se para y lo indica.
   */
  private startAuthWatchdog(client: Client): void {
    if (this.authWatchdog) return;
    this.authWatchdog = setTimeout(() => {
      this.authWatchdog = null;
      if (client !== this.client || this.status !== "authenticating" || this.shuttingDown) return;
      this.authStuckCount++;
      const secs = Math.round(config.wa.authTimeoutMs / 1000);
      if (this.authStuckCount <= config.wa.authMaxRestarts) {
        this.lastError = `Atascado ${secs} s cargando tras autenticar; reinicio automático ${this.authStuckCount}/${config.wa.authMaxRestarts} conservando la sesión.`;
        logger.warn(this.lastError);
        void this.reconnect(false, true);
      } else {
        this.lastError =
          `Sigue atascado cargando tras autenticar (${this.authStuckCount - 1} reinicios). ` +
          "Prueba a actualizar whatsapp-web.js (npm update whatsapp-web.js && npm run build) " +
          "o vincula de nuevo con reconnect_whatsapp resetSession=true (archiva la sesión actual).";
        logger.error(this.lastError);
        void this.destroyClient().then(() => this.setStatus("auth_stuck"));
      }
    }, config.wa.authTimeoutMs);
    this.authWatchdog.unref();
  }

  /**
   * A veces la página de WhatsApp Web se queda a medio cargar (readyState "loading", sin <body>)
   * y whatsapp-web.js espera para siempre: ni QR, ni carga, ni error. Si en WA_INIT_TIMEOUT_MS
   * no hay ningún cambio de estado, se reinicia el cliente conservando la sesión.
   */
  private startInitWatchdog(client: Client): void {
    this.clearInitWatchdog();
    this.initWatchdog = setTimeout(() => {
      this.initWatchdog = null;
      if (client !== this.client || this.status !== "initializing" || this.shuttingDown) return;
      this.initStuckCount++;
      const secs = Math.round(config.wa.initTimeoutMs / 1000);
      if (this.initStuckCount <= config.wa.initMaxRestarts) {
        this.lastError = `WhatsApp Web no terminó de cargar en ${secs} s; reinicio automático ${this.initStuckCount}/${config.wa.initMaxRestarts} conservando la sesión.`;
        logger.warn(this.lastError);
        void this.reconnect(false, true);
      } else {
        this.lastError = `WhatsApp Web sigue sin cargar tras ${this.initStuckCount - 1} reinicios. Revisa la conexión o usa reconnect_whatsapp.`;
        logger.error(this.lastError);
        void this.destroyClient().then(() => this.setStatus("disconnected"));
      }
    }, config.wa.initTimeoutMs);
    this.initWatchdog.unref();
  }

  private clearInitWatchdog(): void {
    if (this.initWatchdog) clearTimeout(this.initWatchdog);
    this.initWatchdog = null;
  }

  private clearAuthWatchdog(): void {
    if (this.authWatchdog) clearTimeout(this.authWatchdog);
    this.authWatchdog = null;
  }

  private clearQr(): void {
    this.lastQr = null;
    fs.rm(QR_PNG_PATH, { force: true }, () => undefined);
  }

  /** Arranca el cliente. Si falla (Chrome bloqueado, red…), reintenta con espera creciente. */
  async initialize(): Promise<void> {
    if (this.shuttingDown || this.client) return;
    const gen = ++this.generation;
    this.qrCount = 0;
    this.setStatus("initializing");
    logger.info("Inicializando cliente WhatsApp...", { sessionPath: config.wa.sessionPath });
    let client: Client | null = null;
    // Un arranque está "obsoleto" si entretanto hubo un reconnect()/cierre (otra generación)
    // o si destroyClient() ya soltó este cliente (this.client cambió), aunque la generación
    // aún no haya avanzado porque reconnect() sigue esperando a destroyClient().
    const isStale = () => gen !== this.generation || client !== this.client || this.shuttingDown;
    try {
      // createClient() también puede fallar (p.ej. carpeta de sesión sin permisos): va dentro del try.
      client = this.createClient();
      this.client = client;
      this.startInitWatchdog(client);
      await client.initialize();
      if (isStale()) {
        await this.disposeStale(client);
        return;
      }
      this.watchBrowser(client);
    } catch (err) {
      if (isStale() || this.status === "qr_expired") {
        if (client) await this.disposeStale(client);
        return;
      }
      this.lastError = explainInitError(err);
      logger.error("No se pudo iniciar WhatsApp.", { err: this.lastError });
      await this.destroyClient();
      this.setStatus("disconnected");
      this.scheduleReconnect();
    }
  }

  /**
   * Cierra un cliente de un arranque obsoleto SIN tocar this.client.
   * Si reconnect() llegó mientras Chrome aún se lanzaba, el destroy() de entonces no tenía
   * navegador que cerrar; al terminar el lanzamiento hay que cerrarlo aquí o queda un
   * Chrome huérfano ocupando el perfil de la sesión.
   */
  private async disposeStale(client: Client): Promise<void> {
    if (client === this.client) return;
    try {
      await client.destroy();
      logger.debug("Cliente de un arranque anterior cerrado.");
    } catch (err) {
      logger.debug("Error cerrando cliente obsoleto (ignorado).", { err: String(err) });
    }
  }


  /**
   * Vigila el Chrome interno. Si se cae después de "ready", whatsapp-web.js no emite
   * "disconnected" y el estado se quedaría en "ready" para siempre.
   */
  private watchBrowser(client: Client): void {
    const browser = (client as unknown as { pupBrowser?: { on: (ev: string, fn: () => void) => void } }).pupBrowser;
    if (!browser || this.watchedBrowsers.has(browser)) return;
    this.watchedBrowsers.add(browser);
    browser.on("disconnected", () => {
      // destroyClient() pone this.client = null antes de cerrar: así se distinguen los cierres deliberados.
      if (client !== this.client || this.shuttingDown) return;
      this.client = null;
      this.readySince = null;
      this.lastError = "El navegador interno (Chrome) se cerró inesperadamente.";
      logger.warn(this.lastError);
      this.setStatus("disconnected");
      this.scheduleReconnect();
    });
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

  /**
   * Reconexión manual (tool reconnect_whatsapp y get_whatsapp_qr).
   * resetSession=true borra la sesión guardada → obliga a escanear un QR nuevo.
   */
  async reconnect(resetSession = false, fromWatchdog = false): Promise<void> {
    this.clearAuthWatchdog();
    this.clearInitWatchdog();
    if (!fromWatchdog) {
      this.authStuckCount = 0;
      this.initStuckCount = 0;
    }
    this.lastLoadingPercent = -1;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.reconnectAttempts = 0;
    if (!fromWatchdog) this.lastError = null;
    this.clearQr();
    await this.destroyClient();
    if (resetSession) {
      // Se archiva (no se borra) por si hay que recuperarla: session-<nombre>.backup-<fecha>
      const dir = path.join(config.wa.sessionPath, `session-${config.wa.sessionName}`);
      if (fs.existsSync(dir)) {
        const backup = `${dir}.backup-${new Date().toISOString().replace(/[:.]/g, "-")}`;
        await fs.promises.rename(dir, backup);
        logger.info("Sesión archivada.", { backup });
      }
    }
    void this.initialize();
  }

  /**
   * Devuelve el QR para vincular, arrancando el cliente si estaba en pausa.
   * Espera como mucho timeoutMs a que llegue el QR (o a que se conecte sin QR).
   */
  async requestQr(timeoutMs = 45_000): Promise<{ status: WhatsAppStatus; png: string | null }> {
    if (this.status === "ready") return { status: "ready", png: null };
    if (PAUSED_STATES.includes(this.status) || (this.status === "disconnected" && !this.client)) {
      await this.reconnect(this.status === "auth_failure");
    }
    if (!this.lastQr) {
      await this.waitForStatus(["qr_pending", "ready", "authenticating", ...PAUSED_STATES], timeoutMs);
    }
    return { status: this.status, png: await this.getQrPngBase64() };
  }

  /** Espera a que el estado sea uno de los indicados (o vence el tiempo, sin error). */
  private waitForStatus(targets: WhatsAppStatus[], timeoutMs: number): Promise<void> {
    if (targets.includes(this.status)) return Promise.resolve();
    return new Promise((resolve) => {
      const onStatus = (st: WhatsAppStatus) => {
        if (targets.includes(st)) done();
      };
      const done = () => {
        clearTimeout(timer);
        this.events.off("status", onStatus);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      this.events.on("status", onStatus);
    });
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
    this.clearAuthWatchdog();
    this.clearInitWatchdog();
    this.events.emit("status", "shutdown");
    await this.destroyClient();
  }

  /** Espera a que WhatsApp esté listo, con un mensaje de error útil si no lo está. */
  async waitUntilReady(): Promise<Client> {
    if (this.status === "ready" && this.client) return this.client;
    // Sin vincular o en pausa: fallar al momento con instrucciones, no esperar el timeout.
    if (this.status === "qr_pending" || PAUSED_STATES.includes(this.status)) {
      throw new Error(this.notReadyMessage());
    }
    await this.waitForStatus(["ready", "qr_pending", ...PAUSED_STATES], config.wa.readyTimeoutMs);
    if (this.status !== "ready" || !this.client) throw new Error(this.notReadyMessage());
    return this.client;
  }

  private notReadyMessage(): string {
    switch (this.status) {
      case "qr_pending":
        return "WhatsApp no está vinculado. Usa la tool get_whatsapp_qr y escanea el QR.";
      case "qr_expired":
      case "logged_out":
        return `${this.lastError ?? ""} WhatsApp no está vinculado: usa la tool get_whatsapp_qr para generar un QR nuevo.`.trim();
      case "auth_failure":
        return `${this.lastError ?? "Sesión no válida."} Usa reconnect_whatsapp con resetSession=true y luego get_whatsapp_qr.`;
      case "auth_stuck":
        return this.lastError ?? "WhatsApp se quedó atascado cargando tras autenticar. Usa reconnect_whatsapp.";
      default:
        return `WhatsApp no está listo (estado: ${this.status}).${this.lastError ? ` Último error: ${this.lastError}` : ""} Si no se recupera, usa reconnect_whatsapp.`;
    }
  }

  /** Suscripción a cambios de estado. Devuelve la función para darse de baja. */
  onStatus(cb: (status: WhatsAppStatus) => void): () => void {
    this.events.on("status", cb);
    return () => this.events.off("status", cb);
  }

  /** Suscripción a mensajes nuevos (puente local). Devuelve la función para darse de baja. */
  onMessage(cb: (msg: BridgeMessage) => void): () => void {
    this.events.on("message", cb);
    return () => this.events.off("message", cb);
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

  /**
   * En macOS abre el QR en Vista Previa (útil en clientes que no muestran imágenes, como Copilot).
   * Se escribe el PNG primero para que sea el QR vigente. Desactivable con WA_QR_OPEN=0.
   */
  async openQrInViewer(): Promise<boolean> {
    if (!this.lastQr || process.platform !== "darwin" || !config.wa.qrOpen) return false;
    await QRCode.toFile(QR_PNG_PATH, this.lastQr, { width: 400, margin: 2 });
    // Solo se informa de éxito cuando `open` termina sin error.
    return new Promise<boolean>((resolve) => {
      execFile("open", ["-a", "Preview", QR_PNG_PATH], { timeout: 10_000 }, (err) => {
        if (err) logger.warn("No se pudo abrir el QR en Vista Previa.", { err: String(err) });
        resolve(!err);
      });
    });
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
    // Sin comprobar pertenencia aquí: los miembros pueden figurar como @lid y
    // removeParticipants() ya resuelve el número a cualquiera de los dos identificadores.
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

  /**
   * URL temporal (pps.whatsapp.net) de la foto de perfil de un contacto o grupo,
   * o null si no tiene foto o la oculta por privacidad.
   */
  async getProfilePicUrl(chatId: string): Promise<string | null> {
    const client = await this.waitUntilReady();
    validateChatId(chatId);
    try {
      // Con algunos contactos (desconocidos para la sesión) la llamada no responde nunca.
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("tiempo agotado (8 s)")), 8_000);
      });
      try {
        return (await Promise.race([client.getProfilePicUrl(chatId), timeout])) || null;
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      logger.warn("getProfilePicUrl falló.", { chatId: chatId.replace(/^\d{4}/, "****"), err: String(err).slice(0, 300) });
      return null;
    }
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
      // Personas, tanto con ID clásico (@c.us) como con ID privado (@lid); fuera grupos y difusiones.
      .filter((c) => !c.isGroup && (c.id.server === "c.us" || c.id.server === "lid"))
      .filter((c) => {
        const names = fold(`${c.name ?? ""} ${c.pushname ?? ""} ${c.shortName ?? ""}`);
        // Mismo mínimo que la tool (2 caracteres): "43" o "699" buscan también en el número.
        const byDigits = qDigits.length >= 2 && (c.number ?? "").includes(qDigits);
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

/** Mensaje simplificado que se emite por el puente local. */
export interface BridgeMessage {
  id: string; // id serializado de whatsapp-web.js
  stanzaId: string; // id del mensaje en el protocolo (coincide con ZSTANZAID de WhatsApp Desktop)
  chatId: string;
  fromMe: boolean;
  author: string | null; // remitente en grupos
  notifyName: string | null;
  body: string;
  type: string;
  timestamp: number; // segundos unix
  hasMedia: boolean;
}

function toBridgeMessage(msg: import("whatsapp-web.js").Message): BridgeMessage {
  const remote = (msg.id as unknown as { remote: string | { _serialized: string } }).remote;
  const data = (msg as unknown as { _data?: { notifyName?: string } })._data;
  return {
    id: msg.id._serialized,
    stanzaId: msg.id.id,
    chatId: typeof remote === "string" ? remote : remote._serialized,
    fromMe: msg.fromMe,
    author: msg.author ?? null,
    notifyName: data?.notifyName ?? null,
    body: msg.body ?? "",
    type: msg.type,
    timestamp: msg.timestamp,
    hasMedia: msg.hasMedia,
  };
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
 *   431234567        → 431234567   si DEFAULT_COUNTRY_CODE=43 (ya empieza por el prefijo)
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
  } else if (clean.length <= 9 && !clean.startsWith(config.defaultCountryCode)) {
    // Demasiado corto para llevar código de país (p.ej. móvil español 6xxxxxxxx).
    // Si ya empieza por el prefijo configurado se respeta: 431234567 (Viena, +43 1 234567) no pasa a 4343….
    clean = config.defaultCountryCode + clean;
  }

  if (clean.length < 8 || clean.length > 15) {
    throw new Error(`Número de teléfono inválido tras normalizar: "${clean}" (debe tener entre 8 y 15 dígitos).`);
  }
  return `${clean}@c.us`;
}

export const whatsappClient = new WhatsAppClient();
