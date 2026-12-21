#!/usr/bin/env bash
# Installs Kairos from this clone on macOS or Linux (KAI-240). Windows: scripts/install.ps1.
#
# It runs six steps in order: dependencies, packages, build, terminal-host, services, app.
# It shows every command that changes the system or downloads a tool, and asks first. Run it
# again after a failure: finished work is reused. Works with macOS's own bash 3.2.
set -uo pipefail
umask 022 # Ubuntu's 0002 would let the group write to what this installs

usage() {
  cat <<'TEXT'
Usage: scripts/install.sh [options]
  --yes            do not ask; agree to every command it shows, including sudo
  --skip-app       install the command line tool and services only, not the desktop app
  --from <step>    start at this step
  --only <step>    run one step
  --bin-dir <dir>  where the `kairos` command goes (default ~/.local/bin)
  --no-report      do not offer to report a failed step
  --help
Steps: dependencies, packages, build, terminal-host, services, app
Exit: 0 everything asked for is installed and the services run; 2 wrong usage; 3 installed, but the
services are not running or this system cannot take the app; 4 not installed, because agents or terminals
are open in Kairos; anything else is a failed step's own code
TEXT
}

STEPS="dependencies packages build terminal-host services app"
YES=0 SKIP_APP=0 FROM="" ONLY="" BIN_DIR="" REPORT=1
die() { echo "kairos install: $*" >&2; exit 2; }
is_step() { case " $STEPS " in *" $1 "*) return 0 ;; *) return 1 ;; esac; }
while [ $# -gt 0 ]; do
  case "$1" in
    --yes) YES=1 ;;
    --skip-app) SKIP_APP=1 ;;
    --no-report) REPORT=0 ;;
    --from | --only | --bin-dir)
      [ $# -ge 2 ] || die "$1 needs a value"
      case "$1" in
        --from) is_step "$2" || die "unknown step $2"; FROM="$2" ;;
        --only) is_step "$2" || die "unknown step $2"; ONLY="$2" ;;
        --bin-dir) BIN_DIR="$2" ;;
      esac
      shift ;;
    --help) usage; exit 0 ;;
    *) usage >&2; die "unknown option $1" ;;
  esac
  shift
done

[ -n "${HOME:-}" ] || die "HOME is not set"
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)" || exit 2
cd "$REPO" || exit 2
case "$(uname -s)" in
  Darwin) OS=darwin; LOG_DIR="$HOME/Library/Logs/Kairos/install" ;;
  Linux) OS=linux; LOG_DIR="${XDG_STATE_HOME:-$HOME/.local/state}/kairos/install-logs" ;;
  *) die "this script supports macOS and Linux; on Windows run scripts/install.ps1" ;;
esac
case "$(uname -m)" in
  arm64 | aarch64) ARCH=arm64 ;;
  x86_64 | amd64) ARCH=x64 ;;
  *) die "Kairos has no Node build pinned for $(uname -m)" ;;
esac
mkdir -p "$LOG_DIR" || exit 2
RUN_ID="$(date +%Y%m%d-%H%M%S)-$$"

# Read from the one dependency list without Node, which may not be here yet. Each value has its own line.
list_value() { sed -n "s|^ *\"$1\": *\"\\(.*\\)\",\\{0,1\\}\$|\\1|p" scripts/dependencies.json | head -n 1; }
NODE_VERSION="$(list_value node)"
NODE_ARCHIVE="node-v$NODE_VERSION-$OS-$ARCH.tar.gz"
NODE_SHA="$(list_value "$OS-$ARCH.tar.gz")"
[ -n "$NODE_VERSION" ] && [ -n "$NODE_SHA" ] || die "scripts/dependencies.json has no Node pin for $OS-$ARCH"
TOOLCHAIN="${KAIROS_TOOLCHAIN:-$HOME/.local/share/kairos-toolchain}"
# This run only: the pinned tools first. Your own shell setup is never edited.
export PATH="$TOOLCHAIN/node-v$NODE_VERSION-$OS-$ARCH/bin:$TOOLCHAIN/bin:$PATH:${CARGO_HOME:-$HOME/.cargo}/bin"

# confirm <question>: yes only from --yes or a person at the terminal.
confirm() {
  [ "$YES" -eq 1 ] && return 0
  if ! { exec 3<>/dev/tty; } 2>/dev/null; then
    echo "Nobody is at the terminal to agree. Run it yourself, or pass --yes."
    return 1
  fi
  local answer=""
  printf '%s [y/N] ' "$1" >&3
  read -r answer <&3
  exec 3>&-
  case "$answer" in y | Y | yes | YES) return 0 ;; *) echo "Not done: you did not agree."; return 1 ;; esac
}

# agree_and_run <reason> <command>: the exact command is shown, then run through bash.
agree_and_run() {
  printf '\n%s\n  %s\n' "$1" "$2"
  confirm "Run this?" || return 1
  bash -c "$2"
}

has_pinned_node() { [ "$(node --version 2>/dev/null)" = "v$NODE_VERSION" ]; }

