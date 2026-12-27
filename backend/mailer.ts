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
  attachments: MailAttachment[] = []
): Promise<void> {
  const html = `<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.6;white-space:pre-wrap" dir="auto">${escapeHtml(
    text
  )}</div>`;
  await getTransporter().sendMail({
    from: config.smtp.from,
    to,
    subject,
    text,
    html,
    attachments,
  });
}
