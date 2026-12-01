/**
 * SocketProof bundled fixture — a tiny `ws` chat server with PLANTED BUGS.
 *
 * Standalone:   tsx fixtures/chat-server/server.ts        (CHAT_PORT env or 3221)
 * Importable:   createChatServer(port = 0) → { port, url, close() }
 *
 * Wire protocol (text frames, JSON envelope {event, data, ackId?}):
 *   join    {room, user, since?}   → __ack?, joined {room, user}
 *                                  + backlog {room, messages:[{seq,user,text}]} when `since` present
 *   message {room, user, text}     → __ack? + broadcast message {room, user, text, seq}
 *   any frame with ackId            → __ack {ackId, ok}   (ok:false for rejected/unknown frames)
 *   unknown event                   → __ack ok:false + __error {error, forEvent}
 *
 * Per-room message history with a monotonically increasing seq starting at 1.
 *
 * PLANTED BUG #1 — backlog off-by-one (deterministic, see sendBacklog):
 *   the backlog path filters messages to those with seq > since and then
 *   applies `.slice(1)` "to skip the join frame" — but join frames are never
 *   stored in history, so the FIRST unseen message is silently dropped.
 *   A reconnecting client that requests backlog since 0 always receives the
 *   history minus exactly one message (the first).
 *
 * PLANTED BUG #2 — duplicate join re-sends backlog (deterministic):
 *   a duplicate `join` of the same room within 1s on the same socket sends the
 *   backlog AGAIN. Combined with the chaos "dupes" profile this floods the
 *   client with repeated backlog frames (and, because message sends are NOT
 *   deduplicated, duplicated message frames are applied twice with two distinct
 *   seq echoes — the SC004 double-apply detector's evidence).
 *
 * Full table in fixtures/chat-server/README.md.
 */
import { createServer, type Server } from "node:http";
import { WebSocketServer, type WebSocket } from "ws";

interface BacklogMessage {
  seq: number;
  user: string;
  text: string;
}

interface Room {
  nextSeq: number;
  messages: BacklogMessage[];
}

export interface ChatServerHandle {
  port: number;
  url: string;
  close(): Promise<void>;
}

function safeSend(ws: WebSocket, frame: Record<string, unknown>): void {
  if (ws.readyState === ws.OPEN) {
    try {
      ws.send(JSON.stringify(frame));
    } catch {
      /* client vanished mid-send — ignore */
    }
  }
}

export async function createChatServer(port = 0): Promise<ChatServerHandle> {
  const httpServer: Server = createServer((_req, res) => {
    res.writeHead(426, { "Content-Type": "text/plain" });
    res.end("websocket upgrade required");
  });
  const wss = new WebSocketServer({ server: httpServer });

  const rooms = new Map<string, Room>();
  const conns = new Set<WebSocket>();

  const roomOf = (name: string): Room => {
    let r = rooms.get(name);
    if (!r) {
      r = { nextSeq: 0, messages: [] };
      rooms.set(name, r);
    }
    return r;
  };

  /**
   * PLANTED BUG #1 lives here: `unseen.slice(1)` drops the first unseen
   * message ("to skip the join frame" — a comment that lies, since join
   * frames are never stored in history).
   */
  const sendBacklog = (ws: WebSocket, room: string, since: number): void => {
    const r = rooms.get(room);
    const history = r ? r.messages : [];
    const unseen = history.filter((m) => m.seq > since);
    const start = unseen.length > 0 ? 1 : 0; // ← off-by-one: skips the first unseen message
    const visible = unseen.slice(start);
    safeSend(ws, { event: "backlog", data: { room, messages: visible } });
  };

  wss.on("connection", (ws: WebSocket) => {
    conns.add(ws);
    const joinTimes = new Map<string, number>(); // room → last join t (per-socket dedup window)

    ws.on("message", (raw: WebSocket.RawData) => {
      let frame: unknown;
      try {
        const text = Array.isArray(raw)
          ? Buffer.concat(raw).toString("utf8")
          : raw instanceof ArrayBuffer
            ? Buffer.from(raw).toString("utf8")
            : (raw as Buffer).toString("utf8");
        frame = JSON.parse(text);
      } catch {
        return; // non-JSON frame — ignore (the recorder buckets it as raw)
      }
      if (frame === null || typeof frame !== "object" || Array.isArray(frame)) return;
      const { event, data, ackId } = frame as { event?: unknown; data?: unknown; ackId?: unknown };
      if (typeof event !== "string") return;
      const d = (data ?? {}) as Record<string, unknown>;
      const ack = (ok: boolean): void => {
        if (typeof ackId === "string") safeSend(ws, { event: "__ack", data: { ackId, ok } });
      };
      const room = typeof d.room === "string" ? d.room : "";
      const user = typeof d.user === "string" ? d.user : "";

      switch (event) {
        case "join": {
          if (!room || !user) {
            ack(false);
            safeSend(ws, { event: "__error", data: { error: "join requires string room and user", forEvent: event } });
            return;
          }
          const now = Date.now();
          const last = joinTimes.get(room);
          const duplicateWithinWindow = last !== undefined && now - last < 1000;
          joinTimes.set(room, now);
          ack(true);
          safeSend(ws, { event: "joined", data: { room, user } });
          if (d.since !== undefined) {
            const since = typeof d.since === "number" ? d.since : 0;
            sendBacklog(ws, room, since);
            if (duplicateWithinWindow) sendBacklog(ws, room, since); // PLANTED BUG #2
          }
          return;
        }
        case "message": {
          const text = typeof d.text === "string" ? d.text : "";
          if (!room || !user || !text) {
            ack(false);
            safeSend(ws, { event: "__error", data: { error: "message requires string room, user and text", forEvent: event } });
            return;
          }
          const r = roomOf(room);
          r.nextSeq += 1;
          const seq = r.nextSeq;
          r.messages.push({ seq, user, text });
          ack(true);
          const payload = { event: "message", data: { room, user, text, seq } };
          for (const c of conns) safeSend(c, payload); // broadcast incl. sender echo
          return;
        }
        default: {
          ack(false);
          safeSend(ws, { event: "__error", data: { error: `unknown event "${event}"`, forEvent: event } });
        }
      }
    });

    ws.on("close", () => conns.delete(ws));
    ws.on("error", () => {
      /* keep the fixture alive */
    });
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(port, "127.0.0.1", () => resolve());
  });

  const address = httpServer.address();
  const bound = typeof address === "object" && address !== null ? address.port : port;

  return {
    port: bound,
    url: `ws://127.0.0.1:${bound}`,
    async close(): Promise<void> {
      for (const c of conns) {
        try {
          c.terminate();
        } catch {
          /* ignore */
        }
      }
      conns.clear();
      wss.close();
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => resolve(), 1000);
        httpServer.close(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    },
  };
}

// Standalone entry: `bunx tsx fixtures/chat-server/server.ts` (or CHAT_PORT=…)
const invoked = process.argv[1]
  ? (() => {
      try {
        return new URL(`file://${process.argv[1]}`).href;
      } catch {
        return "";
      }
    })()
  : "";
if (invoked && import.meta.url === invoked) {
  createChatServer(Number(process.env.CHAT_PORT) || 3221).then((h) => {
    console.log(`[chat-server] fixture listening on ${h.url} (planted bugs armed — see fixtures/chat-server/README.md)`);
  });
}
