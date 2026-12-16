import { Context, Effect, Option, Result, Schema } from 'effect'
import { Yaml } from 'effect/encoding'
import type { RepoName } from '../github/types.ts'

/**
 * The quarantine list a gate run applies (web's `docs/adr/0077-automatic-test-quarantine.md`),
 * fixed when `merge-queue` dispatches it: computed here, as web's `quarantine-plan` job did
 * (`.github/scripts/quarantine-plan.sh`, ported), and passed as the run's `workflow_dispatch`
 * inputs (`quarantine`, `quarantine-run`, `quarantine-commit`), so every job of the run, a job run
 * again included, applies the same list, and no job of the run waits for the box to compute it.
 *
 * A gate run is a gate (`gate/…`) and never trusted (its code has not landed). The list is the
 * newest `quarantine-list` artifact published by a run that is trusted now: a gate's run whose
 * merge landed, or a run of a trusted branch (the base and the branches the repository variable
 * names), its commit's tree on a trusted branch's first-parent line, among the newest
 * `candidates` such runs, each line read `depth` commits deep. Fails open: anything it cannot
 * read is no list, and the run's jobs run every test.
 */

/** A test the list names, as web's configs read it (`platform/vite/test-quarantine.ts`). */
export const QuarantinedTest = Schema.Struct({
  runner: Schema.Literals(['vitest', 'playwright']),
  suite: Schema.String,
  project: Schema.String,
  file: Schema.String,
  titles: Schema.Array(Schema.String)
})

export type QuarantinedTest = typeof QuarantinedTest.Type

/** A `quarantine-list` artifact's `quarantine.json`. */
export const QuarantineList = Schema.Struct({
  version: Schema.Literal(1),
  computedAt: Schema.String,
  runs: Schema.Number,
  tests: Schema.Array(QuarantinedTest)
})

export type QuarantineList = typeof QuarantineList.Type

const decodeList = Schema.decodeUnknownResult(Schema.fromJsonString(QuarantineList))

// A reason fit for one log line: a schema error's lines (what it expected, then where) joined,
// at most this long.
const reasonWidth = 200

const oneLine = (message: string) => {
  const joined = message
    .split('\n')
    .map(line => line.trim())
    .filter(line => line !== '')
    .join(' ')

  return joined.length > reasonWidth ? `${joined.slice(0, reasonWidth - 1)}…` : joined
}

/**
 * Why the plan passed over a candidate run that published a list: its artifact could not be
 * downloaded, or its `quarantine.json` failed the strict decode. The plan goes on to an older one.
 */
export type SkippedList = { readonly run: number; readonly reason: string }

/** A skipped list in a line of the gate's log. */
export const describeSkipped = ({ run, reason }: SkippedList) =>
  `quarantine: run ${run}'s list skipped (${reason}): an older one is looked for`

/** A commit of a trusted branch's first-parent line, newest first, as GitHub lists them. */
export type LineCommit = {
  readonly sha: string
  readonly tree: string
  readonly parent: string | null
}

/** A run of the workflow, as its runs list says it. */
export type WorkflowRunSummary = {
  readonly id: number
  readonly event: string
  readonly branch: string | null
  readonly createdAt: string
  /** Its head commit's tree. */
  readonly tree: string | null
}

/**
 * What the plan reads from GitHub, each read none when it fails (the plan fails open). Live over
 * `merge-queue`'s transport and `gh run download` (`src/gate/quarantine-live.ts`).
 */
export type QuarantineSourceOperations = {
  /** `branch`'s newest commits (`depth`), from its tip; none when it is not exactly that branch. */
  readonly line: (
    repo: RepoName,
    branch: string,
    depth: number
  ) => Effect.Effect<Option.Option<ReadonlyArray<LineCommit>>>
  /** The workflow's newest runs (100), newest first. */
  readonly runs: (
    repo: RepoName,
    workflow: string
  ) => Effect.Effect<Option.Option<ReadonlyArray<WorkflowRunSummary>>>
  /** Whether run `run` has a live (unexpired) artifact `name`. */
  readonly hasArtifact: (repo: RepoName, run: number, name: string) => Effect.Effect<boolean>
  /** `quarantine.json` of run `run`'s artifact `name`, as text. */
  readonly download: (
    repo: RepoName,
    run: number,
    name: string
  ) => Effect.Effect<Option.Option<string>>
  /** A repository variable's value; none when unset or unreadable. */
  readonly variable: (repo: RepoName, name: string) => Effect.Effect<Option.Option<string>>
}

