#!/usr/bin/env bash
# Check the actual assignment, independently of the listener's pre-JIT checks.
set -euo pipefail
dir=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)
# shellcheck disable=SC1091
source "$dir/config.env"
[[ ${GITHUB_RUN_ID:?} =~ ^[1-9][0-9]*$ && " ${CI_ALLOWED_RUNS:?} " == *" $GITHUB_RUN_ID "* &&
   ${CI_TRUSTED_ACTOR_ID:?} == "${GITHUB_ACTOR_ID:?}" &&
   ${GITHUB_TRIGGERING_ACTOR:?} == "${GITHUB_ACTOR:?}" &&
   ${GITHUB_REPOSITORY,,} == "${CI_RUNNER_REPO,,}" ]] || exit 1
# In a repository others may write to, a schedule or a merge queue gate names the owner whoever
# wrote what it runs (the listener's rule, trust.go).
for entry in ${CI_SHARED_REPOS:-}; do
  [[ ${entry%%:*} != "$CI_RUNNER_REPO" ]] ||
    [[ $GITHUB_EVENT_NAME != schedule && ${GITHUB_REF:?} != refs/heads/gate/* ]] || exit 1
done
jq -e --arg event "$GITHUB_EVENT_NAME" --arg actor "$CI_TRUSTED_ACTOR_ID" '
  .repository.private == true and
  # A cron payload can omit sender. The runner actor and triggering actor are checked above.
  ((.sender.id | tostring) == $actor or ($event == "schedule" and (has("sender") | not))) and
  (if $event == "schedule" then
     (.schedule | type == "string" and length > 0) and
     (.repository.full_name | ascii_downcase) == (env.CI_RUNNER_REPO | ascii_downcase) and
     (.repository.default_branch | type == "string" and length > 0) and
     env.GITHUB_REF == ("refs/heads/" + .repository.default_branch)
   elif $event == "pull_request" then
     .pull_request.head.repo.id == .repository.id and (.pull_request.user.id | tostring) == $actor
   else $event == "workflow_dispatch" or $event == "push" end)
' "$GITHUB_EVENT_PATH" >/dev/null
