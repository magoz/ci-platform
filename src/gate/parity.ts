import { Effect, Option, Schema } from 'effect'
import { Git, MergeTree } from '../git/git.ts'
import { GitHub } from '../github/api.ts'
import type { Commit, RepoName, Sha } from '../github/types.ts'
import { defaultRepoConfig, readRepoConfig } from './config.ts'
import { GateEnv, gateBranch } from './env.ts'
import { Journal } from './journal.ts'
import type { GateOutcome } from './model.ts'
import { mergeTitle, squashSummary } from './request.ts'
import type { GateRequest } from './request.ts'
import { describe } from './stop.ts'

/**
 * One check of the parity: the two sides agree, differ, differ as expected (a known difference of
 * the two tools, its note saying which, which holds as a match), or one cannot be told yet (and
 * why).
 */
export const ParityCheck = Schema.Struct({
  result: Schema.Literals(['match', 'differ', 'expected', 'unknown']),
  tm: Schema.optionalKey(Schema.String),
  mergeQueue: Schema.optionalKey(Schema.String),
  note: Schema.optionalKey(Schema.String)
})

export type ParityCheck = typeof ParityCheck.Type

/** Where tm.sh's gate commit was found: its gate branch, its status file's run, the trailer's. */
export const TmGateSource = Schema.Literals(['branch', 'status', 'trailer'])

/**
 * A dry gate compared with tm.sh's gate of the same pull request (`plans/merge-queue.md`, "Dry
 * parity"): tm.sh's gate commit and where it was found, then the merge's tree (`merge-queue`'s
 * built on tm.sh's base, so a base that moved since says nothing), the review description, and the
 * squash's title and body (once tm.sh merged).
 */
export const ParityReport = Schema.Struct({
  repo: Schema.String,
  pr: Schema.Int,
  head: Schema.String,
  tmGate: Schema.optionalKey(
    Schema.Struct({
      sha: Schema.String,
      base: Schema.String,
      source: TmGateSource,
      run: Schema.optionalKey(Schema.Int)
    })
  ),
  tree: ParityCheck,
  review: ParityCheck,
  title: ParityCheck,
  body: ParityCheck
})

export type ParityReport = typeof ParityReport.Type

type DryOutcome = Extract<GateOutcome, { readonly _tag: 'DryPassed' }>

/** tm.sh's gate commit, where it was found, and its run when known. */
type TmGate = {
  readonly commit: Commit
  readonly source: typeof TmGateSource.Type
  readonly run: number | undefined
}

const compare = (tm: string, mergeQueue: string): ParityCheck => ({
  result: tm === mergeQueue ? 'match' : 'differ',
  tm,
  mergeQueue
})

const unknown = (note: string): ParityCheck => ({ result: 'unknown', note })

/** `check`, with `note` when it differs and `when` holds. */
const noted = (check: ParityCheck, when: boolean, note: string): ParityCheck =>
  check.result === 'differ' && when ? { ...check, note } : check

const trailerRun = (message: string, trailer: string) => {
  const found = new RegExp(`^${trailer}: (\\d+)$`, 'mu').exec(message)?.[1]

  return found === undefined ? Option.none<number>() : Option.some(Number(found))
}

/** A commit's subject: its message's first line (none: empty). */
const subject = (commit: Commit | undefined) =>
  commit?.commit.message.replaceAll('\r', '').split('\n')[0] ?? ''

/** A squash commit's message as GitHub writes it: the title line, a blank line, the body. */
const splitMessage = (message: string) => {
  const [title = '', ...rest] = message.replaceAll('\r', '').split('\n')

  return { title, body: rest.join('\n').replace(/^\n/u, '') }
}

/**
 * The parity of the dry gate of `request` (its outcome `dry`) with tm.sh's gate of the same pull
 * request. tm.sh's gate commit is found on its gate branch while it exists (a merge of this head,
 * its second parent), else by the run tm.sh's status file names (`tmRun`), else by the run the
 * squash commit's trailer names once merged; none found leaves every check unknown. Reads only:
 * GitHub, and `merge-queue`'s own mirror (the base fetched by its id). Never fails: what it cannot
 * tell is `unknown`, saying why.
 */
