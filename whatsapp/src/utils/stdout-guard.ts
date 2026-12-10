/**
 * stdout es EXCLUSIVO del protocolo MCP. Si una dependencia (puppeteer, whatsapp-web.js…)
 * hace console.log, rompe la comunicación con el cliente. Este módulo se importa el primero
 * en index.ts y redirige console.log/info/debug a stderr.
 */
for (const method of ["log", "info", "debug"] as const) {
  console[method] = (...args: unknown[]) => console.error(...args);
}
export {};