export class QuarantineSource extends Context.Service<
  QuarantineSource,
  QuarantineSourceOperations
>()('@merge-queue/QuarantineSource') {}

/** How a repository's gate finds its list (its config's `quarantine`). */
export type QuarantineSettings = {
  /** The base branch, the first trusted one. */
  readonly base: string
  /** The verify workflow's file (`verify.yml`): its runs publish the lists. */
  readonly workflow: string
  /** The artifact a trusted run's list is (`quarantine-list`). */
  readonly artifact: string
  /** The repository variable naming more trusted branches (space or comma separated), if any. */
  readonly branchesVariable: string | null
}

/** How deep each trusted line is read, and how many runs a list may come from: one page each. */
export const depth = 100

export const candidates = 10

/** The plan: a list (its run, the trusted commit that landed that run's tree), or why none. */
export type QuarantinePlan =
  | {
      readonly applied: true
      readonly list: QuarantineList
      readonly run: number
      readonly commit: string
    }
  | { readonly applied: false; readonly note: string }

const none = (note: string): QuarantinePlan => ({ applied: false, note })

/**
 * Each tree of the trusted `lines` (each newest first) to the newest commit that landed it,
 * walking each line's first parents from its tip (a commit the page does not hold ends the walk).
 * A later line's commit wins a tree two lines landed, as a newer commit of one line does.
 */
export const landedTrees = (lines: ReadonlyArray<ReadonlyArray<LineCommit>>) => {
  const landed = new Map<string, string>()

  for (const line of lines) {
    const bySha = new Map(line.map(commit => [commit.sha, commit]))
    const chain: Array<LineCommit> = []
    let at = line[0]

    while (at !== undefined && chain.length <= 1000) {
      chain.push(at)
      at = at.parent === null ? undefined : bySha.get(at.parent)
    }

    // Oldest first, so the newest commit of a tree is the one kept.
    for (const commit of chain.toReversed()) landed.set(commit.tree, commit.sha)
  }

  return landed
}

/**
 * The runs a list may come from, newest first: pushes and manual runs, on a gate branch or a
 * trusted one, whose tree landed (trusted now), at most `candidates`.
 */
export const candidateRuns = (
  runs: ReadonlyArray<WorkflowRunSummary>,
  landed: ReadonlyMap<string, string>,
  branches: ReadonlyArray<string>
) =>
  runs
    .filter(
      run =>
        (run.event === 'push' || run.event === 'workflow_dispatch') &&
        run.branch !== null &&
        (run.branch.startsWith('gate/') || branches.includes(run.branch)) &&
        run.tree !== null &&
        landed.has(run.tree)
    )
    .toSorted((left, right) => right.createdAt.localeCompare(left.createdAt))
    .slice(0, candidates)
    .flatMap(run => {
      const commit = run.tree === null ? undefined : landed.get(run.tree)

      return commit === undefined ? [] : [{ run: run.id, commit }]
    })

/** The trusted branches: the base, then those the variable names (spaces or commas apart). */
export const trustedBranches = (base: string, named: Option.Option<string>) => [
  base,
  ...Option.match(named, {
    onNone: () => [],
    onSome: value => value.split(/[\s,]+/u).filter(name => name !== '' && name !== base)
  })
]

/**
 * A gate run's plan for `repo` (`QuarantineSource`'s reads): a list, or why none. Each candidate's
 * list it passes over (`SkippedList`) goes to `skipped` first (the gate logs it).
 */
export const planQuarantine = <R = never>(
  repo: RepoName,
  settings: QuarantineSettings,
  skipped: (skip: SkippedList) => Effect.Effect<void, never, R> = () => Effect.void
) =>
  Effect.gen(function* () {
    const source = yield* QuarantineSource

    const named =
      settings.branchesVariable === null
        ? Option.none<string>()
        : yield* source.variable(repo, settings.branchesVariable)

    const branches = trustedBranches(settings.base, named)

    // A branch that cannot be read adds none and keeps the others'.
    const lines = yield* Effect.forEach(branches, branch => source.line(repo, branch, depth))

    const landed = landedTrees(lines.flatMap(Option.toArray))
    const runs = yield* source.runs(repo, settings.workflow)

    if (Option.isNone(runs)) return none(`the runs of ${settings.workflow} could not be listed`)

    for (const { run, commit } of candidateRuns(runs.value, landed, branches)) {
      if (!(yield* source.hasArtifact(repo, run, settings.artifact))) continue

      const text = yield* source.download(repo, run, settings.artifact)

      if (Option.isNone(text)) {
        yield* skipped({ run, reason: `its ${settings.artifact} could not be downloaded` })
        continue
      }

      const list = decodeList(text.value)

      if (Result.isSuccess(list)) return { applied: true, list: list.success, run, commit } as const

      yield* skipped({ run, reason: `not a quarantine list: ${oneLine(list.failure.message)}` })
    }

    return none('no run that is trusted now published a readable list')
  })

