/**
 * Vinculación inicial de WhatsApp desde la terminal.
 * Ejecuta (desde cualquier carpeta):  node /ruta/a/whatsapp/authenticate.mjs
 *
 * Usa EXACTAMENTE la misma carpeta de sesión que el servidor (WA_SESSION_PATH del .env,
 * o whatsapp/.wwebjs_auth por defecto). Antes usaba ./.wwebjs_auth relativo a la carpeta
 * actual, y si la ejecutabas desde otro sitio el servidor no encontraba la sesión.
 *
 * Cierra antes VS Code / Claude Desktop: dos Chrome no pueden abrir la misma sesión.
 */

import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import pkg from "whatsapp-web.js";
import qrcode from "qrcode-terminal";
const { Client, LocalAuth } = pkg;

const ROOT = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(ROOT, ".env"), quiet: true });

const rawPath = process.env.WA_SESSION_PATH ?? ".wwebjs_auth";
const SESSION_PATH = path.isAbsolute(rawPath) ? rawPath : path.resolve(ROOT, rawPath);
const SESSION_NAME = process.env.WA_SESSION_NAME ?? "mcp-session";

console.log("🔐 Iniciando vinculación de WhatsApp...");
console.log(`   Sesión: ${SESSION_PATH} (${SESSION_NAME})\n`);

const client = new Client({
  authStrategy: new LocalAuth({ clientId: SESSION_NAME, dataPath: SESSION_PATH }),
  puppeteer: {
    headless: true,
    executablePath: process.env.WA_CHROME_PATH || undefined,
    args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage"],
  },
});

client.on("qr", (qr) => {
  console.clear();
  console.log("  Escanea este QR: WhatsApp → Dispositivos vinculados → Vincular un dispositivo\n");
  qrcode.generate(qr, { small: true });
  console.log("\n  Esperando escaneo (el QR se renueva cada ~20 s)...\n");
});

client.on("authenticated", () => console.log("\n✅ QR escaneado. Cargando sesión..."));

client.on("ready", async () => {
  console.log(`✅ Vinculado como: ${client.info.pushname ?? "?"} (${client.info.wid.user})`);
  console.log("   Esperando 10 s para que Chrome guarde la sesión...");
  await new Promise((r) => setTimeout(r, 10_000));
  await client.destroy();
  console.log(`\n✅ Sesión guardada. Ya puedes arrancar el servidor MCP (recarga VS Code).\n`);
  process.exit(0);
});

client.on("auth_failure", (msg) => {
  console.error("\n❌ Error de autenticación:", msg);
  process.exit(1);
});

client.initialize().catch((err) => {
  const msg = String(err?.message ?? err);
  console.error("\n❌ Error iniciando Chrome:", msg);
  if (/already running|SingletonLock/i.test(msg)) {
    console.error("   Otro proceso está usando la sesión. Cierra VS Code/Claude Desktop o ejecuta ../start.sh --kill");
  }
  process.exit(1);
});
