/**
 * M21 peer transport seam (KAI-193 lane L2). Consumers: L1 (sync engine), L3 (files),
 * L4 (Devices and sync screen, through `peer.*` rows), L5 (agents on another Mac).
 * Owner L2 messages the KAI-193 orchestrator before changing anything here that a
 * consumer depends on.
 *
 * Design: docs/modules/m21-multi-host-sync.md sections 6 and 9.
 */

/**
 * One live, authenticated KSP connection to an approved peer host. The local side
 * dialed it (outbound) or the peer dialed us (inbound); consumers do not care which.
 */
export interface PeerHandle {
  /** The peer's `host_id` (UUIDv7, from its `peer_hosts` row). */
  readonly hostId: string;
  /** The peer's label ("Mac Mini"), as approved. */
  readonly label: string;
  /**
   * A KSP request sent as role `peer`; resolves the response body, rejects with the
   * KSP error (`{ code, message, retryable, details? }`) or when the link closes.
   * Only rows marked peer-callable in messages.json are served on the other side.
   */
  request<T>(type: string, body: unknown): Promise<T>;
  /** Pushes (KSP events) of `type` from the peer, such as `sync.changed`. Returns unsubscribe. */
  onPush(type: string, cb: (body: unknown) => void): () => void;
  /** Settles once the link has closed (network loss, revocation, sync off, shutdown). */
  readonly closed: Promise<void>;
  /**
   * Terminal bytes from the peer: KSP `output` and `snapshot_chunk` binary frames (M4 section
   * 4.3) for terminals this Mac attached on the peer through peer-callable rows. Returns unsubscribe.
   * Frames arriving with no listener are dropped.
   */
  onBinary(cb: (frame: PeerBinaryFrame) => void): () => void;
  /**
   * Sends one KSP `input` binary frame to the peer (M4 section 4.3): keyboard bytes for a terminal
   * this Mac holds the input lease of. The peer serves it only while `terminal.input` is
   * peer-callable there; otherwise it closes the link with E_ROLE_FORBIDDEN.
   */
  input(key: { session_id: string; runtime_epoch: number }, inputSeq: number, leaseGen: number, payload: Uint8Array | string): void;
}

/** One terminal frame from a peer, as the KSP client decodes it (`payload` is a copy). */
export interface PeerBinaryFrame {
  /** `output` or `snapshot_chunk`. */
  readonly kind: "output" | "snapshot_chunk";
  readonly sessionId: string;
  readonly runtimeEpoch: number;
  /** The output byte position (output) or chunk index (snapshot_chunk), as in M4 section 4.3. */
  readonly position: number;
  readonly payload: Uint8Array;
}

export interface PeerLinks {
  /** Called for every new link, including later re-dials of the same host. Returns unsubscribe. */
  onPeer(cb: (peer: PeerHandle) => void): () => void;
  /** Links open right now (at most one per host). */
  peers(): PeerHandle[];
}

/** The GitHub clone step of "Add to this Mac" (section 9). */
export interface RepoInstaller {
  /**
   * One proposal per repository of the project; nothing changes. `existing` is true when a clone
   * already on this Mac, registered or not, has the same normalized `origin_url`.
   */
  propose(projectId: string): Promise<{ origin_url: string; path: string; existing: boolean }[]>;
  /**
   * Uses a clone already at a chosen folder, else clones with `gh repo clone`; then registers each
   * with `project.add_repository`, only when every clone worked. Only a person's choices reach it.
   */
  install(projectId: string, choices: { origin_url: string; path: string }[]): Promise<void>;
  /** kairosd is stopping: ends a running clone and removes what it wrote. */
  close?(): Promise<void>;
}
