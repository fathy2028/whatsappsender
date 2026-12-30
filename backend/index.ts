import { config } from "./config";
import {
  AnyMessageContent,
  delay,
  getBinaryNodeChild,
  QueryIds,
  S_WHATSAPP_NET,
  XWAPaths,
} from "baileys";
import reader from "xlsx";
import path from "path";
import express from "express";
import fileUpload from "express-fileupload";
import WebSocket from "ws";
import http from "http";
import cors from "cors";
import mysql from "mysql2";
import { initDb, insertMessage, getSummary, MessageKind } from "./db";
import {
  initContactsTable,
  listContacts,
  countContacts,
} from "./contacts";
import {
  initChannelsTable,
  saveChannel,
  listChannels,
  getChannel,
  removeChannel,
} from "./channels";
import { initChatwootTables, sendFromChatwoot, verifyWebhook } from "./chatwoot";
import {
  BaileysProvider,
  bailey,
  qrs,
  getOrCreateProvider,
  addUserConnection,
  removeConnection,
} from "./baileys";
import { normalizePhoneNumber, toJid, isValidUsername } from "./phone";
import { createJob, finishJob, getJob, getJobs, BulkJob } from "./jobs";
import {
  isMailConfigured,
  isValidEmail,
  sendMail,
  verifyMail,
  defaultSender,
} from "./mailer";

interface IGroup {
  id: string;
  name: string;
}

process.on("unhandledRejection", (reason) => {
  console.error("Unhandled rejection:", reason);
});
process.on("uncaughtException", (err) => {
  console.error("Uncaught exception:", err);
});

const app = express();
app.use(cors());

/* Chatwoot agent replies. The signature covers the raw body, so this route has
   to be registered before express.json() consumes it. */
app.post(
  "/chatwoot/webhook/:username",
  express.raw({ type: "application/json", limit: "5mb" }),
  async (req, res) => {
    const { username } = req.params;
    try {
      const link =
        isValidUsername(username) && Buffer.isBuffer(req.body)
          ? await verifyWebhook(
              username,
              req.body,
              req.get("X-Chatwoot-Timestamp") ?? "",
              req.get("X-Chatwoot-Signature") ?? ""
            )
          : undefined;
      if (!link) return res.status(401).json({ message: "Invalid signature." });
      await sendFromChatwoot(
        link,
        bailey[username]?.mysock,
        JSON.parse(req.body.toString())
      );
      res.status(200).json({ message: "ok" });
    } catch (err) {
      console.error(`${username}: chatwoot reply not sent:`, err);
      const reason = err instanceof Error ? err.message : String(err);
      // Chatwoot shows the agent the status line, not the body.
      res.statusMessage = reason.replace(/[^\x20-\x7e]/g, " ").slice(0, 200);
      res.status(503).json({ message: reason });
    }
  }
);

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(
  fileUpload({
    limits: { fileSize: config.maxUploadMb * 1024 * 1024 },
    abortOnLimit: true,
  })
);

const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

/* ── Startup: restore existing sessions ─────────────────────────────────── */

function getUsernames(): Promise<string[]> {
  const connection = mysql.createConnection(config.mysql);
  // Fatal connection errors also surface via the query callback; without this
  // listener they are additionally emitted as uncaught 'error' events.
  connection.on("error", () => {});
  return new Promise((resolve, reject) => {
    connection.query("SELECT DISTINCT session FROM auth", (err, results) => {
      connection.destroy();
      if (err) {
        // Table doesn't exist yet (fresh DB) — no sessions, return empty
        if ((err as any).code === "ER_NO_SUCH_TABLE") return resolve([]);
        return reject(err);
      }
      //@ts-ignore
      resolve(results.map((result) => result.session));
    });
  });
}

async function restoreSessions(): Promise<void> {
  // After a server reboot Docker starts every container at once, so MySQL may
  // need a while. Keep trying: giving up leaves every account disconnected.
  for (;;) {
    try {
      const usernames = await getUsernames();
      for (const username of usernames) {
        if (!bailey[username]) {
          console.log("Restoring session for:", username);
          getOrCreateProvider(username);
        }
      }
      return;
    } catch (e) {
      console.error("Failed to restore sessions, retrying in 5s:", String(e));
      await delay(5000);
    }
  }
}

initDb();
initContactsTable();
initChannelsTable();
initChatwootTables();
restoreSessions();

/* ── WebSocket: QR delivery ─────────────────────────────────────────────── */

wss.on("connection", (ws) => {
  ws.on("message", (message) => {
    try {
      const data = JSON.parse(message.toString());
      if (data.type !== "set-username") return;
      const username = data.username;
      if (!isValidUsername(username)) return;
      getOrCreateProvider(username);
      addUserConnection(username, ws);
      if (qrs[username]) {
        ws.send(JSON.stringify({ type: "qr-code", message: qrs[username] }));
      }
      if (bailey[username]?.mysock) {
        ws.send(JSON.stringify({ type: "authenticated" }));
      }
    } catch (e) {
      console.error("WebSocket message error:", e);
    }
  });
  ws.on("close", () => removeConnection(ws));
});

