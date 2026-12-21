// KAI-193 L1 (M21): pre-lock-safe registration of the Sync group (sync.schema.json). The engine,
// with storage, loads later (daemon.ts); until then every request answers E_NOT_READY.
// sync.hello, sync.pull, sync.push and sync.snapshot are peer-callable rows (L2 serves them to a
// linked peer as role `peer`); the other four are local desktop and CLI rows.
import { kspError } from "@kairos/ksp/ksp";
import { failWith, type HandlerRegistry, type RequestContext } from "../ksp/handlers.js";
import { SyncError, type HelloBody, type SyncEngineImpl } from "./engine.js";
import type { WireChange } from "./store.js";

const KNOWN = new Set(["E_NOT_READY", "E_REFUSED", "E_INVALID_ARGUMENT", "E_IN_PROGRESS", "E_IDEMPOTENCY_CONFLICT"]);

async function guarded<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof SyncError && KNOWN.has(error.code)) return failWith(kspError(error.code as "E_REFUSED", error.message));
    throw error;
  }
}

export function registerSync(handlers: HandlerRegistry, engine: () => Promise<SyncEngineImpl | null>): void {
  const ready = async (): Promise<SyncEngineImpl> => {
    const e = await engine();
    return e ?? failWith(kspError("E_NOT_READY", "sync is unavailable in this kairosd"));
  };
  const writable = (request: RequestContext, type: string): void => {
    if (request.readonly) failWith(kspError("E_PROTOCOL_MAJOR", `${type} requires a compatible writable connection`));
  };
  // R1 M2/M7: the caller's host id comes from L2's authenticated peer context, never the body.
  const peerOf = (request: RequestContext): string | null => request.peer?.host_id ?? null;
  handlers.register("sync.hello", async (request, body) => guarded(async () => (await ready()).serveHello(body as unknown as HelloBody, peerOf(request))));
  handlers.register("sync.pull", async (request, body) => guarded(async () => (await (await ready()).servePull(body as never, peerOf(request))) as object));
  handlers.register("sync.push", async (request, body) => {
    writable(request, "sync.push");
    return guarded(async () => (await ready()).servePush(body as unknown as { host_id?: string; changes: WireChange[] }, peerOf(request)));
  });
  handlers.register("sync.snapshot", async (_request, body) => guarded(async () => (await (await ready()).serveSnapshot(body as never)) as object));
  handlers.register("sync.status", async (_request, body) =>
    guarded(async () => {
      const status = await (await ready()).status();
      const only = typeof body["host_id"] === "string" ? body["host_id"] : null;
      if (only === null) return status;
      return { ...status, peers: (status["peers"] as { host_id: string }[]).filter((p) => p.host_id === only) };
    }),
  );
  handlers.register("sync.catalog", async (_request, body) =>
    guarded(async () => {
      const catalog = await (await ready()).catalog();
      const only = typeof body["project_id"] === "string" ? body["project_id"] : null;
      if (only === null) return catalog;
      return { ...catalog, projects: (catalog["projects"] as { project_id: string }[]).filter((p) => p.project_id === only) };
    }),
  );
  handlers.register("sync.project.add", async (request, body) => {
    writable(request, "sync.project.add");
    return guarded(async () => (await ready()).projectAdd(body as unknown as { command_id: string; project_id: string; preview?: boolean; choices?: { origin_url: string; path: string }[] }));
  });
  handlers.register("sync.project.remove", async (request, body) => {
    writable(request, "sync.project.remove");
    return guarded(async () => (await ready()).projectRemove(body as unknown as { project_id: string }));
  });
}
