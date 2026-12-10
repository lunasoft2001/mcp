// Tipos compartidos del servidor MCP de WhatsApp

export interface GroupInfo {
  id: string;
  name: string;
  participantCount: number;
}

export interface GroupMember {
  id: string;
  number: string;
  name: string | null;
  isAdmin: boolean;
}

export interface ContactInfo {
  id: string;
  number: string;
  name: string | null;
  pushname: string | null;
  isMyContact: boolean;
}

export interface OperationResult {
  success: boolean;
  message: string;
}

export interface ParticipantOperationResult extends OperationResult {
  phoneNumber: string;
  groupId: string;
}

// Estado del cliente WhatsApp
export type WhatsAppStatus =
  | "initializing"
  | "qr_pending"     // Esperando escaneo de QR
  | "qr_expired"     // Nadie escaneó el QR: en pausa hasta get_whatsapp_qr
  | "authenticating" // QR escaneado, autenticando
  | "ready"          // Listo para operar
  | "disconnected"   // Conexión perdida; se reintenta solo
  | "logged_out"     // Dispositivo desvinculado desde el móvil; hace falta QR nuevo
  | "auth_failure"
  | "auth_stuck";    // Atascado entre "authenticated" y "ready" tras varios reinicios

export interface HealthStatus {
  mcpServer: "ok";
  whatsapp: WhatsAppStatus;
  uptime: number;        // Segundos desde arranque
  readySince: string | null; // ISO timestamp de cuando quedó listo
  me: string | null;         // Número vinculado (si está listo)
  lastError: string | null;  // Último error de conexión, para diagnosticar
  hint?: string;             // Qué hacer a continuación
}
