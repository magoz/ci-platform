#!/usr/bin/env bash
# Only stage the declarative host config. Never modify GitHub settings or enable jobs here.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd -P)
host=${1:?host config}
repo=${2:?owner/repo}
die() { echo "$*" >&2; exit 1; }
[[ $repo =~ ^([A-Za-z0-9][A-Za-z0-9-]{0,38})/([A-Za-z0-9_.-]+)$ ]] || die 'expected owner/repo'
owner=${BASH_REMATCH[1],,}
name=${BASH_REMATCH[2]}
[[ $name != . && $name != .. ]] || die 'invalid repository'
# shellcheck source=bin/ci-runner-auth
source "$here/bin/ci-runner-auth"
# shellcheck disable=SC1091
source "$here/config.env"
token=$(app_token "$owner") || die "No usable App installation for $owner"
api() { GH_TOKEN=$token timeout 30 "$GH" api "repos/$repo$1"; }
metadata=$(api '')
jq -e --arg repo "$repo" '.private and (.archived|not) and .full_name==$repo' <<<"$metadata" >/dev/null ||
  die 'Requires a private, active repository with its canonical name'
go=${CI_GO:-$(command -v go || printf '%s' "$HOME/.local/go/bin/go")}
(cd "$here/listener" && CI_RUNNER_DIR="$here" GOTOOLCHAIN=local "$go" run -mod=readonly . --check-access "$repo")
api '/actions/runners?per_page=1' | jq -e '.runners|type=="array"' >/dev/null || die 'Cannot read runners'
api '/actions/workflows?per_page=100' | jq -e 'any(.workflows[]; .state=="active")' >/dev/null ||
  die 'No active Actions workflow'
api '/actions/runs?per_page=1' | jq -e '.workflow_runs|type=="array"' >/dev/null || die 'Cannot read Actions'
for existing in $CI_LISTENER_REPOS; do
  if [[ ${existing,,} == "${repo,,}" ]]; then echo "$repo already registered"; exit 0; fi
  other=${existing#*/}
  [[ ${other,,} != "${name,,}" ]] || die "Scale-set label collision with $existing"
done
[[ -z ${3:-} || $3 == --dry ]] || die 'expected --dry'
echo "App access, exclusive owner and active workflows verified. Labels: $name-{gate,normal,light,tail}"
[[ ${3:-} != --dry ]] || exit 0
exec 9<"$host"
flock -n 9 || die 'Config busy'
cmp -s "$here/config.env" "$host" || die 'Config changed; retry'
next=$(mktemp "$host.XXXXXX")
trap 'rm -f -- "$next"' EXIT
for key in CI_REPOS CI_LISTENER_REPOS; do
  [[ $(grep -c "^$key=" "$host") == 1 ]] || die "Expected one $key"
done
repos=$CI_REPOS
[[ " ${repos,,} " == *" ${repo,,} "* ]] || repos+=" $repo"
sed -e "s|^CI_REPOS=.*|CI_REPOS='$repos'|" \
    -e "s|^CI_LISTENER_REPOS=.*|CI_LISTENER_REPOS='$CI_LISTENER_REPOS $repo'|" "$host" >"$next"
"$here/bin/ci-runner-mint" --check-config "$next"
(cd "$here/listener" && GOTOOLCHAIN=local "$go" run -mod=readonly . --check-config "$next")
chmod --reference="$host" "$next"
mv -T "$next" "$host"
echo 'Staged in config.env. Review workflow labels and SSH mirror access, commit, then ci runner upgrade.'
