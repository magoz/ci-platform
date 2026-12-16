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
jq -e --arg event "$GITHUB_EVENT_NAME" --arg actor "$CI_TRUSTED_ACTOR_ID" '
  .repository.private == true and (.sender.id | tostring) == $actor and
  (if $event == "pull_request" then
     .pull_request.head.repo.id == .repository.id and (.pull_request.user.id | tostring) == $actor
   else $event == "workflow_dispatch" or $event == "push" end)
' "$GITHUB_EVENT_PATH" >/dev/null
