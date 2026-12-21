#!/bin/sh
# KAI-191: gives an Ubuntu VM a small desktop that can be seen and controlled over VNC. Runs inside the
# VM as its normal user; the VNC password comes on stdin. Safe to run again.
#   port 5901 on the VM's loopback only (Lima forwards it to the host's loopback), password required.
set -eu
IFS= read -r password
[ "${#password}" -eq 8 ] || { echo "the VNC password must have 8 characters"; exit 2; }
geometry=${1:-1440x900}
export DEBIAN_FRONTEND=noninteractive
need="tigervnc-standalone-server tigervnc-tools openbox xterm x11-xserver-utils dbus-x11 fonts-dejavu-core"
if ! dpkg -s $need >/dev/null 2>&1; then
  # A new VM's first boot (cloud-init) runs its own apt-get, which holds apt's locks: wait for it to end.
  # Only the waiting matters: cloud-init exits 2 ("degraded") for mere deprecation warnings.
  if command -v cloud-init >/dev/null 2>&1; then sudo cloud-init status --wait >/dev/null 2>&1 || true; fi
  # A node may reach the internet only through a slow proxy, so a dropped download is tried again and
  # a lock is waited for.
  slow="-o Acquire::Retries=20 -o Acquire::http::Timeout=120 -o Acquire::https::Timeout=120 -o DPkg::Lock::Timeout=1800"
  sudo -E apt-get $slow update -q
  sudo -E apt-get $slow install -y -q --no-install-recommends $need
fi
# The desktop outlives the SSH session that starts it.
sudo loginctl enable-linger "$(id -un)"
mkdir -p "$HOME/.config/kairos-desktop" "$HOME/.config/systemd/user"
chmod 700 "$HOME/.config/kairos-desktop"
(umask 077; printf '%s\n' "$password" | vncpasswd -f > "$HOME/.config/kairos-desktop/passwd")
cat > "$HOME/.config/kairos-desktop/session.sh" <<'S'
#!/bin/sh
xsetroot -solid '#39414d'
xterm -fa 'DejaVu Sans Mono' -fs 12 -geometry 110x32+60+60 &
exec openbox
S
chmod 700 "$HOME/.config/kairos-desktop/session.sh"
cat > "$HOME/.config/systemd/user/kairos-display.service" <<U
[Unit]
Description=VNC display for the Kairos node desktop
[Service]
ExecStart=/usr/bin/Xtigervnc :1 -localhost=1 -rfbport 5901 -SecurityTypes VncAuth -rfbauth %h/.config/kairos-desktop/passwd -geometry $geometry -depth 24 -AlwaysShared
Restart=on-failure
[Install]
WantedBy=default.target
U
cat > "$HOME/.config/systemd/user/kairos-desktop.service" <<'U'
[Unit]
Description=Window manager for the Kairos node desktop
Requires=kairos-display.service
After=kairos-display.service
[Service]
Environment=DISPLAY=:1
ExecStartPre=/bin/sh -c 'i=0; until xset q >/dev/null 2>&1; do i=$((i+1)); [ $i -lt 50 ] || exit 1; sleep 0.2; done'
ExecStart=%h/.config/kairos-desktop/session.sh
Restart=on-failure
[Install]
WantedBy=default.target
U
XDG_RUNTIME_DIR=${XDG_RUNTIME_DIR:-/run/user/$(id -u)}; export XDG_RUNTIME_DIR
systemctl --user daemon-reload
systemctl --user enable -q kairos-display.service kairos-desktop.service
systemctl --user restart kairos-display.service kairos-desktop.service
sleep 2
systemctl --user is-active kairos-display.service kairos-desktop.service
ss -Hltn 'sport = :5901'
