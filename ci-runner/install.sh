#!/usr/bin/env bash
# ci-runner, the part operator runs without sudo (ci-runner.md). setup-root.sh does the rest once.
#
#   install.sh [check]   read-only: the deployment matches this directory and is running
#   install.sh diff      read-only: what `apply` would change (unified diffs, deployed -> Git)
#   install.sh apply     copy bin/, config.env and the isolation test to /opt/ci-runner, build
#                        box-listener (listener/, Go) into /opt/ci-runner/bin, prewarm Node and
#                        pnpm into /opt/ci-runner/tools, install and (re)start the operator's
#                        box-listener.service, remove the retired minter (its unit and script),
#                        and enable
#                        ci-runner-mirror.timer (the mirrors, every 30 s), ci-runner-tools.timer
#                        (Node and pnpm, daily) and ci-load-sample.timer (the load log
#                        ci-day-report reads); slots take new scripts at their next job. The
#                        live CI_ENABLED (drained or not) is kept.
#                        A listener that does not build (Go), or a config it refuses, installs
#                        nothing: fix it, or apply from the last commit that builds.
#   install.sh status    runners on GitHub, ci's processes, recent slot logs, Box's load
#   install.sh drain     no new jobs: CI_ENABLED=0 in the live config, idle runners removed on GitHub;
#                        running jobs finish (`apply` keeps it)
#   install.sh resume    CI_ENABLED=1 in the live config
set -euo pipefail

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)
# shellcheck source=bin/ci-runner-auth
source "$HERE/bin/ci-runner-auth"
OPT=${CI_RUNNER_DIR:-/opt/ci-runner}
SPOOL=${CI_RUNNER_SPOOL:-/var/lib/ci-runner}
UNIT_DIR=$HOME/.config/systemd/user
# the operator's user units (units/operator): the listener, and the mirrors', the tools' and the
# load sampler's services and timers.
ACME_UNITS=(box-listener.service ci-runner-mirror.service
  ci-runner-mirror.timer ci-runner-tools.service ci-runner-tools.timer ci-load-sample.service
  ci-load-sample.timer)
# The timers among them: enabled and started by apply, active in check.
ACME_TIMERS=(ci-runner-mirror.timer ci-runner-tools.timer ci-load-sample.timer)
# Box's Go (the listener's build): CI_GO, else `go` on PATH, else the owner's ~/.local/go.
GO=${CI_GO:-$(command -v go || printf '%s' "$HOME/.local/go/bin/go")}
CI_USER=ci
MODE=${1:-check}

problems=0
ok() { printf 'ok:   %s\n' "$1"; }
bad() { printf 'fail: %s\n' "$1" >&2; problems=$((problems + 1)); }
die() { printf 'error: %s\n' "$1" >&2; exit 1; }

# Repository file -> installed path under $OPT.
declare -A FILES=(
  [bin/ci-slot]=bin/ci-slot
  [bin/ci-slot-inner]=bin/ci-slot-inner
  [bin/ci-trust.sh]=bin/ci-trust.sh
  [bin/ci-trust-hook.sh]=bin/ci-trust-hook.sh
  [bin/ci-private]=bin/ci-private
  [bin/ci-pasta]=bin/ci-pasta
  [bin/ci-runner-reconcile]=bin/ci-runner-reconcile
  [bin/ci-runner-mirror]=bin/ci-runner-mirror
  [bin/ci-runner-auth]=bin/ci-runner-auth
  [bin/ci-runner-tools]=bin/ci-runner-tools
  [bin/ci-load-sample]=bin/ci-load-sample
  [bin/ci-day-report]=bin/ci-day-report
  [verify-isolation.sh]=bin/ci-verify-isolation
  [config.env]=config.env
)