install_node() {
  local archive="${TOOLCHAIN:?}/${NODE_ARCHIVE:?}" sum="sha256sum"
  [ "$OS" = darwin ] && sum="shasum -a 256"
  mkdir -p "$TOOLCHAIN" || return 1
  curl -fsSL -o "$archive" "https://nodejs.org/dist/v$NODE_VERSION/$NODE_ARCHIVE" || return 1
  if ! echo "$NODE_SHA  $archive" | $sum -c -; then
    echo "The Node download does not match its checksum, so it was not unpacked: $archive"
    return 1
  fi
  tar -xzf "$archive" -C "$TOOLCHAIN" || return 1
  rm -f "${TOOLCHAIN:?}/${NODE_ARCHIVE:?}"
}

step_dependencies() {
  local packages sudo="" commands command
  [ "$(id -u)" -eq 0 ] || sudo="sudo "
  if ! has_pinned_node; then
    # Only a download tool is needed before Node; the doctor finds everything else.
    if ! command -v curl >/dev/null || { [ "$OS" = linux ] && [ ! -e /etc/ssl/certs/ca-certificates.crt ] && [ ! -e /etc/pki/tls/certs/ca-bundle.crt ]; }; then
      if command -v apt-get >/dev/null; then
        packages="$(list_value apt)"
        agree_and_run "Downloads need these system packages:" "${sudo}apt-get update && ${sudo}apt-get install -y --no-install-recommends $packages" || return 1
      elif command -v dnf >/dev/null; then
        packages="$(list_value dnf)"
        agree_and_run "Downloads need these system packages:" "${sudo}dnf install -y --setopt=install_weak_deps=False $packages" || return 1
      else
        echo "Install curl and CA certificates with your package manager, then run this again."
        return 1
      fi
    fi
    printf '\nKairos needs Node %s. It goes into %s; any Node you already have stays as it is.\n' "$NODE_VERSION" "$TOOLCHAIN"
    confirm "Download it from nodejs.org?" || return 1
    install_node || return 1
  fi
  set --
  [ "$SKIP_APP" -eq 1 ] && set -- "$@" --skip-app
  if [ "$(node scripts/doctor.mjs "$@" --app-support)" = package-lists-empty ]; then
    agree_and_run "To see whether this system offers what the desktop app needs, its package lists are downloaded:" "${sudo}apt-get update" || return 1
  fi
  node scripts/doctor.mjs "$@"
  [ $? -eq 2 ] && return 1
  commands="$(node scripts/doctor.mjs "$@" --commands)"
  while IFS= read -r command <&4; do
    [ -n "$command" ] || continue
    agree_and_run "To install what is missing:" "$command" || return 1
  done 4<<<"$commands"
  if ! node scripts/doctor.mjs "$@" >/dev/null; then
    node scripts/doctor.mjs "$@"
    echo "Something required is still missing. If a system window is installing it, run this again when that ends."
    return 1
  fi
}

step_packages() { pnpm install --frozen-lockfile; }

step_build() { pnpm run build; }

# The same folder and target that install-cli.mjs uses, so the services step reuses this build.
rust_host() { rustc -vV | sed -n 's/^host: //p'; }

step_terminal_host() {
  local host
  host="$(rust_host)"
  [ -n "$host" ] || { echo "rustc does not run"; return 1; }
  cargo build --release --locked -p kairos-pty --target "$host" --target-dir "$REPO/target/cli-install"
}

# Ubuntu lets your own group change new folders. Kairos refuses to connect to agents from a folder that
# anyone but you can change, so it offers to close the ones above its data (KAI-240).
open_folders() {
  local dir="${XDG_DATA_HOME:-$HOME/.local/share}"
  while [ -n "$dir" ] && [ "$dir" != / ] && [ "$dir" != . ]; do
    [ -O "$dir" ] && [ -n "$(find "$dir" -maxdepth 0 -perm /022 2>/dev/null)" ] && printf ' %q' "$dir"
    dir="$(dirname "$dir")"
  done
}

close_open_folders() {
  local folders
  folders="$(open_folders)"
  [ -n "$folders" ] || return 0
  agree_and_run "Your group can change these folders, as Ubuntu sets them up. Kairos connects to agents only from folders that nobody else can change, so your messages and scheduled prompts would not reach them:" "chmod go-w$folders" && return 0
  echo "Going on without it. Until you run chmod go-w$folders, messages and scheduled prompts do not reach agents."
}

# install-cli.mjs decides what to do without a systemd user session: it installs, says the
# services are not running, and prints the command that starts them.
step_services() {
  [ "$OS" = linux ] && close_open_folders
  set -- --from-checkout
  [ -n "$BIN_DIR" ] && set -- "$@" --bin-dir "$BIN_DIR"
  # This script files the one report, with the whole log.
  KAIROS_FAILURE_REPORTS=off node scripts/install-cli.mjs "$@"
}

