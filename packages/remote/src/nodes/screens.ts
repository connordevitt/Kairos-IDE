// KAI-191 (M12 section 13): which screens a node can show. Its own desktop (macOS Screen Sharing, port
// 5900), and the VNC servers this account runs on the node's loopback, one per virtual machine. A port
// counts only when it answers with a VNC greeting, except a VM desktop that node-desktop.sh set up: that
// one counts while its port listens and is never connected to, because TigerVNC counts every connection
// that does not log in toward blocking its address, and every tunnel connection arrives from the same
// loopback address. Other accounts' servers are never listed.
import type { Runner } from "../runner.js";
import { runOnNode } from "./ssh.js";

export type NodeScreen = { label: string; kind: "node" | "vm"; port: number; available: boolean; note: string | null };

export const SCREEN_SHARING_PORT = 5900;
export const NOT_ALLOWED = "This account may not use Screen Sharing there: the computer's owner has to allow it";
/** Where a VM's VNC password is, for the note; the password itself never leaves the node through Kairos. */
export const passwordNote = (node: string, port: number): string =>
  `Screen Sharing asks for its password the first time: run "ssh ${node} cat .kairos-node/screens/${port}.password" in Terminal, and let Screen Sharing remember it`;
const MAX_SCREENS = 16;
const TIMEOUT_MS = 15_000;

/**
 * Prints one line per VNC port: port, "node" or "vm", "yes", "no" or "pw" (open, with a password kept in
 * ~/.kairos-node/screens/<port>.password), and the label in ~/.kairos-node/screens/<port>, if any.
 * /bin/sh on macOS and Linux; it changes nothing there and never prints a password.
 */
export const SCREENS_SCRIPT = `
rfb() { (sleep 1) | nc -w 2 127.0.0.1 "$1" 2>/dev/null | head -c 4 | grep -q '^RFB '; }
me=$(id -un)
if rfb ${SCREEN_SHARING_PORT}; then
  ok=yes
  if [ "$(uname -s)" = Darwin ] && dscl . -read /Groups/com.apple.access_screensharing >/dev/null 2>&1; then
    dseditgroup -o checkmember -m "$me" com.apple.access_screensharing >/dev/null 2>&1 || ok=no
  fi
  echo "${SCREEN_SHARING_PORT} node $ok"
fi
if command -v lsof >/dev/null 2>&1; then
  ports=$(lsof -nP -a -u "$(id -u)" -iTCP -sTCP:LISTEN -Fn 2>/dev/null | sed -n 's/^n.*:\\([0-9][0-9]*\\)$/\\1/p')
else
  ports=$(ss -Hltnp 2>/dev/null | awk '/users:/ {n=split($4,a,":"); print a[n]}')
fi
for p in $(printf '%s\\n' $ports | sort -nu); do
  [ "$p" -gt ${SCREEN_SHARING_PORT} ] && [ "$p" -lt 6000 ] || continue
  f="$HOME/.kairos-node/screens/$p"
  if [ -f "$f" ] && [ -f "$f.password" ]; then ok=pw
  else rfb "$p" || continue; ok=yes; [ -f "$f.password" ] && ok=pw; fi
  echo "$p vm $ok $(head -c 80 "$f" 2>/dev/null | head -n 1)"
done
exit 0
`;

export function parseScreens(node: string, stdout: string): NodeScreen[] {
  return stdout.split("\n").flatMap((line): NodeScreen[] => {
    const match = /^(\d{1,5}) (node|vm) (yes|no|pw)(?: (.*))?$/.exec(line.trimEnd());
    if (match === null) return [];
    const port = Number(match[1]);
    if (port < 1 || port > 65_535) return [];
    const kind = match[2] as "node" | "vm";
    const available = match[3] !== "no";
    const name = printable(match[4] ?? "").trim().slice(0, 80);
    return [{ label: kind === "node" ? node : name || `VM on port ${port}`, kind, port, available, note: !available ? NOT_ALLOWED : match[3] === "pw" ? passwordNote(node, port) : null }];
  }).slice(0, MAX_SCREENS);
}

/** Drops control characters, so a label cannot move the cursor or recolour a terminal. */
const printable = (text: string): string => [...text].filter((c) => { const code = c.codePointAt(0) ?? 0; return code >= 0x20 && code !== 0x7f; }).join("");

/** The node's screens, or null when the node did not answer. */
export async function listScreens(runner: Runner, node: string, options: { home?: string } = {}): Promise<NodeScreen[] | null> {
  const result = await runOnNode(runner, node, SCREENS_SCRIPT, { timeoutMs: TIMEOUT_MS, ...options });
  return result.unreachable ? null : parseScreens(node, result.stdout);
}
