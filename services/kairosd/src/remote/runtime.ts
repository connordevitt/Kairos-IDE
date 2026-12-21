// M12's step-4 entry: everything remote access needs once storage opens. kairosd imports this
// lazily (like launch and cleanup), so a kairosd that loses the singleton lock never loads it.
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

export { loadTailscaleAdapter } from "./adapter.js";
export { environmentIdFor } from "./crypto.js";
export { RemoteService } from "./service.js";
export { REMOTE_STORE_MODULE, RemoteStore } from "./store.js";

/**
 * The PWA the gateway serves. In the daemon payload, assemble-daemon-payload copies lane C's build
 * to `remote-web/` beside kairosd's package. In a source checkout, kairosd runs from
 * services/kairosd/dist, so the build is apps/remote-web/dist. The payload copy wins.
 */
export const DEFAULT_REMOTE_WEB_DIR = [
  fileURLToPath(new URL("../../remote-web/", import.meta.url)),
  fileURLToPath(new URL("../../../../apps/remote-web/dist/", import.meta.url)),
].find((dir) => existsSync(dir)) ?? fileURLToPath(new URL("../../remote-web/", import.meta.url));

// M21 (KAI-193 lane L2): the peer service, loaded with remote access.
export { cliTailnetSource } from "../launch-devices.js";
export { PeerDiscovery } from "./peer/discovery.js";
export { GithubIdentity, ghGithubSource } from "./peer/github.js";
export { PeerService } from "./peer/service.js";
export { PEER_STORE_MODULE, PeerStore } from "./peer/store.js";
export { PeerSocket } from "./peer/socket.js";
export { LentGithub } from "./peer/link-setup.js";
