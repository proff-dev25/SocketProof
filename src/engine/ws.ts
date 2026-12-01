/**
 * Promise-based WebSocket session with HARD timeouts on every wait — nothing
 * in SocketProof may hang. Frames are parsed into the documented envelope:
 *   { "event": string, "data": any, "ackId"?: string }  → event mode
 *   anything else (non-JSON, arrays, no string `event`) → raw (envelope: null)
 */
import WebSocket from "ws";

export interface Envelope {
  event?: string;
  data?: unknown;
  ackId?: string;
}

export interface WsFrame {
  /** ms since session open */
  tMs: number;
  envelope: Envelope | null;
  raw: string;
}

function rawDataToString(data: WebSocket.RawData): string {
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  return (data as Buffer).toString("utf8");
}

export function parseEnvelope(raw: string): Envelope | null {
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return null;
  }
  if (v !== null && typeof v === "object" && !Array.isArray(v)) {
    const o = v as Record<string, unknown>;
    if (typeof o.event === "string") {
      return {
        event: o.event,
        data: "data" in o ? o.data : undefined,
        ackId: typeof o.ackId === "string" ? o.ackId : undefined,
      };
    }
  }
  return null;
}

interface Waiter {
  pred: (f: WsFrame) => boolean;
  resolve: (f: WsFrame) => void;
}

export class WsSession {
  readonly frames: WsFrame[] = [];
  onFrame: ((f: WsFrame) => void) | null = null;
  closeCode: number | null = null;
  closed = false;

  private readonly ws: WebSocket;
  private readonly t0: number;
  private waiters: Waiter[] = [];

  private constructor(ws: WebSocket) {
    this.ws = ws;
    this.t0 = Date.now();
    ws.on("message", (data: WebSocket.RawData) => {
      const raw = rawDataToString(data);
      const frame: WsFrame = { tMs: Date.now() - this.t0, envelope: parseEnvelope(raw), raw };
      this.frames.push(frame);
      const matched = this.waiters.filter((w) => w.pred(frame));
      this.waiters = this.waiters.filter((w) => !w.pred(frame));
      for (const w of matched) w.resolve(frame);
      if (this.onFrame) this.onFrame(frame);
    });
    ws.on("close", (code: number) => {
      this.closed = true;
      this.closeCode = code;
    });
    ws.on("error", () => {
      /* surfaced via close()/connect() paths; never crash the tool here */
    });
  }

  static connect(url: string, timeoutMs = 5000): Promise<WsSession> {
    return new Promise((resolve, reject) => {
      let settled = false;
      let ws: WebSocket;
      try {
        ws = new WebSocket(url, { handshakeTimeout: timeoutMs });
      } catch (err) {
        reject(new Error(`connect failed: ${err instanceof Error ? err.message : String(err)}`));
        return;
      }
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        ws.terminate();
        reject(new Error(`connect timed out after ${timeoutMs}ms: ${url}`));
      }, timeoutMs);
      ws.once("open", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(new WsSession(ws));
      });
      ws.once("error", (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new Error(`connect failed: ${err.message}`));
      });
    });
  }

  get isOpen(): boolean {
    return this.ws.readyState === WebSocket.OPEN;
  }

  /** ms since the session opened — the trace clock. */
  elapsedMs(): number {
    return Date.now() - this.t0;
  }

  get bufferedAmount(): number {
    return this.ws.bufferedAmount;
  }

  sendEnvelope(event: string, data: unknown, ackId?: string): void {
    const body: Record<string, unknown> = { event, data };
    if (ackId !== undefined) body.ackId = ackId;
    this.sendRaw(JSON.stringify(body));
  }

  sendRaw(text: string): void {
    if (!this.isOpen) throw new Error("socket not open");
    this.ws.send(text);
  }

  /** Resolves the first matching frame (buffered or future) or null on timeout. Never rejects. */
  waitFor(pred: (f: WsFrame) => boolean, timeoutMs: number): Promise<WsFrame | null> {
    const existing = this.frames.find(pred);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve) => {
      const waiter: Waiter = { pred, resolve: (f) => resolve(f) };
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w !== waiter);
        resolve(null);
      }, timeoutMs);
      waiter.resolve = (f: WsFrame) => {
        clearTimeout(timer);
        resolve(f);
      };
      this.waiters.push(waiter);
    });
  }

  waitForEvent(event: string, timeoutMs: number): Promise<WsFrame | null> {
    return this.waitFor((f) => f.envelope?.event === event, timeoutMs);
  }

  waitForAck(ackId: string, timeoutMs: number): Promise<WsFrame | null> {
    return this.waitFor(
      (f) => f.envelope?.event === "__ack" && (f.envelope.data as { ackId?: string } | undefined)?.ackId === ackId,
      timeoutMs,
    );
  }

  /** Graceful close with a 1s force-terminate fallback. Always terminates. */
  async close(): Promise<void> {
    if (this.closed || this.ws.readyState === WebSocket.CLOSED) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        try {
          this.ws.terminate();
        } catch {
          /* already gone */
        }
        resolve();
      }, 1000);
      this.ws.once("close", () => {
        clearTimeout(timer);
        resolve();
      });
      try {
        this.ws.close();
      } catch {
        try {
          this.ws.terminate();
        } catch {
          /* ignore */
        }
      }
    });
  }

  terminate(): void {
    try {
      this.ws.terminate();
    } catch {
      /* ignore */
    }
  }
}
