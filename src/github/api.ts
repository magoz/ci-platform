import { Schema } from 'effect'
import { Context, Effect, Layer, Option } from 'effect'
import { GitHubRequestFailed } from './errors.ts'
import type { GitHubError } from './errors.ts'
import { GitHubTransport, decodeBody } from './transport.ts'
import type { GitHubMethod, GitHubRequest } from './transport.ts'
import {
  BranchRules,
  CheckRunList,
  RequiredStatusChecks,
  Commit,
  CommitStatus,
  CommitStatusRead,
  GraphQLAnswer,
  Comparison,
  DispatchDetails,
  JobList,
  MergeResult,
  PullRequest,
  Ref,
  RunList,
  Variable,
  WorkflowRun
} from './types.ts'
import type {
  CheckRun,
  CommitStatusState,
  RequiredCheck,
  ComparisonStatus,
  Job,
  MergeMethod,
  RepoName,
  Sha,
  StatusDescription
} from './types.ts'

/** Which runs `listRuns` asks for (`GET /repos/{repo}/actions/workflows/{workflow}/runs`). */
export type RunFilter = {
  /** The workflow's file name (`verify.yml`). */
  readonly workflow: string
  readonly branch?: string | undefined
  readonly event?: string | undefined
  readonly headSha?: Sha | undefined
  readonly perPage?: number | undefined
}

export type CommitStatusInput = {
  readonly state: CommitStatusState
  readonly context: string
  /** At most 140 characters: GitHub refuses a longer one (`StatusDescription`). */
  readonly description: StatusDescription
  readonly targetUrl?: string | undefined
}

export type MergeInput = {
  /** The head the merge must still be at (`--match-head-commit`): GitHub refuses a moved one. */
  readonly sha: Sha
  readonly method: MergeMethod
  readonly title: string
  readonly message: string
}

export type GitHubOperations = {
  readonly pullRequest: (repo: RepoName, number: number) => Effect.Effect<PullRequest, GitHubError>
  readonly run: (repo: RepoName, id: number) => Effect.Effect<WorkflowRun, GitHubError>
  /** The latest attempt's jobs, all of them (a run has far fewer than 100). */
  readonly runJobs: (repo: RepoName, id: number) => Effect.Effect<ReadonlyArray<Job>, GitHubError>
  readonly listRuns: (
    repo: RepoName,
    filter: RunFilter
  ) => Effect.Effect<ReadonlyArray<WorkflowRun>, GitHubError>
  /**
   * Dispatches `workflow` on `ref` and returns its run's id when GitHub says it
   * (`return_run_details`); none when it does not, and the caller finds the run.
   */
  readonly dispatch: (
    repo: RepoName,
    workflow: string,
    ref: string,
    inputs: Readonly<Record<string, string>>
  ) => Effect.Effect<Option.Option<number>, GitHubError>
  /**
   * Cancels a run, its `if: always()` jobs too (`force-cancel`: a plain cancel leaves those queued
   * for a runner; #848's run kept two).
   */
  readonly forceCancelRun: (repo: RepoName, id: number) => Effect.Effect<void, GitHubError>
  /**
   * A branch's tip, or none when the branch does not exist (GitHub's 404, which it also answers
   * when the token cannot see the repository: the gate's first call, the pull request, fails on
   * that first). A 403 fails.
   */
  readonly branchTip: (
    repo: RepoName,
    branch: string
  ) => Effect.Effect<Option.Option<Sha>, GitHubError>
  readonly commit: (repo: RepoName, sha: Sha) => Effect.Effect<Commit, GitHubError>
  /** How `head` stands to `base`: `ahead` (base is an ancestor of head), `identical`, … */
  readonly compare: (
    repo: RepoName,
    base: string,
    head: string
  ) => Effect.Effect<ComparisonStatus, GitHubError>
  readonly createStatus: (
    repo: RepoName,
    sha: Sha,
    status: CommitStatusInput
  ) => Effect.Effect<void, GitHubError>
  /** The statuses set on a commit, newest first (every context's, each time it was set). */
  readonly statuses: (
    repo: RepoName,
    sha: Sha
  ) => Effect.Effect<ReadonlyArray<CommitStatusRead>, GitHubError>
  readonly merge: (
    repo: RepoName,
    number: number,
    input: MergeInput
  ) => Effect.Effect<MergeResult, GitHubError>
  /** Marks a draft pull request ready for review (GraphQL; `nodeId` is its `node_id`). */
  readonly markReady: (repo: RepoName, nodeId: string) => Effect.Effect<void, GitHubError>
  /**
   * The checks the rules on `branch` require (every `required_status_checks` rule's contexts, each
   * with the app that must report it, or any); none when no rule requires one.
   */
  readonly requiredChecks: (
    repo: RepoName,
    branch: string
  ) => Effect.Effect<ReadonlyArray<RequiredCheck>, GitHubError>
  /** The check runs named `name` on a commit, each suite's latest (GitHub's `filter=latest`). */
  readonly checkRuns: (
    repo: RepoName,
    sha: Sha,
    name: string
  ) => Effect.Effect<ReadonlyArray<CheckRun>, GitHubError>
  /** A repository variable's value, or none when it is not set (GitHub's 404; see `branchTip`). */
  readonly variable: (
    repo: RepoName,
    name: string
  ) => Effect.Effect<Option.Option<string>, GitHubError>
}

