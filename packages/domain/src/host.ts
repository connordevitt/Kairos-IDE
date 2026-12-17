// The computer Kairos runs on, named for people: "Mac", "PC" or "computer". Desktop, kairosd and
// the CLI name the machine they run on; the phone and remote web name the host kairosd's `hello`
// reports (`host_os`), and assume a Mac until it does, as every daemon before the field ran on one.
export type HostOs = "macos" | "windows" | "linux" | "other";

/** Reads process.platform ("darwin", "win32"), KSP or Tailscale names ("macOS", "windows"), or navigator text. */
export function hostOs(value: string | null | undefined): HostOs {
  const text = (value ?? "").toLowerCase();
  if (/darwin|mac/.test(text)) return "macos"; // before "win": "darwin" contains it
  if (/win/.test(text)) return "windows";
  if (/linux|x11|cros/.test(text)) return "linux";
  return "other";
}

/** The OS of the machine this code runs on. */
export function localHostOs(): HostOs {
  const platform = (globalThis as { process?: { platform?: string } }).process?.platform;
  if (typeof platform === "string" && platform !== "") return hostOs(platform);
  const nav = (globalThis as { navigator?: { platform?: string; userAgent?: string } }).navigator;
  return hostOs(`${nav?.platform ?? ""} ${nav?.userAgent ?? ""}`);
}

const NOUN: Record<HostOs, string> = { macos: "Mac", windows: "PC", linux: "computer", other: "computer" };
const PLURAL: Record<HostOs, string> = { macos: "Macs", windows: "PCs", linux: "computers", other: "computers" };

/** "Mac", "PC" or "computer". */
export const hostNoun = (os: HostOs): string => NOUN[os];
/** "Macs", "PCs" or "computers". */
export const hostPlural = (os: HostOs): string => PLURAL[os];

/** This machine, read once: desktop, kairosd and CLI text. */
export const LOCAL_HOST: HostOs = localHostOs();
/** "Mac", "PC" or "computer" for this machine. */
export const THIS_HOST = hostNoun(LOCAL_HOST);

// ponytail: one module-level value, read at render time; a phone paired with two hosts at once
// would need it per connection.
// Before `hello`, this machine: right at once in the desktop app, and replaced on the phone.
let remote: HostOs = LOCAL_HOST;
/** Every KSP client records the OS of kairosd's host from `hello` (absent from older daemons: a Mac). */
export function setRemoteHost(value: unknown): void {
  remote = typeof value === "string" && value !== "" ? hostOs(value) : "macos";
}
/** "Mac", "PC" or "computer" for kairosd's host: the phone's or remote web's host, or this machine in the desktop app. */
export const remoteHost = (): string => hostNoun(remote);
/** "Macs", "PCs" or "computers", after kairosd's host. */
export const remoteHostPlural = (): string => hostPlural(remote);
/** Upper-cases the first letter, for a noun that starts a label or heading: "computer" to "Computer". */
export const capital = (word: string): string => word.charAt(0).toUpperCase() + word.slice(1);
/** "Macs", "PCs" or "computers" for this machine and its peers. */
export const THIS_HOST_PLURAL = hostPlural(LOCAL_HOST);
