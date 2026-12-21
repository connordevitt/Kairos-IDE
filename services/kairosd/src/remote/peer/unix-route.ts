// KAI-191 (M21 section 6.2): a peer link over a Unix socket that SSH carries. Node's fetch and
// WebSocket cannot dial a socket path without a dependency, so this is the little of both that a
// peer link uses: one JSON request, and a binary WebSocket client on websocket.ts's framing.
import { randomBytes } from "node:crypto";
import { request, type IncomingMessage } from "node:http";
import type { Socket } from "node:net";
import { FRAME_HEADER, SENT_LIMITS } from "@kairos/ksp/ksp";
import { CLOSE, WebSocketConnection, acceptKey } from "../websocket.js";

const MAX_MESSAGE = FRAME_HEADER + Math.max(SENT_LIMITS.max_binary_body, SENT_LIMITS.max_control_body);
const MAX_ANSWER = 1024 * 1024;
const PING_MS = 30_000;

/** `fetch` for one socket path: http:// URLs only, a string body, no redirects. */
export function unixFetch(socketPath: string): typeof fetch {
  return (input, init = {}) => {
    const url = new URL(String(input));
    return new Promise<Response>((resolve, reject) => {
      const headers = Object.fromEntries(new Headers(init.headers).entries());
      const req = request({
        socketPath, method: init.method ?? "GET", path: `${url.pathname}${url.search}`, headers: { host: url.host, ...headers },
        ...(init.signal == null ? {} : { signal: init.signal }),
      }, (res: IncomingMessage) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_ANSWER) res.destroy(new Error("the answer is too large"));
          else chunks.push(chunk);
        });
        res.on("error", reject);
        res.on("end", () => {
          const status = res.statusCode ?? 502;
          if (status < 200 || (status >= 300 && status < 400)) return reject(new Error(`unexpected HTTP ${status}`));
          resolve(new Response(status === 204 || status === 304 ? null : Buffer.concat(chunks), { status, headers: { "Content-Type": res.headers["content-type"] ?? "application/octet-stream" } }));
        });
      });
      req.on("error", reject);
      req.end(typeof init.body === "string" ? init.body : undefined);
    });
  };
}

/** The part of the browser's WebSocket that WebSocketTransport uses, dialed over one socket path. */
export function unixWebSocket(socketPath: string): typeof WebSocket {
  class UnixWebSocket extends EventTarget {
    binaryType = "arraybuffer";
    readyState = 0;
    #ws: WebSocketConnection | null = null;

    constructor(target: string, init: { protocols?: string[]; headers?: Record<string, string> } = {}) {
      super();
      const url = new URL(target);
      const key = randomBytes(16).toString("base64");
      const req = request({
        socketPath, method: "GET", path: url.pathname,
        headers: {
          host: url.host, ...init.headers, Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": key,
          ...(init.protocols === undefined ? {} : { "Sec-WebSocket-Protocol": init.protocols.join(", ") }),
        },
      });
      req.on("upgrade", (res: IncomingMessage, socket: Socket, head: Buffer) => {
        if (this.readyState !== 0 || res.headers["sec-websocket-accept"] !== acceptKey(key)) {
          socket.destroy();
          this.#fail();
          return;
        }
        this.#ws = new WebSocketConnection(socket, {
          client: true, maxMessage: MAX_MESSAGE, pingMs: PING_MS,
          onMessage: (payload) => this.dispatchEvent(new MessageEvent("message", { data: payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.byteLength) })),
          onClose: (code, reason) => this.#closed(code, reason),
        });
        this.readyState = 1;
        this.dispatchEvent(new Event("open"));
        // The first frame can arrive in the same packet as the handshake's answer.
        if (head.length > 0) socket.unshift(head);
      });
      req.on("response", (res: IncomingMessage) => {
        res.resume();
        this.#fail();
      });
      req.on("error", () => this.#fail());
      req.end();
    }

    #fail(): void {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.dispatchEvent(new Event("error"));
    }

    #closed(code: number, reason: string): void {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.dispatchEvent(Object.assign(new Event("close"), { code, reason }));
    }

    send(data: Uint8Array): void {
      this.#ws?.send(Buffer.from(data.buffer, data.byteOffset, data.byteLength));
    }

    close(code: number = CLOSE.normal): void {
      if (this.#ws !== null) this.#ws.close(code);
      else this.readyState = 3;
    }
  }
  return UnixWebSocket as unknown as typeof WebSocket;
}
