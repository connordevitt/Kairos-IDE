// @kairos/remote: the Tailscale adapter of KAI-094 (strategy section 6.1). kairosd uses it to
// find the CLI, read node and Serve state, publish its loopback gateway with a foreground
// `tailscale serve`, resolve peers, and build the onboarding checklist. Node built-ins only.
export const packageName = "@kairos/remote";

export { RemoteError, isRemoteError, redact, type RemoteCode } from "./errors.js";
export { nodeRunner, spawnRunner, type RunResult, type Runner, type Spawn } from "./runner.js";
export { APP_BINARY, isAppVariant, locateTailscale, parseVersion, type TailscaleBinary } from "./locate.js";
export { parseStatus, readStatus, type TailscaleStatus } from "./status.js";
export { isDesktopOs, parseDevices, readDevices, type TailnetDevice, type TailnetDevices } from "./devices.js";
export { normalizeTarget, parseServe, readServe, startServe, type ServeRoute, type ServeSession } from "./serve.js";
export { parseWhois, whois, type WhoisResult } from "./whois.js";
export { TAILSCALE_APP_ID, preflight, type Check, type CheckId, type Fix, type PreflightInput } from "./preflight.js";
export { quoteBigIntegers } from "./json.js";
export { NODE_NAME, SSH, controlDir, isNodeName, runOnNode, shellQuote, sshCommand, sshOptions } from "./nodes/ssh.js";
export { NOT_ALLOWED, SCREENS_SCRIPT, SCREEN_SHARING_PORT, listScreens, parseScreens, passwordNote, type NodeScreen } from "./nodes/screens.js";
export { DISCOVER_TIMEOUT_MS, MAX_ALIASES, desktopFor, jumpHost, readAliases, resolveAliases, type SshTarget } from "./nodes/discover.js";
export { SAMPLE_COMMAND, SampleReader, parseSample, type NodeSample } from "./nodes/sample.js";
export { FACTS_TIMEOUT_MS, NO_FACTS, PROBE_TIMEOUT_MS, STATUS_COMMAND, parseFacts, probeNode, readFacts, sshFailure, type NodeFacts } from "./nodes/status.js";
export {
  DEFAULT_JOB_TIMEOUT_S, MAX_JOB_TIMEOUT_S, MAX_LISTED_JOBS, NodeError, cancelJob, commandText, followJob, isJobName, isProxyUrl, isQueuePath,
  listJobs, nodeConfigPath, nodeTerminalArgv, queueJobFile, linkedNodes, readNodeConfig, submitJob, writeNodeConfig,
  type Followed, type JobRequest, type JobState, type NodeConfig, type NodeErrorKind, type NodeJob, type NodeStreams,
} from "./nodes/jobs.js";
export { pullFromNode, pushToNode, type CopyProgress } from "./nodes/copy.js";
export { ACCOUNTS_TIMEOUT_MS, accountsCommand, nodeSignInArgv, parseAccounts, readNodeAccounts, type NodeAccountsOptions, type NodeAccountsRead } from "./nodes/accounts.js";
