/**
 * Puente local para la extensión «WhatsApp Viewer» de VS Code.
 *
 * El MCP es el único dueño de la sesión de WhatsApp (un solo Chrome). La extensión
 * no abre otra sesión: habla con este puente por HTTP + SSE.
 *
 * Seguridad:
 *  - Escucha solo en 127.0.0.1.
 *  - Exige un token aleatorio por arranque, publicado en ~/.whatsapp-bridge.json (permisos 0600).
 *  - Rechaza peticiones con cabecera Origin (navegadores): evita que una web local lo use.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { config } from "../config/env.js";
import { whatsappClient, type BridgeMessage } from "../whatsapp/client.js";
import { logger } from "../utils/logger.js";

export const BRIDGE_INFO_PATH = path.join(os.homedir(), ".whatsapp-bridge.json");
const MAX_BODY = 64 * 1024;

let server: http.Server | null = null;
const streams = new Set<http.ServerResponse>();

export function startBridge(): void {
  const port = config.bridge.port;
  if (!port || server) return;
  const token = crypto.randomBytes(32).toString("hex");

  server = http.createServer((req, res) => {
    handle(req, res, token).catch((err) => reply(res, 500, { error: String(err?.message ?? err) }));
  });

  server.on("error", (err: NodeJS.ErrnoException) => {
    // Otro proceso ya tiene el puerto: el MCP sigue funcionando sin puente.
    logger.warn("Puente local no disponible.", { port, err: err.code ?? String(err) });
    server = null;
  });

  server.listen(port, "127.0.0.1", () => {
    const info = { port, token, pid: process.pid, startedAt: new Date().toISOString() };
    fs.writeFileSync(BRIDGE_INFO_PATH, JSON.stringify(info), { mode: 0o600 });
    fs.chmodSync(BRIDGE_INFO_PATH, 0o600);
    logger.info("Puente local para VS Code activo.", { port });
  });

  whatsappClient.onStatus((status) => broadcast("status", statusPayload(status)));
  whatsappClient.onMessage((msg: BridgeMessage) => broadcast("message", msg));

  // Latido para que los proxies/clientes no den la conexión por muerta.
  setInterval(() => {
    for (const s of streams) s.write(": ping\n\n");
  }, 25_000).unref();
}

/** Borra el fichero de conexión si sigue siendo nuestro. */
export function stopBridge(): void {
  try {
    const info = JSON.parse(fs.readFileSync(BRIDGE_INFO_PATH, "utf8"));
    if (info.pid === process.pid) fs.rmSync(BRIDGE_INFO_PATH, { force: true });
  } catch {
    /* no existe */
  }
  for (const s of streams) s.end();
  server?.close();
  server = null;
}

function statusPayload(status = whatsappClient.getStatus()) {
  return {
    status,
    me: whatsappClient.getMe(),
    readySince: whatsappClient.getReadySince(),
    lastError: whatsappClient.getLastError(),
  };
}

function broadcast(event: string, data: unknown): void {
  const chunk = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const s of streams) s.write(chunk);
}

function reply(res: http.ServerResponse, code: number, body: unknown): void {
  if (res.headersSent) return void res.end();
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

function authorized(req: http.IncomingMessage, token: string): boolean {
  if (req.headers.origin) return false;
  const given = Buffer.from(String(req.headers.authorization ?? "").replace(/^Bearer\s+/i, ""));
  const expected = Buffer.from(token);
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error("Petición demasiado grande"));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {});
      } catch {
        reject(new Error("JSON no válido"));
      }
    });
    req.on("error", reject);
  });
}

function str(v: unknown, name: string): string {
  if (typeof v !== "string" || !v.trim()) throw new Error(`Falta «${name}»`);
  return v;
}

async function handle(req: http.IncomingMessage, res: http.ServerResponse, token: string): Promise<void> {
  if (!authorized(req, token)) return reply(res, 401, { error: "No autorizado" });
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const route = `${req.method} ${url.pathname}`;

  switch (route) {
    case "GET /status":
      return reply(res, 200, statusPayload());

    case "GET /events": {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      res.write(`event: status\ndata: ${JSON.stringify(statusPayload())}\n\n`);
      streams.add(res);
      req.on("close", () => streams.delete(res));
      return;
    }

    case "POST /qr": {
      // Arranca el emparejamiento si hace falta y devuelve el QR (PNG base64) o el estado.
      const r = await whatsappClient.requestQr(30_000);
      return reply(res, 200, r);
    }

    case "POST /reconnect": {
      void whatsappClient.reconnect(false);
      return reply(res, 202, { ok: true });
    }

    case "POST /avatar": {
      const body = await readJson(req);
      const url = await whatsappClient.getProfilePicUrl(str(body.chatId, "chatId"));
      return reply(res, 200, { url });
    }

    case "POST /send": {
      const body = await readJson(req);
      const id = await whatsappClient.sendMessage(str(body.chatId, "chatId"), str(body.text, "text"));
      return reply(res, 200, { id });
    }

    case "POST /send-media": {
      const body = await readJson(req);
      const caption = typeof body.caption === "string" && body.caption.trim() ? body.caption : undefined;
      const id = await whatsappClient.sendMediaMessage(str(body.chatId, "chatId"), str(body.filePath, "filePath"), caption);
      return reply(res, 200, { id });
    }

    default:
      return reply(res, 404, { error: `Ruta desconocida: ${route}` });
  }
}
