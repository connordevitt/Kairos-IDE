// @kairos/cli: the `kairos` command line over KSP (outline 1.10).
export const packageName = "@kairos/cli";
export { run, USAGE, type RunContext } from "./cli.js";
export { EXIT, OUTCOME_CODES, KspRequestError, TransportError, describeError, isRetryable, type ExitCode } from "./errors.js";
export { Journal, JOURNAL_RETENTION_MS, factRedacted, redact, restore, type JournalEntry } from "./journal.js";
export { runMutation, resendMutation, receiptOf, commandIdFrom, DEFAULT_RETRIES, DEFAULT_TIMEOUT_MS, type RunResult, type DaemonReceipt } from "./runner.js";
export { resolveEndpoint, readToken, EndpointError, type Endpoint } from "./endpoint.js";
export { open, type Connection, type RuntimeAuth } from "./connect.js";
export { attach, tapEvents, MAX_INPUT_PAYLOAD } from "./attach.js";
export { createBody, providerCreateBody, parseEnv } from "./bodies.js";
export { formatStatus } from "./status.js";
export { exitFor, receiptLines } from "./render.js";
export { parseArgs, UsageError } from "./args.js";
export { SCOPES, agentIdentity, contextText, ensureLines, placeBody, placementExit, placementLines, reportAuth, scopeOf, targetFor, type AgentIdentity, type Scope } from "./data.js";
export { LIBRARY_USAGE, artifactLine, libraryLines, linkLine, validationLines } from "./library.js"; // KAI-115
export { CANVAS_USAGE, AWAIT_SLICE_MS, agentName, canonicalArtifact, canvasKeyOf, nextStep } from "./canvas.js"; // KAI-116
export { SCHEDULE_USAGE, SCHEDULE_LAUNCH_OPTIONS, scheduleLines, whenText } from "./schedule.js"; // KAI-128
export { NOTIFY_USAGE, NOTIFY_FILE_MAX_BYTES, notifyFields, notifyLines, parseAutoClear, readNotifyFile } from "./notify.js"; // KAI-156, KAI-231
// KAI-193 L6: the CLI across your Macs.
export { ACROSS_MACS_HELP, activityLine, agentHostLine, countActivity, hostOf, hostText, launchRefusal, mirroredSessionRow, onHost, ownerInner, ownerResult, pickHost, reportedState, seenText, type HostTag } from "./hosts.js";
export { OWNER_CODES, explainError, ownerUnavailableText } from "./errors.js";
export { elsewhereLines } from "./approvals.js";
export { listLines as peerListLines } from "./peer.js";
