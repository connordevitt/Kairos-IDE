# M12: Remote access

**Status:** Contract and first build, 2026-11-27 (KAI-094 lane A2). Outline 4.7 started early by the maintainer's 2026-11-27 request (KAI-094 decision D1); the remote gate (pairing, per-workspace authorization, revocation) still runs at 4.8. Every threshold is `[Proposed]` unless marked `[MP]`, and none is a measurement.

**Authority.** The [master plan](../technical-design-master-plan.md) wins over this file until amended. The design and the frozen interface come from the KAI-094 strategy (task folder `evidence/tailscale-strategy.md`, sections 2, 5, and 6); the KAI-094 lead applies its section 8 master plan edits. This file records what the build does and the choices it made inside that contract.

**Consumers.** The desktop Remote access panel (KAI-094 lane B) reads `remote.status`, `remote.state`, and the `device.*` rows. The phone PWA (`apps/remote-web`, lane C) speaks the gateway routes of section 6 and KSP role `remote`. `kairos remote ...` (section 8) is the CLI. Lane A1's `packages/remote` is the Tailscale adapter behind section 4.

**Platform scope (the maintainer, 2026-11-06).** macOS only until Phase P. Keep-awake uses `/usr/bin/caffeinate`; the adapter finds Homebrew, App Store, and standalone Tailscale.

## 1. Purpose

M12 lets the user reach Kairos from their own phone or laptop over their tailnet. Three rules carry the module:

1. **Tailscale is the route, never the login.** A device pairs once with a one-time code and proves a non-extractable P-256 key on every connection. The Tailscale identity header only narrows who may try (owner-only by default).
2. **Loopback only.** `kairosd` binds the gateway to `127.0.0.1:<ephemeral>` and lets a foreground `tailscale serve --https=<port>` publish it, so Tailscale owns TLS and certificates. Nothing binds `0.0.0.0` or a tailnet address.
3. **Saved intent is not health.** The switch is what the user chose. A failing check changes the live line and the checklist, never the switch, so a broken route never stops the user turning remote off.

## 2. Owned state

| State | Location | Phase |
|---|---|---|
| `remote_settings` (one row: enabled, HTTPS port, owner-only, keep-awake, CT notice acknowledged) | `kairos.db`, migration `0012-remote-access` | 4.7 |
| `devices` (label, public JWK, RFC 7638 thumbprint, access, project scope, Tailscale login, last seen, revoked) | Same | 4.7 |
| `pairing_offers` (SHA-256 of the code, access, scope, expiry, failed tries, state) | Same | 4.7 |
| `device_settings` (one row per device: its last reported settings, the changes waiting for it, a revision; section 14) | Same, migration `0031-device-settings` | KAI-306 |
| Challenges (60 s) and tickets (30 s, single use) | `kairosd` memory only; a restart drops them, and the phone asks again | 4.7 |
| `environment_id` | Derived: a version-8 UUID from SHA-256 of `kairos-remote-environment:` plus the install ID. Stable per install, reveals nothing of the install ID | 4.7 |

No secret is stored. A code exists only in the `device.pair_begin` answer; the database holds its hash. A device row holds only a public key. Event payloads carry neither a key, a code, nor a hash.

**Semantic events** (one per mutation, M5 conventions): `remote.configured` (aggregate `remote`, id `environment_id`), `pairing.opened` and `pairing.closed` (aggregate `pairing_offer`), `device.paired`, `device.updated`, `device.revoked` (aggregate `device`), and `device.settings_updated` (aggregate `device`; the names of the changed settings, never a value).

## 3. Code layout

| File | Role |
|---|---|
| `services/kairosd/src/remote/store-module.ts` | Storage handler module: the P3 transactions and reads of section 2 |
| `services/kairosd/src/remote/store.ts` | Receipted mutations over it (`ksp/receipted.ts`), pairing codes, views |
| `services/kairosd/src/remote/crypto.ts` | Codes, RFC 7638 thumbprints, P1363 signature checks, `environment_id` |
| `services/kairosd/src/remote/service.ts` | Lifecycle (section 5), device grants, revocation, `remote.state` |
| `services/kairosd/src/remote/gateway.ts`, `websocket.ts` | HTTP filters and routes (section 6), the minimal RFC 6455 server |
| `services/kairosd/src/remote/scope.ts` | Project scope (section 7.3) |
| `services/kairosd/src/remote/register.ts` | KSP handlers for `remote.*` and `device.*` |
| `services/kairosd/src/remote/adapter.ts` | The strategy section 6.1 adapter interface; binds `@kairos/remote` when installed |
| `services/kairosd/src/ksp/server.ts` | Gateway connections: device binding, remote hello, per-request checks |
| `apps/cli/src/remote.ts` | `kairos remote ...` |

