#!/usr/bin/env bash
# ci-runner: every step that needs root, and only those (ci-runner.md § Setup).
#
#   sudo bash ~/.config/ci/runner/setup-root.sh
#
# Idempotent: rerun it after changing anything under ci-runner/system or ci-runner/units/ci. It
# creates and touches only what it names below. Never: nftables.service or /etc/nftables.conf,
# Docker's socket or daemon, Tailscale, Caddy, DNS, sudoers, other services' units.
#
#   1. packages: rootlesskit, passt (pasta)
#   2. the `ci` user: no password, no login shell, no groups but its own
#   3. ci's subordinate uid/gid range (its rootless containers' users)
#   4. ci's home on the development volume, bind-mounted at /home/ci
#   5. /opt/ci-runner (scripts and config: operator writes, ci reads) and /var/lib/ci-runner (the
#      runner-config spool between ci's slots and the operator's listener)
#   6. kernel modules rootless Docker cannot load from a user namespace
#   7. ci's egress rules (nftables table inet ci_runner) and the unit that loads them at boot
#   8. ci's slice caps (CPU, memory, IO) and its user manager's dependency on 4 and 7
#   9. ci's user units (the slots and the timer that starts them)
#  10. the operator's listener (ci-runner/install.sh apply, run as operator)
#  11. linger for ci: its user manager starts now and at every boot, and with it the slots
set -euo pipefail

die() { printf 'error: %s\n' "$*" >&2; exit 1; }
step() { printf '\n==> %s\n' "$*"; }

[[ $EUID -eq 0 ]] || die 'run with sudo: sudo bash ~/.config/ci/runner/setup-root.sh'
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)
OWNER=${SUDO_USER:-}
[[ $OWNER =~ ^[a-z_][a-z0-9_-]*$ && $OWNER != ci && $(id -u "$OWNER") -gt 0 ]] ||
  die 'run through sudo from the runner operator account'
