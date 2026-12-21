// Pre-lock-safe registration of the Vault group (KAI-298). The service loads with storage
// (vault/service.ts). Roles come from the registry rows and are checked again by the service:
// reveal and every value write are desktop-only; unlock, lock, and audit are desktop and cli;
// status, list, exec, and request also serve an agent's report token, confined to its project.
import { kspError } from "@kairos/ksp/ksp";
import { failWith, type HandlerRegistry, type RequestContext } from "../ksp/handlers.js";
import type { VaultService } from "./service.js";
import { THIS_HOST } from "@kairos/domain/host";

/** Rows that change the vault file (exec and reveal append to its audit log). */
const WRITES = new Set(["vault.set", "vault.delete", "vault.reveal", "vault.import_env", "vault.configure", "vault.unlock", "vault.lock", "vault.exec", "vault.request", "vault.dismiss_request"]);

export const VAULT_TYPES = [
  "vault.status",
  "vault.list",
  "vault.set",
  "vault.delete",
  "vault.reveal",
  "vault.import_env",
  "vault.configure",
  "vault.unlock",
  "vault.lock",
  "vault.exec",
  "vault.request",
  "vault.dismiss_request",
  "vault.audit",
] as const;

export function registerVault(handlers: HandlerRegistry, service: () => Promise<VaultService>): void {
  const rows: Record<(typeof VAULT_TYPES)[number], (s: VaultService, request: RequestContext, body: Record<string, unknown>) => Promise<object>> = {
    "vault.status": (s, r, b) => s.status(r, b),
    "vault.list": (s, r, b) => s.list(r, b),
    "vault.set": (s, r, b) => s.set(r, b),
    "vault.delete": (s, r, b) => s.delete(r, b),
    "vault.reveal": (s, r, b) => s.reveal(r, b),
    "vault.import_env": (s, r, b) => s.importEnv(r, b),
    "vault.configure": (s, r, b) => s.configure(r, b),
    "vault.unlock": (s, r, b) => s.unlock(r, b),
    "vault.lock": (s, r, b) => s.lock(r, b),
    "vault.exec": (s, r, b) => s.exec(r, b),
    "vault.request": (s, r, b) => s.request(r, b),
    "vault.dismiss_request": (s, r, b) => s.dismissRequest(r, b),
    "vault.audit": (s, r, b) => s.audit(r, b),
  };
  for (const type of VAULT_TYPES) {
    const run = rows[type];
    handlers.register(type, async (request, body) => {
      if (request.role === "remote" || request.role === "peer") return failWith(kspError("E_ROLE_FORBIDDEN", `the vault is never reachable from a paired device or another ${THIS_HOST}`));
      if (WRITES.has(type) && request.readonly) return failWith(kspError("E_PROTOCOL_MAJOR", `${type} requires a compatible writable connection`));
      return run(await service(), request, body);
    });
  }
}
