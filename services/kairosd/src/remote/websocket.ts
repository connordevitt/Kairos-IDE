// A minimal RFC 6455 server for the M12 gateway (KAI-094 strategy section 6.4): binary, close,
// and ping/pong only; no extensions, no text. Each binary message carries whole KSP frames,
// byte-identical to the local socket stream, so the KSP server sees exactly what ksp.sock gives
// it. Node built-ins only: a WebSocket dependency would need the maintainer's approval.
import { createHash, randomBytes } from "node:crypto";
import type { Duplex } from "node:stream";
import { FRAME_HEADER } from "@kairos/ksp/ksp";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

export const CLOSE = Object.freeze({
  normal: 1000,
  goingAway: 1001,
  protocolError: 1002,
  unsupportedData: 1003,
  invalidPayload: 1007,
  tooBig: 1009,
  internal: 1011,
  /** Kairos: the device was revoked (strategy section 6.3). */
  revoked: 4401,
  /**
   * Kairos: the device's access or project scope changed on the Mac (KAI-094 lane D round 3).
   * The phone reconnects at once, reads its new grant from remote.whoami, and reloads.
   */
  grantChanged: 4409,
});

export function acceptKey(key: string): string {
  return createHash("sha1").update(key + GUID).digest("base64");
}

/** Whether a Sec-WebSocket-Key is 16 bytes of base64 (RFC 6455 section 4.1). */
export function validKey(key: string | undefined): key is string {
  return typeof key === "string" && /^[A-Za-z0-9+/]{22}==$/.test(key) && Buffer.from(key, "base64").length === 16;
}

/** One server frame (unmasked, FIN set). */
export function encodeFrame(opcode: number, payload: Buffer): Buffer {
  const length = payload.length;
  const head = length < 126 ? Buffer.alloc(2) : length < 65_536 ? Buffer.alloc(4) : Buffer.alloc(10);
  head[0] = 0x80 | opcode;
  if (length < 126) head[1] = length;
  else if (length < 65_536) {
    head[1] = 126;
    head.writeUInt16BE(length, 2);
  } else {
    head[1] = 127;
    head.writeBigUInt64BE(BigInt(length), 2);
  }
  return Buffer.concat([head, payload]);
}

/** Splits a byte stream into whole KSP frames; `leftover` is a partial frame still arriving. */
export class KspFrameSplitter {
  #pending: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): Buffer[] {
    this.#pending = this.#pending.length === 0 ? chunk : Buffer.concat([this.#pending, chunk]);
    const frames: Buffer[] = [];
    let offset = 0;
    while (this.#pending.length - offset >= FRAME_HEADER) {
      const total = FRAME_HEADER + this.#pending.readUInt32BE(offset);
      if (this.#pending.length - offset < total) break;
      frames.push(this.#pending.subarray(offset, offset + total));
      offset += total;
    }
    this.#pending = this.#pending.subarray(offset);
    return frames;
  }

  get leftover(): number {
    return this.#pending.length;
  }
}

/** One client frame: the same frame with a random mask (RFC 6455 section 5.3). */
export function encodeMaskedFrame(opcode: number, payload: Buffer): Buffer {
  const plain = encodeFrame(opcode, payload);
  const headLength = plain.length - payload.length;
  const mask = randomBytes(4);
  const out = Buffer.allocUnsafe(plain.length + 4);
  plain.copy(out, 0, 0, headLength);
  out[1] = out[1]! | 0x80;
  mask.copy(out, headLength);
  for (let i = 0; i < payload.length; i += 1) out[headLength + 4 + i] = payload[i]! ^ mask[i & 3]!;
  return out;
}

export type WebSocketOptions = {
  /** KAI-191: this end dialed. It masks what it sends and takes unmasked frames only. */
  client?: boolean;
  /** The largest message accepted or sent: one KSP frame at the binary limit. */
  maxMessage: number;
  /** Ping cadence; a peer silent for two intervals is dropped (a sleeping phone holds sockets open). */
  pingMs: number;
  onMessage: (payload: Buffer) => void;
  onClose: (code: number, reason: string) => void;
};

/**
 * One accepted WebSocket on a raw upgraded socket. Client frames must be masked (section 5.1);
 * RSV bits must be clear because no extension is negotiated; control frames are FIN and at most
 * 125 bytes; text messages close with 1003; messages over `maxMessage` close with 1009.
 */
export class WebSocketConnection {
  readonly socket: Duplex;
  readonly #options: WebSocketOptions;
  #buffer: Buffer = Buffer.alloc(0);
  #fragments: Buffer[] = [];
  #fragmentBytes = 0;
  #fragmentOpcode: number | null = null;
  #closing = false;
  #closed = false;
  #lastHeard = Date.now();
  readonly #ping: NodeJS.Timeout;

  constructor(socket: Duplex, options: WebSocketOptions) {
    this.socket = socket;
    this.#options = options;
    socket.on("data", (chunk: Buffer) => this.#data(chunk));
    socket.on("error", () => socket.destroy());
    // An upgraded socket stays half open after the peer ends its side: end ours too, so a phone that
    // left counts as gone at once, not at the ping timeout.
    socket.on("end", () => socket.end());
    socket.on("close", () => this.#finish(1006, "connection lost"));
    this.#ping = setInterval(() => {
      if (Date.now() - this.#lastHeard > 2 * options.pingMs) {
        socket.destroy();
        return;
      }
      this.#write(0x9, Buffer.alloc(0));
    }, options.pingMs);
    this.#ping.unref();
  }