/* ── Helpers ────────────────────────────────────────────────────────────── */

async function logMessage(
  username: string,
  phoneNumber: string,
  onWhatsapp: boolean,
  message: string,
  kind: MessageKind = "direct"
): Promise<void> {
  try {
    await insertMessage(username, phoneNumber, onWhatsapp, message, kind);
  } catch (e) {
    console.error("Failed to log message to Postgres:", e);
  }
}

type BulkItemStatus = "sent" | "not_on_whatsapp" | "failed";

async function sendBulkItem(
  provider: BaileysProvider,
  job: BulkJob,
  rawNumber: unknown,
  content: AnyMessageContent,
  dbMessage: string
): Promise<{ status: BulkItemStatus; number: string }> {
  const number = normalizePhoneNumber(rawNumber);
  if (!number) {
    job.failed++;
    job.errors.push(`invalid number: ${String(rawNumber)}`);
    return { status: "failed", number: String(rawNumber) };
  }
  try {
    const on = await provider.mysock?.onWhatsApp(toJid(number));
    const isOnWhatsapp = !!(on && on.length > 0);
    if (isOnWhatsapp) {
      await provider.sendMessageWTyping(content, toJid(number));
      job.sent++;
    } else {
      job.notOnWhatsapp++;
    }
    await logMessage(job.username, toJid(number), isOnWhatsapp, dbMessage);
    return { status: isOnWhatsapp ? "sent" : "not_on_whatsapp", number };
  } catch (e) {
    job.failed++;
    job.errors.push(`${number}: ${String(e)}`);
    console.error(`Bulk send failed for ${number}:`, e);
    return { status: "failed", number };
  }
}

// Randomized delay so the send cadence doesn't look robotic.
const delayBetween = async (index: number, total: number): Promise<void> => {
  if (index < total - 1) {
    const { messageDelayMinMs: min, messageDelayMaxMs: max } = config;
    await delay(min + Math.random() * Math.max(0, max - min));
  }
};

const parseNumbers = (input: unknown): string[] => {
  const list = Array.isArray(input) ? input : String(input ?? "").split("\n");
  return list.map((n) => String(n).trim()).filter((n) => n.length > 0);
};

const checkusername = (
  req: express.Request,
  res: express.Response,
  next: express.NextFunction
) => {
  const username = req.body?.username ?? req.query?.username;
  if (!isValidUsername(username)) {
    return res.status(400).send({ message: "Invalid or missing username" });
  }
  if (!bailey[username]) {
    return res.status(404).send({ message: "User not found" });
  }
  next();
};

const requireSock = (
  req: express.Request,
  res: express.Response,
  next: express.NextFunction
) => {
  const username = req.body?.username ?? req.query?.username;
  if (!bailey[username]?.mysock) {
    return res
      .status(310)
      .json({ message: "WhatsApp connection not established." });
  }
  next();
};

/* ── Bulk send routes ───────────────────────────────────────────────────── */

app.post("/sendxlsx", checkusername, requireSock, async (req, res) => {
  const file = req.files?.file as fileUpload.UploadedFile | undefined;
  const messageColName: string = req.body.message;
  const colName: string = req.body.colname;
  const username: string = req.body.username;
  if (!file) return res.status(400).send({ message: "file is required" });
  if (!messageColName || !colName) {
    return res
      .status(400)
      .send({ message: "message and colname columns are required" });
  }

  let rows: Record<string, unknown>[];
  try {
    const xlsx = reader.read(file.data, { type: "buffer" });
    rows = reader.utils.sheet_to_json(xlsx.Sheets[xlsx.SheetNames[0]]);
  } catch (e) {
    return res.status(400).send({ message: "Could not parse the Excel file" });
  }

  const job = createJob("xlsx", username, rows.length);
  res.send({ status: "ok", jobId: job.id });

  const provider = bailey[username];
  const onWhatsapp: string[] = [];
  const notOnWhatsapp: string[] = [];
  try {
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const text = String(row[messageColName] ?? "").trim();
      if (!row[colName] || !text) {
        job.failed++;
        job.errors.push(`row ${i + 2}: missing phone number or message`);
        continue;
      }
      const result = await sendBulkItem(
        provider,
        job,
        row[colName],
        { text },
        text
      );
      if (result.status === "sent") onWhatsapp.push(`+${result.number}`);
      if (result.status === "not_on_whatsapp")
        notOnWhatsapp.push(`+${result.number}`);
      await delayBetween(i, rows.length);
    }

    if (config.reportGroupId) {
      await provider.sendMessageWTyping(
        {
          text: `ارقام الهواتف الذين ليس لديهم واتس اب \n${[
            ...new Set(notOnWhatsapp),
          ].join("\n")}`,
        },
        config.reportGroupId
      );
      await provider.sendMessageWTyping(
        {
          text: `ارقام الهواتف الذين لديهم واتس اب \n${[
            ...new Set(onWhatsapp),
          ].join("\n")}`,
        },
        config.reportGroupId
      );
    }
  } catch (e) {
    console.error("sendxlsx job error:", e);
  } finally {
    finishJob(job);
  }
});