OWNER_UID=$(id -u "$OWNER")
CI_USER=ci
CI_HOME_SOURCE=$(sed -n 's/^What=//p' "$HERE/system/home-ci.mount")
[[ $CI_HOME_SOURCE == /*/ci-home ]] || die 'expected an absolute mount source ending in /ci-home'
DEV=${CI_HOME_SOURCE%/ci-home}
CI_HOME=/home/ci
OPT=/opt/ci-runner
SPOOL=/var/lib/ci-runner

mountpoint -q "$DEV" || die "$DEV (the development volume) is not mounted"

step '1. packages: rootlesskit (user namespaces for the slots), passt (pasta, their network)'
# --needed: nothing is reinstalled or upgraded when present. No -y: no partial upgrade.
pacman -S --needed --noconfirm rootlesskit passt

step "2. user $CI_USER"
if ! id "$CI_USER" >/dev/null 2>&1; then
  # No home creation here (step 4 mounts it), nologin shell, a group of its own and nothing else.
  useradd --no-create-home --home-dir "$CI_HOME" --shell /usr/bin/nologin --user-group \
    --comment 'GitHub Actions runner slots (box ci-runner)' "$CI_USER"
fi
# No password: nobody logs in as ci; its user manager starts through linger (step 11).
passwd --lock "$CI_USER" >/dev/null
# Never in a group that reaches Box: Docker's socket, sudo, the journal.
for group in docker wheel adm systemd-journal; do
  if id -nG "$CI_USER" | tr ' ' '\n' | grep -qx "$group"; then gpasswd -d "$CI_USER" "$group"; fi
done
CI_UID=$(id -u "$CI_USER")
printf '%s has uid %s, groups: %s\n' "$CI_USER" "$CI_UID" "$(id -nG "$CI_USER")"

step '3. subordinate ids for ci (65536, after the highest range in use)'
next_free=$(awk -F: '{ end = $2 + $3; if (end > max) max = end } END { print (max > 165536 ? max : 165536) }' \
  /etc/subuid /etc/subgid)
grep -q "^$CI_USER:" /etc/subuid ||
  usermod --add-subuids "$next_free-$((next_free + 65535))" "$CI_USER"
grep -q "^$CI_USER:" /etc/subgid ||
  usermod --add-subgids "$next_free-$((next_free + 65535))" "$CI_USER"
grep "^$CI_USER:" /etc/subuid /etc/subgid

step "4. ci's home: $CI_HOME_SOURCE (development volume) bind-mounted at $CI_HOME"
install -d -o "$CI_USER" -g "$CI_USER" -m 0700 "$CI_HOME_SOURCE"
mountpoint -q "$CI_HOME" || install -d -m 0755 "$CI_HOME"
install -m 0644 "$HERE/system/home-ci.mount" /etc/systemd/system/home-ci.mount
systemctl daemon-reload
systemctl enable --now home-ci.mount
mountpoint -q "$CI_HOME" || die "$CI_HOME did not mount"
chown "$CI_USER:$CI_USER" "$CI_HOME"
chmod 0700 "$CI_HOME"

step "5. $OPT (operator writes, ci reads) and the spool $SPOOL"
# setgid: files operator installs later get group ci. ci can read and run them, never change them.
install -d -o "$OWNER" -g "$CI_USER" -m 2750 "$OPT" "$OPT/bin"
install -d -o root -g root -m 0755 "$SPOOL"
# Requests: ci writes them, operator (the listener) reads and removes them.
install -d -o "$CI_USER" -g "$OWNER" -m 0770 "$SPOOL/requests"
# Answers (one-use runner configs): operator writes, ci reads.
install -d -o "$OWNER" -g "$CI_USER" -m 2750 "$SPOOL/jit"

step '6. kernel modules for rootless Docker (now and at boot)'
install -m 0644 "$HERE/system/modules-load.conf" /etc/modules-load.d/ci-runner.conf
# shellcheck disable=SC2046
modprobe -a $(grep -Ev '^\s*(#|$)' /etc/modules-load.d/ci-runner.conf)

step "7. ci's egress rules: table inet ci_runner (ci-runner-nft.service)"
install -d -m 0755 /etc/ci-runner
install -m 0644 "$HERE/system/ci-runner.nft" /etc/ci-runner/ci-runner.nft
nft --check -f /etc/ci-runner/ci-runner.nft
install -m 0644 "$HERE/system/ci-runner-nft.service" /etc/systemd/system/ci-runner-nft.service
systemctl daemon-reload
systemctl enable ci-runner-nft.service
# Reload replaces the table in one transaction; a restart would delete it first and, through the
# user@ dependency below, stop ci's user manager.
if systemctl is-active --quiet ci-runner-nft.service; then
  systemctl reload ci-runner-nft.service
else
  systemctl start ci-runner-nft.service
fi
nft list table inet ci_runner >/dev/null
echo 'table inet ci_runner loaded'

step "8. ci's slice caps and its user manager's dependencies"
install -d -m 0755 "/etc/systemd/system/user-$CI_UID.slice.d" "/etc/systemd/system/user@$CI_UID.service.d"
install -m 0644 "$HERE/system/user-slice.conf" "/etc/systemd/system/user-$CI_UID.slice.d/50-ci-runner.conf"
install -m 0644 "$HERE/system/user-service.conf" "/etc/systemd/system/user@$CI_UID.service.d/50-ci-runner.conf"
systemctl daemon-reload
systemctl show "user-$CI_UID.slice" -p CPUQuotaPerSecUSec -p MemoryMax -p MemorySwapMax -p CPUWeight

step "9. ci's user units"
units=$CI_HOME/.config/systemd/user
install -d -o "$CI_USER" -g "$CI_USER" -m 0755 "$CI_HOME/.config" "$CI_HOME/.config/systemd" "$units" \
  "$units/timers.target.wants"
install -o "$CI_USER" -g "$CI_USER" -m 0644 "$HERE"/units/ci/* "$units/"
ln -sfn ../ci-runner-reconcile.timer "$units/timers.target.wants/ci-runner-reconcile.timer"
chown -h "$CI_USER:$CI_USER" "$units/timers.target.wants/ci-runner-reconcile.timer"

step "10. the operator's listener and the scripts in $OPT (install.sh apply, as operator)"
runuser -u "$OWNER" -- env XDG_RUNTIME_DIR="/run/user/$OWNER_UID" \
  DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$OWNER_UID/bus" \
  bash "$HERE/install.sh" apply

step "11. linger for ci: its user manager now and at every boot"
loginctl enable-linger "$CI_USER"
for _ in $(seq 30); do
  systemctl is-active --quiet "user@$CI_UID.service" && break
  sleep 1
done
systemctl is-active --quiet "user@$CI_UID.service" || die "user@$CI_UID.service did not start"
systemctl --user --machine="$CI_USER@.host" daemon-reload
systemctl --user --machine="$CI_USER@.host" start ci-runner-reconcile.timer ci-runner-reconcile.service
systemctl --user --machine="$CI_USER@.host" list-units --no-pager 'ci-*'

printf '\nDone. As operator: ~/.config/ci/runner/install.sh check && ~/.config/ci/runner/install.sh status\n'
