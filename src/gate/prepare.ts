import { Effect, Option, Schema } from 'effect'
import { Git, MergeTree } from '../git/git.ts'
import { GitHub } from '../github/api.ts'
import { GitHubRequestFailed } from '../github/errors.ts'
import type { GitHubError } from '../github/errors.ts'
import type { PullRequest, Sha, StatusDescription } from '../github/types.ts'
import { isCiDefinitionPath, readRepoConfig } from './config.ts'
import type { RepoConfig } from './config.ts'
import { GateEnv, gateBranch } from './env.ts'
import { Journal } from './journal.ts'
import { describeRequired, extraRequired, neverReportedHint, readRequired } from './required.ts'
import { reviewDescription } from './request.ts'
import type { GateRequest } from './request.ts'
import { fail, failedAt, refuse } from './stop.ts'

/** What the gate knows once its request stands: the review text, the PR, the config, the merge. */
export type Prepared = {
  readonly mode: 'exclusive' | 'shared'
  readonly review: StatusDescription
  readonly pull: PullRequest
  readonly config: RepoConfig
  readonly base: Sha
  readonly merge: Sha
}

const PackageJson = Schema.Record(Schema.String, Schema.Json)

const decodePackageJson = Schema.decodeUnknownOption(Schema.fromJsonString(PackageJson))

/** The `package.json` keys the CI definition names, as they read at `rev`, for comparison. */
const packageKeys = (dir: string, rev: string, keys: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const git = yield* Git
    const text = yield* git.showFile(dir, rev, 'package.json')

    return Option.flatMap(text, decodePackageJson).pipe(
      Option.map(json => JSON.stringify(keys.map(key => [key, json[key] ?? null]))),
      Option.getOrElse(() => '')
    )
  })

/** GitHub's 403 message for a feature the repository's plan lacks. */
const planLimit = /Upgrade to GitHub Pro|make this repository public/iu

/**
 * GitHub's answer for a branch's rules on a plan without rulesets: a private repository of a free
 * organization or account answers 403 saying so ("Upgrade to GitHub Pro or make this repository
 * public…"), and 404 where the feature is not there at all. Either is no rules, so no extra
 * required checks (the owner's call for such a repository: queued without enforcement). Any other
 * 403 ("Resource not accessible by integration") and any other failure still fail the gate.
 */
export const isNoRulesets = (error: GitHubError): error is GitHubRequestFailed =>
  error instanceof GitHubRequestFailed &&
  (error.status === 404 || (error.status === 403 && planLimit.test(error.message)))

/**
 * The request checked, the pull request read, and the exact merge built (no worktree): the review
 * description GitHub will take; an open pull request into the config's base, at the head the review
 * covered; the base's tip fetched with the head; the repository's config at that tip; its gate
 * mode; a clean merge of the head into the tip, `--no-ff`; and no
 * change to the CI's own definition unless the review covered it. A resumed gate keeps the base and
 * merge it recorded, so its gate run stays the run of that merge.
 */
