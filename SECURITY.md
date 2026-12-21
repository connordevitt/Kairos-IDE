# Security policy

Kairos runs coding agents with your user account's permissions, keeps your secrets and context, and can be reached from your phone. We take reports about its security seriously and welcome them.

## Report a vulnerability

**Please don't report security problems in public issues, discussions, pull requests or automatic [failure reports](docs/install.md#failure-reports).** Report them privately:

1. Open [Report a vulnerability](https://github.com/haelyra/Kairos-IDE/security/advisories/new) in this repository's **Security** tab. Only the maintainer sees the report.
2. If that page isn't available, open a [public issue](https://github.com/haelyra/Kairos-IDE/issues/new) titled "Private security contact requested", with no details. The maintainer will reply with a private way to send the report.

A good report includes:

- the affected component (for example kairosd, kairos-pty, the desktop app, the CLI, the phone or remote web app, or an install script) and the commit you tested
- your operating system and version
- the steps to reproduce it, and a proof of concept if you have one
- the impact: what an attacker gains, and what they need first (local access, the same user account, a paired device, a malicious repository, and so on)

Remove real tokens, keys and personal data from logs and screenshots before you send them.

## What happens next

These are targets, not guarantees. Kairos is maintained by one person.

| Step | Target |
|---|---|
| Acknowledge the report | 3 business days |
| Confirm or decline it, with a severity rating | 10 business days |
| Fix a confirmed critical or high severity issue | 30 days |
| Fix a confirmed medium or low severity issue | 90 days, or the next planned change to that area |

- **Severity** is rated with [CVSS v4.0](https://www.first.org/cvss/v4-0/), weighed against Kairos's [trust zones](docs/technical-design-master-plan.md#22-trust-zones).
- **You stay informed.** The advisory is the place for updates, questions and the fix, and you're invited to review the fix before it lands.
- **Coordinated disclosure.** Once a fix is on `main`, a [GitHub Security Advisory](https://github.com/haelyra/Kairos-IDE/security/advisories) is published, with a CVE where one applies. Please keep the details private until then, or for 90 days after your report if that comes first, unless we agree on another date.
- **Credit.** Reporters are credited in the advisory unless they'd rather not be.

Kairos has no bug bounty.

## Supported versions

Kairos is alpha software with no releases or signed builds yet: you build it from source. Security fixes go to the `main` branch only. Before you report, check that the problem still happens on the latest `main`.

| Version | Supported |
|---|---|
| Latest `main` | Yes |
| Older commits, forks and modified builds | No |

## Scope

**In scope:** problems in this repository's code, configuration or build that break one of the protections Kairos promises. For example:

- **Local endpoints:** reaching kairosd or kairos-pty as another user, or from web content, past the socket or named pipe permissions and the per-install token
- **Desktop isolation:** web content, a preview or the canvas reaching the workbench bridge, a Kairos command outside the allowlist, Node or the operating system; or a way around the content security policy
- **Secrets:** a secret Kairos injects showing up in the database, logs, events, exports, failure reports or terminal snapshots, or leaving the OS credential store when it shouldn't
- **Context engine:** a file, tool output or agent turning hidden instructions into saved facts that steer later agents, or getting a secret saved as a fact
- **Remote access:** pairing a phone or browser without your approval, or a paired device doing more than it's authorized to
- **Hooks and launches:** running a command Kairos didn't intend, through provider hooks, schedules, launch arguments or paths
- **Install and update:** an install script, failure report or update that runs untrusted code, or sends private data without your consent
- **Supply chain:** a compromised or unpinned dependency, or a workflow in `.github/workflows` that could leak secrets or run untrusted code with write access

**Out of scope:** these are documented limits, or belong to someone else.

- **Your own user account.** Kairos doesn't protect against a malicious process already running as you. That process can read your files and tokens directly. See [trust zones](docs/technical-design-master-plan.md#22-trust-zones).
- **Worktrees aren't a sandbox.** An agent's Git worktree doesn't confine the commands it runs.
- **Agents do what you allow.** Actions an agent CLI takes with permissions you gave it are not Kairos vulnerabilities. Bugs in the agent CLIs themselves (Claude Code, Codex, GitHub Copilot, Gemini, Antigravity, Kimi) go to their vendors.
- **Echoed secrets.** A secret that a program prints to its own terminal can appear in that terminal's snapshot. The snapshot reproduces the screen by design.
- **Third-party services.** Report problems in Tailscale, GitHub, your OS or another dependency to their maintainers. A Kairos bug in how it uses them is in scope.
- **Low-impact findings,** such as scanner output or missing hardening headers with no working exploit, social engineering, physical access to an unlocked computer, and denial of service by a local user.

Not sure if something counts? Report it privately anyway.

## Safe harbor

We won't pursue or support legal action against research done in good faith under this policy. Good faith means you:

- test only on installs you own or have permission to test
- don't access, change or delete other people's data, and stop as soon as you reach data that isn't yours
- don't degrade anyone else's use of Kairos or GitHub
- give us a reasonable chance to fix the problem before you disclose it

If you aren't sure whether something you plan to do is allowed, ask in a private report first.