Everything under `remote/` loads at startup step 4 with storage (`remote/runtime.ts`), so a `kairosd` that loses the singleton lock never loads it.

## 4. Tailscale adapter seam

`kairosd` uses the adapter only through `TailscaleAdapter` (`locate`, `readStatus`, `readServe`, `startServe`, `preflight`, `redact`), with strategy section 6.1's types. The daemon option `remoteAdapter` injects a fake in tests; otherwise `loadTailscaleAdapter` imports `@kairos/remote`. Without the package, every check after a failing `tailscale_installed` is `skipped`, and remote access stays `degraded` with the switch on.

The CLI runs only on a user's request or while remote access is on (strategy section 1 lesson 3): every 30 s while on, and on `remote.status` at most once per 10 s while off.

## 5. Lifecycle

Strategy section 6.4, as built:

1. **Enable** saves intent (`remote.configure`, receipted) and answers at once with phase `starting`; the rest runs in the background and each change pushes `remote.state`.
2. **Preflight**: the adapter's nine checks. Any failure, or no MagicDNS name: no gateway, no Serve, phase `degraded`, and the 30 s recheck retries.
3. **Gateway** listens on `127.0.0.1:0` (`gateway_listening`).
4. **Serve**: `startServe(port, "http://127.0.0.1:<gateway>")`, foreground, so tailscaled deletes the route if `kairosd` dies (`route_published`).
5. **Self-probe**: `GET https://<dns>:<port>/.well-known/kairos` must return this install's `environment_id` (`route_reachable`). Then phase `on`.
6. **While on**: preflight every 30 s; the first tick after a wake or network change catches it. A Serve exit goes `degraded` and restarts after 1, 2, 5, 10, then 30 s.
7. **Keep-awake** (setting): `/usr/bin/caffeinate -i -w <kairosd pid>` while the gateway runs; it also ends if `kairosd` dies.
8. **Disable**: phase `stopping`, Serve stopped, every WebSocket closed with 1001, gateway closed, keep-awake ended, phase `off`.

A port or owner-only change while running rebuilds from the gateway up. `kairosd` stop runs the same teardown.

## 6. Gateway HTTP

Filters on every request, in order: `Host` (or `X-Forwarded-Host`; the peer is always loopback) equals `<dns-name>:<port>`, else 421; `Tailscale-User-Login` present and, when owner-only, equal to this Mac's login, else 403 with an HTML page saying why; POST and WebSocket upgrade need `Origin` equal to `https://<dns-name>:<port>` or to a Kairos app origin (`APP_ORIGINS`: `tauri://localhost`, the native iOS app's webview), else 403; a refusal's trace names the Origin. Every response carries the strategy's CSP, `Referrer-Policy: no-referrer`, and `X-Content-Type-Options: nosniff`; API responses carry `Cache-Control: no-store`. POST bodies must be `application/json`, at most 16 KiB.

| Route | Answers |
|---|---|
| `GET /.well-known/kairos` | `{ service: "kairos", environment_id, protocol }` |
| `GET /`, `/pair` | `index.html` from the web directory |
| `GET /assets/*`, `/icons/*`, `/manifest.webmanifest`, `/sw.js` | Files from the web directory; `realpath` on both sides, so neither `..` nor a symlink leaves it |
| `POST /api/pair` `{ code, public_key_jwk, label }` | 200 `{ device_id, access, project_scope }`; 400 `E_PAIRING_INVALID`; 410 `E_PAIRING_EXPIRED` (expired, used, cancelled, or burned); 429 after 20 failures in a minute, gateway-wide |
| `POST /api/challenge` `{ device_id }` | `{ challenge, expires_at }`, 60 s; 401 `E_DEVICE_REVOKED` or `E_PAIRING_INVALID` |
| `POST /api/ticket` `{ device_id, challenge, signature }` | `{ ticket, expires_at }`, 30 s, single use. A challenge is spent by its first attempt, right or wrong |
| `GET /ksp` (WebSocket) | Subprotocols `kairos.ksp.v1` and `kairos.ticket.<ticket>`; the server selects `kairos.ksp.v1`. 401 for a spent, expired, or revoked ticket; 429 past 8 per device or 32 in all |