const bulkMediaRoute = (
  field: "video" | "image" | "file",
  buildContent: (f: fileUpload.UploadedFile, caption: string) => AnyMessageContent,
  dbLabel: string
) =>
  (async (req: express.Request, res: express.Response) => {
    const uploaded = req.files?.[field] as fileUpload.UploadedFile | undefined;
    const numbers = parseNumbers(req.body.phoneNumbers);
    const username: string = req.body.username;
    if (!uploaded) return res.status(400).send({ message: `${field} is required` });
    if (numbers.length === 0)
      return res.status(400).send({ message: "phoneNumbers is required" });

    const job = createJob(field, username, numbers.length);
    res.send({ status: "ok", jobId: job.id });

    const provider = bailey[username];
    const content = buildContent(uploaded, req.body.caption ?? "");
    try {
      for (let i = 0; i < numbers.length; i++) {
        await sendBulkItem(provider, job, numbers[i], content, dbLabel);
        await delayBetween(i, numbers.length);
      }
    } catch (e) {
      console.error(`${field} job error:`, e);
    } finally {
      finishJob(job);
    }
  }) as express.RequestHandler;

app.post(
  "/sendvideo",
  checkusername,
  requireSock,
  bulkMediaRoute(
    "video",
    (f, caption) => ({ video: f.data, caption, gifPlayback: false }),
    "Video"
  )
);
app.post(
  "/sendimage",
  checkusername,
  requireSock,
  bulkMediaRoute("image", (f, caption) => ({ image: f.data, caption }), "Photo")
);
app.post(
  "/sendfile",
  checkusername,
  requireSock,
  bulkMediaRoute(
    "file",
    (f) => ({ document: f.data, mimetype: f.mimetype, fileName: f.name }),
    "File"
  )
);

app.post("/bulk", checkusername, requireSock, async (req, res) => {
  const phoneMessage: string = req.body.message;
  const numbers = parseNumbers(req.body.numbers);
  const username: string = req.body.username;
  if (!phoneMessage)
    return res.status(400).send({ message: "message is required" });
  if (numbers.length === 0)
    return res.status(400).send({ message: "numbers is required" });

  const job = createJob("bulk", username, numbers.length);
  res.send({ status: "ok", jobId: job.id });

  const provider = bailey[username];
  try {
    for (let i = 0; i < numbers.length; i++) {
      await sendBulkItem(
        provider,
        job,
        numbers[i],
        { text: phoneMessage },
        phoneMessage
      );
      await delayBetween(i, numbers.length);
    }
  } catch (e) {
    console.error("bulk job error:", e);
  } finally {
    finishJob(job);
  }
});


/* ── Bulk email (SMTP) ──────────────────────────────────────────────────── */

/** Newline/comma/semicolon/space separated, lower-cased and de-duplicated. */
const parseEmails = (input: unknown): string[] => {
  const list = Array.isArray(input) ? input : String(input ?? "").split(/[\s,;]+/);
  return [
    ...new Set(list.map((e) => String(e).trim().toLowerCase()).filter(Boolean)),
  ];
};

app.get("/api/email/status", (req, res) => {
  res.json({
    configured: isMailConfigured(),
    from: config.smtp.from,
    defaultSender: defaultSender(),
  });
});

/**
 * Email the same subject, body and attachments to every address — one
 * message per recipient, so nobody sees the rest of the list. Email doesn't
 * need a WhatsApp connection, only a valid session name to own the job.
 */
