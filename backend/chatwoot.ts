import crypto from "crypto";
import { Pool } from "pg";
import pino from "pino";
import {
  AnyMessageContent,
  delay,
  downloadMediaMessage,
  getContentType,
  isLidUser,
  isPnUser,
  jidNormalizedUser,
  normalizeMessageContent,
  proto,
  WAMessage,
  WASocket,
} from "baileys";
import { config } from "./config";
import { toJid } from "./phone";

/**
 * Two-way bridge between a WhatsApp session and a Chatwoot API inbox.
 *
 * WhatsApp → Chatwoot: private chats are posted to the inbox. Messages sent
 * from the phone (or by a campaign) are mirrored too, but only into chats that
 * already have a Chatwoot conversation, so a campaign does not open hundreds.
 *
 * Chatwoot → WhatsApp: the inbox calls POST /chatwoot/webhook/:username for
 * every agent reply. An error response marks that reply as failed for the agent.
 *
 * Links are rows in chatwoot_links, added from the server (see the README). The
 * web app has no login, so a route that creates links would let anyone redirect
 * a session's incoming chats.
 */

const pool = new Pool(config.postgres);
pool.on("error", (err) => console.error("Chatwoot pool error:", err));

/** Chatwoot rejects larger attachments (its MAXIMUM_FILE_UPLOAD_SIZE default). */
const MAX_ATTACHMENT_BYTES = 40 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 60_000;
const MEDIA_TIMEOUT_MS = 120_000;
/** Older webhook calls are refused, so a captured one cannot be replayed later. */
const SIGNATURE_MAX_AGE_S = 300;
/** Attempts while Chatwoot is unreachable, about an hour with the backoff below. */
const MAX_ATTEMPTS = 60;
const MAX_RETRY_DELAY_MS = 60_000;

interface ChatwootLink {
  username: string;
  url: string;
  accountId: number;
  inbox: string;
  webhookSecret: string;
  botToken: string;
}

/* ── Storage ────────────────────────────────────────────────────────────── */

export async function initChatwootTables(): Promise<void> {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS chatwoot_links (
        username         TEXT PRIMARY KEY,
        url              TEXT NOT NULL,
        account_id       INTEGER NOT NULL,
        inbox_identifier TEXT NOT NULL UNIQUE,
        webhook_secret   TEXT NOT NULL,
        bot_token        TEXT NOT NULL,
        created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);
    // Both tables below are keyed by inbox rather than username: linking a
    // session to a new inbox must not reuse ids that belong to the old one.
    await pool.query(`
      CREATE TABLE IF NOT EXISTS chatwoot_conversations (
        inbox_identifier TEXT NOT NULL,
        contact          TEXT NOT NULL,
        conversation_id  INTEGER NOT NULL,
        PRIMARY KEY (inbox_identifier, contact)
      );
    `);
    // Never prune this one: Chatwoot can send an update for an old reply at any
    // time, and a missing row would make the bridge send that reply again.
    await pool.query(`
      CREATE TABLE IF NOT EXISTS chatwoot_messages (
        inbox_identifier TEXT NOT NULL,
        whatsapp_id      TEXT NOT NULL,
        chatwoot_id      BIGINT NOT NULL,
        from_me          BOOLEAN NOT NULL,
        body             TEXT NOT NULL DEFAULT '',
        created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
        PRIMARY KEY (inbox_identifier, whatsapp_id)
      );
    `);
    await pool.query(
      "CREATE INDEX IF NOT EXISTS chatwoot_messages_chatwoot_id_idx ON chatwoot_messages (inbox_identifier, chatwoot_id);"
    );
  } catch (e) {
    console.error("Failed to init chatwoot tables:", e);
  }
}

async function getLink(username: string): Promise<ChatwootLink | undefined> {
  const { rows } = await pool.query(
    `SELECT url, account_id, inbox_identifier, webhook_secret, bot_token
       FROM chatwoot_links
      WHERE username = $1`,
    [username]
  );
  return (
    rows[0] && {
      username,
      url: rows[0].url.replace(/\/+$/, ""),
      accountId: rows[0].account_id,
      inbox: rows[0].inbox_identifier,
      webhookSecret: rows[0].webhook_secret,
      botToken: rows[0].bot_token,
    }
  );
}

