// M21 section 6 KSP handlers (KAI-193 lane L2): peer.list, peer.github, peer.configure,
// peer.join_request, peer.join_approve, peer.join_deny, peer.revoke. The registry already makes
// every peer.* row desktop and cli only (never remote, never peer-callable); the role checks here
// are a second wall, as in remote/register.ts. Pre-lock-safe: the service exists only after
// storage opens at startup step 4, so each handler awaits it.
import { kspError } from "@kairos/ksp/ksp";
import { failWith, type HandlerRegistry, type RequestContext } from "../../ksp/handlers.js";
import type { PeerService } from "./service.js";
import { THIS_HOST, THIS_HOST_PLURAL } from "@kairos/domain/host";

function local(request: RequestContext, write: boolean): string {
  if (request.role !== "desktop" && request.role !== "cli") return failWith(kspError("E_ROLE_FORBIDDEN", `only this ${THIS_HOST}'s desktop and cli manage sync with other ${THIS_HOST_PLURAL}`));
  if (write && request.readonly) return failWith(kspError("E_PROTOCOL_MAJOR", "sync settings need a compatible writable connection"));
  return request.role;
}

export function registerPeer(handlers: HandlerRegistry, service: () => Promise<PeerService>): void {
  handlers
    .register("peer.list", async (request, body) => {
      local(request, false);
      return (await service()).list(body["refresh"] === true);
    })
    .register("peer.github", async (request) => {
      local(request, false);
      return { github: await (await service()).github(true) };
    })
    .register("peer.configure", async (request, body) => {
      const role = local(request, true);
      return (await service()).configure(body, role);
    }, { serial: true })
    .register("peer.join_request", async (request, body) => {
      const role = local(request, true);
      return (await service()).joinRequest(body, role);
    }, { serial: true })
    .register("peer.join_approve", async (request, body) => {
      const role = local(request, true);
      return (await service()).decide("peer.join_approve", body, role);
    }, { serial: true })
    .register("peer.join_deny", async (request, body) => {
      const role = local(request, true);
      return (await service()).decide("peer.join_deny", body, role);
    }, { serial: true })
    .register("peer.revoke", async (request, body) => {
      const role = local(request, true);
      return (await service()).revoke(body, role);
    }, { serial: true });
}
