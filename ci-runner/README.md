# Linux slot runtime

The Go scheduler in `listener/` shares one pool between
repository scale sets and explicit private submissions. `bin/` owns runner startup, authentication
and isolation. `system/` and `units/` contain provisioning rules and services.

Run `bun run test:runner` on Linux with Bash, jq, OpenSSL, Python, GNU tools and Go. ShellCheck
and nftables checks run when available. Run `go test -race ./...` from `listener/` for concurrency
changes. The suite uses fake GitHub responses and a temporary spool. `testdata/` is never deployed.

## Deployment contract

The deployment must assemble this directory with four host files before running an installer:

- config.env: trusted repositories, slots, budgets, tool versions and network settings
- verify-isolation.sh: executable probes for the host's network and filesystem
- system/home-ci.mount: storage for the isolated user's home
- system/user-slice.conf: CPU, memory and IO limits

Use the host wrappers for `install.sh`, `setup-root.sh` and `setup-app-token.sh`. The last two
require root. App private keys stay on the host. Adding credentials never registers repositories.
`setup-app-token.sh` replaces the token script every account shares, so it also updates and renews
the others' services. `ci runner doctor` fails when an account's token missed a renewal.
Shared-write repositories keep hosted CI unless `CI_SHARED_REPOS` names everyone in them; private
jobs require explicit local submission.

## Host policy

For Linux cgroup v2 set `CI_ADAPTIVE=1`, `CI_GUARD_SLICE` to the runner user's absolute
cgroup directory, and `CI_GUARD_MIB` below its memory throttle. Starts are five seconds apart.
Admission uses the larger of the slice working set and reserved memory (5120 MiB per heavy
job, 1536 per light job, 512 per tail job). With `CI_HEAVY_JOBS` set to space-separated job
names, light runners also consume heavy capacity until identified as cheaper jobs.

Missing measurements or severe memory or I/O pressure pause admission. Sustained local
pressure above three quarters of the memory budget sheds one job after 45 seconds, then at
most one per minute. A GitHub completion leaves the slot charged until its next request.
After 90 seconds the listener requests teardown for that invocation alone. The outer slot
supervisor also enforces a 55 minute deadline after pickup without the listener. Keep workflow
timeouts below this bound. Deploy both scripts with the listener while drained. The optional
`local` object in queue.json reports occupancy, abandoned slots, stops and paused admission.

Set `CI_PERSONAL_LOGIN` to the lowercase GitHub login, `CI_TRUSTED_ACTOR_ID` to its numeric
ID and `CI_TRUSTED_AUTHORS` to a single-quoted, space-separated list of author emails.
The listener must own all enabled slots. Before registration it checks the App's view of
collaborators (only that ID by default), private same-repo runs, initiator, rerun actor and head
author. Scheduled runs also require the repository's current default branch. The job-start hook
checks the actual run against the IDs sent with its JIT config. A schedule can omit the sender:
the hook checks both actors, the cron payload, repository and default ref, plus any sender.
An anonymous assignment waits for GitHub to name it. A denied run can block its whole set.
After a failed check the listener pauses that set for 15 seconds. A repository denial or
an API timeout pauses all sets of that repository. Other repositories can use the slots
on the next pass. Only eligible jobs count toward demand in the gate reserve statistics.
`ci status` shows explicit workflow or repository denials. The merge queue stops and
cancels its own rejected gate; transient API errors remain retryable. Inspect `ci runner logs`
for details. Install on repositories you control alone, or name who else has access
(`CI_SHARED_REPOS`, below): email is
metadata, not a signature, and trusted workflows control what code they check out. Local
Box snapshots check author email at submission; the operator must trust the snapshot.

GitHub lists an organization's private members to an App only if it has Members read-only. Without
it someone with access can go unseen, in any organization repository. `ci runner doctor` names
those organizations, and `CI_SHARED_REPOS` repositories are refused there. After granting it, run
`setup-app-token.sh` again if the token script is older.

