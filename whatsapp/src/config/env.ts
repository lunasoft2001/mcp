import path from "node:path";
import dotenv from "dotenv";

// Carpeta raíz del paquete (…/whatsapp), calculada desde dist/config/env.js.
// Así las rutas por defecto NO dependen del directorio desde el que se lance el proceso
// (VS Code, Claude Desktop o una terminal arrancan cada uno con un CWD distinto).
export const PACKAGE_ROOT = path.resolve(__dirname, "..", "..");

// Carga el .env del paquete aunque el CWD sea otro. quiet: no escribir nada en stdout.
dotenv.config({ path: path.join(PACKAGE_ROOT, ".env"), quiet: true });

function resolveFromRoot(p: string): string {
  return path.isAbsolute(p) ? p : path.resolve(PACKAGE_ROOT, p);
}

const LOG_LEVELS = ["debug", "info", "warn", "error"] as const;
const rawLevel = (process.env["LOG_LEVEL"] ?? "info").toLowerCase();

export const config = {
  defaultCountryCode: (process.env["DEFAULT_COUNTRY_CODE"] ?? "43").replace(/\D/g, ""),
  logLevel: (LOG_LEVELS as readonly string[]).includes(rawLevel)
    ? (rawLevel as (typeof LOG_LEVELS)[number])
    : "info",
  wa: {
    sessionPath: resolveFromRoot(process.env["WA_SESSION_PATH"] ?? ".wwebjs_auth"),
    sessionName: process.env["WA_SESSION_NAME"] ?? "mcp-session",
    // Chrome + carga de chats puede tardar bastante en el primer arranque.
    readyTimeoutMs: parseInt(process.env["WA_READY_TIMEOUT_MS"] ?? "60000", 10),
    // Ruta opcional a un Chrome/Chromium ya instalado (evita depender del Chrome de puppeteer).
    chromePath: process.env["WA_CHROME_PATH"] || undefined,
    // Renovaciones del QR antes de pausar (WhatsApp lo renueva cada ~20 s). 5 ≈ 2 minutos.
    qrMaxRetries: Math.max(1, parseInt(process.env["WA_QR_MAX_RETRIES"] ?? "5", 10) || 5),
    // QR en ASCII también en el log (stderr). Por defecto no, para no llenar el log.
    qrTerminal: /^(1|true|yes)$/i.test(process.env["WA_QR_TERMINAL"] ?? ""),
    // En macOS, get_whatsapp_qr abre además el QR en Vista Previa. WA_QR_OPEN=0 lo desactiva.
    qrOpen: !/^(0|false|no)$/i.test(process.env["WA_QR_OPEN"] ?? ""),
    // Máximo que puede tardar el paso "sesión aceptada" → "listo" antes de reiniciar solo.
    authTimeoutMs: parseInt(process.env["WA_AUTH_TIMEOUT_MS"] ?? "120000", 10) || 120000,
    // Reinicios automáticos por ese atasco antes de parar y avisar.
    authMaxRestarts: Math.max(0, parseInt(process.env["WA_AUTH_MAX_RESTARTS"] ?? "2", 10) || 0),
    // Máximo que puede tardar el arranque (Chrome → QR/carga/sesión) antes de reiniciar solo.
    initTimeoutMs: parseInt(process.env["WA_INIT_TIMEOUT_MS"] ?? "60000", 10) || 60000,
    // Reinicios automáticos por arranque atascado antes de parar y avisar.
    initMaxRestarts: Math.max(0, parseInt(process.env["WA_INIT_MAX_RESTARTS"] ?? "3", 10) || 0),
  },
  bridge: {
    // Puente local (127.0.0.1) para la extensión de VS Code. WA_BRIDGE_PORT=0 lo desactiva.
    port: parseInt(process.env["WA_BRIDGE_PORT"] ?? "47821", 10) || 0,
  },
} as const;

/** Ruta del PNG con el último QR pendiente de escanear. */
export const QR_PNG_PATH = path.join(config.wa.sessionPath, "qr.png");