async function findConversation(
  link: ChatwootLink,
  contact: string
): Promise<number | undefined> {
  const { rows } = await pool.query(
    `SELECT conversation_id FROM chatwoot_conversations
      WHERE inbox_identifier = $1 AND contact = $2`,
    [link.inbox, contact]
  );
  return rows[0]?.conversation_id;
}

async function saveConversation(
  link: ChatwootLink,
  contact: string,
  conversationId: number
): Promise<void> {
  await pool.query(
    `INSERT INTO chatwoot_conversations (inbox_identifier, contact, conversation_id)
     VALUES ($1, $2, $3)
     ON CONFLICT (inbox_identifier, contact) DO UPDATE
       SET conversation_id = EXCLUDED.conversation_id`,
    [link.inbox, contact, conversationId]
  );
}

async function forgetConversation(link: ChatwootLink, contact: string): Promise<void> {
  await pool.query(
    "DELETE FROM chatwoot_conversations WHERE inbox_identifier = $1 AND contact = $2",
    [link.inbox, contact]
  );
}

/** Record a WhatsApp message as handled. False if it already was. */
async function claimMessage(
  link: ChatwootLink,
  whatsappId: string,
  chatwootId: number,
  fromMe: boolean,
  body: string
): Promise<boolean> {
  const { rowCount } = await pool.query(
    `INSERT INTO chatwoot_messages (inbox_identifier, whatsapp_id, chatwoot_id, from_me, body)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT DO NOTHING`,
    [link.inbox, whatsappId, chatwootId, fromMe, body.slice(0, 200)]
  );
  return rowCount === 1;
}

async function releaseMessage(link: ChatwootLink, whatsappId: string): Promise<void> {
  await pool.query(
    "DELETE FROM chatwoot_messages WHERE inbox_identifier = $1 AND whatsapp_id = $2",
    [link.inbox, whatsappId]
  );
}

/** Chatwoot id of a WhatsApp message, or undefined if it was never bridged. */
async function findChatwootId(
  link: ChatwootLink,
  whatsappId: string
): Promise<number | undefined> {
  const { rows } = await pool.query(
    `SELECT chatwoot_id FROM chatwoot_messages
      WHERE inbox_identifier = $1 AND whatsapp_id = $2`,
    [link.inbox, whatsappId]
  );
  return rows[0] && Number(rows[0].chatwoot_id);
}

/* ── Chatwoot API ───────────────────────────────────────────────────────── */

class ChatwootError extends Error {
  constructor(readonly status: number, body: string) {
    super(`Chatwoot answered ${status}: ${body.slice(0, 200)}`);
  }
}

async function callChatwoot(
  link: ChatwootLink,
  path: string,
  body: FormData | object
): Promise<any> {
  const isForm = body instanceof FormData;
  const res = await fetch(`${link.url}${path}`, {
    method: "POST",
    // Not the api_access_token header: nginx drops header names with underscores.
    headers: {
      Authorization: `Bearer ${link.botToken}`,
      ...(isForm ? {} : { "Content-Type": "application/json" }),
    },
    body: isForm ? body : JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const text = await res.text();
  if (!res.ok) throw new ChatwootError(res.status, text);
  return JSON.parse(text);
}

/**
 * Retry while Chatwoot is unreachable (e.g. redeploying). A 500 means it choked
 * on this message, so give up early instead of holding back the ones behind it.
 */
async function withRetry<T>(username: string, action: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await action();
    } catch (e) {
      const status = e instanceof ChatwootError ? e.status : 0;
      if (status >= 400 && status < 500 && status !== 429) throw e;
      if (attempt >= (status === 500 ? 3 : MAX_ATTEMPTS)) throw e;
      console.error(`${username}: chatwoot attempt ${attempt} failed:`, String(e));
      await delay(Math.min(2 ** attempt * 1000, MAX_RETRY_DELAY_MS));
    }
  }
}

