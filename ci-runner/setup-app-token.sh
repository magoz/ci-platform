#!/usr/bin/env bash
# The listener's GitHub App token service (ci-runner.md § The GitHub App), root's part:
#
#   sudo ci-runner/setup-app-token.sh [organization]
#
# after the owner placed the App's private key and its ids (the section's steps):
#   /etc/ci-runner/github-app.pem    root:root 0600 (never readable by operator, ci or anyone else)
#   /etc/ci-runner/github-app.conf   root:root 0644, `APP_ID=<number>` and `INSTALLATION_ID=<number>`
#
# Installs root-owned copies (nothing root runs is writable by operator): the token script in
# /usr/local/libexec, its service and timer in /etc/systemd/system; enables the timer and mints the
# first token. The other accounts' services are brought up to date and renewed too. Idempotent: run
# it again after a change to any of them. Prints no secret.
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

[[ -f $KEY ]] || die "no $KEY (the App's private key: ci-runner.md § The GitHub App)"
[[ $(stat -c '%u %g %a' "$KEY") == '0 0 600' ]] || die "$KEY must be root:root 0600"
openssl pkey -in "$KEY" -noout 2>/dev/null || die "$KEY is not a private key"
[[ -f $CONF ]] || die "no $CONF (APP_ID=<number>, INSTALLATION_ID=<number>)"
[[ $(stat -c '%u' "$CONF") == 0 ]] && (((8#$(stat -c '%a' "$CONF") & 8#022) == 0)) ||
  die "$CONF must be root's and writable by root alone"
grep -qx 'APP_ID=[0-9][0-9]*' "$CONF" && grep -qx 'INSTALLATION_ID=[0-9][0-9]*' "$CONF" ||
  die "$CONF needs APP_ID=<number> and INSTALLATION_ID=<number>"
for tool in curl jq openssl; do command -v "$tool" >/dev/null || die "$tool is missing"; done

# The token script is every account's, so their services move with it: one left on an older unit would
# fail at its next renewal, and its repositories' CI would stop an hour later. The units go first: an
# older script ignores what they add, a newer one may need it.
rendered=$(mktemp)
trap 'rm -f -- "$rendered"' EXIT
for template in ci-runner-app-token ci-runner-app-token@; do
  [[ $template == "$TEMPLATE" || -e /etc/systemd/system/$template.service ]] || continue
  sed "s/^Environment=CI_RUNNER_APP_OWNER=.*/Environment=CI_RUNNER_APP_OWNER=$owner CI_PERSONAL_LOGIN=$personal/" \
    "$HERE/system/$template.service" >"$rendered"
  install -o root -g root -m 0644 "$rendered" "/etc/systemd/system/$template.service"
  install -o root -g root -m 0644 "$HERE/system/$template.timer" /etc/systemd/system/
done
systemctl daemon-reload
install -D -o root -g root -m 0755 "$HERE/bin/ci-runner-app-token" /usr/local/libexec/ci-runner-app-token

# renewed UNIT: mints UNIT's token now. A unit whose condition fails starts without error and mints
# nothing, so its new hour is what counts.
renewed() {
  local dir=/run/ci-runner-app expires
  [[ $1 != *@* ]] || dir+=/owners/${1#*@}
  systemctl start "$1.service" && expires=$(cat "$dir/expires") && ((expires - $(date +%s) > 3000))
}
# Every account, whatever fails: each one left out would stop its repositories' CI.
failed=()
if renewed "$UNIT"; then systemctl enable --now "$UNIT.timer"; else failed+=("$UNIT"); fi
timers=$(systemctl list-units --all --plain --no-legend --state=active 'ci-runner-app-token*.timer')
while read -r timer _; do
  unit=${timer%.timer}
  [[ -z $unit || $unit == "$UNIT" ]] || renewed "$unit" || failed+=("$unit")
done <<<"$timers"
((${#failed[@]} == 0)) || die "no new token from: ${failed[*]} (journalctl -u <name>)"
stat -c "token: %U %a (expect $owner 400)" "$OUT/token"
printf 'expires: %s UTC\n' "$(date -u -d "@$(cat "$OUT/expires")" '+%F %T')"