export const prepare = (request: GateRequest) =>
  Effect.gen(function* () {
    const github = yield* GitHub
    const git = yield* Git
    const journal = yield* Journal
    const env = yield* GateEnv
    const facts = yield* journal.facts

    yield* journal.stage('preparing')

    const description = reviewDescription(request.review)

    if (Option.isNone(description)) {
      return yield* refuse(
        'BAD_REQUEST',
        [
          'the review description is blank or holds a control character: pass --review one line',
          'naming the reviewer and the verdict'
        ].join(' ')
      )
    }

    if (description.value.cut) {
      yield* journal.log(`review description cut to 140 characters: ${description.value.text}`)
    }

    const pull = yield* github.pullRequest(request.repo, request.pr)

    yield* journal.record({ title: pull.title })

    // A gate resumed after its own merge (it stopped before writing the outcome) goes on to check
    // what landed: its PR merged at the head it gated.
    const mergedByThisGate =
      pull.merged && pull.head.sha === request.head && facts.merge !== undefined

    if (pull.state !== 'open' && !mergedByThisGate) {
      return yield* refuse(
        'NOT_OPEN',
        pull.merged
          ? `#${request.pr} is merged already: nothing to do`
          : `#${request.pr} is closed: reopen it, then queue it again`
      )
    }

    if (pull.head.sha !== request.head) {
      return yield* refuse(
        'HEAD_MOVED',
        [
          `#${request.pr}'s head is ${pull.head.sha}, not ${request.head}: review the new head,`,
          `then queue it with --head ${pull.head.sha}`
        ].join(' ')
      )
    }

    const dir = env.mirror(request.repo)
    const baseRef = `refs/remotes/origin/${pull.base.ref}`
    const headRef = `refs/pull/${request.pr}/head`

    yield* git.ensureBare(dir, env.remote(request.repo))
    yield* git.fetch(dir, [`+refs/heads/${pull.base.ref}:${baseRef}`, `+${headRef}:${headRef}`])

    const fetchedHead = yield* git.resolve(dir, headRef)

    if (!Option.contains(fetchedHead, request.head)) {
      return yield* refuse(
        'HEAD_MOVED',
        [
          `${headRef} is ${Option.getOrElse(fetchedHead, () => 'gone')}, not ${request.head}:`,
          'review the new head, then queue it again'
        ].join(' ')
      )
    }

    const tip = yield* git.resolve(dir, baseRef)

    if (Option.isNone(tip)) {
      return yield* refuse(
        'WRONG_BASE',
        `${pull.base.ref} does not exist: point #${request.pr} at an existing base`
      )
    }

    // A resumed gate merges what it merged before: its run is of that merge.
    const base = facts.base ?? tip.value

    const policy = yield* readRepoConfig(dir, base).pipe(
      Effect.catchTag('RepoConfigInvalid', error => refuse('CONFIG_INVALID', error.message))
    )

    if (pull.base.ref !== policy.base) {
      return yield* refuse(
        'WRONG_BASE',
        [
          `#${request.pr} targets ${pull.base.ref}, not ${policy.base}: change its base`,
          `to ${policy.base}`
        ].join(' ')
      )
    }

    const gateOnly = yield* github.variable(request.repo, policy.gateOnly.variable)
    const mode = Option.contains(gateOnly, '1') ? 'exclusive' : 'shared'

    if (facts.mode !== undefined && facts.mode !== mode) {
      return yield* refuse('CONFIG_INVALID', 'Gate mode changed; queue again with the new policy')
    }

    yield* journal.record({ mode })

    const config =
      mode === 'exclusive'
        ? policy
        : {
            ...policy,
            verify: {
              ...policy.verify,
              inputs: { ...policy.verify.inputs, runner: 'github-hosted' }
            },
            reviewStatus: null,
            quarantine: null
          }

    if (mode === 'shared' && pull.draft && !request.dry) {
      return yield* refuse('NOT_OPEN', 'Mark the PR ready so its own required checks run first.')
    }

    // The base's other required checks (beyond the gate's statuses and review): one red on the head
    // refuses now, before a gate run is spent; the pending ones are waited for before the landing.
    const noRulesets = (error: GitHubRequestFailed) => {
      const said = `${config.base}'s rules cannot be read (${error.status}: ${error.message}):`

      return journal
        .log(`${said} this plan has no rulesets, so no extra required checks`)
        .pipe(Effect.as([]))
    }

    const rules = yield* github
      .requiredChecks(request.repo, config.base)
      .pipe(Effect.catchIf(isNoRulesets, noRulesets))

    const extras = mode === 'exclusive' ? extraRequired(config, rules) : rules

    if (extras.length > 0) {
      const states = yield* readRequired(request.repo, request.head, extras)

      yield* journal.record({ requiredChecks: states })
      yield* journal.log(`${config.base}'s rules also require: ${describeRequired(states)}`)

      const missing = states.filter(each => each.state === 'missing')

      if (missing.length > 0) {
        yield* journal.log(
          [
            `${missing.map(each => each.name).join(', ')} not reported on the head yet; the gate`,
            `waits for it before landing, briefly: ${neverReportedHint}`
          ].join(' ')
        )
      }

      const red = states.filter(each => each.state === 'failure')

      if (red.length > 0) {
        const detail = [
          `the base's rules require ${describeRequired(red)} on the head, and it failed: fix or`,
          're-run it, then queue it again'
        ].join(' ')

        if (!request.dry) return yield* refuse('REQUIRED_CHECK_FAILED', detail)

        yield* journal.log(`DRY: a real run would refuse: ${detail}`)
      }
    }

    // A resumed gate's merge: from its gate branch when this mirror lacks it (a new mirror, a
    // pruned one); the branch carries the base too, its first parent.
    const resumed = (recorded: Sha) =>
      Effect.gen(function* () {
        const branch = gateBranch(request.pr)

        yield* git
          .fetch(dir, [`+refs/heads/${branch}:refs/gate/${branch}`])
          .pipe(Effect.catch(error => journal.log(`could not fetch ${branch}: ${error.message}`)))

        const found = yield* git.resolve(dir, recorded)

        if (Option.isNone(found)) {
          return yield* fail('preparing', `the merge ${recorded} this gate recorded is gone`)
        }

        return recorded
      })

    const merge =
      facts.merge !== undefined
        ? yield* resumed(facts.merge)
        : yield* Effect.gen(function* () {
            const merged = yield* git.mergeTree(dir, base, request.head)

            if (MergeTree.$is('Conflict')(merged)) {
              return yield* refuse(
                'MERGE_CONFLICT',
                merged.files.length === 0
                  ? 'the merge conflicts: merge the base into the PR, push, review, queue again'
                  : [
                      `the merge conflicts in ${merged.files.join(', ')}: merge the base into the`,
                      'PR, push, review, queue again'
                    ].join(' ')
              )
            }

            return yield* git.commitTree(
              dir,
              merged.tree,
              [base, request.head],
              [
                `Merge #${request.pr} (${request.head.slice(0, 12)}) into ${config.base}`,
                `(${base.slice(0, 12)}) for the gate`
              ].join(' '),
              env.identity
            )
          })

    yield* journal.record({ base, merge })
    yield* journal.log(`merge ${merge} of ${request.head} into ${config.base} at ${base}`)

    // What defines the CI itself: a change there needs its own review before it gates anything.
    const changed = (yield* git.changedFiles(dir, base, merge)).filter(path =>
      isCiDefinitionPath(config, path)
    )

    const packageChanged =
      (yield* packageKeys(dir, base, config.ciDefinition.packageJsonKeys)) !==
      (yield* packageKeys(dir, merge, config.ciDefinition.packageJsonKeys))

    const definition = [
      ...changed,
      ...(packageChanged
        ? [`package.json (${config.ciDefinition.packageJsonKeys.join(', ')})`]
        : [])
    ]

    if (definition.length > 0) {
      yield* journal.log(`CI DEFINITION CHANGED: ${definition.join(', ')}`)

      if (!request.dry && !request.ciChangesReviewed) {
        return yield* refuse(
          'CI_DEFINITION_CHANGED',
          [
            `${definition.join(', ')} define the CI: once a review covered them, queue it again`,
            'with --ci-changes-reviewed'
          ].join(' ')
        )
      }
    }

    return { review: description.value.text, pull, config, base, merge, mode } satisfies Prepared
  }).pipe(failedAt('preparing'))
