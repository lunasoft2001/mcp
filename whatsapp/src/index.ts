/**
 * whatsapp-mcp-server — Entry point
 *
 * Arranca el servidor MCP (stdio) y, en paralelo, el cliente de WhatsApp.
 *
 * stdout es EXCLUSIVO del protocolo MCP: cualquier console.log de una dependencia
 * rompería la comunicación con el cliente ("Unexpected token…" o tools que no aparecen).
 * Por eso redirigimos console.log/info/debug a stderr antes de cargar nada más.
 */

import "./utils/stdout-guard.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { whatsappClient } from "./whatsapp/client.js";
import { createMcpServer } from "./mcp/server.js";
import { logger } from "./utils/logger.js";
import { startBridge, stopBridge } from "./bridge/server.js";

let closing = false;

/** Cierra Chrome antes de salir; si no, queda un Chrome huérfano bloqueando la sesión. */
async function shutdown(reason: string): Promise<void> {
  if (closing) return;
  closing = true;
  logger.info(`Cerrando (${reason})...`);
  const force = setTimeout(() => process.exit(0), 8000);
  force.unref();
  try {
    stopBridge();
    await whatsappClient.shutdown();
  } finally {
    process.exit(0);
  }
}

async function main(): Promise<void> {
  logger.info("Arrancando whatsapp-mcp-server...");

  const server = createMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  logger.info("Servidor MCP conectado via stdio.");

  // El cliente MCP cierra stdin cuando se recarga la ventana o se para el servidor.
  process.stdin.on("end", () => void shutdown("stdin cerrado"));
  process.stdin.on("close", () => void shutdown("stdin cerrado"));
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(sig, () => void shutdown(sig));
  }

  // WhatsApp arranca después de conectar MCP, así las tools aparecen al instante.
  // initialize() nunca lanza: si falla, reintenta solo y el estado se ve en healthcheck_whatsapp.
  void whatsappClient.initialize();

  // Puente local para la extensión de VS Code (WA_BRIDGE_PORT=0 lo desactiva).
  startBridge();
}

// Un error inesperado de puppeteer no debe tumbar el servidor entero.
process.on("unhandledRejection", (err) => {
  logger.error("Promesa rechazada sin capturar (ignorada).", { err: String(err) });
});

main().catch((err) => {
  logger.error("Error fatal en arranque.", { err: String(err) });
  process.exit(1);
});