/** The GitHub calls the gate makes, typed, each through `GitHubTransport`. */
export class GitHub extends Context.Service<GitHub, GitHubOperations>()('@merge-queue/GitHub') {}

const enc = encodeURIComponent

// The one GraphQL call: REST cannot mark a draft ready.
const markReadyMutation = [
  'mutation($id: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $id }) {',
  'clientMutationId } }'
].join(' ')

/** A ref's path, each segment encoded and its slashes kept (`gate/pr-5`). */
const encPath = (ref: string) => ref.split('/').map(enc).join('/')

const query = (params: Readonly<Record<string, string | number | undefined>>) => {
  const entries = Object.entries(params).flatMap(([key, value]) =>
    value === undefined ? [] : [`${key}=${enc(String(value))}`]
  )

  return entries.length === 0 ? '' : `?${entries.join('&')}`
}

const decodeRequired = Schema.decodeUnknownOption(RequiredStatusChecks)

/** The live operations over the transport. */
export const makeGitHub = Effect.gen(function* () {
  const transport = yield* GitHubTransport

  const call = <S extends Schema.Top>(
    schema: S,
    method: GitHubMethod,
    path: string,
    body?: GitHubRequest['body']
  ) =>
    transport
      .request({ method, path, body })
      .pipe(Effect.flatMap(decodeBody(schema, { method, path })))

  const send = (method: GitHubMethod, path: string, body?: GitHubRequest['body']) =>
    transport.request({ method, path, body }).pipe(Effect.asVoid)

  const optional = <S extends Schema.Top>(schema: S, path: string) =>
    transport
      .request({ method: 'GET', path, accept: [404] })
      .pipe(
        Effect.flatMap(response =>
          response.status === 404
            ? Effect.succeedNone
            : decodeBody(schema, { method: 'GET', path })(response).pipe(Effect.asSome)
        )
      )

  const operations: GitHubOperations = {
    pullRequest: (repo, number) => call(PullRequest, 'GET', `repos/${repo}/pulls/${number}`),
    run: (repo, id) => call(WorkflowRun, 'GET', `repos/${repo}/actions/runs/${id}`),
    runJobs: (repo, id) =>
      call(
        JobList,
        'GET',
        `repos/${repo}/actions/runs/${id}/jobs${query({ filter: 'latest', per_page: 100 })}`
      ).pipe(Effect.map(list => list.jobs)),
    listRuns: (repo, filter) =>
      call(
        RunList,
        'GET',
        `repos/${repo}/actions/workflows/${enc(filter.workflow)}/runs${query({
          branch: filter.branch,
          event: filter.event,
          head_sha: filter.headSha,
          per_page: filter.perPage ?? 20
        })}`
      ).pipe(Effect.map(list => list.workflow_runs)),
    dispatch: (repo, workflow, ref, inputs) =>
      transport
        .request({
          method: 'POST',
          path: `repos/${repo}/actions/workflows/${enc(workflow)}/dispatches`,
          body: { ref, inputs: { ...inputs }, return_run_details: true }
        })
        .pipe(
          // 204: GitHub did not name the run. 200: it did, and must say which.
          Effect.flatMap(response =>
            response.status === 204
              ? Effect.succeedNone
              : decodeBody(DispatchDetails, {
                  method: 'POST',
                  path: `repos/${repo}/actions/workflows/${enc(workflow)}/dispatches`
                })(response).pipe(Effect.map(details => Option.some(details.workflow_run_id)))
          )
        ),
    forceCancelRun: (repo, id) => send('POST', `repos/${repo}/actions/runs/${id}/force-cancel`),
    branchTip: (repo, branch) =>
      optional(Ref, `repos/${repo}/git/ref/heads/${encPath(branch)}`).pipe(
        Effect.map(Option.map(ref => ref.object.sha))
      ),
    commit: (repo, sha) => call(Commit, 'GET', `repos/${repo}/commits/${sha}`),
    statuses: (repo, sha) =>
      call(
        Schema.Array(CommitStatusRead),
        'GET',
        `repos/${repo}/commits/${sha}/statuses?per_page=100`
      ),
    compare: (repo, base, head) =>
      call(Comparison, 'GET', `repos/${repo}/compare/${encPath(base)}...${encPath(head)}`).pipe(
        Effect.map(comparison => comparison.status)
      ),
    createStatus: (repo, sha, status) =>
      call(CommitStatus, 'POST', `repos/${repo}/statuses/${sha}`, {
        state: status.state,
        context: status.context,
        description: status.description,
        target_url: status.targetUrl ?? null
      }).pipe(Effect.asVoid),
    merge: (repo, number, input) =>
      call(MergeResult, 'PUT', `repos/${repo}/pulls/${number}/merge`, {
        sha: input.sha,
        merge_method: input.method,
        commit_title: input.title,
        commit_message: input.message
      }),
    markReady: (_repo, nodeId) =>
      call(GraphQLAnswer, 'POST', 'graphql', {
        query: markReadyMutation,
        variables: { id: nodeId }
      }).pipe(
        Effect.flatMap(answer =>
          answer.errors === undefined || answer.errors.length === 0
            ? Effect.void
            : Effect.fail(
                new GitHubRequestFailed({
                  method: 'POST',
                  path: 'graphql',
                  status: 200,
                  message: answer.errors.map(error => error.message).join('; ')
                })
              )
        )
      ),
    requiredChecks: (repo, branch) =>
      call(BranchRules, 'GET', `repos/${repo}/rules/branches/${encPath(branch)}?per_page=100`).pipe(
        Effect.map(rules =>
          rules.flatMap(rule =>
            rule.type === 'required_status_checks'
              ? Option.match(decodeRequired(rule.parameters), {
                  onNone: () => [],
                  onSome: found =>
                    found.required_status_checks.map(check => ({
                      context: check.context,
                      integrationId: check.integration_id ?? null
                    }))
                })
              : []
          )
        )
      ),
    checkRuns: (repo, sha, name) =>
      call(
        CheckRunList,
        'GET',
        `repos/${repo}/commits/${sha}/check-runs${query({
          check_name: name,
          filter: 'latest',
          per_page: 100
        })}`
      ).pipe(Effect.map(list => list.check_runs)),
    variable: (repo, name) =>
      optional(Variable, `repos/${repo}/actions/variables/${enc(name)}`).pipe(
        Effect.map(Option.map(variable => variable.value))
      )
  }

  return operations
})

/** The live GitHub, on the live transport. */
export const GitHubLive = Layer.effect(GitHub)(makeGitHub)
