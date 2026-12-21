// KAI-191 (M12 section 13): node.screen.open. kairosd listens on a free port of this Mac's loopback and
// pipes each connection to the port on the node's loopback through `ssh -W`. Nothing listens on the
// node or on the network, and kairosd sees when a screen is in use, so an unused one closes itself.
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import type { AddressInfo } from "node:net";
import { kspError } from "@kairos/ksp/ksp";
import { SSH, controlDir, isNodeName, listScreens, nodeRunner, readAliases, sshOptions, type NodeScreen } from "@kairos/remote";
import { failWith, type HandlerRegistry } from "../ksp/handlers.js";

/** A screen nobody looks at closes after this long. */
export const SCREEN_IDLE_MS = 10 * 60_000;
/** Screen Sharing opens one or two connections; more on one port is a mistake. */
export const MAX_CONNECTIONS = 8;

export interface NodeScreenOptions {
  /** The node's screens now, or null when it does not answer. */
  screens?: (node: string) => Promise<NodeScreen[] | null>;
  /** Starts the process whose stdin and stdout are the connection to the node's port. */
  pipe?: (node: string, port: number) => ChildProcess;
  /** The plain Host names of the user's SSH config; a screen opens only for one of them, as node.status does. */
  aliases?: () => readonly string[];
  idleMs?: number;
}

type Tunnel = { server: Server; port: number; sockets: Set<Socket>; children: Set<ChildProcess>; idle: NodeJS.Timeout | null };

function sshPipe(node: string, port: number): ChildProcess {
  mkdirSync(controlDir(), { recursive: true, mode: 0o700 });
  return spawn(SSH, [...sshOptions(), "-W", `127.0.0.1:${port}`, node], { stdio: ["pipe", "pipe", "ignore"] });
}

export class NodeScreens {
  readonly #tunnels = new Map<string, Promise<Tunnel>>();
  readonly #screens: (node: string) => Promise<NodeScreen[] | null>;
  readonly #pipe: (node: string, port: number) => ChildProcess;
  readonly #idleMs: number;
  readonly #aliases: () => readonly string[];
  #stopped = false;

  constructor(options: NodeScreenOptions = {}) {
    this.#screens = options.screens ?? ((node) => listScreens(nodeRunner, node));
    this.#pipe = options.pipe ?? sshPipe;
    this.#idleMs = options.idleMs ?? SCREEN_IDLE_MS;
    this.#aliases = options.aliases ?? (() => readAliases());
  }

  async open(node: string, port: number): Promise<{ url: string; local_port: number; reused: boolean }> {
    const key = `${node}:${port}`;
    const existing = this.#tunnels.get(key);
    if (existing !== undefined) return { ...answer(await existing), reused: true };
    const opening = this.#open(key, node, port);
    this.#tunnels.set(key, opening);
    opening.catch(() => { if (this.#tunnels.get(key) === opening) this.#tunnels.delete(key); });
    return { ...answer(await opening), reused: false };
  }

  async #open(key: string, node: string, port: number): Promise<Tunnel> {
    if (!this.#aliases().includes(node)) return failWith(kspError("E_NOT_FOUND", `${node} is not a Host in ~/.ssh/config`, { node }));
    const screens = await this.#screens(node);
    if (screens === null) return failWith(kspError("E_NODE_UNREACHABLE", `${node} did not answer over SSH`, { node }));
    const screen = screens.find((s) => s.port === port);
    if (screen === undefined) return failWith(kspError("E_NOT_FOUND", `nothing on ${node} shows a screen on port ${port}`, { node, port }));
    if (!screen.available) return failWith(kspError("E_INVALID_ARGUMENT", screen.note ?? `${node} does not allow its screen to be opened`, { node, port }));
    const tunnel: Tunnel = { server: createServer(), port: 0, sockets: new Set(), children: new Set(), idle: null };
    tunnel.server.maxConnections = MAX_CONNECTIONS;
    tunnel.server.on("connection", (socket) => this.#connect(key, tunnel, socket, node, port));
    await new Promise<void>((resolve, reject) => {
      tunnel.server.once("error", reject);
      tunnel.server.listen(0, "127.0.0.1", () => { tunnel.server.off("error", reject); resolve(); });
    });
    tunnel.port = (tunnel.server.address() as AddressInfo).port;
    if (this.#stopped) { close(tunnel); return failWith(kspError("E_NOT_READY", "kairosd is stopping")); }
    this.#rest(key, tunnel);
    return tunnel;
  }

  #connect(key: string, tunnel: Tunnel, socket: Socket, node: string, port: number): void {
    if (tunnel.idle !== null) clearTimeout(tunnel.idle);
    tunnel.idle = null;
    const child = this.#pipe(node, port);
    tunnel.sockets.add(socket);
    tunnel.children.add(child);
    socket.setNoDelay(true);
    let ended = false;
    const end = () => {
      if (ended) return;
      ended = true;
      socket.destroy();
      child.kill();
      tunnel.sockets.delete(socket);
      tunnel.children.delete(child);
      if (tunnel.sockets.size === 0) this.#rest(key, tunnel);
    };
    for (const stream of [socket, child.stdin, child.stdout]) stream?.on("error", end);
    child.on("error", end);
    child.on("close", end);
    socket.on("close", end);
    if (child.stdin !== null) socket.pipe(child.stdin);
    if (child.stdout !== null) child.stdout.pipe(socket);
  }

  /** Starts the idle clock; the tunnel closes when it runs out. */
  #rest(key: string, tunnel: Tunnel): void {
    if (this.#stopped || !tunnel.server.listening) return;
    if (tunnel.idle !== null) clearTimeout(tunnel.idle);
    tunnel.idle = setTimeout(() => { this.#tunnels.delete(key); close(tunnel); }, this.#idleMs);
    tunnel.idle.unref();
  }

  /** Closes every tunnel and its ssh processes; kairosd calls it while it stops. */
  async stop(): Promise<void> {
    this.#stopped = true;
    const open = [...this.#tunnels.values()];
    this.#tunnels.clear();
    for (const tunnel of await Promise.allSettled(open)) if (tunnel.status === "fulfilled") close(tunnel.value);
  }
}

const answer = (tunnel: Tunnel): { url: string; local_port: number } => ({ url: `vnc://127.0.0.1:${tunnel.port}`, local_port: tunnel.port });

function close(tunnel: Tunnel): void {
  if (tunnel.idle !== null) clearTimeout(tunnel.idle);
  tunnel.idle = null;
  tunnel.server.close();
  for (const child of tunnel.children) child.kill();
  for (const socket of tunnel.sockets) socket.destroy();
}

/** Registers node.screen.open. The caller stops the returned NodeScreens with kairosd. */
export function registerNodeScreen(handlers: HandlerRegistry, screens: NodeScreens = new NodeScreens()): NodeScreens {
  handlers.register("node.screen.open", async (_request, body) => {
    const { node, port } = body;
    if (!isNodeName(node)) return failWith(kspError("E_INVALID_ARGUMENT", "node must be a Host name from your SSH config"));
    if (!Number.isInteger(port) || (port as number) < 1 || (port as number) > 65_535) return failWith(kspError("E_INVALID_ARGUMENT", "port must be 1 to 65535"));
    return screens.open(node, port as number);
  });
  return screens;
}