/** Find or create the contact and its conversation. */
async function openConversation(
  link: ChatwootLink,
  contact: string,
  name: string
): Promise<number> {
  const contacts = `/public/api/v1/inboxes/${link.inbox}/contacts`;
  await callChatwoot(link, contacts, {
    source_id: contact,
    name,
    ...(contact.includes("@") ? {} : { phone_number: `+${contact}` }),
  });
  const conversation = await callChatwoot(
    link,
    `${contacts}/${encodeURIComponent(contact)}/conversations`,
    {}
  );
  await saveConversation(link, contact, conversation.id);
  return conversation.id;
}

/* ── WhatsApp → Chatwoot ────────────────────────────────────────────────── */

interface MediaPart {
  mimetype: string;
  fileName: string;
  size: number;
  voice: boolean;
}

interface ParsedMessage {
  text: string;
  media?: MediaPart;
  /** WhatsApp id of the message this one replies to. */
  quotedId?: string;
}

/** Sent alongside real messages; nothing an agent could read or answer. */
const IGNORED_TYPES = new Set([
  "protocolMessage",
  "reactionMessage",
  "encReactionMessage",
  "pollUpdateMessage",
  "keepInChatMessage",
  "pinInChatMessage",
  "albumMessage",
]);

const extensionFor = (mimetype: string): string =>
  ({ "audio/mpeg": "mp3", "audio/mp4": "m4a", "video/quicktime": "mov" })[mimetype] ??
  mimetype.split("/")[1] ??
  "bin";

const describeVcard = (c: proto.Message.IContactMessage): string => {
  const phones = [...(c.vcard ?? "").matchAll(/^(?:item\d+\.)?TEL[^:]*:(.+)$/gim)];
  return `👤 ${[c.displayName, ...phones.map((m) => m[1].trim())].filter(Boolean).join(" ")}`;
};

/** Turn WhatsApp content into text and media. Undefined when there is nothing to show. */
function parseMessage(raw: proto.IMessage | null | undefined): ParsedMessage | undefined {
  const content = normalizeMessageContent(raw);
  const type = getContentType(content);
  if (!content || !type) return undefined;

  const edit = content.protocolMessage;
  if (edit?.editedMessage) {
    const edited = parseMessage(edit.editedMessage);
    return (
      edited && { text: `✏️ Edited: ${edited.text}`, quotedId: edit.key?.id ?? undefined }
    );
  }
  if (IGNORED_TYPES.has(type)) return undefined;

  const part = content[type] as any;
  const quotedId: string | undefined = part?.contextInfo?.stanzaId ?? undefined;

  switch (type) {
    case "conversation":
      return { text: content.conversation ?? "" };
    case "extendedTextMessage":
      return { text: part.text ?? "", quotedId };
    case "imageMessage":
    case "videoMessage":
    case "ptvMessage":
    case "audioMessage":
    case "documentMessage":
    case "stickerMessage": {
      const mimetype = (part.mimetype || "application/octet-stream").split(";")[0].trim();
      return {
        text: part.caption ?? "",
        quotedId,
        media: {
          mimetype,
          fileName:
            part.fileName || `${type.replace("Message", "")}.${extensionFor(mimetype)}`,
          size: Number(part.fileLength ?? 0),
          voice: Boolean(part.ptt),
        },
      };
    }
    case "locationMessage":
    case "liveLocationMessage": {
      const place = [part.name, part.address].filter(Boolean).join(", ");
      const url = `https://maps.google.com/?q=${part.degreesLatitude},${part.degreesLongitude}`;
      return { text: `📍 ${place ? `${place}\n` : ""}${url}`, quotedId };
    }
    case "contactMessage":
      return { text: describeVcard(part), quotedId };
    case "contactsArrayMessage":
      return { text: (part.contacts ?? []).map(describeVcard).join("\n"), quotedId };
    case "buttonsResponseMessage":
    case "templateButtonReplyMessage":
      return { text: part.selectedDisplayText ?? "", quotedId };
    case "listResponseMessage":
      return { text: part.title ?? "", quotedId };
    case "interactiveResponseMessage":
      return { text: part.body?.text ?? "", quotedId };
    default:
      return {
        text: `[${type.replace("Message", "")} message, open WhatsApp to see it]`,
        quotedId,
      };
  }
}

