// KAI-191 (M21 section 6.2): the laptop's half of a link to a Kairos that only SSH reaches. One ssh
// process per linked node carries two private sockets: this Mac's peer surface there, and the node's
// here. The peer service then links over them as it does over Tailscale. This file only keeps the
// road open: it starts the node's services, unlocks its sync key, asks to join once, and reconnects.
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { SSH, isNodeName, sshCommand, sshOptions, type Spawn } from "@kairos/remote";
import { farSocketName } from "../remote/peer/socket.js";
import type { KeyStore } from "../sync/host-key.js";
import { SshChildren } from "./children.js";
import { THIS_HOST } from "@kairos/domain/host";

export type NodeLinkState = "off" | "connecting" | "waiting_for_approval" | "connected" | "failed";
/** remote.schema.json's NodeLink. */
export type NodeLinkView = { state: NodeLinkState; note: string | null; host_id: string | null; launch_reason?: string | null };

/** What this needs of the peer service. */
export interface NodeLinkPeer {
  enabled(): boolean;
  hostId(): string | null;
  github(): Promise<{ login: string; id: number } | null>;
  far(hostId: string): Promise<{ member: boolean; connected: boolean; code: string | null }>;
  rescan(): Promise<void>;
}

export interface NodeLinksOptions {
  /** kairosd's run folder, where the node's socket appears. */
  dir: string;
  /** This Mac's own private socket. */
  peerSocket: string;
  peer: NodeLinkPeer;
  /** Each node's Keychain password, by node name, in this Mac's login Keychain. */
  passwords: KeyStore;
  trace: (event: string, fields: object) => void;
  changed?: (() => void) | undefined;
  spawn?: Spawn | undefined;
  home?: string | undefined;
  backoffMs?: readonly number[] | undefined;
  checkMs?: number | undefined;
  stuckMs?: number | undefined;
}

/** This Mac's login Keychain holds one password per linked node under this service. */
export const NODE_PASSWORD_SERVICE = "ai.kairos.node-keychain";

type Held = { node: string; view: NodeLinkView; ask: boolean; stopped: boolean; attempt: number; stop: () => void; wake: () => void; ended: Promise<void>; done: Promise<void> };

const BACKOFF_MS = [2_000, 5_000, 10_000, 30_000, 60_000];
const CHECK_MS = 3_000;
/** A member that stays unlinked this long over a live connection has restarted: begin again, which unlocks it. */
const STUCK_MS = 30_000;
const SETUP_TIMEOUT_MS = 90_000;
const STEADY_MS = 60_000;
const OFF: NodeLinkView = Object.freeze({ state: "off", note: null, host_id: null });
const KAIROS = '"$HOME/.local/bin/kairos"';
/** `ensure` also brings the services back after that computer restarted: nobody logs in there to start them. */
const SETUP = `K=${KAIROS}; [ -x "$K" ] || { echo "Kairos is not installed there" >&2; exit 3; }; "$(dirname "$(readlink "$K" || echo "$K")")/kairos-services" ensure >/dev/null 2>&1; exec "$K" peer link-setup --json`;
const UUID = /^[0-9a-f-]{36}$/;

export class NodeLinks {
  readonly #o: NodeLinksOptions;
  readonly #children: SshChildren;
  readonly #home: { home?: string };
  readonly #held = new Map<string, Held>();

  constructor(options: NodeLinksOptions) {
    this.#o = options;
    this.#children = new SshChildren(options.spawn);
    this.#home = options.home === undefined ? {} : { home: options.home };
  }

  view(node: string): NodeLinkView {
    return this.#held.get(node)?.view ?? OFF;
  }

  /** KAI-343: returns the SSH node alias linked to `hostId`, or null when `hostId` is not a linked node. */
  nodeForHost(hostId: string): string | null {
    for (const [node, held] of this.#held) {
      if (held.view.host_id === hostId) return node;
    }
    return null;
  }

