# ci

ci queues reviewed GitHub pull requests and runs private jobs on local git snapshots.
The queue and runner can run together or separately.

Use Bun and Effect. Run `bun install --frozen-lockfile` and `bun run verify` before pushing.
Use fictional fixtures. Keep host settings and credentials outside this repository.

## Release

Bump the version in `package.json`, commit and push main, then push the matching `vX.Y.Z` tag.
GitHub Actions verifies the commit, installs the packed CLI in a fresh prefix and publishes
that tarball with npm trusted publishing and provenance. Reruns skip published versions.
Build host artifacts separately with `ci-runner/release.sh`.
