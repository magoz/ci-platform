#!/usr/bin/env bash
# The minter's GitHub App token service (ci-runner.md § The minter's GitHub App), root's part:
#
#   sudo ci-runner/setup-app-token.sh [organization]
#
# after the owner placed the App's private key and its ids (the section's steps):
#   /etc/ci-runner/github-app.pem    root:root 0600 (never readable by operator, ci or anyone else)
#   /etc/ci-runner/github-app.conf   root:root 0644, `APP_ID=<number>` and `INSTALLATION_ID=<number>`
#
# Installs root-owned copies (nothing root runs is writable by operator): the token script in
# /usr/local/libexec, its service and timer in /etc/systemd/system; enables the timer and mints the
# first token. Idempotent: run it again after a change to any of them. Prints no secret.
set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
KEY=/etc/ci-runner/github-app.pem
CONF=/etc/ci-runner/github-app.conf
UNIT=ci-runner-app-token
TEMPLATE=$UNIT
OUT=/run/ci-runner-app

die() { printf 'setup-app-token: %s\n' "$*" >&2; exit 1; }
[[ $(id -u) == 0 ]] || die 'run it with sudo'
owner=${SUDO_USER:-}
[[ $owner =~ ^[a-z_][a-z0-9_-]*$ && $owner != ci && $(id -u "$owner") -gt 0 ]] || die 'invalid operator'
personal=$(sed -n 's/^CI_PERSONAL_LOGIN=//p' "$HERE/config.env")
[[ $personal =~ ^[a-z0-9][a-z0-9-]{0,38}$ ]] || die 'invalid CI_PERSONAL_LOGIN'
(( $# <= 1 )) || die 'expected at most one organization'
if (( $# )); then
  org=${1,,}
  [[ $org =~ ^[a-z0-9][a-z0-9-]{0,38}$ && $org != "$personal" ]] || die 'invalid organization'
  KEY=/etc/ci-runner/github-apps/$org.pem
  CONF=/etc/ci-runner/github-apps/$org.conf
  TEMPLATE+=@
  UNIT+=@$org
  OUT+=/owners/$org
fi

[[ -f $KEY ]] || die "no $KEY (the App's private key: ci-runner.md § The minter's GitHub App)"
[[ $(stat -c '%u %g %a' "$KEY") == '0 0 600' ]] || die "$KEY must be root:root 0600"
openssl pkey -in "$KEY" -noout 2>/dev/null || die "$KEY is not a private key"
[[ -f $CONF ]] || die "no $CONF (APP_ID=<number>, INSTALLATION_ID=<number>)"
[[ $(stat -c '%u' "$CONF") == 0 ]] && (((8#$(stat -c '%a' "$CONF") & 8#022) == 0)) ||
  die "$CONF must be root's and writable by root alone"
grep -qx 'APP_ID=[0-9][0-9]*' "$CONF" && grep -qx 'INSTALLATION_ID=[0-9][0-9]*' "$CONF" ||
  die "$CONF needs APP_ID=<number> and INSTALLATION_ID=<number>"
for tool in curl jq openssl; do command -v "$tool" >/dev/null || die "$tool is missing"; done

install -D -o root -g root -m 0755 "$HERE/bin/ci-runner-app-token" /usr/local/libexec/ci-runner-app-token
rendered=$(mktemp)
trap 'rm -f -- "$rendered"' EXIT
sed "s/^Environment=CI_RUNNER_APP_OWNER=.*/Environment=CI_RUNNER_APP_OWNER=$owner CI_PERSONAL_LOGIN=$personal/" \
  "$HERE/system/$TEMPLATE.service" >"$rendered"
install -o root -g root -m 0644 "$rendered" "/etc/systemd/system/$TEMPLATE.service"
install -o root -g root -m 0644 "$HERE/system/$TEMPLATE.timer" /etc/systemd/system/
systemctl daemon-reload
systemctl start "$UNIT.service" || die "the first token failed: journalctl -u $UNIT.service"
systemctl enable --now "$UNIT.timer"
stat -c "token: %U %a (expect $owner 400)" "$OUT/token"
printf 'expires: %s UTC\n' "$(date -u -d "@$(cat "$OUT/expires")" '+%F %T')"