  /** Keeps a link to this node from now on. `ask`: request membership if this node is not a member yet. */
  link(node: string, ask: boolean): void {
    if (!isNodeName(node)) throw new TypeError(`not a node name: ${JSON.stringify(node)}`);
    const held = this.#held.get(node);
    if (held !== undefined) {
      held.ask ||= ask;
      // Asked again after a failure: the old answer no longer holds, and no retry wait is left to sit out.
      if (ask && held.view.state === "failed") {
        this.#set(held, { state: "connecting", note: null });
        held.wake();
      }
      return;
    }
    let stop = () => {};
    const ended = new Promise<void>((resolve) => (stop = resolve));
    const next: Held = { node, view: { state: "connecting", note: null, host_id: null }, ask, stopped: false, attempt: 0, stop, wake: () => {}, ended, done: Promise.resolve() };
    this.#held.set(node, next);
    next.done = this.#keep(next);
  }

  async unlink(node: string): Promise<void> {
    const held = this.#held.get(node);
    if (held === undefined) return;
    this.#held.delete(node);
    held.stopped = true;
    held.stop();
    await held.done;
    this.#o.changed?.();
  }

  async stop(): Promise<void> {
    const all = [...this.#held.values()];
    this.#held.clear();
    for (const held of all) {
      held.stopped = true;
      held.stop();
    }
    await this.#children.stop();
    await Promise.all(all.map((held) => held.done));
  }

  #set(held: Held, view: Partial<NodeLinkView>): void {
    const next = { ...held.view, ...view };
    if (JSON.stringify(next) === JSON.stringify(held.view)) return;
    if (next.state !== held.view.state) this.#o.trace("node.link", { node: held.node, state: next.state });
    held.view = next;
    this.#o.changed?.();
  }

