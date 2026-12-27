import nodemailer, { Transporter } from "nodemailer";
import { config } from "./config";

let transporter: Transporter | null = null;

export const isMailConfigured = (): boolean =>
  !!(config.smtp.host && config.smtp.user && config.smtp.pass);

/** One pooled SMTP connection reused for every send. */
function getTransporter(): Transporter {
  if (!transporter) {
    const { host, port, user, pass } = config.smtp;
    transporter = nodemailer.createTransport({
      host,
      port,
      secure: port === 465,
      // On 587 refuse to send credentials over plain text if STARTTLS fails.
      requireTLS: port !== 465,
      auth: { user, pass },
      pool: true,
      maxConnections: 2,
    });
  }
  return transporter;
}

/** Log in to the SMTP server without sending anything. */
export async function verifyMail(): Promise<void> {
  await getTransporter().verify();
}

const EMAIL_RE = /^[^\s@<>()",;]+@[^\s@<>()",;]+\.[A-Za-z]{2,}$/;

export const isValidEmail = (email: string): boolean => EMAIL_RE.test(email);

/** Default sender address: SMTP_FROM without its display name. */
export const defaultSender = (): string =>
  (config.smtp.from.match(/<([^>]+)>/)?.[1] ?? config.smtp.from).trim();

const escapeHtml = (s: string): string =>
  s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

export interface MailAttachment {
  filename: string;
  content: Buffer;
  contentType?: string;
}

/**
 * Send one email to one recipient. The body is plain text; an HTML part with
 * the same text is added so line breaks survive in every mail client.
 */
export async function sendMail(
  to: string,
  subject: string,
  text: string,
  attachments: MailAttachment[] = [],
  fromAddress?: string
): Promise<void> {
  const html = `<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.6;white-space:pre-wrap" dir="auto">${escapeHtml(
    text
  )}</div>`;
  // Keep SMTP_FROM's display name, if it has one, in front of any address.
  const name = config.smtp.from.match(/^\s*"?([^"<]*?)"?\s*</)?.[1] ?? "";
  await getTransporter().sendMail({
    from: fromAddress ? { name, address: fromAddress } : config.smtp.from,
    // The envelope stays on the login mailbox so the server never sees a
    // sender/login mismatch; recipients see and reply to the From address.
    // A From on another domain fails that domain's DMARC check, so receivers
    // may spam-folder or reject it (gmail.com/yahoo.com publish p=reject).
    envelope: { from: config.smtp.user, to },
    to,
    subject,
    text,
    html,
    attachments,
  });
}
