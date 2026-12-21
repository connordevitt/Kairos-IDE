// KAI-191 (M21 section 6.2): the node's half of an SSH-carried link. The user's other Mac runs
// `kairos peer link-setup` here over SSH at each connection. It unlocks this Mac's sync key, lends
// the GitHub account when nobody signed in to gh here, turns sync on, and says where the sockets are.
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { kspError } from "@kairos/ksp/ksp";
import { uuidv7 } from "@kairos/storage";
import { failWith, type HandlerRegistry } from "../../ksp/handlers.js";
import { OwnKeychain } from "../../sync/own-keychain.js";
import type { GithubSource } from "./github.js";
import type { PeerService } from "./service.js";
import { farSocketName, type PeerSocket } from "./socket.js";
import { THIS_HOST } from "@kairos/domain/host";

/** gh on this Mac first. Without a sign-in, the account the linking Mac named: a filter only (M21 section 6), kept in memory. */
export class LentGithub implements GithubSource {
  readonly #own: GithubSource;
  #lent: { login: string; id: number } | null = null;

  constructor(own: GithubSource) {
    this.#own = own;
  }

  lend(account: { login: string; id: number }): void {
    this.#lent = { login: account.login, id: account.id };
  }

  async user(): Promise<{ login: string; id: number }> {
    try {
      return await this.#own.user();
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      if (this.#lent !== null && (code === "E_GH_MISSING" || code === "E_GH_AUTH")) return this.#lent;
      throw error;
    }
  }
}

export type LinkSetupParts = { keychain: OwnKeychain; github: LentGithub; peer: PeerService; socket: PeerSocket; dir: string };

/** `parts` is null on a Mac with a login Keychain: its user turns sync on in Settings instead. */
export function registerLinkSetup(handlers: HandlerRegistry, parts: () => Promise<LinkSetupParts | null>): void {
  handlers.register("peer.link_setup", async (_request, body) => {
    const p = await parts();
    if (p === null) return failWith(kspError("E_REFUSED", `this ${THIS_HOST} has a login Keychain of its own; turn sync on in its Settings instead`));
    const account = body["github"] as { login: string; id: number };
    try {
      await p.keychain.unlock(body["password"] as string);
    } catch (error) {
      return failWith(kspError("E_REFUSED", (error as Error).message));
    }
    p.github.lend(account);
    await p.peer.identityReady();
    if (!p.peer.enabled) await p.peer.configure({ command_id: uuidv7(Date.now()), enabled: true }, "cli");
    await p.peer.github(true);
    await p.socket.set(true);
    const { host_id } = p.peer.switchView();
    if (host_id === null) return failWith(kspError("E_REFUSED", `this ${THIS_HOST} could not load its sync key`));
    // sshd never replaces a socket file an earlier connection left behind, so it goes first.
    const far = join(p.dir, farSocketName(body["from"] as string));
    await rm(far, { force: true });
    return { host_id, peer_socket: p.socket.path, far_socket: far };
  });
}