app.post("/api/email/bulk", async (req, res) => {
  const username = req.body?.username;
  if (!isValidUsername(username)) {
    return res.status(400).send({ message: "Invalid or missing username" });
  }
  if (!isMailConfigured()) {
    return res
      .status(503)
      .send({ message: "Email is not configured. Set SMTP_* in .env." });
  }
  const emails = parseEmails(req.body.emails);
  // Any address is accepted as the visible sender; empty means the default.
  const from = String(req.body.from ?? "").trim().toLowerCase() || defaultSender();
  const subject = String(req.body.subject ?? "").trim();
  const message = String(req.body.message ?? "").trim();
  const raw = req.files?.media;
  const uploads: fileUpload.UploadedFile[] = !raw
    ? []
    : Array.isArray(raw)
    ? raw
    : [raw];

  if (emails.length === 0) {
    return res.status(400).send({ message: "emails is required" });
  }
  if (!subject) return res.status(400).send({ message: "subject is required" });
  if (!isValidEmail(from)) {
    return res.status(400).send({ message: "from must be a valid email address" });
  }
  if (!message && uploads.length === 0) {
    return res
      .status(400)
      .send({ message: "a message or at least one attachment is required" });
  }

  // Fail fast on a bad password or unreachable server instead of recording
  // the same error once per recipient.
  try {
    await verifyMail();
  } catch (e) {
    console.error("SMTP verify failed:", e);
    return res
      .status(502)
      .send({ message: "Could not log in to the mail server.", error: String(e) });
  }

  const job = createJob("email", username, emails.length);
  res.send({ status: "ok", jobId: job.id });

  const attachments = uploads.map((f) => ({
    filename: f.name,
    content: f.data,
    contentType: f.mimetype,
  }));
  try {
    for (let i = 0; i < emails.length; i++) {
      const email = emails[i];
      if (!isValidEmail(email)) {
        job.failed++;
        job.errors.push(`invalid email: ${email}`);
        continue;
      }
      try {
        await sendMail(email, subject, message, attachments, from);
        job.sent++;
        await logMessage(username, email, true, subject, "email");
      } catch (e) {
        job.failed++;
        job.errors.push(`${email}: ${String(e)}`);
        console.error(`Email send failed for ${email}:`, e);
      }
      if (i < emails.length - 1) await delay(config.emailDelayMs);
    }
  } catch (e) {
    console.error("email job error:", e);
  } finally {
    finishJob(job);
  }
});

/* ── Campaign: any media, to groups or contacts ─────────────────────────── */

/** Build the Baileys content for an upload, chosen by mime type. */
const contentForUpload = (
  f: fileUpload.UploadedFile,
  caption: string
): { content: AnyMessageContent; label: string } => {
  const mime = (f.mimetype || "").toLowerCase();
  if (mime.startsWith("image/")) {
    return { content: { image: f.data, caption }, label: "Photo" };
  }
  if (mime.startsWith("video/")) {
    return {
      content: { video: f.data, caption, gifPlayback: false },
      label: "Video",
    };
  }
  if (mime.startsWith("audio/")) {
    return {
      content: { audio: f.data, mimetype: f.mimetype, ptt: false },
      label: "Audio",
    };
  }
  return {
    content: { document: f.data, mimetype: f.mimetype, fileName: f.name, caption },
    label: "File",
  };
};

const isGroupJid = (jid: string): boolean => jid.endsWith("@g.us");

/** Accepts a JSON array, a real array, or a newline/comma separated string. */
const parseTargets = (input: unknown): string[] => {
  let list: unknown[];
  if (Array.isArray(input)) {
    list = input;
  } else {
    const raw = String(input ?? "").trim();
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw);
      list = Array.isArray(parsed) ? parsed : [raw];
    } catch {
      list = raw.split(/[\n,;]+/);
    }
  }
  const seen = new Set<string>();
  for (const item of list) {
    const t = String(item ?? "").trim();
    if (!t) continue;

    if (isGroupJid(t)) {
      seen.add(t);
      continue;
    }

    // An existing jid already carries a full international number. Running it
    // through normalizePhoneNumber would prepend the default country code to
    // any foreign number (966... -> 20966...), so only strip it to digits.
    if (t.includes("@")) {
      const digits = t.split("@")[0].split(":")[0].replace(/\D/g, "");
      if (digits) seen.add(toJid(digits));
      continue;
    }

    // A bare number typed by the user: apply the usual local-number rules.
    const normalized = normalizePhoneNumber(t);
    if (normalized) seen.add(toJid(normalized));
  }
  return [...seen];
};

/**
 * Send an optional text plus any number of attachments to any number of
 * targets (group jids and/or user jids). Responds immediately with a job id;
 * progress is polled from /jobs/:id.
 */
app.post("/campaign", checkusername, requireSock, async (req, res) => {
  const username: string = req.body.username;
  const targets = parseTargets(req.body.targets);
  const message = String(req.body.message ?? "").trim();

  const raw = req.files?.media;
  const uploads: fileUpload.UploadedFile[] = !raw
    ? []
    : Array.isArray(raw)
    ? raw
    : [raw];

  if (targets.length === 0) {
    return res.status(400).send({ message: "targets is required" });
  }
  if (uploads.length === 0 && !message) {
    return res
      .status(400)
      .send({ message: "a message or at least one attachment is required" });
  }

  // One message per attachment, plus one for a caption-less text.
  const perTarget = uploads.length > 0 ? uploads.length : 1;
  const job = createJob("campaign", username, targets.length * perTarget);
  res.send({ status: "ok", jobId: job.id });

  const provider = bailey[username];
  // Attachments are built once and reused for every target.
  const parts =
    uploads.length > 0
      ? uploads.map((f) => contentForUpload(f, message))
      : [{ content: { text: message } as AnyMessageContent, label: message }];

  try {
    let index = 0;
    const totalSends = targets.length * parts.length;

    for (const target of targets) {
      const group = isGroupJid(target);
      const kind: MessageKind = group ? "group" : "direct";

      // Groups can't be checked with onWhatsApp; only verify real numbers.
      let reachable = true;
      if (!group) {
        try {
          const on = await provider.mysock?.onWhatsApp(target);
          reachable = !!(on && on.length > 0);
        } catch {
          reachable = false;
        }
      }

      for (const part of parts) {
        if (!reachable) {
          job.notOnWhatsapp++;
          await logMessage(username, target, false, part.label, kind);
          index++;
          continue;
        }
        try {
          await provider.sendMessageWTyping(part.content, target);
          job.sent++;
          await logMessage(username, target, true, part.label, kind);
        } catch (e) {
          job.failed++;
          job.errors.push(`${target}: ${String(e)}`);
          console.error(`campaign send failed for ${target}:`, e);
        }
        await delayBetween(index, totalSends);
        index++;
      }
    }
  } catch (e) {
    console.error("campaign job error:", e);
  } finally {
    finishJob(job);
  }
});

