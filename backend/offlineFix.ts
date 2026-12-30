import type { BinaryNode, WASocket } from "baileys";

/**
 * Workaround for a bug in Baileys before 7.2.0.
 *
 * On connect, WhatsApp announces what piled up while the session was offline
 * and hands it over in batches, one per request. Baileys asks for a single
 * batch of 100. With more than that waiting, WhatsApp holds back the rest and
 * every new message behind it, so the session can still send but silently
 * stops receiving.
 *
 * This keeps asking until WhatsApp says the catch-up is over, the same way
 * Baileys 7.2.0 does. Remove it when upgrading to that version or later.
 * Upstream: https://github.com/WhiskeySockets/Baileys/pull/3014
 */

/** Quiet time that marks the end of a batch. Same value as WhatsApp Web. */
const BATCH_QUIET_MS = 100;

/** Call once for every new socket, before it connects. */
export function requestAllOfflineBatches(sock: WASocket, session: string): void {
  let catchingUp = false;
  let timer: NodeJS.Timeout | undefined;

  const requestWhenQuiet = (): void => {
    clearTimeout(timer);
    timer = setTimeout(requestBatch, BATCH_QUIET_MS);
  };

  const requestBatch = async (): Promise<void> => {
    if (!catchingUp || !sock.ws.isOpen) return;
    try {
      await sock.sendNode({
        tag: "ib",
        attrs: {},
        content: [{ tag: "offline_batch", attrs: { count: "100" } }],
      });
    } catch (e) {
      console.error(`${session}: offline batch request failed:`, e);
      requestWhenQuiet();
    }
  };

  // Baileys itself requests the first batch here.
  sock.ws.on("CB:ib,,offline_preview", () => {
    catchingUp = true;
  });

  sock.ws.on("frame", (frame: BinaryNode) => {
    if (catchingUp && frame.attrs?.offline !== undefined) requestWhenQuiet();
  });

  sock.ws.on("CB:ib,,offline", (node: BinaryNode) => {
    catchingUp = false;
    clearTimeout(timer);
    const [end] = Array.isArray(node.content) ? node.content : [];
    console.log(`${session}: caught up, ${end?.attrs.count ?? 0} item(s) were waiting`);
  });
}
