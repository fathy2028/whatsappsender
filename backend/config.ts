import dotenv from "dotenv";
import path from "path";

// Load .env from the project root regardless of where the process is started,
// and BEFORE any other module reads process.env.
dotenv.config({ path: path.join(__dirname, "..", ".env") });
dotenv.config();

export const config = {
  port: parseInt(process.env.PORT || "3030", 10),
  postgres: {
    host: process.env.POSTGRES_HOST || "localhost",
    user: process.env.POSTGRES_USER || "postgres",
    password: process.env.POSTGRES_PASSWORD || "",
    port: parseInt(process.env.POSTGRES_PORT || "5432", 10),
    database: process.env.POSTGRES_DB || "whatsapp",
  },
  mysql: {
    host: process.env.MYSQL_HOST || "localhost",
    user: process.env.MYSQL_USER || "root",
    password: process.env.MYSQL_PASSWORD || "",
    port: parseInt(process.env.MYSQL_PORT || "3306", 10),
    database: process.env.MYSQL_DATABASE || "whatsapp",
  },
  // Default country code prepended to local numbers (Egypt).
  countryCode: process.env.COUNTRY_CODE || "20",
  // Randomized pause between messages in bulk sends, to reduce ban risk.
  // A fixed interval looks robotic; a random one in [min, max] looks human.
  messageDelayMinMs: parseInt(
    process.env.MESSAGE_DELAY_MIN_MS || process.env.MESSAGE_DELAY_MS || "60000",
    10
  ),
  messageDelayMaxMs: parseInt(process.env.MESSAGE_DELAY_MAX_MS || "120000", 10),
  // Optional group JID that receives the xlsx send report. Empty = no report.
  reportGroupId: process.env.REPORT_GROUP_ID || "",
  maxUploadMb: parseInt(process.env.MAX_UPLOAD_MB || "50", 10),
  // Baileys' own logger. "fatal" keeps normal operation quiet; raise to
  // "info"/"debug" to diagnose pairing or app-state/contact sync problems.
  baileysLogLevel: process.env.BAILEYS_LOG_LEVEL || "fatal",
  // Outgoing mail for bulk email. Port 465 is implicit TLS; 587 upgrades
  // with STARTTLS. Email is not ban-prone like WhatsApp, so the pause between
  // sends is short — just enough to stay under the server's rate limits.
  smtp: {
    host: process.env.SMTP_HOST || "",
    port: parseInt(process.env.SMTP_PORT || "587", 10),
    user: process.env.SMTP_USER || "",
    pass: process.env.SMTP_PASS || "",
    // e.g. "Queeny Pharmacy <noreply@queeny-pharmacy.online>". Defaults to SMTP_USER.
    from: process.env.SMTP_FROM || process.env.SMTP_USER || "",
  },
  emailDelayMs: parseInt(process.env.EMAIL_DELAY_MS || "2000", 10),
};
