# ci

ci queues reviewed GitHub pull requests and runs private jobs on local git snapshots.
The queue and runner can run together or separately.

Install [Bun](https://bun.sh) 1.4.2 or newer, then install the CLI:

```sh
npm install -g @magoz/ci
ci --version
ci --help
```

The npm package contains the bundled CLI. It does not install system services.
To build a standalone executable from source on Linux:

```sh
bun install --frozen-lockfile
bun run build
export PATH="$PWD/dist:$PATH"
ci serve --queue     # git, SSH and gh auth; loopback port 8321
ci serve --runner    # separate terminal; Docker, a non-root ci user and a local image
```

## Linux slot runtime

The [Linux runtime](https://github.com/magoz/ci-platform/tree/main/ci-runner) owns the scheduler,
GitHub App authentication, isolated slots and host installers.
Run `bun run test:runner` for the offline integration suite.
`ci runner --help` lists host operations. `ci repo add owner/repo --dry` checks onboarding.

## Merge

```sh
ci merge acme/web 547 --head "$reviewed_sha" --review 'reviewer: passed' --dry
ci queue
ci status
```

Remove `--dry` to submit a reviewed head. One queue per `owner/repo`, created on demand. A short
name works afterwards if unique. No App installation or runner registration. The queue checks the
exact merge against the current base with a dispatch of verify.yml and checks what landed.

- Shared repositories: ready PRs, `runner=github-hosted`, ordinary PR checks still required.
  Keep strict branch protection: update a behind branch, review the new head and requeue it.
  The queue does not change repository settings or publish replacement statuses.
- Existing `CI_GATE_ONLY=1` repositories retain their gate, status publishing and dispatch inputs.

The workflow must accept the runner input and report `static`, `test`, `e2e` by default. See
`src/gate/config.ts` for overrides. A shared merge can cost both a PR run and a dispatch.

## Run a private job

```sh
ci doctor
ci run --ref HEAD --command 'node --test'
ci runs
ci logs "$id"
ci cancel "$id"
```

Run from a trusted checkout. This explicitly submits the **committed** snapshot, not working files.
The script executes offline under `/bin/sh -ec` in `node:24-trixie-slim` (override on the service
with `CI_RUNNER_IMAGE`, preloaded locally). Bring dependencies in the image. No pull, host checkout,
Docker socket or inherited credentials. One job at a time; 2 CPUs, 2 GiB memory, 30 minutes.
`--detach` returns the id immediately. Logs are available after completion. No repository event
submits a private job. A local result does not replace GitHub's required checks.

On a host with the private slot adapter installed, use `--box` for a trusted local snapshot:

```sh
ci run --box --command 'pnpm install --frozen-lockfile && pnpm test:unit --maxWorkers=4'
```

This opts into internet access, Node, pnpm, a private Docker daemon and a cache per clone.
The listener admits one normal heavy job from spare capacity. Bash runs with `-e -o pipefail`
in a synthetic one-commit Git repository. The 30-minute timeout includes waiting for capacity.
No GitHub runner registration, workflow, remote or credentials are forwarded.
Completed jobs keep the last 4 MiB of combined output. An adapter error is a failed run;
a script that exits 125 still reports its own exit code.

## State

New installs use `~/.config/ci/config.json` (optional), `~/.local/state/ci/{queue,runner}` and
`ci serve` starts both. Explicit queue paths or an existing `~/.config/merge-queue/config.json`
select queue-only by default. Legacy installs keep their existing token and state. No migration
or second queue writer.

```bash
bun install
git config core.hooksPath .githooks   # the pre-push gate
bun run verify                        # format, tsc, lint, docs, tests, smoke
bun run merge-queue --help
```