/* ── Channels (WhatsApp newsletters) ────────────────────────────────────── */

const channelLink = (invite: string): string =>
  `https://whatsapp.com/channel/${invite}`;

/** Accepts a full channel link or a bare invite code. */
const parseInviteCode = (input: unknown): string => {
  const raw = String(input ?? "").trim();
  const fromLink = raw.match(/channel\/([A-Za-z0-9]+)/);
  if (fromLink) return fromLink[1];
  return /^[A-Za-z0-9]+$/.test(raw) ? raw : "";
};

const isChannelJid = (jid: unknown): jid is string =>
  typeof jid === "string" && jid.endsWith("@newsletter");

/**
 * newsletterCreate returns a flattened object, while newsletterMetadata returns
 * the raw GraphQL shape ({ thread_metadata: { name: { text } } }). Read both.
 */
const readChannelMeta = (m: any) => {
  const thread = m?.thread_metadata ?? {};
  const text = (v: any): string =>
    typeof v === "string" ? v : String(v?.text ?? "");
  return {
    jid: String(m?.id ?? ""),
    name: text(m?.name ?? thread.name),
    description: text(m?.description ?? thread.description),
    invite: String(m?.invite ?? thread.invite ?? ""),
    subscribers: Number(m?.subscribers ?? thread.subscribers_count) || 0,
    role: String(m?.viewer_metadata?.role ?? ""),
  };
};

/**
 * Create a channel and return WhatsApp's raw response.
 *
 * Baileys' own newsletterCreate (7.0.0-rc.9) creates the channel but then
 * crashes reading `thread.picture.id`, because a brand-new channel has no
 * picture (null). The channel exists at that point, yet its id is lost — so
 * the same mex query is issued here and parsed with readChannelMeta instead.
 */
const createNewsletter = async (
  sock: NonNullable<BaileysProvider["mysock"]>,
  name: string,
  description: string
): Promise<unknown> => {
  const result = await sock.query({
    tag: "iq",
    attrs: {
      id: sock.generateMessageTag(),
      type: "get",
      to: S_WHATSAPP_NET,
      xmlns: "w:mex",
    },
    content: [
      {
        tag: "query",
        attrs: { query_id: QueryIds.CREATE },
        content: Buffer.from(
          JSON.stringify({
            variables: { input: { name, description: description || null } },
          }),
          "utf-8"
        ),
      },
    ],
  });
  const child = getBinaryNodeChild(result, "result");
  const data = child?.content ? JSON.parse(child.content.toString()) : null;
  if (data?.errors?.length) {
    throw new Error(
      data.errors.map((e: any) => e?.message || "Unknown error").join(", ")
    );
  }
  const created = data?.data?.[XWAPaths.xwa2_newsletter_create];
  if (!created) throw new Error("Unexpected response from WhatsApp");
  return created;
};

app.get("/api/channels/:username", async (req, res) => {
  const username = req.params.username;
  if (!isValidUsername(username)) {
    return res.status(400).json({ message: "Invalid username" });
  }
  try {
    const channels = await listChannels(username);
    const sock = bailey[username]?.mysock;
    // Follower counts are live data, so fetch them best-effort; a channel that
    // fails to load still shows up, just without a count.
    const counts = await Promise.all(
      channels.map(async (c) => {
        if (!sock) return null;
        try {
          return readChannelMeta(await sock.newsletterMetadata("jid", c.jid))
            .subscribers;
        } catch {
          return null;
        }
      })
    );
    res.json(
      channels.map((c, i) => ({
        ...c,
        link: c.invite ? channelLink(c.invite) : "",
        subscribers: counts[i],
      }))
    );
  } catch (err) {
    console.error("Error listing channels:", err);
    res.status(500).json({ message: "Internal server error." });
  }
});

