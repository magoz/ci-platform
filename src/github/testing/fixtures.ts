import { Sha } from '../types.ts'
import type { Job, PullRequest, RepoName, WorkflowRun } from '../types.ts'

/** A 40-hex commit id made of one repeated character (`sha('a')`). */
export const sha = (character: string): Sha => Sha.make(character.repeat(40))

/** An open pull request into main, with `overrides`. */
export const pullFixture = (
  number: number,
  head: Sha,
  overrides: Partial<PullRequest> = {}
): PullRequest => ({
  number,
  node_id: `PR_node_${number}`,
  state: 'open',
  merged: false,
  draft: false,
  title: `Pull request ${number}`,
  body: `What #${number} does.`,
  base: { ref: 'main', sha: sha('0') },
  head: { ref: `branch-${number}`, sha: head, repo: { full_name: 'acme/web' } },
  mergeable_state: 'blocked',
  merge_commit_sha: null,
  ...overrides
})

/** A run of `.github/workflows/<workflow>` in `repo`, with `overrides`. */
export const runFixture = (
  repo: RepoName,
  id: number,
  workflow: string,
  overrides: Partial<WorkflowRun> = {}
): WorkflowRun => ({
  id,
  name: workflow.replace(/\.yml$/u, ''),
  path: `.github/workflows/${workflow}`,
  event: 'workflow_dispatch',
  status: 'queued',
  conclusion: null,
  head_sha: sha('1'),
  head_branch: 'gate/pr-1',
  run_attempt: 1,
  created_at: '2026-12-08T10:00:00Z',
  html_url: `https://github.com/${repo}/actions/runs/${id}`,
  pull_requests: [],
  repository: { full_name: repo },
  ...overrides
})

/** A job, completed with `conclusion` unless `overrides` say otherwise, on box's full runners. */
export const jobFixture = (
  id: number,
  name: string,
  conclusion: string | null,
  overrides: Partial<Job> = {}
): Job => ({
  id,
  name,
  status: conclusion === null ? 'in_progress' : 'completed',
  conclusion,
  started_at: '2026-12-08T10:01:00Z',
  completed_at: conclusion === null ? null : '2026-12-08T10:10:00Z',
  labels: ['self-hosted', 'box'],
  runner_name: 'box-1-1',
  ...overrides
})