/**
 * The other person's phone number, or "<id>@lid" when WhatsApp hides it.
 * remoteJidAlt is only used for received messages: on our own it can be our number.
 */
async function resolveContact(sock: WASocket, key: WAMessage["key"]): Promise<string> {
  const jid = jidNormalizedUser(key.remoteJid ?? undefined);
  if (isPnUser(jid)) return jid.split("@")[0];
  const alt = key.fromMe ? undefined : key.remoteJidAlt;
  const phoneJid = isPnUser(alt)
    ? alt
    : await sock.signalRepository.lidMapping.getPNForLID(jid);
  return phoneJid ? jidNormalizedUser(phoneJid).split("@")[0] : jid;
}

const withTimeout = <T>(promise: Promise<T>, ms: number): Promise<T> => {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
};

async function forwardMessage(
  link: ChatwootLink,
  sock: WASocket,
  msg: WAMessage
): Promise<void> {
  const whatsappId = msg.key.id;
  const parsed = parseMessage(msg.message);
  // No content yet: Baileys emits the message again once it can be decrypted.
  if (!whatsappId || !parsed || (!parsed.text && !parsed.media)) return;

  const { username } = link;
  const fromMe = Boolean(msg.key.fromMe);
  const contact = await resolveContact(sock, msg.key);
  // WhatsApp's own announcements come from number 0.
  if (contact === "0") return;

  // Already bridged, including the echo of a reply this app sent for an agent.
  if ((await withRetry(username, () => findChatwootId(link, whatsappId))) !== undefined) {
    return;
  }
  const known = await withRetry(username, () => findConversation(link, contact));
  if (fromMe && known === undefined) return;

  let text = parsed.text;
  let file: Blob | undefined;
  const { media } = parsed;
  const addNote = (reason: string): void => {
    text = [text, `[${media!.fileName}: ${reason}, open WhatsApp to see it]`]
      .filter(Boolean)
      .join("\n");
  };
  if (media && media.size > MAX_ATTACHMENT_BYTES) {
    addNote("too large for Chatwoot");
  } else if (media) {
    try {
      const data = await withTimeout(
        downloadMediaMessage(msg, "buffer", {}, {
          //@ts-ignore pino version mismatch between baileys and this project
          logger: pino({ level: config.baileysLogLevel }),
          reuploadRequest: sock.updateMediaMessage,
        }),
        MEDIA_TIMEOUT_MS
      );
      file = new Blob([data], { type: media.mimetype });
    } catch (e) {
      console.error(`${username}: media download failed:`, e);
      addNote("could not be downloaded");
    }
  }

  const { quotedId } = parsed;
  const inReplyTo = quotedId
    ? await withRetry(username, () => findChatwootId(link, quotedId))
    : undefined;

  const post = (conversationId: number): Promise<any> => {
    const form = new FormData();
    form.append("message_type", fromMe ? "outgoing" : "incoming");
    form.append("source_id", whatsappId);
    if (text) form.append("content", text);
    if (inReplyTo) {
      form.append("content_attributes", JSON.stringify({ in_reply_to: inReplyTo }));
    }
    if (file && media) {
      form.append("attachments[]", file, media.fileName);
      if (media.voice) form.append("is_voice_message", "true");
    }
    return callChatwoot(
      link,
      `/api/v1/accounts/${link.accountId}/conversations/${conversationId}/messages`,
      form
    );
  };

  const name = (!fromMe && msg.pushName) || contact;
  const deliver = async (): Promise<any> => {
    const conversationId =
      (await findConversation(link, contact)) ??
      (await openConversation(link, contact, name));
    try {
      return await post(conversationId);
    } catch (e) {
      if (!(e instanceof ChatwootError)) throw e;
      if (e.status === 404) {
        // An agent deleted the conversation.
        await forgetConversation(link, contact);
        return fromMe ? undefined : post(await openConversation(link, contact, name));
      }
      if (e.status === 422 && file) {
        console.error(`${username}: attachment refused:`, String(e));
        file = undefined;
        addNote("file type not accepted by Chatwoot");
        return post(conversationId);
      }
      throw e;
    }
  };

  const created = await withRetry(username, deliver);
  if (created) {
    await claimMessage(link, whatsappId, created.id, fromMe, text || media?.fileName || "");
  }
}