app.post("/api/channels/create", checkusername, requireSock, async (req, res) => {
  const username: string = req.body.username;
  const name = String(req.body.name ?? "").trim();
  const description = String(req.body.description ?? "").trim();
  const picture = req.files?.picture as fileUpload.UploadedFile | undefined;
  if (!name) return res.status(400).json({ message: "name is required." });

  const sock = bailey[username].mysock!;
  try {
    const meta = readChannelMeta(await createNewsletter(sock, name, description));
    if (!meta.jid) throw new Error("WhatsApp did not return a channel id");
    if (picture) {
      try {
        await sock.newsletterUpdatePicture(meta.jid, picture.data);
      } catch (e) {
        // The channel exists either way; a failed picture shouldn't hide that.
        console.error("Channel picture upload failed:", e);
      }
    }
    await saveChannel(username, {
      jid: meta.jid,
      name: meta.name || name,
      description: meta.description || description,
      invite: meta.invite,
    });
    res.json({ status: "ok", jid: meta.jid, link: channelLink(meta.invite) });
  } catch (err) {
    console.error("Channel create failed:", err);
    res
      .status(500)
      .json({ message: "Could not create the channel.", error: String(err) });
  }
});

/** Add a channel created elsewhere (e.g. on the phone) by its invite link. */
app.post("/api/channels/import", checkusername, requireSock, async (req, res) => {
  const username: string = req.body.username;
  const code = parseInviteCode(req.body.link);
  if (!code) {
    return res.status(400).json({ message: "A valid channel link is required." });
  }
  try {
    const raw = await bailey[username].mysock!.newsletterMetadata("invite", code);
    if (!raw) return res.status(404).json({ message: "Channel not found." });
    const meta = readChannelMeta(raw);
    // Only owners and admins can post; anything else would fail on every send.
    if (meta.role && meta.role !== "OWNER" && meta.role !== "ADMIN") {
      return res
        .status(403)
        .json({ message: "This account is not an admin of that channel." });
    }
    await saveChannel(username, {
      jid: meta.jid,
      name: meta.name,
      description: meta.description,
      invite: meta.invite || code,
    });
    res.json({ status: "ok", jid: meta.jid });
  } catch (err) {
    console.error("Channel import failed:", err);
    res
      .status(500)
      .json({ message: "Could not load that channel.", error: String(err) });
  }
});

app.post("/api/channels/remove", checkusername, async (req, res) => {
  const username: string = req.body.username;
  if (!isChannelJid(req.body.jid)) {
    return res.status(400).json({ message: "jid is required." });
  }
  try {
    await removeChannel(username, req.body.jid);
    res.json({ status: "ok" });
  } catch (err) {
    console.error("Channel remove failed:", err);
    res.status(500).json({ message: "Internal server error." });
  }
});

/**
 * Post text and/or any number of attachments to one channel. Each attachment
 * is its own post. Channel posts go to followers in one shot, so there is no
 * anti-ban pacing and the request waits for the result.
 */
app.post("/api/channels/post", checkusername, requireSock, async (req, res) => {
  const username: string = req.body.username;
  const jid = req.body.jid;
  const message = String(req.body.message ?? "").trim();
  const raw = req.files?.media;
  const uploads: fileUpload.UploadedFile[] = !raw
    ? []
    : Array.isArray(raw)
    ? raw
    : [raw];

  if (!isChannelJid(jid)) return res.status(400).json({ message: "jid is required." });
  if (uploads.length === 0 && !message) {
    return res
      .status(400)
      .json({ message: "a message or at least one attachment is required" });
  }

  const parts =
    uploads.length > 0
      ? uploads.map((f) => contentForUpload(f, message))
      : [{ content: { text: message } as AnyMessageContent, label: message }];

  let sent = 0;
  const errors: string[] = [];
  for (const part of parts) {
    try {
      await bailey[username].mysock!.sendMessage(jid, part.content);
      sent++;
      await logMessage(username, jid, true, part.label, "channel");
    } catch (e) {
      errors.push(`${part.label}: ${String(e)}`);
      console.error(`channel post failed for ${jid}:`, e);
    }
    // Keep multi-attachment posts in order on the channel.
    if (parts.length > 1) await delay(1500);
  }
  res.status(sent > 0 ? 200 : 500).json({ sent, failed: errors.length, errors });
});

/**
 * WhatsApp has no way to add people to a channel — they must follow it. The
 * closest equivalent is sending each number the channel link, paced like any
 * other bulk send.
 */
