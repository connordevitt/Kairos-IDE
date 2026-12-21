// KAI-130: QChat's files under <support>/qchat/ (0700 folders, 0600 files, written atomically):
//   tabs.json                    { tabs, active }: the central chat's tabs and the selected one
//   conversations/<name>.json    { messages, last_activity, turn }: one tab's or task's transcript
//   turns/<turn_id>/             a running turn's prompt, output, reply, and nothing once collected
//                                (KAI-227: project-<id> is a project's Orchestrator; tab-orchestrator is All's)
//   orchestrator.json            KAI-154: the watch's event cursor, open escalations, and history
// Focus Queue keeps the same split (queue-chat-tabs.json, one transcript per conversation key, and a
// folder per running turn), so a restart restores tabs, transcripts, and turns still running.
import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  conversationKey, isQChatProvider, parseConversationKey, QCHAT_ESCALATION_REASONS, QCHAT_ID_PATTERN, QCHAT_LIMITS, QCHAT_MAIN_TAB, QCHAT_ORCHESTRATOR_TAB, QCHAT_ORCHESTRATOR_TAB_ID, QCHAT_WATCH,
  type QChatEscalation, type QChatMessage, type QChatMode, type QChatProvider, type QChatScope, type QChatTab, type QChatWatchReason,
} from "@kairos/domain/qchat";

/** KAI-154: one agent a watch turn handles, as the panel shows it while the turn runs. */
export interface QChatAnalyzing { task_key: string; agent_id: string; label: string; reason: QChatWatchReason; attention_id: string | null }

export interface QChatTurnRecord {
  turn_id: string;
  provider: QChatProvider;
  started_at: string;
  /** The process group leader once it started; null while the prompt is being built. */
  pid: number | null;
  executable: string | null;
  /** KAI-154: the mode the turn runs in, and whether Kairos's watch started it. Absent in an older record: a user turn. */
  mode?: QChatMode;
  kind?: "user" | "watch";
  /** A watch turn's agents. */
  analyzing?: QChatAnalyzing[];
  /** KAI-227: the project this turn's Needs-you items belong to (a task chat's project). */
  project_id?: string;
  /** KAI-227: the All Orchestrator asked for this turn, from its turn turn_id (null: that turn had already ended). */
  asked_by_all?: { turn_id: string | null };
  /** KAI-227: on an All turn, replies to it that arrived while it runs and that it has not read. */
  unread?: { project_id: string; message_id: string }[];
}

export interface QChatConversation {
  messages: QChatMessage[];
  /** The newest message's time; null when empty. */
  last_activity: string | null;
  turn: QChatTurnRecord | null;
}

export interface QChatTabsFile {
  tabs: QChatTab[];
  active: string;
}

/** KAI-154: the orchestrator watch's durable state. */
export interface QChatWatchState {
  /** The last attention.raised event seq the watch read; null until watch first runs. */
  cursor: number | null;
  escalations: QChatEscalation[];
  /** Per agent: when watch turns handled it, newest last (pruned to the window), and the quick re-stops in a row. */
  interventions: Record<string, { at: number[]; quick: number }>;
  /** When watch turns started, newest last (the last hour). */
  turns: number[];
}

export const emptyWatchState = (): QChatWatchState => ({ cursor: null, escalations: [], interventions: {}, turns: [] });

const emptyConversation = (): QChatConversation => ({ messages: [], last_activity: null, turn: null });