# Copies the new app in beside the old one, then swaps them. Nothing is deleted: the old app goes
# to the Trash, and comes back if the new one cannot take its place.
install_mac_app() {
  local built="$1" app="$HOME/Applications/Kairos.app" old="$HOME/.Trash/Kairos-$RUN_ID.app" new="$HOME/Applications/Kairos-$RUN_ID.app"
  printf '\nPut the app in %s\n' "$app"
  [ -e "$app" ] && printf '  The older one there goes to the Trash.\n'
  confirm "Do this?" || return 1
  mkdir -p "$HOME/Applications" "$HOME/.Trash" || return 1
  ditto "$built" "$new" || return 1
  if [ -e "$app" ]; then mv "$app" "$old" || return 1; fi
  if ! mv "$new" "$app"; then
    if [ -e "$old" ]; then mv "$old" "$app"; fi
    return 1
  fi
}

step_app() {
  local out="$REPO/apps/desktop/release/local" deb sudo="" host
  set -- --out "$out"
  # Reuse the terminal host that step built; without it, packaging builds one.
  host="$REPO/target/cli-install/$(rust_host)/release/kairos-pty"
  [ -f "$host" ] && set -- "$@" --host "$host"
  if [ "$OS" = darwin ]; then
    node apps/desktop/scripts/package-mac.mjs "$@" || return 1
    install_mac_app "$out/Kairos.app" || return 1
    echo "Open it with: open ~/Applications/Kairos.app"
    return 0
  fi
  node apps/desktop/scripts/package-linux.mjs "$@" || return 1
  # The folder may hold an older package too, so ask the build record which one is new.
  deb="$(node -p 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).deb' "$out/build-record.json")"
  [ -f "$deb" ] || { echo "The build record names no package in $out"; return 1; }
  [ "$(id -u)" -eq 0 ] || sudo="sudo "
  agree_and_run "Install the desktop app's package:" "${sudo}apt-get install -y \"$deb\""
}

report() {
  [ "$REPORT" -eq 1 ] || return 0
  [ -f scripts/report-failure.mjs ] || return 0
  if ! command -v node >/dev/null; then
    echo "The failure report needs Node, which is not installed yet. Nothing was sent."
    return 0
  fi
  set -- --stage "install-$1" --exit-code "$2" --log "$3"
  # The install checks only look at the text (scripts/install-check).
  [ "${KAIROS_REPORT_DRY_RUN:-}" = 1 ] && set -- "$@" --dry-run
  node scripts/report-failure.mjs "$@" || true
}

NOTE="" NOT_STARTED="" INCOMPLETE=0
started=0
for step in $STEPS; do
  if [ -n "$ONLY" ]; then
    [ "$step" = "$ONLY" ] || continue
  elif [ -n "$FROM" ] && [ "$started" -eq 0 ] && [ "$step" != "$FROM" ]; then
    continue
  fi
  started=1
  if [ "$step" = app ] && [ "$SKIP_APP" -eq 1 ]; then
    NOTE="The desktop app was skipped. To add it, run scripts/install.sh again without --skip-app."
    continue
  fi
  if [ "$step" = app ] && [ "$OS" = linux ]; then
    # Asked before the long app build. The dependencies step has left its packages out already.
    NOTE="$(node scripts/doctor.mjs --app-support)"
    [ "$NOTE" = package-lists-empty ] && NOTE=""
    if [ -n "$NOTE" ]; then INCOMPLETE=1; continue; fi
  fi
  log="$LOG_DIR/$RUN_ID-$step.log"
  printf '\n== %s\n' "$step"
  begin=$SECONDS
  "step_$(echo "$step" | tr - _)" 2>&1 | tee "$log"
  code=${PIPESTATUS[0]}
  if [ "$step" = services ] && [ "$code" -eq 4 ]; then
    # Not a failure, and the text can name the user's tasks, so no report is offered.
    printf '\nNot installed yet: Kairos is in use. The new build is ready, so this is quick once you are done: scripts/install.sh --from services%s\n' "$([ "$SKIP_APP" -eq 1 ] && echo " --skip-app")" >&2
    exit 4
  fi
  if [ "$code" -ne 0 ]; then
    printf '\nFAILED: step "%s" (exit %s)\nLog: %s\nTry again from there: scripts/install.sh --from %s\n' "$step" "$code" "$log" "$step" >&2
    report "$step" "$code" "$log"
    exit "$code"
  fi
  printf '== %s: done in %s s\n' "$step" "$((SECONDS - begin))"
  if [ "$step" = services ] && grep -q '"status": "installed-not-started"' "$log"; then NOT_STARTED="$log"; fi
done

if [ -n "$NOT_STARTED" ]; then
  printf '\nKairos is installed, but its services are NOT running. Start them with the command above, also in:\n  %s\n' "$NOT_STARTED"
elif [ -z "$ONLY" ]; then
  printf '\nKairos is installed. Logs: %s\n' "$LOG_DIR"
fi
if [ -z "$ONLY" ]; then
  bin="${BIN_DIR:-$HOME/.local/bin}"
  case ":$PATH:" in *":$bin:"*) ;; *) printf 'Add %s to your PATH to use the "kairos" command.\n' "$bin" ;; esac
fi
[ -z "$NOTE" ] || echo "$NOTE"
# An unattended caller reads only this: less than what was asked for is never 0.
if [ -n "$NOT_STARTED" ] || [ "$INCOMPLETE" -eq 1 ]; then exit 3; fi
exit 0
