import { describe, expect, it } from '@effect/vitest'
import { Effect, Layer, Option } from 'effect'
import { makeGitHub } from './api.ts'
import { GitHubRequestFailed, GitHubUnexpected } from './errors.ts'
import commit from './testing/recorded/commit-cccccccc.json' with { type: 'json' }
import jobs from './testing/recorded/jobs-48044581078.json' with { type: 'json' }
import pull from './testing/recorded/pull-832.json' with { type: 'json' }
import rules from './testing/recorded/rules-catalog-main.json' with { type: 'json' }
import checkRuns from './testing/recorded/check-runs-districts-release.json' with { type: 'json' }
import run from './testing/recorded/run-48044581078.json' with { type: 'json' }
import { makeFakeHttp } from './testing/fake-http.ts'
import { RepoName, Sha, StatusDescription } from './types.ts'
import type { FakeAnswer } from './testing/fake-http.ts'
import { gitHubTokenTest } from './token.ts'
import { defaultTransportConfig, GitHubTransport, makeGitHubTransport } from './transport.ts'

const repo = RepoName.make('acme/web')

const merge = Sha.make('cccccccccccccccccccccccccccccccccccccccc')

/** The live GitHub over the live transport and a scripted HttpClient (synthetic responses). */
const setup = (script: Readonly<Record<string, ReadonlyArray<FakeAnswer>>>) =>
  Effect.gen(function* () {
    const http = yield* makeFakeHttp(script)

    const transport = Layer.effect(GitHubTransport)(
      makeGitHubTransport(defaultTransportConfig)
    ).pipe(Layer.provide(Layer.merge(http.layer, gitHubTokenTest('t'))))

    const github = yield* makeGitHub.pipe(Effect.provide(transport))

    return { github, requests: http.requests }
  })

