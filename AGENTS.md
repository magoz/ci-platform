# ci

ci queues reviewed GitHub pull requests and runs private jobs on local git snapshots.
The queue and runner can run together or separately.

Use Bun and Effect. Run `bun install --frozen-lockfile` and `bun run verify` before pushing.
Use fictional fixtures. Keep host settings and credentials outside this repository.

## Release

From a clean verified Linux commit, run `bun run pack:cli`, then `npm pack ./dist/npm`.
Install the tarball in a fresh prefix, check `ci --version` and `ci --help`, then publish that
same tarball with public access. Build host artifacts with `ci-runner/release.sh`.