/** One queue per session, so a chat's messages reach Chatwoot in order. */
const queues: Record<string, Promise<void>> = {};

/** Pass on a batch from Baileys' messages.upsert. Does nothing for unlinked sessions. */
export function forwardToChatwoot(
  username: string,
  sock: WASocket,
  messages: WAMessage[]
): void {
  const chats = messages.filter(({ key }) => {
    const jid = jidNormalizedUser(key.remoteJid ?? undefined);
    return isPnUser(jid) || isLidUser(jid);
  });
  if (chats.length === 0) return;

  const run = async (): Promise<void> => {
    try {
      const link = await withRetry(username, () => getLink(username));
      if (!link) return;
      for (const msg of chats) {
        try {
          await forwardMessage(link, sock, msg);
        } catch (e) {
          console.error(`${username}: message ${msg.key.id} not sent to Chatwoot:`, e);
        }
      }
    } catch (e) {
      console.error(`${username}: chatwoot forwarding failed:`, e);
    }
  };
  queues[username] = (queues[username] ?? Promise.resolve()).then(run);
}

/* ── Chatwoot → WhatsApp ────────────────────────────────────────────────── */

/** The link a webhook call belongs to, or undefined if its signature is wrong. */
export async function verifyWebhook(
  username: string,
  rawBody: Buffer,
  timestamp: string,
  signature: string
): Promise<ChatwootLink | undefined> {
  const link = await getLink(username);
  if (!link) return undefined;
  const age = Math.abs(Date.now() / 1000 - Number(timestamp));
  if (!(age <= SIGNATURE_MAX_AGE_S)) return undefined;
  const expected = Buffer.from(
    "sha256=" +
      crypto
        .createHmac("sha256", link.webhookSecret)
        .update(`${timestamp}.`)
        .update(rawBody)
        .digest("hex")
  );
  const received = Buffer.from(signature);
  return received.length === expected.length && crypto.timingSafeEqual(received, expected)
    ? link
    : undefined;
}

