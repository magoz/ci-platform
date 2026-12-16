import type { Option } from 'effect'
import { Context, Data, Duration, Effect, Layer, Match, Schema } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { commandOutput } from '../process/command-output.ts'
import { Sha } from '../github/types.ts'

/** A git command failed: its arguments, exit code and the last line it printed to stderr. */
export class GitFailed extends Schema.TaggedError<GitFailed>()('GitFailed', {
  args: Schema.Array(Schema.String),
  exitCode: Schema.Int,
  message: Schema.String
}) {}

/**
 * `git merge-tree --write-tree`'s outcome: the merged tree, or the files that conflict (a list git
 * may leave empty for a conflict it names no file for: still a conflict).
 */
export type MergeTree = Data.TaggedEnum<{
  Clean: { readonly tree: Sha }
  Conflict: { readonly files: ReadonlyArray<string> }
}>

export const MergeTree = Data.taggedEnum<MergeTree>()

/** Who a commit `merge-queue` writes is by (the gate's merge commit). */
export type Identity = { readonly name: string; readonly email: string }

export type GitOperations = {
  /** A bare repository at `dir` whose `origin` is `url`, made when missing, its URL kept up. */
  readonly ensureBare: (dir: string, url: string) => Effect.Effect<void, GitFailed>
  /** Fetches `refspecs` from `origin`, forced (`+src:dst` as given). */
  readonly fetch: (dir: string, refspecs: ReadonlyArray<string>) => Effect.Effect<void, GitFailed>
  /** The commit `rev` names, or none. */
  readonly resolve: (dir: string, rev: string) => Effect.Effect<Option.Option<Sha>, GitFailed>
  /** The tree of commit `rev`. */
  readonly treeOf: (dir: string, rev: string) => Effect.Effect<Sha, GitFailed>
  /** Whether `ancestor` is an ancestor of (or is) `descendant`. */
  readonly isAncestor: (
    dir: string,
    ancestor: string,
    descendant: string
  ) => Effect.Effect<boolean, GitFailed>
  /** The merge of `head` into `base`, as a tree, without a worktree. */
  readonly mergeTree: (
    dir: string,
    base: string,
    head: string
  ) => Effect.Effect<MergeTree, GitFailed>
  /** A commit of `tree` with `parents` and `message`, by `identity`; returns its id. */
  readonly commitTree: (
    dir: string,
    tree: Sha,
    parents: ReadonlyArray<Sha>,
    message: string,
    identity: Identity
  ) => Effect.Effect<Sha, GitFailed>
  /** The files that differ between `from` and `to` (added, changed, deleted; no rename pairing). */
  readonly changedFiles: (
    dir: string,
    from: string,
    to: string
  ) => Effect.Effect<ReadonlyArray<string>, GitFailed>
  /** A file's text at `rev`, or none when the file is not there. */
  readonly showFile: (
    dir: string,
    rev: string,
    path: string
  ) => Effect.Effect<Option.Option<string>, GitFailed>
  /** Pushes `sha` to `ref` at `remote` (a URL), forced when `force`. */
  readonly push: (
    dir: string,
    remote: string,
    sha: Sha,
    ref: string,
    force: boolean
  ) => Effect.Effect<void, GitFailed>
  /**
   * Deletes `ref` at `remote` only while its tip is still `expected` (`--force-with-lease`): true
   * when it did; false when the ref is gone or holds another commit (someone else's push), which
   * it leaves as it is.
   */
  readonly deleteRemoteRef: (
    dir: string,
    remote: string,
    ref: string,
    expected: Sha
  ) => Effect.Effect<boolean, GitFailed>
}

/**
 * The git `merge-queue` runs, on bare repositories of its own (one per repository it gates): the
 * exact merge is built with `git merge-tree --write-tree` and `git commit-tree`, so no worktree, no
 * checkout and no install. Every call runs `git` to its end through `commandOutput`, under a time
 * limit (fetch and push longer), and none can stop for a person: no prompt, no SSH question, no
 * hook, no signing. A remote is a plain SSH URL or a local path, never one that carries a
 * credential; SSH uses the box's own key.
 */
export class Git extends Context.Service<Git, GitOperations>()('@merge-queue/Git') {}