function writeAtomic(path: string, text: string): void {
  const temp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(temp, text, { mode: 0o600, flag: "wx" });
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch {
    return null;
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

function validMessage(value: unknown): value is QChatMessage {
  return isRecord(value) && typeof value["id"] === "string" && (value["role"] === "user" || value["role"] === "agent" || value["role"] === "watch")
    && typeof value["text"] === "string" && typeof value["at"] === "string";
}

function validTurn(value: unknown): value is QChatTurnRecord {
  return isRecord(value) && typeof value["turn_id"] === "string" && QCHAT_ID_PATTERN.test(value["turn_id"])
    && isQChatProvider(value["provider"]) && typeof value["started_at"] === "string"
    && (value["pid"] === null || Number.isInteger(value["pid"])) && (value["executable"] === null || typeof value["executable"] === "string");
}

function validEscalation(value: unknown): value is QChatEscalation {
  return isRecord(value) && typeof value["escalation_id"] === "string" && typeof value["text"] === "string" && typeof value["at"] === "string"
    && (QCHAT_ESCALATION_REASONS as readonly unknown[]).includes(value["reason"])
    && (value["task_key"] === null || typeof value["task_key"] === "string") && (value["agent_id"] === null || typeof value["agent_id"] === "string")
    && (value["attention_id"] === null || typeof value["attention_id"] === "string") && (value["source"] === "orchestrator" || value["source"] === "kairos")
    && (value["project_id"] === undefined || value["project_id"] === null || typeof value["project_id"] === "string");
}

/** The file name for a conversation: tab-<id>, project-<id>, or task-<KEY>; its key with "-" for ":". */
export const conversationFile = (scope: QChatScope): string => conversationKey(scope).replace(":", "-");
/** The conversation a file name holds, or null. */
export const scopeOfFile = (name: string): QChatScope | null => parseConversationKey(name.replace("-", ":"));

export class QChatStore {
  readonly root: string;
  readonly conversationsDir: string;
  readonly turnsDir: string;

  constructor(support: string) {
    this.root = join(support, "qchat");
    this.conversationsDir = join(this.root, "conversations");
    this.turnsDir = join(this.root, "turns");
    for (const dir of [this.root, this.conversationsDir, this.turnsDir]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  /**
   * The tabs, repaired: unknown or duplicate IDs drop. KAI-154: the orchestrator tab is always first
   * and every other tab is an App-assistant chat, at least Chat 1. A file from before the
   * orchestrator opens on it once, so the orchestrator is what QChat shows first.
   */
  loadTabs(): QChatTabsFile {
    const raw = readJson(join(this.root, "tabs.json"));
    const tabs: QChatTab[] = [{ ...QCHAT_ORCHESTRATOR_TAB }];
    let hadOrchestrator = false;
    if (isRecord(raw) && Array.isArray(raw["tabs"])) {
      for (const tab of raw["tabs"]) {
        if (!isRecord(tab) || typeof tab["id"] !== "string" || !QCHAT_ID_PATTERN.test(tab["id"])) continue;
        if (tab["id"] === QCHAT_ORCHESTRATOR_TAB_ID) { hadOrchestrator = true; continue; }
        if (tabs.some((t) => t.id === tab["id"]) || tabs.length === QCHAT_LIMITS.tabs) continue;
        const title = typeof tab["title"] === "string" && tab["title"].trim() !== "" ? tab["title"].slice(0, 64) : "Chat";
        tabs.push({ id: tab["id"], title, title_is_automatic: tab["title_is_automatic"] === true, mode: "assistant" });
      }
    }
    if (tabs.length === 1) tabs.push({ ...QCHAT_MAIN_TAB });
    const saved = isRecord(raw) && typeof raw["active"] === "string" && tabs.some((t) => t.id === raw["active"]) ? raw["active"] : null;
    return { tabs, active: hadOrchestrator && saved !== null ? saved : QCHAT_ORCHESTRATOR_TAB_ID };
  }

  /** KAI-154: the watch's state, repaired; anything unreadable starts empty. */
  loadWatch(): QChatWatchState {
    const raw = readJson(join(this.root, "orchestrator.json"));
    if (!isRecord(raw)) return emptyWatchState();
    const cursor = Number.isSafeInteger(raw["cursor"]) && (raw["cursor"] as number) >= 0 ? raw["cursor"] as number : null;
    const escalations = Array.isArray(raw["escalations"]) ? raw["escalations"].filter(validEscalation).slice(-QCHAT_WATCH.escalations) : [];
    const interventions: QChatWatchState["interventions"] = {};
    if (isRecord(raw["interventions"])) {
      for (const [agent, value] of Object.entries(raw["interventions"])) {
        if (!isRecord(value) || !Array.isArray(value["at"])) continue;
        interventions[agent] = { at: value["at"].filter((t): t is number => Number.isFinite(t)).slice(-50), quick: Number.isInteger(value["quick"]) ? value["quick"] as number : 0 };
      }
    }
    const turns = Array.isArray(raw["turns"]) ? raw["turns"].filter((t): t is number => Number.isFinite(t)).slice(-50) : [];
    return { cursor, escalations, interventions, turns };
  }

  saveWatch(state: QChatWatchState): void {
    writeAtomic(join(this.root, "orchestrator.json"), `${JSON.stringify(state)}\n`);
  }

  saveTabs(file: QChatTabsFile): void {
    writeAtomic(join(this.root, "tabs.json"), `${JSON.stringify(file)}\n`);
  }

  load(name: string): QChatConversation {
    const raw = readJson(join(this.conversationsDir, `${name}.json`));
    if (!isRecord(raw)) return emptyConversation();
    const messages = Array.isArray(raw["messages"]) ? raw["messages"].filter(validMessage).slice(-QCHAT_LIMITS.messages) : [];
    return {
      messages,
      last_activity: typeof raw["last_activity"] === "string" ? raw["last_activity"] : messages.at(-1)?.at ?? null,
      turn: validTurn(raw["turn"]) ? raw["turn"] : null,
    };
  }

  save(name: string, conversation: QChatConversation): void {
    const path = join(this.conversationsDir, `${name}.json`);
    if (conversation.messages.length === 0 && conversation.turn === null) rmSync(path, { force: true });
    else writeAtomic(path, `${JSON.stringify(conversation)}\n`);
  }

  remove(name: string): void {
    rmSync(join(this.conversationsDir, `${name}.json`), { force: true });
  }

  /** Every stored conversation's file name (without .json). */
  names(): string[] {
    try {
      return readdirSync(this.conversationsDir).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5));
    } catch {
      return [];
    }
  }

  turnDir(turnId: string): string {
    return join(this.turnsDir, turnId);
  }

  makeTurnDir(turnId: string): string {
    const dir = this.turnDir(turnId);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  writeTurnFile(turnId: string, name: string, text: string): string {
    const path = join(this.turnDir(turnId), name);
    writeFileSync(path, text, { mode: 0o600 });
    return path;
  }

  /** A turn file's text, or null; only the last `maxBytes` of a long log. */
  readTurnFile(turnId: string, name: string, maxBytes = 1_048_576): string | null {
    try {
      const buffer = readFileSync(join(this.turnDir(turnId), name));
      return (buffer.length > maxBytes ? buffer.subarray(buffer.length - maxBytes) : buffer).toString("utf8");
    } catch {
      return null;
    }
  }

  removeTurn(turnId: string): void {
    rmSync(this.turnDir(turnId), { recursive: true, force: true });
  }

  /** Turn folders no conversation names: left by a crash between steps. */
  orphanTurns(live: ReadonlySet<string>): string[] {
    try {
      return readdirSync(this.turnsDir).filter((id) => !live.has(id));
    } catch {
      return [];
    }
  }
}
