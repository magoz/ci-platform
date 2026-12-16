import { Schema } from 'effect'

/** A repository, `owner/name` (`acme/web`). */
export const RepoName = Schema.String.check(Schema.isPattern(/^[\w.-]+\/[\w.-]+$/u)).pipe(
  Schema.brand('RepoName')
)

export type RepoName = typeof RepoName.Type

/** A full 40-hex commit id. */
export const Sha = Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/u)).pipe(
  Schema.brand('Sha')
)

export type Sha = typeof Sha.Type

/** A pull request, as the gate reads it (`GET /repos/{repo}/pulls/{number}`). */
export const PullRequest = Schema.Struct({
  number: Schema.Int,
  /** The GraphQL id, for the mutations REST lacks (marking a draft ready). */
  node_id: Schema.String,
  state: Schema.Literals(['open', 'closed']),
  merged: Schema.Boolean,
  draft: Schema.Boolean,
  title: Schema.String,
  body: Schema.NullOr(Schema.String),
  base: Schema.Struct({ ref: Schema.String, sha: Sha }),
  head: Schema.Struct({
    ref: Schema.String,
    sha: Sha,
    repo: Schema.NullOr(Schema.Struct({ full_name: Schema.String }))
  }),
  /** GitHub's merge readiness (`clean`, `blocked`, `behind`, `dirty`, `unknown`, …). */
  mergeable_state: Schema.String,
  /** How many commits it holds (the single pull request's read carries it; a list's does not). */
  commits: Schema.optionalKey(Schema.Int),
  /** The squash (or merge) commit, once merged. */
  merge_commit_sha: Schema.NullOr(Sha)
})

export type PullRequest = typeof PullRequest.Type

/** A workflow run (`GET /repos/{repo}/actions/runs/{id}`). */
export const WorkflowRun = Schema.Struct({
  id: Schema.Int,
  name: Schema.NullOr(Schema.String),
  path: Schema.String,
  event: Schema.String,
  status: Schema.NullOr(Schema.String),
  conclusion: Schema.NullOr(Schema.String),
  head_sha: Sha,
  head_branch: Schema.NullOr(Schema.String),
  run_attempt: Schema.Int,
  created_at: Schema.String,
  /** The run's name as shown (`run-name:`; `gate-status PR <N> <head>`). */
  display_title: Schema.optionalKey(Schema.String),
  html_url: Schema.String,
  pull_requests: Schema.Array(Schema.Struct({ number: Schema.Int })),
  repository: Schema.Struct({ full_name: Schema.String })
})

export type WorkflowRun = typeof WorkflowRun.Type

/** One job of a run (`GET /repos/{repo}/actions/runs/{id}/jobs`). */
export const Job = Schema.Struct({
  id: Schema.Int,
  name: Schema.String,
  status: Schema.String,
  conclusion: Schema.NullOr(Schema.String),
  started_at: Schema.NullOr(Schema.String),
  completed_at: Schema.NullOr(Schema.String),
  labels: Schema.Array(Schema.String),
  runner_name: Schema.NullOr(Schema.String),
  steps: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        name: Schema.String,
        status: Schema.String,
        conclusion: Schema.NullOr(Schema.String)
      })
    )
  )
})

export type Job = typeof Job.Type

export const RunList = Schema.Struct({ workflow_runs: Schema.Array(WorkflowRun) })

export const JobList = Schema.Struct({ jobs: Schema.Array(Job) })

/** A commit's tree, message and parents (`GET /repos/{repo}/commits/{sha}`). */
export const Commit = Schema.Struct({
  sha: Sha,
  commit: Schema.Struct({ tree: Schema.Struct({ sha: Sha }), message: Schema.String }),
  parents: Schema.Array(Schema.Struct({ sha: Sha }))
})

export type Commit = typeof Commit.Type

/** A branch's tip (`GET /repos/{repo}/git/ref/heads/{branch}`). */
export const Ref = Schema.Struct({ object: Schema.Struct({ sha: Sha }) })

/** How `head` relates to `base` (`GET /repos/{repo}/compare/{base}...{head}`). */
export const Comparison = Schema.Struct({
  status: Schema.Literals(['ahead', 'behind', 'identical', 'diverged'])
})

export type ComparisonStatus = (typeof Comparison.Type)['status']

/** A repository variable (`GET /repos/{repo}/actions/variables/{name}`). */
export const Variable = Schema.Struct({ value: Schema.String })

/** A workflow dispatch's answer when its run's details are asked for. */
export const DispatchDetails = Schema.Struct({ workflow_run_id: Schema.Int })

/** A GraphQL answer: its data, or the errors GitHub gives with a 200. */
export const GraphQLAnswer = Schema.Struct({
  errors: Schema.optionalKey(Schema.Array(Schema.Struct({ message: Schema.String })))
})

/** The answer to a merge (`PUT /repos/{repo}/pulls/{number}/merge`). */
export const MergeResult = Schema.Struct({ merged: Schema.Boolean, sha: Sha })

export type MergeResult = typeof MergeResult.Type

/**
 * A commit status's description: GitHub refuses one past 140 characters (code points), so it is
 * checked where it is made, before any gate work, not when GitHub answers 422 at the end.
 */
export const StatusDescription = Schema.String.check(
  Schema.makeFilter((text: string) => [...text].length <= 140, {
    expected: 'a description of at most 140 characters'
  })
).pipe(Schema.brand('StatusDescription'))

export type StatusDescription = typeof StatusDescription.Type

/** A commit status (`POST /repos/{repo}/statuses/{sha}`). */
export const CommitStatus = Schema.Struct({ state: Schema.String, context: Schema.String })

export type CommitStatusState = 'success' | 'failure' | 'error' | 'pending'

/** A status on a commit, as GitHub lists them (`GET /repos/{repo}/commits/{sha}/statuses`). */
export const CommitStatusRead = Schema.Struct({
  state: Schema.String,
  context: Schema.String,
  description: Schema.NullOr(Schema.String)
})

export type CommitStatusRead = typeof CommitStatusRead.Type

export type MergeMethod = 'squash' | 'merge' | 'rebase'

/** A branch's rules (`GET /repos/{repo}/rules/branches/{branch}`), each with its parameters. */
export const BranchRules = Schema.Array(
  Schema.Struct({ type: Schema.String, parameters: Schema.optionalKey(Schema.Unknown) })
)

/** A `required_status_checks` rule's parameters: the contexts, each with its app (or any). */
export const RequiredStatusChecks = Schema.Struct({
  required_status_checks: Schema.Array(
    Schema.Struct({
      context: Schema.String,
      integration_id: Schema.optionalKey(Schema.NullOr(Schema.Number))
    })
  )
})

/** A check the base's rules require: its context, and the app that must report it (or any). */
export type RequiredCheck = { readonly context: string; readonly integrationId: number | null }

/** A check run on a commit (`GET /repos/{repo}/commits/{sha}/check-runs`). */
export const CheckRun = Schema.Struct({
  id: Schema.Number,
  name: Schema.String,
  status: Schema.String,
  conclusion: Schema.NullOr(Schema.String),
  html_url: Schema.optionalKey(Schema.NullOr(Schema.String)),
  app: Schema.optionalKey(Schema.NullOr(Schema.Struct({ id: Schema.Number })))
})

export type CheckRun = typeof CheckRun.Type

export const CheckRunList = Schema.Struct({ check_runs: Schema.Array(CheckRun) })
