import { Effect, Layer, Option, Ref } from 'effect'
import { GitHub } from '../api.ts'
import type { CommitStatusInput, GitHubOperations, MergeInput, RunFilter } from '../api.ts'
import { GitHubRequestFailed } from '../errors.ts'
import type { GitHubError } from '../errors.ts'
import type {
  CheckRun,
  Commit,
  RequiredCheck,
  ComparisonStatus,
  Job,
  MergeResult,
  PullRequest,
  RepoName,
  Sha,
  WorkflowRun
} from '../types.ts'

/** Everything the fake GitHub knows, by key (`repo#number`, `repo:branch`, `repo:name`, …). */
export type FakeWorld = {
  readonly pulls: ReadonlyMap<string, PullRequest>
  readonly runs: ReadonlyMap<number, WorkflowRun>
  readonly jobs: ReadonlyMap<number, ReadonlyArray<Job>>
  readonly branches: ReadonlyMap<string, Sha>
  readonly commits: ReadonlyMap<string, Commit>
  readonly variables: ReadonlyMap<string, string>
  readonly comparisons: ReadonlyMap<string, ComparisonStatus>
  readonly statuses: ReadonlyArray<
    { readonly repo: RepoName; readonly sha: Sha } & CommitStatusInput
  >
  /** How many force-cancels each run lets pass before one ends it (none: the first does). */
  readonly ignoresCancels?: ReadonlyMap<number, number>
  /** The checks each branch's rules require, by `repo:branch` (none: no rule requires one). */
  readonly requiredChecks?: ReadonlyMap<string, ReadonlyArray<RequiredCheck>>
  /** The check runs on commits, oldest first. */
  readonly checkRuns?: ReadonlyArray<{ readonly repo: RepoName; readonly sha: Sha } & CheckRun>
}

/** One call the code under test made, in order: the operation and its arguments. */
export type FakeCall = { readonly operation: keyof GitHubOperations; readonly args: string }

/**
 * What a dispatch does in the fake world: the test's own reaction (create a run, start nothing),
 * returning the run id GitHub would name, if any.
 */
export type DispatchHandler = (
  repo: RepoName,
  workflow: string,
  ref: string,
  inputs: Readonly<Record<string, string>>,
  update: WorldUpdate
) => Effect.Effect<Option.Option<number>, GitHubError>

/** Changes the fake world (a handler starting a run, moving a branch). */
export type WorldUpdate = (change: (current: FakeWorld) => FakeWorld) => Effect.Effect<void>

/** What a merge does in the fake world: the squash commit's id the fake answers. */
export type MergeHandler = (
  repo: RepoName,
  number: number,
  input: MergeInput,
  update: WorldUpdate
) => Effect.Effect<Sha>

export const emptyWorld: FakeWorld = {
  pulls: new Map(),
  runs: new Map(),
  jobs: new Map(),
  branches: new Map(),
  commits: new Map(),
  variables: new Map(),
  comparisons: new Map(),
  statuses: []
}

export const pullKey = (repo: RepoName, number: number) => `${repo}#${number}`

export const branchKey = (repo: RepoName, branch: string) => `${repo}:${branch}`

const notFound = (path: string) =>
  new GitHubRequestFailed({ method: 'GET', path, status: 404, message: 'Not Found' })

/**
 * An in-memory GitHub for the gate's scenario tests: a world the test sets up and changes between
 * steps (a run finishing, main moving), a dispatch and a merge that do what the test says, a
 * ledger of every call, and failures injected per operation (`failNext`).
 */
