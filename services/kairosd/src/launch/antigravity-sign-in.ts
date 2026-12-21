// Where Antigravity CLI finds its sign-in on a Mac without a desktop login (KAI-191).
//
// agy 1.6 keeps the sign-in in the login Keychain, except in an SSH session, where it uses a file of its
// own. A Mac that is only reached over SSH has no login Keychain, so the user's sign-in there is in that
// file. kairosd's agents run under launchd, not under sshd, and agy would call itself signed out.
import { hostLaunchdDomain } from "../host-link.js";

/** What kairosd adds wherever it runs agy: nothing with a desktop login, else the sign of an SSH session. */
export const antigravitySignIn = (env: Record<string, string | undefined>): Record<string, string> =>
  hostLaunchdDomain(env) === "user" ? { SSH_CONNECTION: "127.0.0.1 1 127.0.0.1 22" } : {};