**Native app (CORS).** The iOS app (KAI-094 lane D) is not served by the gateway, so its POSTs are cross-origin. `/api/*` answers carry `Vary: Origin` and, for an app origin only, `Access-Control-Allow-Origin: <that origin>`, errors included, so the app reads the gateway's error. `OPTIONS /api/*` passes the Host and owner filters, then answers 204 (`Allow-Methods: POST`, `Allow-Headers: Content-Type`, `Max-Age: 600`) only for an app origin asking for POST with at most `Content-Type`; anything else is 403 with no CORS header. No wildcard and no `Allow-Credentials`: the gateway uses no cookies.

Challenge and ticket requests are limited to 60 per device per minute `[Proposed]`. The web directory is `KAIROS_REMOTE_WEB_DIR`, else `remote-web/` beside the `kairosd` payload (`services/kairosd/remote-web/` in a checkout); the lead's packaging step puts lane C's build there.

**Signature.** ECDSA P-256 SHA-256, IEEE P1363 (64 bytes, base64url), over the UTF-8 bytes of `"kairos-remote-v1\n" + origin + "\n" + device_id + "\n" + challenge`. `origin` is always the gateway origin `https://<dns-name>:<port>`, never the page's: the native app's page is `tauri://localhost` and it still signs the gateway origin. Shared vectors: `packages/ksp/test/fixtures/remote-signature-vectors.json`.

**WebSocket.** Binary, close, and ping/pong only; no extensions. Client frames must be masked. Each message carries whole KSP frames, byte-identical to `ksp.sock`; a message that splits a frame closes with 1002, a text message with 1003, and one over a KSP frame at the binary limit with 1009. The gateway pings every 30 s and drops a peer silent for 60 s. Backpressure runs both ways between the TCP socket and the in-process duplex. A revoked device's sockets close with 4401. A `device.update` that changes a device's access or project scope closes its sockets with 4409 "grant changed" (a label edit closes nothing): the phone reconnects at once with no backoff step, reads its new grant from `remote.whoami`, and reloads its lists (KAI-094 lane D round 3). kairosd already enforces the new grant on the old connection; the close is how the phone learns it within a second.

## 7. KSP surface

### 7.1 The `remote` role

A gateway connection is bound to one device. Its `hello` must say role `remote` with the connection's ticket as `token`; `ksp.token`, a runtime token, or another role is refused and closes. The local endpoint never accepts `remote` (`E_ROLE_FORBIDDEN`), because `remote` is not in `messages.json` `roles`: it is granted per row by `remote_access`.

Each request then passes, in order: the device grant is live (else `connection.error` `E_DEVICE_REVOKED` and close), the row's `remote_access` is not null (else `E_ROLE_FORBIDDEN`), the device's access is at least that level (else `E_ACCESS_LEVEL` with `details { needed, access }`), and project scope (section 7.3). Refusals keep the connection. The grant is read on every request and push, so `device.update` applies to live connections at once. A binary `terminal.input` frame below `operate` is dropped and traced: it has no request id to answer.