export const fakeGitHub = (
  initial: FakeWorld = emptyWorld,
  handlers: { readonly dispatch?: DispatchHandler; readonly merge?: MergeHandler } = {}
) =>
  Effect.gen(function* () {
    const world = yield* Ref.make(initial)
    const ledger = yield* Ref.make<ReadonlyArray<FakeCall>>([])
    const failures = yield* Ref.make<ReadonlyMap<string, ReadonlyArray<GitHubError>>>(new Map())
    const lostMerges = yield* Ref.make<ReadonlyArray<GitHubError>>([])
    const update: WorldUpdate = change => Ref.update(world, change)

    // Records the call, then fails it with the next injected failure for its operation, if any.
    const enter = (operation: keyof GitHubOperations, args: ReadonlyArray<string | number>) =>
      Ref.update(ledger, calls => [...calls, { operation, args: args.join(' ') }]).pipe(
        Effect.andThen(
          Ref.modify(failures, map => {
            const [next, ...rest] = map.get(operation) ?? []

            return [next, new Map(map).set(operation, rest)] as const
          })
        ),
        Effect.flatMap(next => (next === undefined ? Effect.void : Effect.fail(next)))
      )

    const read = <A>(found: (current: FakeWorld) => A | undefined, path: string) =>
      Ref.get(world).pipe(
        Effect.flatMap(current => {
          const value = found(current)

          return value === undefined ? Effect.fail(notFound(path)) : Effect.succeed(value)
        })
      )

    const runMatches = (run: WorkflowRun, repo: RepoName, filter: RunFilter) =>
      run.repository.full_name === repo &&
      run.path.endsWith(`/${filter.workflow}`) &&
      (filter.branch === undefined || run.head_branch === filter.branch) &&
      (filter.event === undefined || run.event === filter.event) &&
      (filter.headSha === undefined || run.head_sha === filter.headSha)

    const operations: GitHubOperations = {
      pullRequest: (repo, number) =>
        enter('pullRequest', [repo, number]).pipe(
          Effect.andThen(
            read(current => current.pulls.get(pullKey(repo, number)), `pulls/${number}`)
          )
        ),
      run: (repo, id) =>
        enter('run', [repo, id]).pipe(
          Effect.andThen(read(current => current.runs.get(id), `runs/${id}`))
        ),
      runJobs: (repo, id) =>
        enter('runJobs', [repo, id]).pipe(
          Effect.andThen(Ref.get(world)),
          Effect.map(current => current.jobs.get(id) ?? [])
        ),
      listRuns: (repo, filter) =>
        enter('listRuns', [repo, filter.workflow, filter.branch ?? '', filter.event ?? '']).pipe(
          Effect.andThen(Ref.get(world)),
          Effect.map(current =>
            [...current.runs.values()]
              .filter(run => runMatches(run, repo, filter))
              .toSorted((left, right) => right.id - left.id)
              .slice(0, filter.perPage ?? 20)
          )
        ),
      dispatch: (repo, workflow, ref, inputs) =>
        enter('dispatch', [repo, workflow, ref, JSON.stringify(inputs)]).pipe(
          Effect.andThen(
            handlers.dispatch === undefined
              ? Effect.succeedNone
              : handlers.dispatch(repo, workflow, ref, inputs, update)
          )
        ),
      forceCancelRun: (repo, id) =>
        enter('forceCancelRun', [repo, id]).pipe(
          Effect.andThen(
            Ref.update(world, current => {
              const run = current.runs.get(id)
              const ignores = current.ignoresCancels?.get(id) ?? 0

              if (ignores > 0) {
                return {
                  ...current,
                  ignoresCancels: new Map(current.ignoresCancels).set(id, ignores - 1)
                }
              }

              return run === undefined || run.status === 'completed'
                ? current
                : {
                    ...current,
                    runs: new Map(current.runs).set(id, {
                      ...run,
                      status: 'completed',
                      conclusion: 'cancelled'
                    })
                  }
            })
          )
        ),
      branchTip: (repo, branch) =>
        enter('branchTip', [repo, branch]).pipe(
          Effect.andThen(Ref.get(world)),
          Effect.map(current => Option.fromNullishOr(current.branches.get(branchKey(repo, branch))))
        ),
      commit: (repo, sha) =>
        enter('commit', [repo, sha]).pipe(
          Effect.andThen(read(current => current.commits.get(sha), `commits/${sha}`))
        ),
      compare: (repo, base, head) =>
        enter('compare', [repo, base, head]).pipe(
          Effect.andThen(
            read(
              current => current.comparisons.get(`${repo}:${base}...${head}`),
              `compare/${base}...${head}`
            )
          )
        ),
      createStatus: (repo, sha, status) =>
        enter('createStatus', [repo, sha, status.context, status.state]).pipe(
          Effect.andThen(
            Ref.update(world, current => ({
              ...current,
              statuses: [...current.statuses, { repo, sha, ...status }]
            }))
          )
        ),
      statuses: (repo, sha) =>
        enter('statuses', [repo, sha]).pipe(
          Effect.andThen(Ref.get(world)),
          Effect.map(current =>
            current.statuses
              .filter(status => status.repo === repo && status.sha === sha)
              .map(status => ({
                state: status.state,
                context: status.context,
                description: status.description
              }))
              .toReversed()
          )
        ),
      merge: (repo, number, input) =>
        enter('merge', [repo, number, input.sha, input.method]).pipe(
          Effect.andThen(
            read(current => current.pulls.get(pullKey(repo, number)), `pulls/${number}`)
          ),
          // GitHub refuses a closed PR (405) and a head that moved (409, `--match-head-commit`).
          Effect.filterOrFail(
            pull => pull.state === 'open' && pull.head.sha === input.sha,
            pull =>
              new GitHubRequestFailed({
                method: 'PUT',
                path: `repos/${repo}/pulls/${number}/merge`,
                status: pull.state === 'open' ? 409 : 405,
                message:
                  pull.state === 'open'
                    ? 'Head branch was modified'
                    : 'Pull Request is not mergeable'
              })
          ),
          Effect.flatMap(pull =>
            (handlers.merge?.(repo, number, input, update) ?? Effect.succeed(pull.head.sha)).pipe(
              Effect.map(sha => ({ pull, sha }))
            )
          ),
          Effect.flatMap(({ pull, sha }) => {
            const result: MergeResult = { merged: true, sha }

            return Ref.update(world, current => ({
              ...current,
              pulls: new Map(current.pulls).set(pullKey(repo, number), {
                ...pull,
                state: 'closed',
                merged: true,
                merge_commit_sha: sha
              }),
              branches: new Map(current.branches).set(branchKey(repo, pull.base.ref), sha)
            })).pipe(
              Effect.andThen(Ref.modify(lostMerges, ([next, ...rest]) => [next, rest] as const)),
              Effect.flatMap(lost =>
                lost === undefined ? Effect.succeed(result) : Effect.fail(lost)
              )
            )
          })
        ),
      markReady: (repo, nodeId) =>
        enter('markReady', [repo, nodeId]).pipe(
          Effect.andThen(
            Ref.update(world, current => ({
              ...current,
              pulls: new Map(
                [...current.pulls].map(([key, pull]) => [
                  key,
                  pull.node_id === nodeId ? { ...pull, draft: false } : pull
                ])
              )
            }))
          )
        ),
      requiredChecks: (repo, branch) =>
        enter('requiredChecks', [repo, branch]).pipe(
          Effect.andThen(Ref.get(world)),
          Effect.map(current => current.requiredChecks?.get(branchKey(repo, branch)) ?? [])
        ),
      checkRuns: (repo, sha, name) =>
        enter('checkRuns', [repo, sha, name]).pipe(
          Effect.andThen(Ref.get(world)),
          Effect.map(current =>
            (current.checkRuns ?? [])
              .filter(run => run.repo === repo && run.sha === sha && run.name === name)
              .map(({ repo: _repo, sha: _sha, ...run }) => run)
          )
        ),
      variable: (repo, name) =>
        enter('variable', [repo, name]).pipe(
          Effect.andThen(Ref.get(world)),
          Effect.map(current => Option.fromNullishOr(current.variables.get(`${repo}:${name}`)))
        )
    }

    return {
      layer: Layer.succeed(GitHub)(operations),
      /** The world as it is now. */
      world: Ref.get(world),
      /** Changes the world between steps (a run finishes, main moves, the head moves). */
      update,
      /** Every call so far, in order. */
      ledger: Ref.get(ledger),
      /** The next call of `operation` fails with `error` (in order, when called again). */
      failNext: (operation: keyof GitHubOperations, error: GitHubError) =>
        Ref.update(failures, map =>
          new Map(map).set(operation, [...(map.get(operation) ?? []), error])
        ),
      /** The next merge happens, but its answer is lost: the call fails with `error`. */
      loseNextMerge: (error: GitHubError) => Ref.update(lostMerges, lost => [...lost, error])
    }
  })
