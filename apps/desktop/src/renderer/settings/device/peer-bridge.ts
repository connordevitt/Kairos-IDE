// KAI-306: another computer's settings over the peer link. Settings reads and writes go to that
// computer's kairosd through `owner.request` (M21 section 8); nothing else does, so a card can never show
// this computer's data as the other one's.
import { remoteHost } from "@kairos/domain/host";
import { BridgeError, type KairosBridge } from "../../bridge.js";
import { uuidv7 } from "../../uuid.js";

const FORWARDED: ReadonlySet<string> = new Set(["settings.get", "settings.update"]);

export function peerSettingsBridge(bridge: KairosBridge, hostId: string, label: string): KairosBridge {
  const refuse = (what: string) => Promise.reject(new BridgeError("E_UNAVAILABLE", `${what} is not available for ${label} from this ${remoteHost()}`, false));
  return {
    daemon: { status: () => refuse("The coordinator's state"), ensureStarted: () => refuse("Starting the coordinator") },
    security: { report: () => refuse("The security report") },
    ksp: {
      call: (type, body) => {
        if (!FORWARDED.has(type)) return refuse(type);
        const given = (body as { command_id?: unknown }).command_id;
        return bridge.ksp.call("owner.request", { command_id: typeof given === "string" ? given : uuidv7(), host_id: hostId, type, body });
      },
      beginLoad: () => refuse("A live list"),
      onEvent: () => () => undefined,
      openTerminal: () => refuse("A terminal"),
    },
  };
}

/** Why the other computer's settings cannot be shown or changed now, in a sentence that says what to do. */
export function peerProblem(error: unknown, label: string): string {
  const e = error as { code?: unknown; message?: unknown };
  const message = typeof e?.message === "string" ? e.message : String(error);
  if (e?.code === "E_OWNER_UNAVAILABLE") return message;
  // Its kairosd is older than this feature, so it does not answer these two rows to another computer.
  if (e?.code === "E_ROLE_FORBIDDEN" || e?.code === "E_UNKNOWN_TYPE") return `Update Kairos on ${label} to see and change its settings from here.`;
  return message;
}
