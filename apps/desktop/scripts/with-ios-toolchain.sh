#!/bin/sh
# Runs a command with the iOS Rust toolchain (KAI-097). Homebrew's Rust has no
# iOS standard library, so iOS builds use a private rustup home under
# ~/Library/Caches/kairos/ios-toolchain (Rust 1.99.1 from rust-toolchain.toml
# plus aarch64-apple-ios and aarch64-apple-ios-sim). It never changes the
# Homebrew Rust other builds use. iOS builds get their own target directory, so
# they never collide with the shared desktop target (developer guide
# "Touch before cargo"). Set up once with:
#   brew install rustup xcodegen cocoapods
#   RUSTUP_HOME=~/Library/Caches/kairos/ios-toolchain/rustup CARGO_HOME=~/Library/Caches/kairos/ios-toolchain/cargo \
#     /opt/homebrew/opt/rustup/bin/rustup toolchain install 1.99.1 --profile minimal --target aarch64-apple-ios --target aarch64-apple-ios-sim
set -eu
base="$HOME/Library/Caches/kairos"
export RUSTUP_HOME="$base/ios-toolchain/rustup"
export CARGO_HOME="$base/ios-toolchain/cargo"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$base/cargo-target-ios}"
export PATH="/opt/homebrew/opt/rustup/bin:$PATH"
if [ ! -x /opt/homebrew/opt/rustup/bin/rustup ] || ! rustup target list --installed --toolchain 1.99.1 2>/dev/null | grep -qx aarch64-apple-ios; then
  echo "with-ios-toolchain: the iOS toolchain is missing; see the setup lines at the top of $0" >&2
  exit 2
fi
# Signing team: APPLE_DEVELOPMENT_TEAM if set, else the first team Xcode's
# signed-in account recorded. It stays out of the repository (tauri.ios.conf.json).
if [ -z "${APPLE_DEVELOPMENT_TEAM:-}" ]; then
  APPLE_DEVELOPMENT_TEAM="$(/usr/bin/python3 -c 'import os, plistlib
p = os.path.expanduser("~/Library/Preferences/com.apple.dt.Xcode.plist")
try:
    teams = plistlib.load(open(p, "rb")).get("IDEProvisioningTeamByIdentifier", {})
    print(next(t["teamID"] for v in teams.values() for t in v if t.get("teamID")))
except Exception:
    pass' 2>/dev/null || true)"
fi
[ -n "$APPLE_DEVELOPMENT_TEAM" ] && export APPLE_DEVELOPMENT_TEAM
# The version Settings shows, from the Git tags (KAI-290). The bundle's own version stays 0.0.0.
VITE_KAIROS_APP_VERSION="$(node "$(dirname "$0")/../../../scripts/version.mjs" --full)"
export VITE_KAIROS_APP_VERSION
# Mark the crate's sources newer than any artifact (developer guide "Touch before cargo").
here="$(cd "$(dirname "$0")/.." && pwd)"
find "$here/src-tauri" -path '*/target' -prune -o -path '*/gen' -prune -o -type f -exec touch {} +
# `tauri ios build` writes DEVELOPMENT_TEAM into the tracked Xcode project on
# every run. Put back the generated files that were clean before the build, so
# the team ID never reaches git; files someone was editing are left alone.
gen="src-tauri/gen/apple"
clean=""
# The deep-link plugin (KAI-094 lane D) rewrites Info.plist and the entitlements on every build too.
for f in "$gen/kairos-desktop.xcodeproj/project.pbxproj" "$gen/kairos-desktop_iOS/Info.plist" "$gen/kairos-desktop_iOS/kairos-desktop_iOS.entitlements"; do
  git -C "$here" diff --quiet -- "$f" 2>/dev/null && clean="$clean $f"
done
status=0
"$@" || status=$?
[ -n "$clean" ] && git -C "$here" checkout -- $clean
exit "$status"
