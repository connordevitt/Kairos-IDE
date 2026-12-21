// KAI-110 lane 3: pre-lock-safe registration of the project wizard's methods. The service, with
// storage, loads at step 4 (daemon.ts `createProjectSetup`). Roles come from the registry:
// project.choose_path is desktop only; the others are desktop and cli.
import { kspError } from "@kairos/ksp/ksp";
import { failWith, type HandlerRegistry } from "../ksp/handlers.js";
import type { ProjectSetupKsp } from "./ksp.js";

export function registerProjectSetup(handlers: HandlerRegistry, source: () => Promise<ProjectSetupKsp>): void {
  handlers.register("project.discover", async (_request, body) => (await source()).discover(body));
  handlers.register("project.github_check", async (_request, body) => (await source()).githubCheck(body));
  handlers.register("project.choose_path", async (_request, body) => (await source()).choosePath(body));
  handlers.register("project.validate", async (_request, body) => (await source()).validate(body));
  handlers.register("project.repositories", async (_request, body) => (await source()).repositories(body)); // KAI-327
  handlers.register("project.setup", async (request, body) => {
    if (request.readonly) return failWith(kspError("E_PROTOCOL_MAJOR", "project.setup requires a compatible writable connection"));
    return (await source()).setup(body, request.role);
  });
}
