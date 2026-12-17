import { listenerSets } from './github.ts'
import type { BoxLabels } from './github.ts'

// The box's `config.env` as `merge-queue` reads it (box `ci-runner/config.env`): the runner's
// shell sources it, the listener parses it the same way.

/** `KEY=value` lines (`'…'` or `"…"` quoted, `#` comments), as the runner's shell sources them. */
export const parseEnv = (text: string): ReadonlyMap<string, string> =>
  new Map(
    text.split('\n').flatMap(line => {
      const match = /^\s*([A-Z_][A-Z0-9_]*)=(.*)$/u.exec(line)

      if (match?.[1] === undefined || match[2] === undefined) return []

      const raw = match[2].trim()
      const quoted = /^(['"])(.*?)\1(\s+#.*)?$/u.exec(raw)

      return [[match[1], quoted?.[2] ?? raw.replace(/\s+#.*$/u, '')] as const]
    })
  )

/** The listener's settings the box status reads, with the listener's own defaults. */
export type RunnerConfig = {
  /** `CI_LISTENER_REPOS`: the repositories it serves (`owner/name`). */
  readonly repos: ReadonlyArray<string>
  /** `CI_SLOTS`: the slots that may run a job (16 when unset, as the listener reads it). */
  readonly slots: number
  /** Its scale sets (`CI_LISTENER_REPOS`, `CI_LISTENER_SET_TAG`): what a box job asks for. */
  readonly labels: BoxLabels
}

const count = (value: string | undefined, fallback: number) => {
  const parsed = Number(value?.trim())

  return value !== undefined && value.trim() !== '' && Number.isInteger(parsed) && parsed >= 0
    ? parsed
    : fallback
}

/** `config.env`'s text as the box status reads it. */
export const runnerConfig = (text: string): RunnerConfig => {
  const env = parseEnv(text)

  const repos = (env.get('CI_LISTENER_REPOS') ?? '')
    .split(/\s+/u)
    .filter(repo => /^[\w.-]+\/[\w.-]+$/u.test(repo))

  return {
    repos,
    slots: count(env.get('CI_SLOTS'), 16),
    labels: listenerSets(repos, env.get('CI_LISTENER_SET_TAG') ?? '')
  }
}