/** The inputs that carry the list (web's `verify.yml` declares them; `declaresQuarantine`). */
export const quarantineInputNames = ['quarantine', 'quarantine-run', 'quarantine-commit'] as const

/**
 * GitHub's limit on a `workflow_dispatch`'s inputs: 65,535 characters, all of them together
 * (their JSON). A list that would pass it is refused whole, never cut: a cut list would quarantine
 * some of its tests and not others, and say it applied a list it did not. The run then applies
 * none (every test runs), and the gate's log says so.
 */
export const dispatchInputsLimit = 65_535

/** A dispatch's inputs with a quarantine plan, and the plan they carry. */
export type QuarantineDispatch = {
  readonly inputs: Record<string, string>
  readonly plan: QuarantinePlan
}

/**
 * The dispatch's inputs for `plan` beside the workflow's own (`base`): the list's JSON, its run and
 * its commit, each empty for none; and the plan as applied (one too large for the inputs, refused).
 * A list that names no test passes its run and commit (the run's issues follow that list: none
 * quarantined) and no JSON: `quarantine` is non-empty exactly when there are tests to leave out.
 */
export const quarantineInputs = (
  plan: QuarantinePlan,
  base: Readonly<Record<string, string>>
): QuarantineDispatch => {
  const empty = { ...base, quarantine: '', 'quarantine-run': '', 'quarantine-commit': '' }

  if (!plan.applied) return { inputs: empty, plan }

  const inputs = {
    ...base,
    quarantine: plan.list.tests.length === 0 ? '' : JSON.stringify(plan.list),
    'quarantine-run': String(plan.run),
    'quarantine-commit': plan.commit
  }

  const size = JSON.stringify(inputs).length

  if (size > dispatchInputsLimit) {
    return {
      inputs: empty,
      plan: none(
        [
          `the list of run ${plan.run} (${plan.list.tests.length} tests) makes the dispatch's`,
          `inputs ${size} characters, over GitHub's ${dispatchInputsLimit}: refused whole`
        ].join(' ')
      )
    }
  }

  return { inputs, plan }
}

const Workflow = Schema.Struct({
  on: Schema.Struct({
    workflow_dispatch: Schema.NullOr(
      Schema.Struct({
        inputs: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown))
      })
    )
  })
})

const decodeWorkflow = Schema.decodeUnknownOption(Workflow)

/**
 * Whether the workflow file (`text`, at the gate's merge: the workflow the dispatch runs) declares
 * every quarantine input. GitHub refuses a dispatch with an input its workflow does not declare,
 * so a repository's gate passes the list only once its workflow takes it.
 */
export const declaresQuarantine = (text: string) => {
  // Effect's YAML parser is marked unstable: `quarantine.test.ts` reads web's own workflow.
  // @effect-diagnostics-next-line unstableApiUsage:off
  const parsed = Yaml.parse(text)

  if (Result.isFailure(parsed)) return false

  return Option.match(decodeWorkflow(parsed.success), {
    onNone: () => false,
    onSome: workflow => {
      const inputs = workflow.on.workflow_dispatch?.inputs ?? {}

      return quarantineInputNames.every(name => Object.hasOwn(inputs, name))
    }
  })
}

/** The plan in a line of the gate's log (the tests, one by one, for a list). */
export const describePlan = (plan: QuarantinePlan) =>
  plan.applied
    ? [
        `quarantine: the list of run ${plan.run} (landed as ${plan.commit}),`,
        `${plan.list.tests.length} test(s):`,
        plan.list.tests.map(test => `${test.file} > ${test.titles.join(' > ')}`).join('; ') ||
          '(none)'
      ].join(' ')
    : `quarantine: no list (${plan.note}): every test runs`