Set `CI_CANCEL_DENIED_RUNS=1` to let the listener use the operator's authenticated `gh` to cancel
an explicitly rejected **whole workflow run**. Default off. GitHub assigns jobs to a scale set
without binding them to individual runners. The listener rechecks repository access and the same
queued attempt, live configuration and outstanding assignment before requesting cancellation.
Only a confirmed rejection of that queued attempt appears in `ci status`. A changed decision
withdraws the denial while the set waits for fresh authorization.
It never force-cancels, drops demand on request alone or gives the App extra permissions. Repository
denials, missing evidence and API errors do not trigger cancellation. A failed request leaves
the set blocked for rechecking. GitHub's cancel endpoint takes a run ID only: the run can still
change state between the last check and the request. Jobs with `if: always()` can survive a
normal cancellation and keep the set blocked. Inspect the run before intervening manually.
The listener's user service needs `gh` on PATH with Actions write access on github.com. Check
the listener journal for missing evidence or a failed request.

`CI_READ_ONLY_EXCEPTION=owner/repo:reader-id` permits one named reader on exactly one
private repository with forking disabled. Onboarding and each registration verify all five
permission flags and the read role. The reader can never trigger a Box job.

`CI_SHARED_REPOS='owner/repo:id,id owner/other:id'` admits private repositories, forking disabled,
where the named accounts may hold any role, admin included. Any other account blocks the
repository. They never become trusted: a run one of them started or reran, or whose pull request
they opened, is refused, and so are schedules and merge queue gates there, which name the owner
whoever wrote what they run. Send those runs to hosted runners in the workflow, or they are
denied. An organization's App needs Members read-only, or the repository is refused (above).

It decides whose **runs** start here, not whose code they contain. The owner's runs include what
others merged or pushed to a branch the owner then runs, workflow files too. The head commit's
author is checked by email, which anyone who can push can forge. A repository admin can use its
Actions secrets in a workflow, so an owner's token stored there lets them start runs as the owner.
Name only people whose merged code you would run yourself, and use hosted runners where that is
not enough.

The job-start hook ends the runner when it refuses a job: a failed hook alone would leave the
steps that say `if: always()` running. It is the second check: the listener starts no runner while
a refused run waits, but GitHub, not the listener, picks the job a started runner takes. GitHub's
job debugger accepts commands before the hook, so the slot makes every debugged job fail at setup,
the owner's too. That relies on how the runner reads one timeout, and the runner updates itself:
try a refused and a debugged job again after a new version.

`CI_ADAPTIVE=1` reduces admission to half or a quarter at Linux memory PSI 15/30 or CPU
PSI 45/75 (maximum of 10 and 60 second averages). Recovery restores configured limits.
`ci runner history` lists the last 200 observed job completions from listener state. Hosted
minutes are the sum of job wall times rounded up individually, not a bill. API cache hits
are conditional GitHub reads returning 304 since listener start.

## Operation

Point `CI_RUNNER_HOST` at the deployment directory (default `~/.config/ci/runner`).
Use `ci runner status`, `doctor`, `logs`, `drain`, `resume`, `upgrade` and `rollback`.
`ci repo add owner/repo --dry` checks App access, who else has access, active workflows and
runner visibility. Without `--dry` it edits only the host config. Review workflow labels,
App administration write access and mirror SSH access before committing and upgrading.

The operator's timers keep the slots' inputs fresh. `ci-runner-mirror.timer` clones or fetches
each repository's read-only mirror every 30 seconds over the operator's SSH access. A failed
fetch fails the run, and `ci runner doctor` flags a mirror not fetched for 10 minutes.
`ci-runner-tools.timer` prewarms Node and pnpm daily. A mirror fetched in the last 20 seconds is
skipped. `ci runner logs` includes both services.

The listener answers every slot. The minter that answered slots before ci 0.1.5 is retired:
`ci runner upgrade` stops it and removes its unit and script, and `ci runner doctor` fails while
any of them remains. Keep the CLI at the service's release (`pnpm add -g @magoz/ci@<version>`):
an older CLI that cannot read a newer service's answer says so and names that command.

From a verified, clean Linux checkout run `ci-runner/release.sh`. Publish the CLI, runtime
tar and checksums from dist under the printed release tag. The host pins both commit and
archive SHA-256. A host without a CI clone can download the assets with gh. Keep Go, the
module cache or network access for the listener build, Bash and systemd on the target.
