/**
 * In-process fixture lifecycle: spawn the bundled chat server on demand, reuse
 * it for every demo-mode op in this process, close it on process exit.
 */
import { createChatServer, type ChatServerHandle } from "../../fixtures/chat-server/server";

let handle: ChatServerHandle | null = null;
let starting: Promise<ChatServerHandle> | null = null;

export async function ensureFixture(): Promise<ChatServerHandle> {
  if (handle) return handle;
  if (!starting) {
    starting = createChatServer(0).then((h) => {
      handle = h;
      return h;
    });
  }
  return starting;
}

export async function closeFixture(): Promise<void> {
  starting = null;
  const h = handle;
  handle = null;
  if (h) await h.close();
}

// Best-effort cleanup on process exit (sync — close() is fire-and-forget here).
process.on("exit", () => {
  if (handle) {
    try {
      void handle.close();
    } catch {
      /* exiting anyway */
    }
  }
});