  get closed(): boolean {
    return this.#closing || this.#closed;
  }

  /** Sends one binary message; false when the socket wants the caller to wait for `drain`. */
  send(payload: Buffer): boolean {
    if (this.closed) return false;
    return this.#write(0x2, payload);
  }

  /** Starts the closing handshake; the socket ends after the peer answers or 1 s, whichever is first. */
  close(code: number, reason = ""): void {
    if (this.closed) return;
    this.#closing = true;
    const text = Buffer.from(reason.slice(0, 120), "utf8");
    const payload = Buffer.alloc(2 + text.length);
    payload.writeUInt16BE(code, 0);
    text.copy(payload, 2);
    this.#write(0x8, payload);
    this.socket.end();
    setTimeout(() => this.socket.destroy(), 1_000).unref();
    this.#finish(code, reason);
  }

  #write(opcode: number, payload: Buffer): boolean {
    if (this.socket.destroyed || this.socket.writableEnded) return false;
    return this.socket.write((this.#options.client === true ? encodeMaskedFrame : encodeFrame)(opcode, payload));
  }

  #finish(code: number, reason: string): void {
    if (this.#closed) return;
    this.#closed = true;
    clearInterval(this.#ping);
    this.#options.onClose(code, reason);
  }

  #data(chunk: Buffer): void {
    this.#lastHeard = Date.now();
    this.#buffer = this.#buffer.length === 0 ? chunk : Buffer.concat([this.#buffer, chunk]);
    while (!this.closed) {
      const frame = this.#parse();
      if (frame === null) return;
      this.#frame(frame.fin, frame.opcode, frame.payload);
    }
  }

  /** One complete frame off the buffer, or null for more bytes. Protocol errors close here. */
  #parse(): { fin: boolean; opcode: number; payload: Buffer } | null {
    const b = this.#buffer;
    if (b.length < 2) return null;
    const fin = (b[0]! & 0x80) !== 0;
    const rsv = b[0]! & 0x70;
    const opcode = b[0]! & 0x0f;
    const masked = (b[1]! & 0x80) !== 0;
    let length = b[1]! & 0x7f;
    let offset = 2;
    const client = this.#options.client === true;
    if (rsv !== 0 || masked === client) {
      this.close(CLOSE.protocolError, rsv !== 0 ? "no extension was negotiated" : client ? "server frames must not be masked" : "client frames must be masked");
      return null;
    }
    if (length === 126) {
      if (b.length < 4) return null;
      length = b.readUInt16BE(2);
      offset = 4;
    } else if (length === 127) {
      if (b.length < 10) return null;
      const big = b.readBigUInt64BE(2);
      if (big > BigInt(this.#options.maxMessage)) {
        this.close(CLOSE.tooBig, "message too big");
        return null;
      }
      length = Number(big);
      offset = 10;
    }
    if (length > this.#options.maxMessage) {
      this.close(CLOSE.tooBig, "message too big");
      return null;
    }
    if (client) {
      if (b.length < offset + length) return null;
      const plain = Buffer.from(b.subarray(offset, offset + length));
      this.#buffer = b.subarray(offset + length);
      return { fin, opcode, payload: plain };
    }
    if (b.length < offset + 4 + length) return null;
    const mask = b.subarray(offset, offset + 4);
    const payload = Buffer.from(b.subarray(offset + 4, offset + 4 + length));
    for (let i = 0; i < payload.length; i += 1) payload[i] = payload[i]! ^ mask[i & 3]!;
    this.#buffer = b.subarray(offset + 4 + length);
    return { fin, opcode, payload };
  }

  #frame(fin: boolean, opcode: number, payload: Buffer): void {
    if (opcode >= 0x8) {
      if (!fin || payload.length > 125) {
        this.close(CLOSE.protocolError, "control frames are unfragmented and at most 125 bytes");
        return;
      }
      if (opcode === 0x8) {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : CLOSE.normal;
        this.close(code === 1005 || code === 1006 || code === 1015 ? CLOSE.protocolError : code);
      } else if (opcode === 0x9) this.#write(0xa, payload);
      else if (opcode !== 0xa) this.close(CLOSE.protocolError, "unknown control opcode");
      return;
    }
    if (opcode === 0x1 || (opcode === 0x0 && this.#fragmentOpcode === 0x1)) {
      this.close(CLOSE.unsupportedData, "text messages are not accepted; send binary KSP frames");
      return;
    }
    if (opcode !== 0x0 && opcode !== 0x2) {
      this.close(CLOSE.protocolError, "unknown data opcode");
      return;
    }
    if (opcode === 0x2 && this.#fragmentOpcode !== null) {
      this.close(CLOSE.protocolError, "a new message began inside a fragmented one");
      return;
    }
    if (opcode === 0x0 && this.#fragmentOpcode === null) {
      this.close(CLOSE.protocolError, "continuation without a message");
      return;
    }
    if (opcode === 0x2) this.#fragmentOpcode = 0x2;
    this.#fragmentBytes += payload.length;
    if (this.#fragmentBytes > this.#options.maxMessage) {
      this.close(CLOSE.tooBig, "message too big");
      return;
    }
    this.#fragments.push(payload);
    if (!fin) return;
    const message = this.#fragments.length === 1 ? this.#fragments[0]! : Buffer.concat(this.#fragments);
    this.#fragments = [];
    this.#fragmentBytes = 0;
    this.#fragmentOpcode = null;
    this.#options.onMessage(message);
  }
}