/** Chatwoot stores markdown; WhatsApp uses *bold*, _italic_ and ~strike~. */
export const toWhatsAppText = (markdown: string): string =>
  markdown
    .replace(
      /(?<!\\)\*\*(.+?)(?<!\\)\*\*|(?<![\\*])\*(?![\s*])(.+?)(?<![\\\s])\*/g,
      (_, bold, italic) => (bold ? `*${bold}*` : `_${italic}_`)
    )
    .replace(/(?<!\\)~~(.+?)~~/g, "~$1~")
    .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, (_, label, url) =>
      label === url ? url : `${label}: ${url}`
    )
    .replace(/<(https?:[^>\s]+)>/g, "$1")
    .replace(/\\([\\`*_{}[\]()#+\-.!>~|<=])/g, "$1");

/** New replies, and failed ones an agent retried (their status goes back to "sent"). */
const shouldSend = (event: any): boolean =>
  (event.event === "message_created" ||
    (event.event === "message_updated" && event.status === "sent")) &&
  ["outgoing", "template"].includes(event.message_type) &&
  !event.private &&
  // Set by this app on messages it mirrored from WhatsApp.
  !event.source_id &&
  !event.content_attributes?.deleted;

interface ChatwootAttachment {
  file_type: string;
  data_url: string;
}

async function contentForAttachment(
  attachment: ChatwootAttachment,
  caption: string
): Promise<AnyMessageContent> {
  const res = await fetch(attachment.data_url, {
    signal: AbortSignal.timeout(MEDIA_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`Attachment download failed (${res.status})`);
  const data = Buffer.from(await res.arrayBuffer());
  const mimetype = (res.headers.get("content-type") || "application/octet-stream")
    .split(";")[0]
    .trim();
  if (attachment.file_type === "image") return { image: data, mimetype, caption };
  if (attachment.file_type === "video") return { video: data, mimetype, caption };
  if (attachment.file_type === "audio") return { audio: data, mimetype, ptt: false };
  const fileName = decodeURIComponent(
    new URL(attachment.data_url).pathname.split("/").pop() || "file"
  );
  return { document: data, mimetype, fileName, caption };
}

/** Same reply, same id: a retry can never reach the customer as a second message. */
const whatsappIdFor = (link: ChatwootLink, chatwootId: number, part: number): string =>
  "3EB0" +
  crypto
    .createHash("sha256")
    .update(`${link.inbox}:${chatwootId}:${part}`)
    .digest("hex")
    .slice(0, 18)
    .toUpperCase();

/** The message an agent replied to, in the minimal form Baileys needs to quote it. */
async function findQuoted(
  link: ChatwootLink,
  jid: string,
  chatwootId: unknown
): Promise<WAMessage | undefined> {
  if (!chatwootId) return undefined;
  const { rows } = await pool.query(
    `SELECT whatsapp_id, from_me, body FROM chatwoot_messages
      WHERE inbox_identifier = $1 AND chatwoot_id = $2
      ORDER BY created_at LIMIT 1`,
    [link.inbox, chatwootId]
  );
  return (
    rows[0] && {
      key: { remoteJid: jid, id: rows[0].whatsapp_id, fromMe: rows[0].from_me },
      message: { conversation: rows[0].body },
    }
  );
}

/** Send an agent's reply. Throws with a reason the agent can read. */
export async function sendFromChatwoot(
  link: ChatwootLink,
  sock: WASocket | undefined,
  event: any
): Promise<void> {
  if (!shouldSend(event)) return;
  const text = toWhatsAppText(event.content ?? "");
  const attachments: ChatwootAttachment[] = event.attachments ?? [];
  if (!text && attachments.length === 0) return;
  if (!sock) throw new Error(`WhatsApp account ${link.username} is not connected`);

  // An agent who starts the chat gets a random source_id, so use the phone number.
  const { conversation } = event;
  const sourceId = String(conversation.contact_inbox?.source_id ?? "");
  const contact = /^\d+(@lid)?$/.test(sourceId)
    ? sourceId
    : String(conversation.meta?.sender?.phone_number ?? "").replace(/\D/g, "");
  if (!contact) throw new Error("This contact has no phone number");
  const jid = contact.includes("@") ? contact : toJid(contact);

  if ((await findConversation(link, contact)) !== conversation.id) {
    if (!contact.includes("@") && !(await sock.onWhatsApp(jid))?.[0]?.exists) {
      throw new Error("This number is not on WhatsApp");
    }
    await saveConversation(link, contact, conversation.id);
  }

  // WhatsApp has no captions on audio, so the text goes first on its own.
  const captioned = attachments.length > 0 && attachments[0].file_type !== "audio";
  const parts: (() => Promise<AnyMessageContent>)[] = attachments.map(
    (attachment, i) => () =>
      contentForAttachment(attachment, captioned && i === 0 ? text : "")
  );
  if (text && !captioned) parts.unshift(async () => ({ text }));

  const quoted = await findQuoted(link, jid, event.content_attributes?.in_reply_to);
  for (const [i, buildContent] of parts.entries()) {
    const messageId = whatsappIdFor(link, event.id, i);
    // Claimed before sending: a second webhook for this reply, or its own echo
    // in messages.upsert, then finds it handled.
    if (!(await claimMessage(link, messageId, event.id, true, text))) continue;
    try {
      await sock.sendMessage(jid, await buildContent(), { messageId, quoted });
    } catch (e) {
      await releaseMessage(link, messageId);
      throw e;
    }
  }
}