describe('GitHub', () => {
  it.effect('reads a pull request, a run, its jobs and a commit as GitHub answers them', () =>
    Effect.gen(function* () {
      const { github, requests } = yield* setup({
        [`GET repos/${repo}/pulls/832`]: [{ status: 200, body: pull }],
        [`GET repos/${repo}/actions/runs/48044581078`]: [{ status: 200, body: run }],
        [`GET repos/${repo}/actions/runs/48044581078/jobs?filter=latest&per_page=100`]: [
          { status: 200, body: jobs }
        ],
        [`GET repos/${repo}/commits/${merge}`]: [{ status: 200, body: commit }]
      })

      const pr = yield* github.pullRequest(repo, 832)
      const gateRun = yield* github.run(repo, 48044581078)
      const gateJobs = yield* github.runJobs(repo, 48044581078)
      const merged = yield* github.commit(repo, merge)

      expect([pr.number, pr.state, pr.base.ref, pr.head.sha.length]).toEqual([
        832,
        'open',
        'main',
        40
      ])
      expect([gateRun.event, gateRun.head_branch, gateRun.conclusion]).toEqual([
        'workflow_dispatch',
        'gate/pr-822',
        'success'
      ])
      expect(gateJobs.map(job => job.name)).toContain('e2e')
      expect(gateJobs.find(job => job.name === 'quarantine-plan')?.labels).toEqual([
        'self-hosted',
        'box',
        'run-48044581078'
      ])
      expect(merged.parents.length).toBe(2)
      expect((yield* requests).map(request => request.method)).toEqual(['GET', 'GET', 'GET', 'GET'])
    })
  )

  it.effect('lists runs with the filter as query parameters, encoded', () =>
    Effect.gen(function* () {
      const path = `repos/${repo}/actions/workflows/verify.yml/runs?branch=gate%2Fpr-822&event=workflow_dispatch&head_sha=${merge}&per_page=20`

      const { github } = yield* setup({
        [`GET ${path}`]: [{ status: 200, body: { total_count: 1, workflow_runs: [run] } }]
      })

      const runs = yield* github.listRuns(repo, {
        workflow: 'verify.yml',
        branch: 'gate/pr-822',
        event: 'workflow_dispatch',
        headSha: merge
      })

      expect(runs.map(found => found.id)).toEqual([48044581078])
    })
  )

  it.effect('dispatches with its inputs and returns the run GitHub names, or none', () =>
    Effect.gen(function* () {
      const path = `repos/${repo}/actions/workflows/verify.yml/dispatches`

      const named = yield* setup({
        [`POST ${path}`]: [
          { status: 200, body: { workflow_run_id: 7, run_url: 'u', html_url: 'h' } }
        ]
      })

      expect(
        yield* named.github.dispatch(repo, 'verify.yml', 'gate/pr-5', { runner: 'box' })
      ).toEqual(Option.some(7))
      expect((yield* named.requests).map(request => request.body)).toEqual([
        Option.some({ ref: 'gate/pr-5', inputs: { runner: 'box' }, return_run_details: true })
      ])

      const unnamed = yield* setup({ [`POST ${path}`]: [{ status: 204 }] })

      expect(yield* unnamed.github.dispatch(repo, 'verify.yml', 'gate/pr-5', {})).toEqual(
        Option.none()
      )

      // A 200 must name the run: one that does not is unreadable, never "none".
      const garbled = yield* setup({ [`POST ${path}`]: [{ status: 200, body: { run_url: 'u' } }] })

      const unreadable = yield* Effect.flip(
        garbled.github.dispatch(repo, 'verify.yml', 'gate/pr-5', {})
      )

      expect(unreadable).toBeInstanceOf(GitHubUnexpected)
    })
  )

  it.effect('reads a missing branch and an unset variable as none, a set one as its value', () =>
    Effect.gen(function* () {
      const { github } = yield* setup({
        [`GET repos/${repo}/git/ref/heads/main`]: [
          { status: 200, body: { object: { sha: merge } } }
        ],
        [`GET repos/${repo}/git/ref/heads/gone`]: [{ status: 404, body: { message: 'Not Found' } }],
        [`GET repos/${repo}/actions/variables/UNSET`]: [
          { status: 404, body: { message: 'Not Found' } }
        ],
        [`GET repos/${repo}/git/ref/heads/gate/pr-5`]: [
          { status: 403, body: { message: 'Resource not accessible' } }
        ],
        [`GET repos/${repo}/actions/variables/CI_GATE_ONLY`]: [
          { status: 200, body: { name: 'CI_GATE_ONLY', value: '1' } }
        ]
      })

      expect(yield* github.branchTip(repo, 'main')).toEqual(Option.some(merge))
      expect(yield* github.branchTip(repo, 'gone')).toEqual(Option.none())
      expect(yield* github.variable(repo, 'CI_GATE_ONLY')).toEqual(Option.some('1'))
      expect(yield* github.variable(repo, 'UNSET')).toEqual(Option.none())
      expect(yield* Effect.flip(github.branchTip(repo, 'gate/pr-5'))).toMatchObject({ status: 403 })
    })
  )

  it.effect('sets a status, merges with the head it must still be at, and compares', () =>
    Effect.gen(function* () {
      const { github, requests } = yield* setup({
        [`POST repos/${repo}/statuses/${merge}`]: [
          { status: 201, body: { state: 'success', context: 'review' } }
        ],
        [`PUT repos/${repo}/pulls/832/merge`]: [
          { status: 200, body: { merged: true, sha: merge, message: 'ok' } }
        ],
        [`GET repos/${repo}/compare/abc...main`]: [
          { status: 200, body: { status: 'ahead', ahead_by: 3 } }
        ]
      })

      yield* github.createStatus(repo, merge, {
        state: 'success',
        context: 'review',
        description: StatusDescription.make('pr-reviewer: passed')
      })

      const result = yield* github.merge(repo, 832, {
        sha: merge,
        method: 'squash',
        title: 'Title (#832)',
        message: 'Body\n\nGate-Run: 1'
      })

      expect(result).toEqual({ merged: true, sha: merge })
      expect(yield* github.compare(repo, 'abc', 'main')).toBe('ahead')
      expect((yield* requests).map(request => request.body)).toEqual([
        Option.some({
          state: 'success',
          context: 'review',
          description: 'pr-reviewer: passed',
          target_url: null
        }),
        Option.some({
          sha: merge,
          merge_method: 'squash',
          commit_title: 'Title (#832)',
          commit_message: 'Body\n\nGate-Run: 1'
        }),
        Option.none()
      ])
    })
  )

  it.effect(
    'marks a draft ready through GraphQL, and fails on the errors GitHub answers 200 with',
    () =>
      Effect.gen(function* () {
        const { github, requests } = yield* setup({
          ['POST graphql']: [
            {
              status: 200,
              body: { data: { markPullRequestReadyForReview: { clientMutationId: null } } }
            },
            {
              status: 200,
              body: { data: null, errors: [{ message: 'Could not resolve to a node' }] }
            }
          ]
        })

        yield* github.markReady(repo, 'PR_node_5')

        const refused = yield* Effect.flip(github.markReady(repo, 'PR_gone'))

        expect(refused).toBeInstanceOf(GitHubRequestFailed)
        expect(refused).toMatchObject({ status: 200, message: 'Could not resolve to a node' })
        expect((yield* requests).map(request => request.body)[0]).toEqual(
          Option.some({
            query: [
              'mutation($id: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $id }) {',
              'clientMutationId } }'
            ].join(' '),
            variables: { id: 'PR_node_5' }
          })
        )
      })
  )

  it.effect('fails typed on an answer it cannot read, and on a refused merge', () =>
    Effect.gen(function* () {
      const { github } = yield* setup({
        [`GET repos/${repo}/pulls/1`]: [{ status: 200, body: { number: 'one' } }],
        [`PUT repos/${repo}/pulls/1/merge`]: [
          { status: 409, body: { message: 'Head branch was modified' } }
        ]
      })

      expect((yield* Effect.flip(github.pullRequest(repo, 1)))._tag).toBe('GitHubUnexpected')

      const refused = yield* Effect.flip(
        github.merge(repo, 1, { sha: merge, method: 'squash', title: 't', message: 'm' })
      )

      expect(refused).toBeInstanceOf(GitHubRequestFailed)
      expect(refused).toMatchObject({ status: 409, message: 'Head branch was modified' })
    })
  )

  it.effect('reads a branch’s required checks and a check run as GitHub answers them', () =>
    Effect.gen(function* () {
      const catalog = RepoName.make('acme/catalog')
      const head = Sha.make('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')

      // Recorded 2026-12-11: catalog's main (ruleset 28703349) and a merged head's runs.
      const { github } = yield* setup({
        [`GET repos/${catalog}/rules/branches/main?per_page=100`]: [{ status: 200, body: rules }],
        [`GET repos/${catalog}/commits/${head}/check-runs?check_name=districts-release&filter=latest&per_page=100`]:
          [{ status: 200, body: checkRuns }]
      })

      expect(yield* github.requiredChecks(catalog, 'main')).toEqual([
        { context: 'static', integrationId: 15368 },
        { context: 'test', integrationId: 15368 },
        { context: 'e2e', integrationId: 15368 },
        { context: 'review', integrationId: null },
        { context: 'districts-release', integrationId: 15368 }
      ])

      const runs = yield* github.checkRuns(catalog, head, 'districts-release')

      expect(runs.map(each => [each.name, each.status, each.conclusion, each.app?.id])).toEqual([
        ['districts-release', 'completed', 'success', 15368],
        ['districts-release', 'completed', 'success', 15368]
      ])
    })
  )
})