export const parity = (request: GateRequest, dry: DryOutcome, tmRun: Option.Option<number>) =>
  Effect.gen(function* () {
    const github = yield* GitHub
    const git = yield* Git
    const env = yield* GateEnv
    const journal = yield* Journal
    const dir = env.mirror(request.repo)
    const repo: RepoName = request.repo
    const pull = yield* github.pullRequest(repo, request.pr)

    const config = yield* readRepoConfig(dir, dry.base).pipe(
      Effect.orElseSucceed(() => defaultRepoConfig)
    )

    const squash =
      pull.merged && pull.merge_commit_sha !== null
        ? Option.some(yield* github.commit(repo, pull.merge_commit_sha))
        : Option.none()

    // The head's own commit, for a single-commit PR's squash title (read once merged).
    const headCommit =
      Option.isSome(squash) && pull.commits === 1
        ? yield* github.commit(repo, request.head)
        : undefined

    const trailed = Option.flatMap(squash, commit =>
      trailerRun(commit.commit.message, config.trailer)
    )

    // tm.sh's gate commit: its branch's, while it holds this head's merge; else its run's head.
    const branchTip = yield* github.branchTip(repo, gateBranch(request.pr))

    const onBranch = yield* Option.match(branchTip, {
      onNone: () => Effect.succeedNone,
      onSome: tip =>
        github
          .commit(repo, tip)
          .pipe(
            Effect.map(commit =>
              commit.parents[1]?.sha === request.head ? Option.some(commit) : Option.none()
            )
          )
    })

    const fromRun = (run: number, source: TmGate['source']) =>
      github.run(repo, run).pipe(
        Effect.flatMap(found => github.commit(repo, found.head_sha)),
        Effect.map((commit): Option.Option<TmGate> => Option.some({ commit, source, run }))
      )

    const found: Option.Option<TmGate> = Option.isSome(onBranch)
      ? Option.some({
          commit: onBranch.value,
          source: 'branch',
          run: Option.getOrUndefined(Option.orElse(tmRun, () => trailed))
        })
      : Option.isSome(tmRun)
        ? yield* fromRun(tmRun.value, 'status')
        : Option.isSome(trailed)
          ? yield* fromRun(trailed.value, 'trailer')
          : Option.none()

    // The review description tm.sh set: the head's latest success of the review status.
    const reviewed = Option.fromNullishOr(
      (yield* github.statuses(repo, request.head)).find(
        status => status.context === config.reviewStatus && status.state === 'success'
      )?.description
    )

    const review = Option.match(reviewed, {
      onNone: () => unknown(`no ${config.reviewStatus ?? 'review'} status on the head yet`),
      onSome: description => compare(description, dry.review)
    })

    const words = Option.match(squash, {
      onNone: () => ({
        title: unknown('not merged yet'),
        body: unknown('not merged yet')
      }),
      onSome: commit => {
        const { title, body } = splitMessage(commit.commit.message)
        const summary = body.replace(new RegExp(`\\n*^${config.trailer}: \\d+$`, 'mu'), '')

        // The pull request may have changed since the dry gate read it: a difference then is the
        // moment's, not the gate's, and the note says what the PR says now.
        const titleNow = mergeTitle(pull.title, request.pr)
        const summaryNow = squashSummary(pull.body)

        // tm.sh passes GitHub no title: with one commit, web's `COMMIT_OR_PR_TITLE` squashes under
        // that commit's subject, where merge-queue always writes the PR's title.
        const byGitHub = pull.commits === 1 && title === mergeTitle(subject(headCommit), request.pr)

        const titleCheck = compare(title, dry.title)

        return {
          title:
            titleCheck.result === 'differ' && byGitHub
              ? {
                  ...titleCheck,
                  result: 'expected' as const,
                  note: "GitHub's single-commit subject (tm.sh passes no title)"
                }
              : noted(
                  titleCheck,
                  titleNow !== dry.title,
                  `the PR's title is now ${JSON.stringify(titleNow)}`
                ),
          body: noted(
            compare(summary, dry.summary),
            summaryNow !== dry.summary,
            `the PR's body now begins ${JSON.stringify(summaryNow.slice(0, 120))}`
          )
        }
      }
    })

    if (Option.isNone(found)) {
      return {
        repo,
        pr: request.pr,
        head: request.head,
        tree: unknown("tm.sh's gate commit was not found (no branch, run or trailer)"),
        review,
        ...words
      } satisfies ParityReport
    }

    const { commit, source, run } = found.value
    const gatedHead = commit.parents[1]?.sha

    // `merge-queue`'s merge on `base`: the dry gate's when the bases are one, else built again.
    const oursOn = (base: Sha | undefined) =>
      base === undefined
        ? Effect.succeedNone
        : base === dry.base
          ? Effect.succeedSome(dry.tree)
          : Effect.gen(function* () {
              yield* git.fetch(dir, [base])

              const merged = yield* git.mergeTree(dir, base, request.head)

              return MergeTree.$is('Clean')(merged) ? Option.some(merged.tree) : Option.none()
            })

    /**
     * `merge-queue`'s merge on `base` (named `named` in what it says) against `theirs` (a tree),
     * with `note` when given.
     */
    const treeAgainst = (base: Sha | undefined, named: string, theirs: Sha, note?: string) =>
      oursOn(base).pipe(
        Effect.map(ours =>
          Option.match(ours, {
            onNone: () => unknown(`no clean merge on ${named} ${base ?? '(none)'}`),
            onSome: tree => {
              const check = compare(theirs, tree)

              return note === undefined ? check : { ...check, note }
            }
          })
        )
      )

    const reusedRun = run === undefined ? 'its run' : `run ${run}`

    // tm.sh outside gate-only mode reuses the PR's own run (of GitHub's merge of the head, which
    // no run records): there is no gate merge, so the squash, once there, is what the tree is
    // compared with, built on the squash's parent. Else a run's commit (the status file's, the
    // trailer's) may be of another head of this PR, or no merge at all.
    const tree =
      commit.sha === request.head
        ? yield* Option.match(squash, {
            onNone: () =>
              Effect.succeed(
                unknown(
                  [
                    `tm.sh reused the PR's own ${reusedRun} (no gate merge), and the PR has not`,
                    'merged yet: nothing to compare the tree with'
                  ].join(' ')
                )
              ),
            onSome: landed =>
              treeAgainst(
                landed.parents[0]?.sha,
                "the squash's parent",
                landed.commit.tree.sha,
                [
                  `tm.sh reused the PR's own ${reusedRun} (no gate merge): compared with the`,
                  `squash ${landed.sha} on ${landed.parents[0]?.sha ?? '(no parent)'}`
                ].join(' ')
              )
          })
        : gatedHead === request.head
          ? yield* treeAgainst(commit.parents[0]?.sha, "tm.sh's base", commit.commit.tree.sha)
          : unknown(
              gatedHead === undefined
                ? `tm.sh's ${reusedRun} tested ${commit.sha}, which is no merge of a head`
                : `tm.sh gated ${gatedHead}, not ${request.head}`
            )

    // What the tree was compared on: tm.sh's base, or for a reused run the squash's parent.
    const base =
      commit.sha === request.head
        ? Option.getOrUndefined(Option.map(squash, landed => landed.parents[0]?.sha))
        : commit.parents[0]?.sha

    const report: ParityReport = {
      repo,
      pr: request.pr,
      head: request.head,
      tmGate:
        run === undefined
          ? { sha: commit.sha, base: base ?? '', source }
          : { sha: commit.sha, base: base ?? '', source, run },
      tree,
      review,
      ...words
    }

    yield* journal.log(
      [
        `parity with tm.sh (${source}): tree ${tree.result}, review ${review.result}, title`,
        `${words.title.result}, body ${words.body.result}`
      ].join(' ')
    )

    return report
  }).pipe(
    Effect.catch(error =>
      Effect.succeed<ParityReport>({
        repo: request.repo,
        pr: request.pr,
        head: request.head,
        tree: unknown(describe(error)),
        review: unknown(describe(error)),
        title: unknown(describe(error)),
        body: unknown(describe(error))
      })
    )
  )