app.post("/api/channels/invite", checkusername, requireSock, async (req, res) => {
  const username: string = req.body.username;
  const jid = req.body.jid;
  // Normalise before de-duplicating so "010…" and "2010…" count once.
  const numbers = [
    ...new Set(parseNumbers(req.body.numbers).map((n) => normalizePhoneNumber(n))),
  ].filter(Boolean);
  const note = String(req.body.message ?? "").trim();
  if (!isChannelJid(jid)) return res.status(400).json({ message: "jid is required." });
  if (numbers.length === 0) {
    return res.status(400).json({ message: "numbers is required." });
  }

  const channel = await getChannel(username, jid).catch(() => undefined);
  if (!channel?.invite) {
    return res.status(404).json({ message: "Channel link not found." });
  }
  const text = note
    ? `${note}\n\n${channelLink(channel.invite)}`
    : channelLink(channel.invite);

  const job = createJob("channel-invite", username, numbers.length);
  res.send({ status: "ok", jobId: job.id });

  const provider = bailey[username];
  try {
    for (let i = 0; i < numbers.length; i++) {
      await sendBulkItem(provider, job, numbers[i], { text }, text);
      await delayBetween(i, numbers.length);
    }
  } catch (e) {
    console.error("channel invite job error:", e);
  } finally {
    finishJob(job);
  }
});

/* ── Contacts ───────────────────────────────────────────────────────────── */

// Namespaced under /api so it does not shadow the SPA page route
// of the same path (/contacts/:username).
app.get("/api/contacts/:username", async (req, res) => {
  const username = req.params.username;
  if (!isValidUsername(username)) {
    return res.status(400).json({ message: "Invalid username" });
  }
  try {
    const savedOnly = req.query.saved === "1";
    const [contacts, counts] = await Promise.all([
      listContacts(username, savedOnly),
      countContacts(username),
    ]);
    res.json({ contacts, ...counts });
  } catch (err) {
    console.error("Error listing contacts:", err);
    res.status(500).json({ message: "Internal server error." });
  }
});

/** Ask WhatsApp to re-push the address book for an already-paired session. */
app.post("/api/contacts/sync", checkusername, requireSock, async (req, res) => {
  const username: string = req.body.username;
  try {
    await bailey[username].resyncContacts();
    // The resync resolves before the contacts.upsert events are all handled,
    // so give them a moment to land before reporting the new count.
    await delay(6000);
    const counts = await countContacts(username);
    res.json({ status: "ok", ...counts });
  } catch (err) {
    console.error("Contact resync failed:", err);
    res
      .status(500)
      .json({ message: "Contact sync failed.", error: String(err) });
  }
});

/* ── Job status ─────────────────────────────────────────────────────────── */

app.get("/jobs/:id", (req, res) => {
  const job = getJob(req.params.id);
  if (!job) return res.status(404).json({ message: "Job not found" });
  res.json(job);
});

app.get("/jobs", (req, res) => {
  const username = req.query.username as string | undefined;
  res.json(getJobs(username));
});

/* ── Single message routes ──────────────────────────────────────────────── */

app.post("/", checkusername, requireSock, async (req, res) => {
  const username: string = req.body.username;
  const { phoneNumber, message } = req.body;
  if (!phoneNumber || !message) {
    return res
      .status(400)
      .json({ message: "phoneNumber and message are required" });
  }
  try {
    const number = normalizePhoneNumber(phoneNumber, false);
    const on = await bailey[username].mysock!.onWhatsApp(toJid(number));
    if (on && on.length > 0) {
      console.log("Sending message to:", number);
      await bailey[username].sendMessageWTyping({ text: message }, toJid(number));
      await logMessage(username, toJid(number), true, message);
      res.status(200).json({ message: "Message sent." });
    } else {
      res.status(404).json({ message: "User not found." });
    }
  } catch (err) {
    console.error("Error:", err);
    res
      .status(500)
      .json({ message: "Internal server error.", error: String(err) });
  }
});

app.post("/id", checkusername, requireSock, async (req, res) => {
  const username: string = req.body.username;
  const ID = req.body.id;
  const message = req.body.message;
  if (!ID) return res.status(400).json({ message: "id is required." });
  if (!message) return res.status(400).json({ message: "message is required." });
  try {
    await bailey[username].mysock!.sendMessage(ID, { text: message });
    res.status(200).json({ message: "Message sent." });
  } catch (err) {
    console.error("Error:", err);
    res
      .status(500)
      .json({ message: "Internal server error.", error: String(err) });
  }
});

/* ── Stats & sessions ───────────────────────────────────────────────────── */

app.post("/summery", async (req, res) => {
  const username = req.body?.username;
  if (!isValidUsername(username)) {
    return res.status(400).json({ message: "Invalid or missing username" });
  }
  try {
    res.send(await getSummary(username));
  } catch (err) {
    console.error("summery error:", err);
    res.status(500).json({ message: "Internal server error." });
  }
});

app.get("/usernames", async (req, res) => {
  try {
    res.send(await getUsernames());
  } catch (e) {
    console.error("usernames error:", e);
    res.status(500).json({ message: "Internal server error." });
  }
});

/* ── Groups ─────────────────────────────────────────────────────────────── */

