#!/usr/bin/env bash
# Build the standalone CLI and immutable runtime archive for this exact commit.
set -euo pipefail
cd "$(dirname "$0")/.."
[[ -z $(git status --porcelain) ]] || { echo 'Release requires a clean checkout' >&2; exit 1; }
rev=$(git rev-parse HEAD)
bun run build
git --no-replace-objects archive "$rev" ci-runner >dist/runner.tar
cd dist
sha256sum runner.tar ci >SHA256SUMS
printf 'runner-%s\n' "$rev"
cat SHA256SUMS