  async #keep(held: Held): Promise<void> {
    const backoff = this.#o.backoffMs ?? BACKOFF_MS;
    while (!held.stopped) {
      const began = Date.now();
      try {
        await this.#once(held);
        this.#set(held, { state: "connecting", note: "The connection ended; connecting again" });
      } catch (error) {
        this.#set(held, { state: "failed", note: (error as Error).message.slice(0, 300) });
      }
      held.attempt = Date.now() - began > STEADY_MS ? 0 : held.attempt + 1;
      await this.#pause(held, backoff[Math.min(Math.max(0, held.attempt - 1), backoff.length - 1)]!);
    }
  }

  async #pause(held: Held, ms: number): Promise<void> {
    if (held.stopped) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([held.ended, new Promise<void>((resolve) => { held.wake = resolve; timer = setTimeout(resolve, ms); })]);
    clearTimeout(timer);
  }

  /** One connection, from the setup to its end. Returns when it ended; throws when it never worked. */
  async #once(held: Held): Promise<void> {
    const { node } = held;
    const { peer } = this.#o;
    const self = peer.hostId();
    if (!peer.enabled() || self === null) throw new Error(`Turn sync on on this ${THIS_HOST} first: kairos peer enable`);
    const github = await peer.github();
    if (github === null) throw new Error("Sign in to GitHub on this computer first: gh auth login");
    let password = await this.#o.passwords.get(node);
    if (password === null) await this.#o.passwords.set(node, (password = randomBytes(32).toString("base64url")));

    const there = this.#parse(await this.#run(held, SETUP, JSON.stringify({ password, github, from: self })));
    this.#set(held, { host_id: there.host_id });
    if ([this.#o.dir, this.#o.peerSocket, there.peer_socket, there.far_socket].some((path) => path.includes(":"))) throw new Error("a Kairos folder has a colon in its path, which ssh cannot forward");
    // Compressed: the first sync is a long JSON log, and a node may sit behind a slow connection.
    const tunnel = this.#children.start(SSH, [
      ...sshOptions({ ...this.#home, shared: false }), "-N", "-T", "-o", "Compression=yes", "-o", "ExitOnForwardFailure=yes", "-o", "StreamLocalBindUnlink=yes", "-o", "StreamLocalBindMask=0177",
      "-L", `${join(this.#o.dir, farSocketName(node))}:${there.peer_socket}`, "-R", `${there.far_socket}:${this.#o.peerSocket}`, node,
    ], { stdio: ["ignore", "ignore", "pipe"] });
    let said = "";
    tunnel.stderr?.on("data", (chunk: Buffer) => { if (said.length < 2_000) said += chunk.toString(); });
    let open = true;
    const closed = new Promise<void>((resolve) => {
      const end = () => { open = false; resolve(); };
      tunnel.once("close", end);
      tunnel.once("error", end);
    });
    let linked = false;
    let apartSince = Date.now();
    try {
      while (open && !held.stopped) {
        await peer.rescan();
        const far = await peer.far(there.host_id);
        if (far.connected) {
          linked = true;
          apartSince = Date.now();
          held.ask = false;
          this.#set(held, { state: "connected", note: null });
        } else if (far.member) {
          held.ask = false;
          this.#set(held, { state: "connecting", note: null });
          if (Date.now() - apartSince > (this.#o.stuckMs ?? STUCK_MS)) return;
        } else if (far.code !== null) {
          held.ask = false;
          this.#set(held, { state: "waiting_for_approval", note: `Approve it in Settings › Devices. Both show the code ${far.code}` });
        } else if (held.ask) {
          this.#set(held, { state: "connecting", note: null });
          await this.#run(held, `exec ${KAIROS} peer join ${self} --json`, "").then(() => { held.ask = false; }, (error: Error) => this.#set(held, { note: error.message.slice(0, 300) }));
          // Its kairosd may have restarted, which locks its key: only a new setup lets it ask.
          if (held.ask && Date.now() - apartSince > (this.#o.stuckMs ?? STUCK_MS)) return;
        } else this.#set(held, { state: "failed", note: `It is not approved. Run kairos node link ${node} to ask again` });
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([closed, held.ended, new Promise<void>((resolve) => { timer = setTimeout(resolve, this.#o.checkMs ?? CHECK_MS); })]);
        clearTimeout(timer);
      }
      if (!open && !linked && !held.stopped) throw new Error(said.trim().split("\n").at(-1) || "ssh could not open the link");
    } finally {
      if (open) {
        tunnel.kill("SIGTERM");
        await closed;
      }
    }
  }

  #parse(text: string): { host_id: string; peer_socket: string; far_socket: string } {
    let found: Record<string, unknown> = {};
    try { found = JSON.parse(text) as Record<string, unknown>; } catch { /* Answered below. */ }
    const { host_id, peer_socket, far_socket } = found;
    const path = (value: unknown): value is string => typeof value === "string" && /^\/[^\p{Cc}]+$/u.test(value);
    if (typeof host_id !== "string" || !UUID.test(host_id) || !path(peer_socket) || !path(far_socket)) throw new Error("the Kairos there answered something this version does not know");
    return { host_id, peer_socket, far_socket };
  }

  /** One command on the node. `input` goes to its stdin only: it can hold the Keychain password. */
  #run(held: Held, command: string, input: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = this.#children.start(SSH, sshCommand(held.node, command, { ...this.#home, shared: false }), { stdio: ["pipe", "pipe", "pipe"] });
      let out = "";
      let err = "";
      child.stdout?.on("data", (chunk: Buffer) => { if (out.length < 65_536) out += chunk.toString(); });
      child.stderr?.on("data", (chunk: Buffer) => { if (err.length < 4_096) err += chunk.toString(); });
      const timer = setTimeout(() => child.kill("SIGKILL"), SETUP_TIMEOUT_MS);
      void held.ended.then(() => child.kill("SIGTERM"));
      child.once("error", () => { clearTimeout(timer); reject(new Error("ssh could not start")); });
      child.once("close", (code) => {
        clearTimeout(timer);
        if (code === 0) resolve(out);
        else reject(new Error(err.trim().split("\n").at(-1) || (code === 255 ? `${held.node} does not answer` : `the command there ended with ${String(code)}`)));
      });
      child.stdin?.on("error", () => {});
      child.stdin?.end(input);
    });
  }
}