live_config_value() { sed -n "s/^$1=//p" "$OPT/config.env" | tail -1; }
if [[ -f $OPT/config.env ]]; then CI_PERSONAL_LOGIN=$(live_config_value CI_PERSONAL_LOGIN); fi
# The listener's source digest (its Go files and module files, tests aside): the binary carries it
# (`box-listener --version`), so check tells a stale build.
listener_hash() {
  (cd "$HERE/listener" && find . -type f \( -name '*.go' -o -name go.mod -o -name go.sum \) \
    ! -name '*_test.go' | LC_ALL=C sort | xargs sha256sum | sha256sum | cut -c1-16)
}
# build_listener OUT: the listener built from listener/ (the SDK vendored there; its two
# dependencies pinned by go.sum), offline once Go's module cache holds them.
build_listener() {
  (cd "$HERE/listener" && GOTOOLCHAIN=local GOFLAGS=-mod=readonly "$GO" build -trimpath \
    -ldflags "-X main.sourceHash=$(listener_hash)" -o "$1" .)
}
# The listener's queue (version 2) and state, in the operator's runtime folder.
LISTENER_RUNTIME=${CI_LISTENER_RUNTIME:-${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/box-listener}
# The repositories with scale sets in the live config (CI_LISTENER_REPOS).
live_listener_repos() {
  # shellcheck disable=SC1090,SC2154
  (source "$OPT/config.env" && printf '%s\n' ${CI_LISTENER_REPOS:-})
}
# sets_ready_problem EXPECTED: what is wrong with the listener's last `scale sets ready` (stdin: its
# journal since its start, `-o cat`), nothing when it says EXPECTED sets, none left out. It says it
# once its generation has its sets, and again when a repository left out joins (ci-runner.md § The
# listener, Robustness).
sets_ready_problem() {
  local line sets skipped
  line=$(grep -F 'msg="scale sets ready"' | tail -n 1 || true)
  if [[ -z $line ]]; then
    printf 'box-listener has not said "scale sets ready" since its start (just started? check again)'
    return
  fi
  sets=$(sed -n 's/.* sets=\([0-9][0-9]*\).*/\1/p' <<<"$line")
  skipped=$(sed -n 's/.* skipped=\("[^"]*"\|[^ ]*\).*/\1/p' <<<"$line" | tr -d '"')
  [[ $sets == "$1" && -z $skipped ]] ||
    printf 'box-listener: %s scale sets ready, not %s (left out: %s; journalctl --user -u box-listener)' \
      "${sets:-no}" "$1" "${skipped:-none}"
}
# app_token_problem DIR NOW: why the App token in DIR is not being renewed, nothing when it is. The
# timer renews it every 20 minutes for an hour, so one with under 30 minutes left missed a renewal.
app_token_problem() {
  local expires
  expires=$(cat "$1/expires" 2>/dev/null) || { echo 'no token'; return; }
  [[ $expires =~ ^[0-9]+$ ]] || { echo 'unreadable expiry'; return; }
  if ((expires <= $2)); then echo 'expired: its repositories get no runner'
  elif ((expires - $2 < 1800)); then echo "not renewed, $(((expires - $2) / 60)) min left"
  fi
}

# uncovered_slots LISTENER_SLOTS SLOTS: the slots 1..SLOTS (CI_SLOTS, 16 unset) that
# LISTENER_SLOTS (CI_LISTENER_SLOTS: numbers and ranges, spaces or commas apart) leaves out, space
# apart; nothing when it covers them all. With the minter retired, nothing answers such a slot: it
# would wait for a runner config forever.
uncovered_slots() {
  local given=${1//[\'\"]/} slots=${2:-16} field low high slot
  local -A covered=()
  for field in ${given//,/ }; do
    [[ $field =~ ^([0-9]+)(-([0-9]+))?$ ]] || continue
    low=${BASH_REMATCH[1]}
    high=${BASH_REMATCH[3]:-$low}
    for ((slot = 10#$low; slot <= 10#$high; slot++)); do covered[$slot]=1; done
  done
  local -a missing=()
  for ((slot = 1; slot <= slots; slot++)); do
    [[ -n ${covered[$slot]:-} ]] || missing+=("$slot")
  done
  printf '%s' "${missing[*]}"
}
# heavy_memory_problem MEMORYMAX HEAVY: what is wrong with ci's slice cap for the listener's heavy
# budget (nothing when it holds): above step 3's heavy 6 (4d: 11, two gates' waves at once, about
# 38 GB at peak) the owner's guard must stand, a MemoryMax of at least 40 GiB (ci-runner.md § Two
# full runs at a time; a boot brings back system/user-slice.conf's 24 GB, under which heavy work
# throttles and times out). No cap (`infinity`) or one that cannot be read counts as missing. An
# unset CI_LISTENER_HEAVY is the listener's default, 10.
heavy_memory_problem() {
  local max=$1 heavy=${2:-10}
  ((heavy > 6)) || return 0
  [[ $max =~ ^[0-9]+$ ]] && ((max >= 40 * 1073741824)) && return 0
  printf "ci's slice MemoryMax is %s, not at least 40 GiB, while CI_LISTENER_HEAVY is %s (above 6): " \
    "${max:-unreadable}" "$heavy"
  printf 'the owner'"'"'s guard is missing (sudo systemctl set-property user-%s.slice MemoryMax=44G, or lower the heavy budget)' "$(id -u "$CI_USER" 2>/dev/null || echo ci)"
}
# stale_mirror_problem MIRROR NOW: what is wrong with a mirror's freshness (nothing when it holds):
# ci-runner-mirror.timer fetches it every 30 s, so a last fetch (FETCH_HEAD; a mirror never fetched
# since its clone: HEAD) over 10 minutes old means the fetches fail or nothing runs them.
stale_mirror_problem() {
  local mirror=$1 now=$2 stamp=$1/FETCH_HEAD at age
  [[ -f $stamp ]] || stamp=$mirror/HEAD
  at=$(stat -c %Y "$stamp" 2>/dev/null) || { printf 'no FETCH_HEAD or HEAD (not a mirror)'; return; }
  age=$((now - at))
  ((age > 600)) || return 0
  printf 'last fetched %s min ago (journalctl --user -u ci-runner-mirror)' "$((age / 60))"
}
# The repositories the live config serves (CI_REPOS; CI_REPO in a config from before it).
live_repos() {
  # shellcheck disable=SC1090,SC2154
  (source "$OPT/config.env" && printf '%s\n' ${CI_REPOS:-$CI_REPO})
}

# Whether a deployed file matches Git's: config.env apart from CI_ENABLED, which drain and resume
# change live.
deployed_matches() {
  local src=$1 dest=$2
  if [[ $src == config.env ]]; then
    cmp -s <(grep -v '^CI_ENABLED=' "$HERE/$src") <(grep -v '^CI_ENABLED=' "$dest" 2>/dev/null)
  else
    cmp -s "$HERE/$src" "$dest"
  fi
}

set_enabled() {
  local value=$1 tmp
  [[ -w $OPT/config.env ]] || die "$OPT/config.env is not writable (run setup-root.sh first)"
  tmp=$(mktemp "$OPT/.config.env.XXXXXX")
  sed "s/^CI_ENABLED=.*/CI_ENABLED=$value/" "$OPT/config.env" >"$tmp"
  chmod 0640 "$tmp"
  mv -f "$tmp" "$OPT/config.env"
}

case $MODE in
  check)
    id "$CI_USER" >/dev/null 2>&1 || die "user $CI_USER does not exist (run setup-root.sh)"
    uid=$(id -u "$CI_USER")
    for src in "${!FILES[@]}"; do
      if deployed_matches "$src" "$OPT/${FILES[$src]}"; then ok "$OPT/${FILES[$src]} matches $src"
      else bad "$OPT/${FILES[$src]} differs from $src (install.sh apply)"; fi
    done
    [[ $(id -nG "$CI_USER") == "$CI_USER" ]] && ok "$CI_USER is in its own group only" ||
      bad "$CI_USER has extra groups: $(id -nG "$CI_USER")"
    findmnt -n /home/ci >/dev/null && ok '/home/ci is mounted (development volume)' ||
      bad '/home/ci is not mounted'
    systemctl is-active --quiet ci-runner-nft.service && ok 'ci-runner-nft.service active (egress rules)' ||
      bad 'ci-runner-nft.service not active'
    systemctl is-active --quiet "user@$uid.service" && ok "ci's user manager active" ||
      bad "user@$uid.service not active"
    # Each repository's mirror: readable to the jobs (others: ci, under /opt/ci-runner's 2750),
    # writable to operator only.
    for repo in $(live_repos); do
      mirror=$OPT/mirror/$repo.git
      if [[ ! -d $mirror ]]; then
        printf 'info: no mirror of %s yet (ci-runner-mirror clones it)\n' "$repo"
        continue
      fi
      unreadable=$(find "$mirror" \( -type f ! -perm -o+r \) -o \( -type d ! -perm -o+rx \) | wc -l)
      writable=$(find "$mirror" -perm /go+w | wc -l)
      if ((unreadable == 0 && writable == 0)); then
        ok "mirror of $repo readable, writable by operator only"
      else
        bad "mirror of $repo: $unreadable unreadable, $writable group/other-writable (ci-runner-mirror fixes)"
      fi
      problem=$(stale_mirror_problem "$mirror" "$(date +%s)")
      [[ -z $problem ]] && ok "mirror of $repo fetched in the last 10 minutes" ||
        bad "mirror of $repo: $problem"
    done
    for owner in $(live_listener_repos | cut -d/ -f1 | tr '[:upper:]' '[:lower:]' | sort -u); do
      tokens=${CI_APP_TOKEN_DIR:-/run/ci-runner-app}
      unit=ci-runner-app-token
      if [[ $owner != "${CI_PERSONAL_LOGIN,,}" ]]; then tokens+=/owners/$owner unit+=@$owner; fi
      problem=$(app_token_problem "$tokens" "$(date +%s)")
      if [[ -z $problem ]] && systemctl is-failed --quiet "$unit.service"; then
        problem='its last renewal failed'
      fi
      [[ -z $problem ]] && ok "the App token of $owner is being renewed" ||
        bad "the App token of $owner: $problem (journalctl -u $unit)"
      [[ $unit == *@* ]] || continue
      if [[ -e $tokens/members ]]; then
        ok "the App of $owner reads its members"
      else
        printf 'info: the App of %s cannot read its members: someone with access may go unseen\n' "$owner"
      fi
    done
    tools_node=$(cat "$OPT/tools/node/latest-$(live_config_value CI_PREWARM_NODE)" 2>/dev/null || true)
    printf 'info: prewarmed Node %s, pnpm %s\n' "${tools_node:-none}" \
      "$(ls "$OPT/tools/pnpm" 2>/dev/null | tr '\n' ' ')"
    # The cap's value is the owner's (system/user-slice.conf, or a runtime trial): reported, not
    # judged.
    printf 'info: ci slice MemoryHigh=%s MemoryMax=%s CPUQuota=%s\n' \
      "$(systemctl show "user-$uid.slice" -p MemoryHigh --value)" \
      "$(systemctl show "user-$uid.slice" -p MemoryMax --value)" \
      "$(systemctl show "user-$uid.slice" -p CPUQuotaPerSecUSec --value)"
    # ...but the listener's heavy budget above step 3's needs the guard: warned, not failed.
    problem=$(heavy_memory_problem "$(systemctl show "user-$uid.slice" -p MemoryMax --value)" \
      "$(live_config_value CI_LISTENER_HEAVY | tr -d "'\"")")
    [[ -z $problem ]] || printf 'warn: %s\n' "$problem"
    [[ $(stat -c '%U:%G %a' "$SPOOL/requests") == "$CI_USER:$USER 770" ]] && ok 'request spool ci:operator 770' ||
      bad "request spool permissions: $(stat -c '%U:%G %a' "$SPOOL/requests" 2>&1)"
    [[ $(stat -c '%U:%G %a' "$SPOOL/jit") == "$USER:$CI_USER 2750" ]] && ok 'answer spool operator:ci 2750' ||
      bad "answer spool permissions: $(stat -c '%U:%G %a' "$SPOOL/jit" 2>&1)"
    for unit in "${ACME_UNITS[@]}"; do
      cmp -s "$HERE/units/operator/$unit" "$UNIT_DIR/$unit" && ok "$unit matches" ||
        bad "$unit differs (install.sh apply)"
    done
    # The retired minter: gone since ci 0.1.5 (apply removes it).
    if [[ -e $UNIT_DIR/ci-runner-mint.service || -e $OPT/bin/ci-runner-mint ]] ||
      systemctl --user is-active --quiet ci-runner-mint.service; then
      bad 'the retired ci-runner-mint is still installed or running (install.sh apply removes it)'
    else
      ok 'no ci-runner-mint (retired)'
    fi
    built=$("$OPT/bin/box-listener" --version 2>/dev/null || true)
    [[ $built == "$(listener_hash)" ]] && ok "box-listener built from listener/ ($built)" ||
      bad "box-listener is ${built:-missing}, listener/ is $(listener_hash) (install.sh apply)"
    # A proof build (-tags proof: it can drop messages on purpose) is never the installed one.
    if grep -aq BOX_LISTENER_DROP_STARTED "$OPT/bin/box-listener" 2>/dev/null; then
      bad 'box-listener is a proof build (BOX_LISTENER_DROP_STARTED): install.sh apply'
    else
      ok 'box-listener is no proof build'
    fi
    # Every slot that may run a job is the listener's: nothing else answers one now.
    uncovered=$(uncovered_slots "$(live_config_value CI_LISTENER_SLOTS | tr -d "'\"")" \
      "$(live_config_value CI_SLOTS | tr -d "'\"")")
    [[ -z $uncovered ]] && ok 'CI_LISTENER_SLOTS covers every slot up to CI_SLOTS' ||
      bad "CI_LISTENER_SLOTS leaves slot(s) $uncovered out: nothing answers them (they wait forever)"
    if [[ -n $(live_config_value CI_LISTENER_SLOTS | tr -d "'\"") ]]; then
      systemctl --user is-active --quiet box-listener.service && ok 'box-listener.service active' ||
        bad 'box-listener.service not active (CI_LISTENER_SLOTS is set)'
      # Every repository's four sets ready since its last start (a left-out one: no sessions).
      expected=$((4 * $(live_listener_repos | wc -l)))
      invocation=$(systemctl --user show -p InvocationID --value box-listener.service)
      problem=$(journalctl --user _SYSTEMD_INVOCATION_ID="$invocation" -o cat --no-pager 2>/dev/null |
        sets_ready_problem "$expected")
      [[ -z $problem ]] && ok "box-listener: $expected scale sets ready since its start" || bad "$problem"
    else
      printf 'info: no CI_LISTENER_SLOTS: box-listener idle\n'
    fi
    for timer in "${ACME_TIMERS[@]}"; do
      systemctl --user is-active --quiet "$timer" && ok "$timer active" || bad "$timer not active"
    done
    # Its last run failed (a clone or a fetch): the mirrors may be stale until the next one passes.
    if systemctl --user is-failed --quiet ci-runner-mirror.service; then
      bad 'ci-runner-mirror.service failed its last run (journalctl --user -u ci-runner-mirror)'
    else
      ok 'ci-runner-mirror.service passed its last run'
    fi
    ((problems == 0)) || exit 1
    ;;

  diff)
    built=$("$OPT/bin/box-listener" --version 2>/dev/null || true)
    [[ $built == "$(listener_hash)" ]] ||
      printf 'box-listener: built from %s, listener/ is %s (apply builds it)\n' "${built:-nothing}" \
        "$(listener_hash)"
    for src in "${!FILES[@]}"; do
      if ! deployed_matches "$src" "$OPT/${FILES[$src]}"; then
        deployed=$OPT/${FILES[$src]}
        [[ -e $deployed ]] || deployed=/dev/null
        diff -u --label "$OPT/${FILES[$src]} (deployed)" --label "$src (Git)" \
          "$deployed" "$HERE/$src" || true
      fi
    done
    for unit in "${ACME_UNITS[@]}"; do
      if ! cmp -s "$HERE/units/operator/$unit" "$UNIT_DIR/$unit"; then
        installed=$UNIT_DIR/$unit
        [[ -e $installed ]] || installed=/dev/null
        diff -u --label "$UNIT_DIR/$unit (installed)" --label "units/operator/$unit (Git)" \
          "$installed" "$HERE/units/operator/$unit" || true
      fi
    done
    ;;

  apply)
    [[ -d $OPT/bin && -w $OPT/bin ]] || die "$OPT/bin is missing or not writable (run setup-root.sh first)"
    # The live CI_ENABLED (drain, resume) survives: config.env is built with it in a temporary
    # file and installed once, so a slot never reads Git's value in between. The first install has
    # no live config and takes Git's.
    enabled=
    [[ -f $OPT/config.env ]] && enabled=$(live_config_value CI_ENABLED)
    config=$(mktemp)
    if [[ $enabled == 0 || $enabled == 1 ]]; then
      sed "s/^CI_ENABLED=.*/CI_ENABLED=$enabled/" "$HERE/config.env" >"$config"
    else
      cp "$HERE/config.env" "$config"
    fi
    # The listener, built first: a build that fails, or a config it would refuse, installs nothing.
    listener=$(mktemp)
    build_listener "$listener" || { rm -f "$config" "$listener"; die 'box-listener does not build: nothing installed'; }
    "$listener" --check-config "$config" ||
      { rm -f "$config" "$listener"; die 'config.env refused by box-listener: nothing installed'; }
    for src in "${!FILES[@]}"; do
      [[ $src == config.env ]] && continue
      # A new file in the setgid directory: owner operator, group ci.
      install -m 0750 "$HERE/$src" "$OPT/${FILES[$src]}"
    done
    install -m 0750 "$listener" "$OPT/bin/box-listener"
    install -m 0640 "$config" "$OPT/config.env"
    rm -f "$config" "$listener"
    ok "installed into $OPT (CI_ENABLED=$(live_config_value CI_ENABLED), box-listener $(listener_hash))"
    # Node and pnpm for the slots, before ci-runner-tools.timer's daily run; a failure only means
    # jobs download them.
    if "$OPT/bin/ci-runner-tools"; then ok 'prewarmed Node and pnpm in place'
    else bad 'prewarming Node and pnpm failed (jobs download them; ci-runner-tools.timer retries daily)'; fi
    mkdir -p "$UNIT_DIR"
    for unit in "${ACME_UNITS[@]}"; do
      install -m 0644 "$HERE/units/operator/$unit" "$UNIT_DIR/$unit"
    done
    # The retired minter (before ci 0.1.5): stopped, disabled, its unit and script gone.
    if [[ -e $UNIT_DIR/ci-runner-mint.service ]]; then
      systemctl --user disable --now --quiet ci-runner-mint.service || true
      rm -f "$UNIT_DIR/ci-runner-mint.service"
      ok 'the retired ci-runner-mint.service stopped and removed'
    fi
    rm -f "$OPT/bin/ci-runner-mint"
    systemctl --user daemon-reload
    for timer in "${ACME_TIMERS[@]}"; do
      systemctl --user enable --now --quiet "$timer"
    done
    ok 'ci-runner-mirror.timer, ci-runner-tools.timer and ci-load-sample.timer running'
    # Its state survives a restart (state.json), and a stop closes its sessions: restart too. With
    # no CI_LISTENER_SLOTS it exits at once and stays stopped.
    systemctl --user enable --quiet box-listener.service
    systemctl --user restart box-listener.service
    ok 'box-listener.service (re)started'
    ;;

  status)
    printf 'config: CI_ENABLED=%s CI_SLOTS=%s repos=%s\n' "$(live_config_value CI_ENABLED)" \
      "$(live_config_value CI_SLOTS)" "$(live_repos | tr '\n' ' ')"
    for repo in $(live_repos); do
      printf '\nrunners on GitHub (%s):\n' "$repo"
      gh_ "repos/$repo/actions/runners?per_page=100" \
        --jq '.runners[] | "  \(.name)  \(.status)  busy=\(.busy)"'
    done
    if [[ -f $LISTENER_RUNTIME/queue.json ]]; then
      printf '\nthe listener (slots %s): %s\n' "$(live_config_value CI_LISTENER_SLOTS)" \
        "$(jq -r '[.classes | to_entries[] | "\(.key): \(.value.running | length) running, \(.value.starting | length) starting, \(.value.assigned | length) waiting"] | join("; ")' \
          "$LISTENER_RUNTIME/queue.json")"
    fi
    printf '\nci processes: %s\n' "$(pgrep -u "$CI_USER" -c || true)"
    printf '\nlast slot log lines:\n'
    journalctl _UID="$(id -u "$CI_USER")" -n 15 --no-pager -o short 2>/dev/null | sed 's/^/  /' || true
    printf '\n%s\n' "$(uptime)"
    ;;

  drain)
    set_enabled 0
    ok 'CI_ENABLED=0: slots stop after their job'
    lprefix=$(live_config_value CI_LISTENER_PREFIX)
    for repo in $(live_repos); do
      gh_ "repos/$repo/actions/runners?per_page=100" \
        --jq ".runners[] | select(.name | startswith(\"${lprefix:-boxl}-\"))
          | select(.busy | not) | .id" |
        while read -r id; do
          gh_ "repos/$repo/actions/runners/$id" -X DELETE >/dev/null &&
            ok "removed idle runner $id ($repo)"
        done
    done
    ;;

  resume)
    set_enabled 1
    ok 'CI_ENABLED=1: slots start within a minute'
    ;;

  -h | --help) sed -n '2,17p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//' ;;
  *) printf 'usage: %s [check | diff | apply | status | drain | resume]\n' "$0" >&2; exit 2 ;;
esac