app.get("/allgroups", checkusername, requireSock, async (req, res) => {
  const username = (req.query.username ?? req.body?.username) as string;
  try {
    const data = await bailey[username].mysock!.groupFetchAllParticipating();
    res.send({ data });
  } catch (err) {
    console.error("Error:", err);
    res
      .status(500)
      .json({ message: "Internal server error.", error: String(err) });
  }
});

app.post("/getgroupid/:name", checkusername, requireSock, async (req, res) => {
  const username: string = req.body.username;
  try {
    const data = await bailey[username].mysock!.groupFetchAllParticipating();
    let id = "";
    for (const [key, value] of Object.entries(data)) {
      if (
        value.subject.trim().toLowerCase() ===
        req.params.name.trim().toLowerCase()
      ) {
        id = key;
      }
    }
    res.send({ id });
  } catch (err) {
    console.error("Error:", err);
    res
      .status(500)
      .json({ message: "Internal server error.", error: String(err) });
  }
});

app.get("/getgroups/:username", async (req, res) => {
  const username = req.params.username;
  if (!bailey[username]) {
    return res.status(404).json({ message: "User not found." });
  }
  if (!bailey[username].mysock) {
    return res
      .status(310)
      .json({ message: "WhatsApp connection not established." });
  }
  try {
    const data = await bailey[username].mysock!.groupFetchAllParticipating();
    const groups: IGroup[] = [];
    for (const [key, value] of Object.entries(data)) {
      groups.push({ name: value.subject, id: key });
    }
    res.send(groups);
  } catch (err) {
    console.error("Error:", err);
    res
      .status(500)
      .json({ message: "Internal server error.", error: String(err) });
  }
});

app.post("/newgroup", checkusername, requireSock, async (req, res) => {
  const username: string = req.body.username;
  const groupName: string = req.body.name;
  const phoneNumbers: string[] = req.body.phoneNumbers;
  if (!groupName) return res.status(400).json({ message: "name is required." });
  if (!Array.isArray(phoneNumbers) || phoneNumbers.length === 0) {
    return res.status(400).json({ message: "phoneNumbers is required." });
  }
  try {
    let isValid = true;
    const parsed = await Promise.all(
      phoneNumbers.map(async (phoneNumber) => {
        const jid = toJid(normalizePhoneNumber(phoneNumber, false));
        const on = await bailey[username].mysock!.onWhatsApp(jid);
        if (!(on && on.length > 0)) isValid = false;
        return jid;
      })
    );
    if (!isValid) {
      return res.status(404).json({ message: "One of Users not found." });
    }
    const group = await bailey[username].mysock!.groupCreate(groupName, parsed);
    res.status(200).json({ group });
  } catch (err) {
    console.error("Error:", err);
    res
      .status(500)
      .json({ message: "Internal server error.", error: String(err) });
  }
});

app.post("/addgroupmembers", checkusername, requireSock, async (req, res) => {
  const username: string = req.body.username;
  const groupId: string = req.body.groupId;
  const phoneNumbers: string[] = req.body.phoneNumbers;
  if (!groupId) return res.status(400).json({ message: "groupId is required." });
  if (!Array.isArray(phoneNumbers) || phoneNumbers.length === 0) {
    return res.status(400).json({ message: "phoneNumbers is required." });
  }
  try {
    const participants = phoneNumbers.map((num) =>
      toJid(normalizePhoneNumber(num, false))
    );
    await bailey[username].mysock!.groupParticipantsUpdate(
      groupId,
      participants,
      "add"
    );
    res.status(200).json({
      message: "Members added successfully",
      groupId,
      participants,
    });
  } catch (err) {
    console.error("Add group error:", err);
    res.status(500).json({ message: "Failed to add members", error: String(err) });
  }
});

app.post("/pfp", checkusername, requireSock, async (req, res) => {
  const username: string = req.body.username;
  const phoneNumber = req.body.phoneNumber;
  if (!phoneNumber) {
    return res.status(400).json({ message: "phoneNumber is required." });
  }
  try {
    const jid = toJid(normalizePhoneNumber(phoneNumber, false));
    const on = await bailey[username].mysock!.onWhatsApp(jid);
    if (!(on && on.length > 0)) {
      return res.status(404).json({ message: "User not found." });
    }
    let profilePictureUrl = "";
    try {
      profilePictureUrl =
        (await bailey[username].mysock!.profilePictureUrl(jid, "image")) ?? "";
    } catch (e) {
      profilePictureUrl = "";
    }
    res.status(200).json({ message: profilePictureUrl, on });
  } catch (err) {
    console.error("Error:", err);
    res
      .status(500)
      .json({ message: "Internal server error.", error: String(err) });
  }
});

/* ── Static frontend ────────────────────────────────────────────────────── */

const dirname = path.resolve();
app.use(express.static(path.join(dirname, "frontend/dist")));
app.get("*", (req, res) =>
  res.sendFile(path.join(dirname, "frontend/dist/index.html"))
);

server.listen(config.port, () => {
  console.log("Server is running on port " + config.port);
});
