#!/usr/bin/env bash
# The job-start hook. A failed hook only fails the job: GitHub's runner still starts the steps that
# say `if: always()`. So a refusal ends the runner itself, before the job's containers and steps.
set -uo pipefail
"$(dirname "${BASH_SOURCE[0]}")/ci-trust.sh" && exit 0
echo 'This machine does not run this job (its trust policy). Stopping the runner.'
runner=()
worker=
pid=$$
while [[ $pid =~ ^[0-9]+$ ]] && ((pid > 1)); do
  name=
  read -r name 2>/dev/null <"/proc/$pid/comm" || break
  case $name in
    Runner.Worker) worker=$pid runner+=("$pid") ;;
    Runner.Listener) runner+=("$pid") ;;
  esac
  pid=$(sed -n 's/^PPid:[[:space:]]*//p' "/proc/$pid/status" 2>/dev/null)
done
((${#runner[@]} == 0)) || kill -KILL "${runner[@]}"
[[ -z $worker ]] || exit 1
# Never return to a worker still there: hold the job until the slot's supervisor ends it.
exec sleep infinity
