import { readFileSync } from "node:fs";

/**
 * The CLI's version, sent in `hello` as `client.version` (M4 section 5.1). An installed runtime carries
 * the version and commit it was built from in this package's manifest (scripts/cli-runtime.mjs); a
 * checkout's manifest says 0.0.0.
 */
export const CLI_VERSION = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;