| Level | Rows |
|---|---|
| `observe` | `hello`, `remote.whoami`, `project.list`, `task.list`, `task.get`, `agent.get`, `attention.list`, `session.list`, `session.attach`, `terminal.snapshot`, `terminal.ack`, `event.subscribe`, `usage.query`, `library.list` ([M7](m7-library.md) section 5, KAI-115), `file.outputs.list` and `file.outputs.read` (a task's `outputs/` folder, read-only, [M17](m17-files.md) section 8.3, KAI-156 lane D), `settings.get` (every setting since KAI-161), `settings.device.report` (the phone's own settings, always for its own record; section 14), `file.diff` (an agent's changed files and one file's base and work texts, read-only Git; the phone's Review tab, KAI-186), `qchat.get` (a task's Orchestrator chat; the Agent tab's session grid, KAI-186), `models.list` (the provider CLIs' model names and efforts, for New Task's menus; no project data, KAI-242) |
| `respond` | `attention.set` op `acknowledge`, `status.feedback`, `task.create` in a project of the device's scope (KAI-094 lead, 2026-12-02), `prompt.record` for a task in scope (New Task's naming and extraction, KAI-094 round 2) |
| `operate` | `lease.acquire`, `terminal.input`, `terminal.resize`, `session.create`, `session.resume`, `session.terminate`, `task.update` except a close to `resolved` or `cancelled`, which runs cleanup and stays desktop-only (`E_ACCESS_LEVEL`; KAI-094 lead, 2026-11-30), `settings.update` (any setting; the maintainer, 2026-12-17, KAI-161), `settings.device.get` and `settings.device.update` (any paired device's settings; section 14) |
| null | Everything else, including every `remote.*` and `device.*` row but `remote.whoami`, `cleanup.*`, `workspace.*`, `repository.configure`, `project.create`, `project.add_repository`, the project wizard's `project.setup`, `project.discover`, `project.github_check`, `project.validate`, `project.choose_path`, `data.*`, `context.read`, `placement.resolve`, `usage.record`, `agent.report` |

Client-bound events a remote reader may receive are `observe`; `remote.state` is null. The registry's parity check refuses a non-null level on any `remote.*` or `device.*` row but `remote.whoami`, and refuses `remote` in a row's `roles`.

**Approve, deny, answer (KAI-094 lead, 2026-11-27).** There is no remote answer operation (`approval.answer`, ECX-030, is for the local CLI only). The `respond` level acknowledges (`attention.set` op `acknowledge`, M20 section 4) and sends status feedback; an approval or question is answered in the agent's terminal by an `operate` device under a writer lease. `attention.set` op `raise` stays hook only and unregistered. A structured approval answer is a follow-up outside KAI-094.

**The phone's screens (KAI-094 lane D round 2, 2026-12-02).** The native app and the PWA read the device's level from `remote.whoami` and hide what it cannot do, leaving one line such as "Needs Operate access: change it under Devices on your Mac." kairosd stays the gate.
- **Agent view.** Status and the latest summary (activity or completion) with source and age; the agent's open attention with Dismiss (`respond`); the terminal, which opens read-only and never asks for the writer lease by itself. With `operate`: "Send to agent" types the message plus Enter under the writer lease (`lease.acquire` with `takeover: false`, then `terminal.input`; a lease held elsewhere offers Take over), and Take control gives the terminal the keyboard for raw keys. The Chat | Terminal switch (KAI-158) shows the desktop's Chat view instead: read-only below `operate`, and it never resizes the PTY; Settings › Appearance › Agent view sets this phone's default. The first line is the screen's own top bar: back, the task's name and the agent's name, and an up arrow. The arrow, or a swipe up on the status block, folds it into a one-line strip, as scrolling the text does; a tap or a swipe down on the strip shows it again.
- **New task.** The desktop's own New Task sheet (`NewTaskSheet`) for the selected project, the same fields and flow (the maintainer, 2026-12-02). Without a launch it sends `task.create` and `prompt.record` (`respond`); with "Launch an agent now" (`operate`) it sends the placed `session.create` (`placement { project_id, prompt }`, which a scoped device may send for a project in its scope) and saves the typed fields with `task.update`. Below `operate` the launch toggle is replaced by the line saying why.
- **New agent** (round 3). Each task card offers the desktop's New Agent sheet (`NewAgentSheet`, the same launch form: provider, binary or command, model, effort, "Start the agent with this prompt") to an `operate` device; below it, a card with no agents says why. On the phone the sheets fill the visible area above the keyboard, their pickers stack in one column, and Cancel and Create stay pinned at the bottom.
- **Access changes** (round 3). A changed grant on the Mac reaches the phone within a second through the 4409 close (section 6, WebSocket); a foreground probe and Settings › Check connection also apply a `remote.whoami` that differs. The check runs on its own short socket (hello `client` name `kairos-ios-check`: three `remote.whoami`, then close, no subscription), so kairosd's log does not show it as a dropped control connection.
- **Reconnects.** iOS cuts a backgrounded app's sockets, so the control connection reconnects often. A call made while it reconnects waits for it (up to 15 s, nudging the retry) instead of failing at once. On return to the foreground the app probes the open connection with `remote.whoami` (5 s) and replaces one that does not answer. A resumed connection replays events rather than starting a new load, so a screen whose read failed during a gap reads again when the link is back.

### 7.2 Local rows (roles `desktop`, `cli`)

| Type | Class | Notes |
|---|---|---|
| `remote.status` | Query | `RemoteStatus`; refreshes the checklist (bounded while off) |
| `remote.configure` | Mutation | Saves intent; answers `RemoteStatus` plus `receipt` |
| `device.pair_begin` | Mutation | `{ offer_id, code, pair_url, expires_at, receipt }`. `E_REMOTE_OFF` while off; `E_TAILSCALE_UNAVAILABLE` with `details { check }` while not published. A retry with the same `command_id` cannot show the code again and answers `E_PAIRING_INVALID` with `details { offer_id }`: cancel it and begin again |
| `device.pair_cancel` | Mutation | `{ offer_id, state, receipt }` |
| `device.list` | Query | Devices (revoked only with `include_revoked`) with `connected`, and open offers |
| `device.update` | Mutation | Label, access, scope; `E_DEVICE_REVOKED` for a revoked device. A changed access or scope closes the device's live sockets with 4409 |
| `device.revoke` | Mutation | Revokes, then closes the device's live connections; idempotent |

`remote.state` (body `RemoteStatus`) goes to `event.push` connections when phase, URL, or a check state changes, and on pairing and connection-count changes.

### 7.3 Project scope

A device paired for some projects sees only those. A request naming an out-of-scope task, agent, session, attention record, or project answers `E_NOT_FOUND`, so existence is not leaked. `project.list`, `task.list`, `session.list`, and `attention.list` results are filtered; host-scoped attention has no project, so a scoped device does not see it. `task.create` names its project, so a scoped device creating a task in a project outside its scope (or an unknown project) gets `E_NOT_FOUND` before anything is written; `prompt.record` is scoped by its task, `library.list` by its task or, for a project's library, its `project_id` (KAI-115), `file.outputs.list` and `file.outputs.read` by their `task_id` (KAI-156 lane D), and a placed `session.create` by `placement.project_id` when it names no task. `file.diff` is scoped by its workspace root's `agent_id` (KAI-186). `qchat.get` from a scoped device must name a task chat, `task:<KEY>`, scoped by that task (else `E_INVALID_ARGUMENT`); its answer keeps only the fixed `orchestrator` tab and drops the Orchestrator's escalations and `looking`, which span every project. Every other `qchat.*` row stays desktop and cli, so the phone never writes to QChat. `session.create` and `usage.query` from a scoped device must name their task or project (else `E_INVALID_ARGUMENT`), since placement by directory or unfiltered totals would reach every project. The event stream (`event.subscribe`) drops `remote.*`, `device.*`, and `pairing.*` events for every remote device and, for a scoped one, events whose aggregate is not in scope; skipped rows still advance the cursor. `session.state` pushes reach a scoped device only for sessions it has already resolved. An "all" device skips the project checks.

## 8. CLI

```
kairos remote status [--json]
kairos remote enable [--port 8443] [--keep-awake]
kairos remote disable
kairos remote pair [--access observe|respond|operate (default operate)] [--project <id>]... [--no-wait]
kairos remote devices [--all] [--json]
kairos remote revoke <device-id> [--reason <text>]
kairos remote rename <device-id> <label>
```

`enable`, `disable`, `revoke`, and `rename` are journaled, receipted mutations like every CLI command. `pair` is not journaled: the journal stores answers on disk, and the code must never reach a file. A lost `pair` answer means running it again. `pair` waits for the phone by polling `device.list` once a second; Ctrl-C cancels the offer.

## 9. Errors

| Code | Retryable | Meaning |
|---|---|---|
| `E_REMOTE_OFF` | No | Remote access is off; turn it on first |
| `E_TAILSCALE_UNAVAILABLE` | No | A setup check fails; `details.check` names it |
| `E_PORT_IN_USE` | No | The HTTPS port is published by another app |
| `E_PAIRING_INVALID` | No | Wrong code, unknown device, bad signature, or spent challenge |
| `E_PAIRING_EXPIRED` | No | The code expired, was used, cancelled, or burned by five wrong tries |
| `E_DEVICE_REVOKED` | No | The device was revoked; its connections close (4401) |
| `E_ACCESS_LEVEL` | No | The device's level is below the row's `remote_access`; the connection stays |

## 10. Limits

| Limit | Value |
|---|---|
| Pairing code | 40 bits, `XXXX-XXXX` Crockford base32, 10 minutes, single use (strategy section 5) |
| Wrong codes | 5 per open offer burn it; 20 failures per minute gateway-wide answer 429 |
| Challenge / ticket | 60 s / 30 s, single use |
| Challenge and ticket requests | 60 per device per minute `[Proposed]` |
| WebSockets | 8 per device, 32 in all |
| Message size | One KSP frame at the binary limit (8 + 262,180 bytes) |
| Idle expiry | Devices unused 30 days are revoked by an hourly sweep; a connected device counts as used |

## 11. Tests and evidence

| What | Where |
|---|---|
| Registry rows, levels, parity rules, error codes | `packages/ksp/test/remote-contract.test.mjs` |
| Store: receipts, events, code burn, expiry, revoke, sweep, no code at rest | `services/kairosd/test/remote-store.test.mjs` |
| A phone's settings record: reports, waiting changes, the later-change rule, access, validation, revoke and sweep (section 14) | `services/kairosd/test/device-settings.test.mjs`; the phone's side in `apps/desktop/test/device-settings-reporter.test.mjs` |
| Gateway end to end in one kairosd with a fake adapter | `services/kairosd/test/remote-gateway.test.mjs` |
| Signature vectors and key validation | `services/kairosd/test/remote-signature-vectors.test.mjs` |
| CLI, including that the code never reaches the journal | `apps/cli/test/remote-commands.test.mjs` |
| Walkthrough on a throwaway kairosd | `node scripts/qa/remote-access-e2e.mjs` |

Not tested here: a real `tailscale serve` (lane A1's opt-in live test and the lead's end-to-end QA cover it), and `operate` session creation against a live PTY host.

## 12. Open items

- **Real adapter binding.** `loadTailscaleAdapter` imports `@kairos/remote` by name; the lead adds the workspace dependency when lane A1 lands.
- **Payload.** The `remote-web/` packaging step is the lead's.
- **Default access** for new pairings is `operate` (the maintainer, 2026-12-07, KAI-159; it was `respond`): the desktop's Pair a device window starts on Operate and `kairos remote pair` defaults to it. Existing devices keep their level. Starting agents from a phone is decided (KAI-094 lead, 2026-12-02): `session.create` stays `operate`, and the phone's New task offers it to `operate` devices.

## 13. Cluster nodes over SSH (KAI-191)

A **node** is a computer Kairos reaches only over SSH. It usually sits behind a tailnet desktop, its **gateway**, and has no internet of its own. Unless the user installs Kairos on it and links it (**A Kairos on the node**, below), it is neither a remote device (sections 3 to 5) nor a peer (M21). The maintainer, 2026-12-17.

**Finding nodes.** Kairos reads the `Host` aliases in `~/.ssh/config` and asks `ssh -G <alias>` what each one means. An alias whose `ProxyJump` leads to a tailnet desktop is a node behind it. An alias whose `HostName` is that desktop is the desktop itself, unless another alias only uses it as a jump. Patterns (`*`, `?`, `!`) are skipped. Nothing is written to the SSH config, so adding a node means adding a `Host` there. `launch.devices` lists them as `nodes` under their desktop.

**SSH.** Every call is `/usr/bin/ssh` with `BatchMode=yes` (it never asks for a password), the alias as one argument that cannot start with a dash, and one shared connection per node (`ControlMaster`), so a reading costs no new handshake. Kairos stores no key and no password. It does exactly what the user's own `ssh <alias>` may do. Every request that reaches a node (`node.status`, `node.screen.open`, `capacity.get { node }`, a launch) names a `Host` from the SSH config, so no request can make this Mac dial any other address. Each call leads its own process group, so killing it also ends the `ssh` it started for the gateway, and nothing outlives kairosd's stop.

**Launching.** `provider_options.node` names the node. It is kept with the launch, so a resume or a Relaunch uses it again; a relaunch that names another node replaces it, and `node: null` launches with none. The node must be a `Host` in the SSH config when the launch starts, or it is refused before anything runs. New Task and New Agent list the nodes indented under their gateway, and one line under the box says where the work runs. `kairos session create` and `kairos schedule add` take `--node`.

| Launch | Runs on | How it uses the node |
|---|---|---|
| An agent (Claude, Codex and others) | This Mac: it needs the internet and the user's sign-ins | `KAIROS_NODE` is set, and its brief says to run builds, test suites and VMs with `kairos node run` |
| A terminal (provider `generic`) | The node, through `ssh -tt` | The shell or command itself runs there |

**A Kairos on the node.** A node can run a Kairos of its own, which keeps its sessions when the connection or the user's Mac goes away. `kairos node link <n>` joins it to the user's Macs over SSH ([M21](m21-multi-host-sync.md) section 6.2). `launch.devices` then gives the node a `link` with its state, and `launch_reason` when a launch cannot run there. While it is null, New Task and New Agent send the launch to the node's Kairos (`owner.request`, M21 section 8), and the sheet says that the agent runs there. Otherwise the table above applies, and the sheet adds why. Agents there need that computer's internet, its web proxy if it uses one (M13 section 6.1), and their own sign-ins there (below).

**Jobs.** `kairos node run [--node <n>] [--name <job>] -- <command>` starts a job, follows its output and exits with its exit code. The job survives a lost connection. `node jobs`, `log`, `cancel`, `push` and `pull` complete it. If the node has a job folder that its owner set up, `kairos node configure <n> --queue <dir>` makes Kairos use it, so that owner's limits hold. Otherwise jobs run from `~/.kairos-node/jobs/`. A job is handed to the queue under a temporary name and then renamed, so the owner's runner never reads half a job. `cancel` only removes a waiting job or ends a job Kairos started.

**Load.** `capacity.get { node }` answers the node's CPU, memory and swap in the same shape as this Mac's. The capacity panel shows the node chosen in the sheet, with its name. One SSH session streams samples while the panel shows, and ends 10 seconds after the last request, so the default app still sends nothing. A node that does not finish the SSH handshake in 5 seconds reads as unreachable (`E_NODE_UNREACHABLE`), and that answer is reused for 10 seconds, so a polling panel does not reconnect every 2 seconds. `live_agent_count` is the number of Kairos jobs running there. macOS samples come from `iostat`, `vm_stat` and `sysctl`, Linux ones from `/proc`.

**Screens.** `node.status` lists what can be shown: the node's Screen Sharing, and any virtual machine whose VNC port listens on the node's loopback. A port counts only when it greets as VNC, and only this account's servers are listed. A VM desktop that `node-desktop.sh` set up counts while its port listens, and Kairos never connects to it to check: TigerVNC counts every connection that does not log in toward blocking the address (5 by default), and every tunnel connection arrives from the same loopback address, so checks would lock the user out. `node.screen.open` listens on a free loopback port here and pipes each connection through `ssh -W` to that port on the node's loopback, so nothing listens on the node or the network and an unused screen closes after 10 minutes. The app opens `vnc://127.0.0.1:<port>` in Screen Sharing; the desktop shell opens no other `vnc://` address. A VM's VNC server listens on loopback only and has a password, because other people may use the node. The password stays in `~/.kairos-node/screens/<port>.password` on the node; the screen's note names the command that shows it, and Screen Sharing can remember it after the first time. `scripts/node-vm/node-desktop.sh start <vm>`, run on the node as a job, starts a Lima VM and gives it such a desktop (`guest-desktop.sh`). Kairos never changes the node's sharing settings. When Screen Sharing refuses the account, the node's owner has to allow it.

**In the app.** New Task and New Agent list each desktop's nodes under it in the Device box, say under the box where the work runs, show the chosen node's load in the capacity panel under its name, and list its screens with an **Open screen** button each ([M16](m16-sidebar-tracker.md) New task row and section 13.1a).

**Agent CLI sign-ins (KAI-306).** Kairos shows which agent CLIs a node has and whether each is signed in, and starts a sign-in there that the user completes. The list is closed: Codex, Claude Code, Kimi Code, GitHub Copilot and Antigravity.

`node.accounts { node, provider? }` runs one SSH command, on request only, and answers per CLI:

| State | Meaning |
|---|---|
| `signed_in`, `signed_out` | The CLI's own status check says so |
| `setup_unfinished` | Antigravity is signed in, but its first-run questions are open |
| `not_installed` | The CLI is not on the node's PATH or in the folders its installer uses |
| `unknown` | Could not check. `reason` is one of Kairos's own sentences: the keychain is locked, no internet, too slow, or a failed check |

- **One set of scripts.** `packages/domain/src/provider-scripts.json` holds the status and login scripts and `provider-accounts.ts` holds the rules that read them. The Mac's own sign-in (`accounts.rs`, the walkthrough and Settings) and the node use the same files.
- **Only markers leave the node.** The script there cuts each CLI's output down to fixed fragments such as `"loggedIn": true`, and kairosd checks them again. No account, email, token, code or raw output crosses SSH, so none can reach a response or a log.
- **Environment.** A plain SSH command may lack what the node's owner set up for jobs. The check starts the login shell, adds the installers' folders (`~/.local/bin`, `~/.kimi-code/bin`, Homebrew) to the end of PATH, and uses the node's proxy only when the profile sets none. `kairos node configure <n> --proxy http://<host>:<port>` stores that proxy in `nodes.json` on this Mac. A proxy with a user name or password is refused.
- **Who may use it.** `node.accounts` is for this Mac's own app and CLI (`remote_access: null`, no hook or report token). Starting a sign-in is not a KSP request at all, so a phone or a peer has nothing to call. `kairos node sign-in` also refuses an agent's shell and anything that is not a terminal.
- **The login.** It runs in an interactive SSH connection of its own (`ssh -tt`, not the shared one) in the user's terminal window. Kairos never reads or records that screen, because it can show codes. The window first says that the sign-in is stored on the node, where its administrator could use it, and stops to say so if the node cannot reach the login's site. Afterwards Kairos runs only the status check again.

No login needs a browser or a forwarded port on the node (from each CLI's own help, documentation and changelog, 2026-12-18):

| CLI | Command on the node | What the user does | Where the CLI keeps it |
|---|---|---|---|
| Antigravity | `agy login --no-browser` | Opens the link on any computer, pastes the code back | The keychain, or a 0600 file under `~/.gemini/antigravity-cli/` when there is no usable keychain or over SSH |
| Claude Code | `claude auth login` | Opens the link, pastes the code back | The keychain, or `~/.claude/.credentials.json` (0600) when the keychain refuses |
| Codex | `codex login --device-auth` | Opens the link, types the code there. Device codes must be on in ChatGPT's security settings | The keychain or `~/.codex/auth.json` |
| GitHub Copilot | `copilot login --device-code` | Opens the link, types the code there | The keychain; without one it asks before it writes `~/.copilot/config.json` |
| Kimi Code | `kimi login` | Opens the link, confirms the code | Not documented |

A locked login keychain is the known limit. SSH cannot unlock it, so a CLI that stored its sign-in there in a desktop session can read as `unknown` over SSH, and an SSH session and a desktop session on one node can give different answers.

**Tasks by device (KAI-307).** The task map's **Devices** view, beside Tree, Board and Grid, has one column for this Mac, each other Mac in the peer set, and each launchable node, with the tasks whose agents work there. `AgentView.node` names the node of the agent's latest launch, so a node's agent counts as the node's although it runs on this Mac. Another Mac's agent counts as that Mac's: its node is not mirrored.

**Why not a Tailscale route.** A machine shared from another tailnet does not pass on its subnets, so a route needs an invitation into that tailnet. A Tailscale client inside a VM would join an isolated network to the user's tailnet, which is its owner's decision.

## 14. A device's own settings (KAI-306)

The menu at the top of Settings on the desktop chooses whose settings are on screen: this Mac, a paired phone, another Mac in the peer set ([M21](m21-multi-host-sync.md) section 8), or a cluster node. The maintainer, 2026-12-18.

**What is the phone's own.** Most of the phone's Settings screen changes the Mac's settings through `settings.update`. These are the phone's own, kept in its storage:

| Setting | Value |
|---|---|
| `terminal.line_breaks` | `wrap` or `mac` |
| `terminal.text_size` | 11 to 17 |
| `terminal.gpu` | on or off |
| `appearance.separate` | on: the phone keeps its own look. Off: it follows the Mac's |
| `appearance.*` (12 settings) | The same values as the Mac's settings of those names. The phone's own only while `appearance.separate` is on |

This is a closed list with one validator per setting (`packages/domain/src/device-settings.ts`), used by `kairosd`, the phone and the desktop. Nothing else in the phone's storage is read or sent.

**The record.** `kairosd` keeps one row per device, created by the phone's first report. Revoking the device, or the idle sweep, deletes it.

1. The phone sends `settings.device.report` on every connection and after each change made on it: its values, and how long ago it changed each setting it has not reported yet. A change made offline stays marked until a report succeeds. Nothing is sent while the link is down: a report held until the link returns would carry ages that are too short.
2. `settings.device.update` from the desktop stores the change as waiting. `settings.device.changed` with cause `update` tells that phone, which reports again.
3. The report's answer carries every change still waiting. The phone checks each one, applies it, and reports once more with `applied_revision`, which ends the wait.

An offline phone takes the same path: step 3 happens on its next connection. Until then `settings.device.get` answers the last reported `values` and the `pending` changes side by side, so the desktop never shows a change as applied when it is not.

**When both sides changed a setting while apart,** the later change wins, one setting at a time. The phone sends an age, not a time, so its clock setting does not matter. A tie goes to the Mac. A waiting `appearance.*` change is dropped when the phone reports that it follows the Mac again.

**Access.** A phone reports only its own record, at `observe` and up; the row takes no device ID. Reading or changing another device's record needs `operate`, as `settings.update` does. The event goes to that phone, the desktop and the CLI, never to another phone. Receipts and events hold setting names, never values.

**In the app.** `apps/desktop/src/renderer/settings/device/`. A phone's page has its own settings as controls and names what it shares with the Mac. A phone whose app has not reported gets "Update the Kairos app", with no controls. The line under the header always says whose settings are shown, and Settings always opens on this Mac. "Saved" shows only when nothing is still being saved. A save that fails after you choose another device or leave Settings is reported over whatever page is open, with the device's name. A cluster node has no settings of its own: its page says that its agents use this Mac's.
