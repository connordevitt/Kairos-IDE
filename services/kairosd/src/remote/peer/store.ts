// M21 section 6 storage, kairosd side (KAI-193): receipted commands over peer/store-module.ts, with
// the command_id rules of ksp/receipted.ts, and plain applies for what the gateway and the dialer
// write. Every signature is made or checked before a call reaches here.
import type { ApplyOutcome, CommandMeta, CommandOutcome } from "@kairos/storage";
import { STORAGE_CODES } from "@kairos/storage";
import { receipted, type Receipt } from "../../ksp/receipted.js";
import type { PeerHostRow, PeerJoinRow, PeerSettingsRow } from "./store-module.js";

export type { PeerHostRow, PeerJoinRow, PeerSettingsRow } from "./store-module.js";
export const PEER_STORE_MODULE = new URL("./store-module.js", import.meta.url).href;

export interface PeerStorage {
  command(name: string, args: unknown, meta: CommandMeta): Promise<CommandOutcome>;
  apply(name: string, args: unknown): Promise<ApplyOutcome>;
  query<T = unknown>(name: string, params?: unknown): Promise<T>;
}

export class PeerStore {
  readonly #storage: PeerStorage;
  readonly #now: () => number;

  constructor(storage: PeerStorage, options: { now?: () => number } = {}) {
    this.#storage = storage;
    this.#now = options.now ?? Date.now;
  }

  settings(): Promise<PeerSettingsRow> {
    return this.#storage.query<PeerSettingsRow>("peer.settings");
  }

  hosts(): Promise<PeerHostRow[]> {
    return this.#storage.query<PeerHostRow[]>("peer.hosts");
  }

  joins(open = false): Promise<PeerJoinRow[]> {
    return this.#storage.query<PeerJoinRow[]>("peer.joins", { open });
  }

  join(joinId: string): Promise<PeerJoinRow | null> {
    return this.#storage.query<PeerJoinRow | null>("peer.join", { join_id: joinId });
  }

  #receipted<T>(type: string, handler: string, raw: Record<string, unknown>, fields: readonly string[], role: string, effect: (body: Record<string, unknown>) => Promise<Record<string, unknown>>): Promise<{ result: T; receipt: Receipt }> {
    return receipted<T>(this.#storage, { type, handler, raw, fields, role, effect, receiptQuery: "peer.receipt", now: this.#now, codes: STORAGE_CODES });
  }

  configure(raw: Record<string, unknown>, role: string, effect: (body: Record<string, unknown>) => Promise<Record<string, unknown>>): Promise<{ result: PeerSettingsRow; receipt: Receipt }> {
    return this.#receipted("peer.configure", "peer.configure", raw, ["enabled", "keep_all_evidence", "auto_update_peers"], role, effect);
  }

  joinRequest(raw: Record<string, unknown>, role: string, effect: (body: Record<string, unknown>) => Promise<Record<string, unknown>>): Promise<{ result: { join: PeerJoinRow }; receipt: Receipt }> {
    return this.#receipted("peer.join_request", "peer.join_send", raw, ["host_id", "peer_set_id"], role, effect);
  }

  joinDecide(type: "peer.join_approve" | "peer.join_deny", raw: Record<string, unknown>, role: string, effect: (body: Record<string, unknown>) => Promise<Record<string, unknown>>): Promise<{ result: { join: PeerJoinRow; host: PeerHostRow | null }; receipt: Receipt }> {
    return this.#receipted(type, "peer.join_decide", raw, ["join_id"], role, effect);
  }

  revoke(raw: Record<string, unknown>, role: string, effect: (body: Record<string, unknown>) => Promise<Record<string, unknown>>): Promise<{ result: { hosts: PeerHostRow[] }; receipt: Receipt }> {
    return this.#receipted("peer.revoke", "peer.revoke", raw, ["host_id"], role, effect);
  }

  async joinReceive(args: Record<string, unknown>): Promise<PeerJoinRow> {
    return ((await this.#storage.apply("peer.join_receive", args)).result as { join: PeerJoinRow }).join;
  }

  async joinOutcome(args: Record<string, unknown>): Promise<PeerJoinRow | null> {
    return ((await this.#storage.apply("peer.join_outcome", args)).result as { join: PeerJoinRow | null }).join;
  }

  async sweep(): Promise<string[]> {
    return ((await this.#storage.apply("peer.sweep", {})).result as { expired: string[] }).expired;
  }
}
