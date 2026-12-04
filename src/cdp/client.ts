import type { CdpClient } from "../daemon/types.js";

export interface CdpEventPacket {
  method: string;
  params?: Record<string, unknown>;
  sessionId?: string;
}

interface CdpResponsePacket {
  id?: number;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
  method?: string;
  params?: Record<string, unknown>;
  sessionId?: string;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  method: string;
}

export type CdpEventListener = (params: Record<string, unknown>, sessionId?: string) => void;

export interface WebSocketCdpClientOptions {
  /** Default CDP command timeout in milliseconds (default: 15000). */
  requestTimeoutMs?: number;
}

/**
 * Standard CDP over WebSocket client supporting flattened `sessionId` multiplexing
 * so one persistent browser WebSocket drives all isolated contexts and pages.
 */
export class WebSocketCdpClient implements CdpClient {
  private readonly url: string;
  private readonly requestTimeoutMs: number;
  private ws: WebSocket | undefined;
  private nextId = 0;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly listeners = new Map<string, Set<CdpEventListener>>();
  private connectPromise: Promise<void> | undefined;
  private closed = false;

  constructor(url: string, options: WebSocketCdpClientOptions = {}) {
    this.url = url;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 15_000;
  }

  get isConnected(): boolean {
    return this.ws !== undefined && this.ws.readyState === WebSocket.OPEN;
  }

  async connect(): Promise<void> {
    if (this.isConnected) {
      return;
    }
    if (this.connectPromise) {
      return this.connectPromise;
    }

    this.closed = false;
    this.connectPromise = new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(this.url);
      let settled = false;

      ws.addEventListener("open", () => {
        this.ws = ws;
        settled = true;
        this.connectPromise = undefined;
        resolve();
      });

      ws.addEventListener("message", (event) => {
        void this.handleMessage(event.data);
      });

      ws.addEventListener("error", () => {
        const err = new Error(`CDP WebSocket error on ${this.url}`);
        if (!settled) {
          settled = true;
          this.connectPromise = undefined;
          reject(err);
        }
      });

      ws.addEventListener("close", () => {
        this.ws = undefined;
        this.connectPromise = undefined;
        const closeErr = new Error("CDP WebSocket connection closed");
        for (const [id, req] of this.pending) {
          clearTimeout(req.timer);
          req.reject(closeErr);
          this.pending.delete(id);
        }
        if (!settled) {
          settled = true;
          reject(closeErr);
        }
      });
    });

    return this.connectPromise;
  }

  async send<TResult = unknown>(
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string
  ): Promise<TResult> {
    if (this.closed) {
      throw new Error(`CDP client is closed (cannot send ${method})`);
    }
    if (!this.isConnected) {
      await this.connect();
    }
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      throw new Error(`CDP WebSocket is not open (cannot send ${method})`);
    }

    const id = ++this.nextId;
    const payload: Record<string, unknown> = { id, method };
    if (params !== undefined) {
      payload.params = params;
    }
    if (sessionId !== undefined) {
      payload.sessionId = sessionId;
    }

    return new Promise<TResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout (${this.requestTimeoutMs}ms) calling ${method}`));
      }, this.requestTimeoutMs);

      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
        method
      });

      ws.send(JSON.stringify(payload));
    });
  }

  on(method: string, listener: CdpEventListener): void {
    let set = this.listeners.get(method);
    if (!set) {
      set = new Set();
      this.listeners.set(method, set);
    }
    set.add(listener);
  }

  off(method: string, listener: CdpEventListener): void {
    this.listeners.get(method)?.delete(listener);
  }

  waitForEvent<TParams extends Record<string, unknown> = Record<string, unknown>>(
    method: string,
    predicate?: (params: TParams, sessionId?: string) => boolean,
    timeoutMs = 15_000
  ): Promise<{ params: TParams; sessionId?: string }> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.off(method, handler);
        reject(new Error(`Timed out waiting for CDP event ${method} after ${timeoutMs}ms`));
      }, timeoutMs);

      const handler: CdpEventListener = (params, sessionId) => {
        const typed = params as TParams;
        if (predicate && !predicate(typed, sessionId)) {
          return;
        }
        clearTimeout(timer);
        this.off(method, handler);
        const result: { params: TParams; sessionId?: string } = { params: typed };
        if (sessionId !== undefined) {
          result.sessionId = sessionId;
        }
        resolve(result);
      };

      this.on(method, handler);
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const [id, req] of this.pending) {
      clearTimeout(req.timer);
      req.reject(new Error(`CDP client closed while awaiting ${req.method}`));
      this.pending.delete(id);
    }
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      const ws = this.ws;
      await new Promise<void>((resolve) => {
        ws.addEventListener("close", () => resolve(), { once: true });
        ws.close();
      });
    }
    this.ws = undefined;
  }

  private async handleMessage(raw: unknown): Promise<void> {
    let text: string;
    if (typeof raw === "string") {
      text = raw;
    } else if (raw instanceof ArrayBuffer) {
      text = Buffer.from(raw).toString("utf8");
    } else if (typeof Blob !== "undefined" && raw instanceof Blob) {
      text = await raw.text();
    } else {
      text = String(raw);
    }

    const packet = JSON.parse(text) as CdpResponsePacket;

    if (packet.id !== undefined) {
      const req = this.pending.get(packet.id);
      if (!req) {
        return;
      }
      this.pending.delete(packet.id);
      clearTimeout(req.timer);

      if (packet.error) {
        const msg = packet.error.message ?? "Unknown CDP error";
        req.reject(new Error(`CDP error (${req.method}): ${msg}`));
      } else {
        req.resolve(packet.result ?? {});
      }
      return;
    }

    if (packet.method) {
      const set = this.listeners.get(packet.method);
      if (set) {
        const params = packet.params ?? {};
        for (const listener of [...set]) {
          listener(params, packet.sessionId);
        }
      }
    }
  }
}
