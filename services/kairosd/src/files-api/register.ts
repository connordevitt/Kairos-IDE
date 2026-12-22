// Pre-lock-safe registration of the Files group (draft M17, docs/modules/m17-files.md). The
// service, with storage, loads at step 4 (files-api/service.ts). Roles come from the registry:
// desktop and cli only, no hook grants.
import { kspError } from "@kairos/ksp/ksp";
import { failWith, type HandlerRegistry } from "../ksp/handlers.js";
import type { FilesService } from "./service.js";

export function registerFiles(handlers: HandlerRegistry, service: () => Promise<FilesService>): void {
  handlers.register("file.list", async (_request, body) => (await service()).list(body));
  handlers.register("file.read", async (_request, body) => (await service()).read(body));
  // KAI-122 lane H: a Query; one base64 page of a file's bytes (images, PDF), 25 MiB cap.
  handlers.register("file.read_bytes", async (_request, body) => (await service()).readBytes(body));
  handlers.register("file.stat", async (_request, body) => (await service()).stat(body));
  // KAI-091 lane 9: a Query; it runs only Git reads (diff.ts).
  handlers.register("file.diff", async (_request, body) => (await service()).diff(body));
  // KAI-241: a Query; `fetch` moves origin's remote-tracking refs only (repo-status.ts).
  handlers.register("file.repo_status", async (_request, body) => (await service()).repoStatus(body));
  // KAI-156 lane D: the task's outputs/ folder (outputs.ts). list and read are Queries a phone may send
  // at observe (kairosd confines them to outputs/); open runs /usr/bin/open on this Mac, so it is a
  // receipted Mutation that never comes from a remote device.
  handlers.register("file.outputs.list", async (_request, body) => (await service()).outputsList(body));
  handlers.register("file.outputs.read", async (_request, body) => (await service()).outputsRead(body));
  handlers.register("file.outputs.open", async (request, body) => {
    if (request.readonly) return failWith(kspError("E_PROTOCOL_MAJOR", "file.outputs.open requires a compatible writable connection"));
    return (await service()).outputsOpen(body, request.role);
  });
  // KAI-338: map a chat file link to a Kairos FileRoot (Query) and open/reveal files on this Mac (receipted Mutation).
  handlers.register("file.resolve", async (_request, body) => (await service()).resolve(body));
  handlers.register("file.open", async (request, body) => {
    if (request.readonly) return failWith(kspError("E_PROTOCOL_MAJOR", "file.open requires a compatible writable connection"));
    return (await service()).openFile(body, request.role);
  });
  handlers.register("file.save", async (request, body) => {
    if (request.readonly) return failWith(kspError("E_PROTOCOL_MAJOR", "file.save requires a compatible writable connection"));
    return (await service()).save(body, request.role);
  });
}
