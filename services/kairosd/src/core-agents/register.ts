// KSP registration for the core agents (KAI-103): `settings.get` and `settings.update` (Focus Queue's
// Settings › Core agents, read and written by the desktop Settings sheet) and `prompt.record` (the
// prompt a New Task or New Agent sheet launched with, plus its Advanced features choice).
// Settings need no storage, so they answer in every daemon state; prompt.record waits for step 4.
import { kspError } from "@kairos/ksp/ksp";
import { failWith, KspFailure, type HandlerRegistry } from "../ksp/handlers.js";
import type { CoreAgents } from "./index.js";
import { readCoreSettings, SETTING_KEYS, updateCoreSettings } from "./settings.js";

function mapped(error: unknown): never {
  if (error instanceof KspFailure) throw error;
  const e = error as { code?: unknown; message?: string };
  if (typeof e.code === "string" && e.code.startsWith("E_")) return failWith(kspError(e.code as never, e.message ?? e.code));
  throw error;
}

const view = (support: string) => {
  const { malformed, ...settings } = readCoreSettings(support);
  return { settings, malformed };
};

/**
 * KAI-161 (the maintainer, 2026-12-17): paired devices with operate access may change any known
 * CoreSettings key (observe and respond devices are refused by KSP's remote_access check with
 * E_ACCESS_LEVEL). Paired devices at observe and up read all CoreSettings.
 */
export const REMOTE_WRITABLE_SETTINGS: readonly string[] = SETTING_KEYS;
export const REMOTE_READABLE_SETTINGS: readonly string[] = SETTING_KEYS;

export function registerCoreAgents(
  handlers: HandlerRegistry,
  support: string,
  agents: () => Promise<CoreAgents>,
  onChanged?: (body: { settings: ReturnType<typeof readCoreSettings> extends infer T ? Omit<T, "malformed"> : never; malformed: boolean }) => void,
): void {
  handlers.register("settings.get", async () => view(support));
  handlers.register("settings.update", async (request, body) => {
    if (request.readonly) return failWith(kspError("E_PROTOCOL_MAJOR", "settings.update requires a compatible writable connection"));
    const raw = body["changes"];
    // M4-C12: unknown fields are ignored at every depth, so a key this build does not know is dropped.
    const changes = typeof raw === "object" && raw !== null && !Array.isArray(raw)
      ? Object.fromEntries(Object.entries(raw).filter(([key]) => (SETTING_KEYS as string[]).includes(key)))
      : null;
    if (changes === null || Object.keys(changes).length === 0) {
      return failWith(kspError("E_INVALID_ARGUMENT", "changes must name at least one known setting"));
    }
    try {
      updateCoreSettings(support, changes);
    } catch (error) { return mapped(error); }
    const next = view(support);
    try { onChanged?.(next); } catch { /* Broadcast failures never fail the saved write. */ }
    return next;
  });
  handlers.register("prompt.record", async (request, body) => {
    if (request.readonly) return failWith(kspError("E_PROTOCOL_MAJOR", "prompt.record requires a compatible writable connection"));
    // A paired phone (role remote, Respond and up; scoped by task in remote/scope.ts) records the
    // prompt of a task it created, so New Task names blank fields the same way there (KAI-094 round 2).
    if (request.role !== "desktop" && request.role !== "cli" && request.role !== "remote") return failWith(kspError("E_ROLE_FORBIDDEN", "only desktop, cli, and paired devices record a user's prompt"));
    try {
      return await (await agents()).record(body, request.role);
    } catch (error) { return mapped(error); }
  });
}