// A git a hook started (`GIT_DIR` in a linked worktree's pre-push) would point every call at that
// repository: `merge-queue` passes on no `GIT_*` variable. Nothing may wait for a person: no
// password prompt, and SSH in batch mode (a host key it does not know, or a key with a passphrase,
// fails instead of asking).
const gitEnvironment = (environment: Readonly<Record<string, string | undefined>>) => ({
  ...Object.fromEntries(Object.entries(environment).filter(([name]) => !name.startsWith('GIT_'))),
  GIT_TERMINAL_PROMPT: '0',
  GIT_SSH_COMMAND: 'ssh -o BatchMode=yes -o ConnectTimeout=20',
  LC_ALL: 'C'
})

const lastLine = (text: string) => text.trim().split('\n').at(-1) ?? ''

const decodeSha = Schema.decodeUnknownOption(Sha)

/** How long a git call may take: a local one, and one that talks to a remote. */
export type GitTimeouts = { readonly local: Duration.Duration; readonly remote: Duration.Duration }

export const defaultGitTimeouts: GitTimeouts = {
  local: Duration.minutes(1),
  remote: Duration.minutes(10)
}

/** The live git, with the process environment it starts from (taken once, `GIT_*` dropped). */
export const makeGit = (
  environment: Readonly<Record<string, string | undefined>>,
  timeouts: GitTimeouts = defaultGitTimeouts
) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const env = gitEnvironment(environment)

    // `git` in `dir`, to its end or its time limit: its output, whatever its exit code.
    const raw = (dir: string, args: ReadonlyArray<string>, limit = timeouts.local) =>
      commandOutput(ChildProcess.make('git', [...args], { cwd: dir, env, extendEnv: false })).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.mapError(
          error => new GitFailed({ args: [...args], exitCode: -1, message: error.message })
        ),
        Effect.timeoutOrElse({
          duration: limit,
          orElse: () =>
            Effect.fail(
              new GitFailed({
                args: [...args],
                exitCode: -1,
                message: `timed out after ${Duration.format(limit)}`
              })
            )
        })
      )

    const failure = (
      args: ReadonlyArray<string>,
      output: { readonly exitCode: number; readonly stderr: string }
    ) =>
      new GitFailed({
        args: [...args],
        exitCode: output.exitCode,
        message: lastLine(output.stderr)
      })

    // `git` in `dir`, failing unless it exits 0; its stdout.
    const git = (dir: string, args: ReadonlyArray<string>, limit = timeouts.local) =>
      raw(dir, args, limit).pipe(
        Effect.flatMap(output =>
          output.exitCode === 0 ? Effect.succeed(output.stdout) : Effect.fail(failure(args, output))
        )
      )

    const sha = (args: ReadonlyArray<string>) => (stdout: string) =>
      Effect.fromOption(decodeSha(stdout.trim())).pipe(
        Effect.mapError(
          () => new GitFailed({ args: [...args], exitCode: 0, message: 'printed no commit id' })
        )
      )

    // A push runs no hook of the repository it pushes from, which `merge-queue` never installs
    // anyway.
    const pushArgs = ['-c', 'core.hooksPath=/dev/null', 'push', '--quiet']

    const operations: GitOperations = {
      ensureBare: (dir, url) =>
        raw('/', ['-C', dir, 'rev-parse', '--is-bare-repository']).pipe(
          Effect.flatMap(output =>
            output.exitCode === 0 && output.stdout.trim() === 'true'
              ? Effect.void
              : git('/', ['init', '--quiet', '--bare', dir])
          ),
          // Sets `origin` whether or not it was there, or was another URL.
          Effect.andThen(git(dir, ['config', 'remote.origin.url', url])),
          Effect.asVoid
        ),
      fetch: (dir, refspecs) =>
        git(
          dir,
          ['fetch', '--quiet', '--no-tags', '--force', 'origin', ...refspecs],
          timeouts.remote
        ).pipe(Effect.asVoid),
      resolve: (dir, rev) => {
        const args = ['rev-parse', '--verify', '--quiet', `${rev}^{commit}`]

        return raw(dir, args).pipe(
          // Exit 1: no such revision. Anything else but 0: git failed (no repository, …).
          Effect.flatMap(output =>
            Match.value(output.exitCode).pipe(
              Match.when(0, () => sha(args)(output.stdout).pipe(Effect.asSome)),
              Match.when(1, () => Effect.succeedNone),
              Match.orElse(() => Effect.fail(failure(args, output)))
            )
          )
        )
      },
      treeOf: (dir, rev) => {
        const args = ['rev-parse', '--verify', `${rev}^{tree}`]

        return git(dir, args).pipe(Effect.flatMap(sha(args)))
      },
      isAncestor: (dir, ancestor, descendant) => {
        const args = ['merge-base', '--is-ancestor', ancestor, descendant]

        return raw(dir, args).pipe(
          // Exit 0: it is; exit 1: it is not; anything else: git failed.
          Effect.flatMap(output =>
            Match.value(output.exitCode).pipe(
              Match.when(0, () => Effect.succeed(true)),
              Match.when(1, () => Effect.succeed(false)),
              Match.orElse(() => Effect.fail(failure(args, output)))
            )
          )
        )
      },
      mergeTree: (dir, base, head) => {
        const args = [
          'merge-tree',
          '--write-tree',
          '-z',
          '--name-only',
          '--no-messages',
          base,
          head
        ]

        return raw(dir, args).pipe(
          Effect.flatMap(output => {
            // NUL-separated: the tree, then (exit 1) each conflicted file. A conflict may list no
            // file (git's own), which the caller reports as a conflict all the same.
            const [tree = '', ...files] = output.stdout.split('\0').filter(part => part !== '')

            return Match.value(output.exitCode).pipe(
              Match.when(0, () =>
                sha(args)(tree).pipe(
                  Effect.map((clean): MergeTree => MergeTree.Clean({ tree: clean }))
                )
              ),
              Match.when(1, () => Effect.succeed<MergeTree>(MergeTree.Conflict({ files }))),
              Match.orElse(() => Effect.fail(failure(args, output)))
            )
          })
        )
      },
      commitTree: (dir, tree, parents, message, identity) => {
        const args = [
          '-c',
          `user.name=${identity.name}`,
          '-c',
          `user.email=${identity.email}`,
          'commit-tree',
          '--no-gpg-sign',
          tree,
          ...parents.flatMap(parent => ['-p', parent]),
          '-m',
          message
        ]

        return git(dir, args).pipe(Effect.flatMap(sha(args)))
      },
      changedFiles: (dir, from, to) =>
        git(dir, ['diff', '-z', '--name-only', '--no-renames', from, to]).pipe(
          Effect.map(stdout => stdout.split('\0').filter(file => file !== ''))
        ),
      showFile: (dir, rev, path) => {
        const args = ['cat-file', 'blob', `${rev}:${path}`]

        return raw(dir, args).pipe(
          // A missing path at a revision that exists is none; a missing revision fails.
          Effect.flatMap(output =>
            output.exitCode === 0
              ? Effect.succeedSome(output.stdout)
              : /^fatal: path '.*' does not exist in /mu.test(output.stderr)
                ? Effect.succeedNone
                : Effect.fail(failure(args, output))
          )
        )
      },
      push: (dir, remote, commit, ref, force) =>
        git(
          dir,
          [...pushArgs, ...(force ? ['--force'] : []), remote, `${commit}:${ref}`],
          timeouts.remote
        ).pipe(Effect.asVoid),
      deleteRemoteRef: (dir, remote, ref, expected) => {
        const args = [...pushArgs, `--force-with-lease=${ref}:${expected}`, remote, '--delete', ref]

        return raw(dir, args, timeouts.remote).pipe(
          Effect.flatMap(output => {
            if (output.exitCode === 0) return Effect.succeed(true)

            // The lease did not hold: the ref is gone, or another commit is there.
            if (/stale info|remote ref does not exist/u.test(output.stderr)) {
              return Effect.succeed(false)
            }

            return Effect.fail(failure(args, output))
          })
        )
      }
    }

    return operations
  })

/** The live git, from `environment` (`GIT_*` dropped), with `timeouts`. */
export const gitLayer = (
  environment: Readonly<Record<string, string | undefined>>,
  timeouts: GitTimeouts = defaultGitTimeouts
) => Layer.effect(Git)(makeGit(environment, timeouts))

/** The live git, from this process's environment. */
export const GitLive = Layer.effect(Git)(Effect.suspend(() => makeGit({ ...process.env })))
