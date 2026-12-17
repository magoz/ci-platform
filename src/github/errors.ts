import { Schema } from 'effect'

/** GitHub answered a request with a status it was not asked to accept. */
export class GitHubRequestFailed extends Schema.TaggedError<GitHubRequestFailed>()(
  'GitHubRequestFailed',
  {
    method: Schema.String,
    path: Schema.String,
    status: Schema.Int,
    /** GitHub's own `message`, when its body had one. */
    message: Schema.String
  }
) {}

/** The request never got an answer (the network, DNS, a reset connection). */
export class GitHubUnreachable extends Schema.TaggedError<GitHubUnreachable>()(
  'GitHubUnreachable',
  { method: Schema.String, path: Schema.String, message: Schema.String }
) {}

/** GitHub answered with a body `merge-queue` cannot read as the resource it asked for. */
export class GitHubUnexpected extends Schema.TaggedError<GitHubUnexpected>()('GitHubUnexpected', {
  method: Schema.String,
  path: Schema.String,
  message: Schema.String
}) {}

/**
 * No request goes out until `until` (epoch milliseconds): GitHub's rate limit is near or spent (the
 * owner's quota, shared with the listener and Panel), or GitHub asked to back off.
 */
export class GitHubRateLimited extends Schema.TaggedError<GitHubRateLimited>()(
  'GitHubRateLimited',
  { until: Schema.Number, message: Schema.String }
) {}

/** `merge-queue`'s own hourly request budget is spent; no request goes out until `until`. */
export class GitHubBudgetExhausted extends Schema.TaggedError<GitHubBudgetExhausted>()(
  'GitHubBudgetExhausted',
  { until: Schema.Number, used: Schema.Int, budget: Schema.Int }
) {}

/** `gh auth token` printed no token (logged out, or `gh` missing). Never carries the token. */
export class GitHubTokenUnavailable extends Schema.TaggedError<GitHubTokenUnavailable>()(
  'GitHubTokenUnavailable',
  { message: Schema.String }
) {}

/** Every way a GitHub call can fail. */
export type GitHubError =
  | GitHubRequestFailed
  | GitHubUnreachable
  | GitHubUnexpected
  | GitHubRateLimited
  | GitHubBudgetExhausted
  | GitHubTokenUnavailable
