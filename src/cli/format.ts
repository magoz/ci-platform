import type { BoxSummary } from '../api/box.ts'
import type { BoxHintsAnswer } from '../api/merges.ts'
import type { Status, StatusEntry, TmEntry } from '../api/status.ts'
import { isQueueEntry } from '../api/status.ts'
import type { ParityCheck, ParityReport } from '../gate/parity.ts'
import { Match, Option } from 'effect'
import { deployPassed } from '../gate/deploy.ts'
import { GateOutcome, Verification } from '../gate/model.ts'
import { DeployWatch } from '../queue/entry.ts'

/** One entry on a line: its PR, Panel's stage and outcome, its id (or tm.sh), what it said. */
export const formatEntry = (entry: StatusEntry | TmEntry) => {
  const who = isQueueEntry(entry) ? entry.id : 'tm.sh'

  const place =
    isQueueEntry(entry) && entry.position !== undefined ? ` #${entry.position} in line` : ''

  const dry = entry.dry ? ' dry' : ''
  const said = entry.detail === undefined ? '' : `: ${entry.detail}`

  return `#${entry.pr} ${entry.stage}/${entry.outcome}${dry}${place} (${who})${said}`
}

const count = (name: string, used: number, cap: number) => `${name} ${used}/${cap}`

/** The box's CI on a few lines: the slots and runs, what waits, the last failure, what holds. */
export const formatBox = (box: BoxSummary) => {
  const { slots, full, light, listener, minterSlots } = box.box

  // The minter's caps while it has slots; once every slot is the listener's (box step 4d), the
  // listener's classes against their budgets instead.
  const classes =
    minterSlots !== 0
      ? [count('full', full.used, full.cap), count('light', light.used, light.cap)]
      : listener === undefined
        ? ['the minter has no slots, the listener no budgets shown (stopped?)']
        : [
            `${count('heavy', listener.heavy.used, listener.heavy.cap)} (reserve ${listener.reserve})`,
            count('light', listener.light.used, listener.light.cap),
            count('tail', listener.tail.used, listener.tail.cap)
          ]

  const lines = [
    `box: ${[count('slots', slots.used, slots.cap), ...classes].join(', ')}`,
    ...box.running.map(
      run => `  ${run.denial ?? 'running'} ${run.repo} ${run.event} ${run.title} (${run.url})`
    ),
    ...box.waiting.map(run => `  ${run.denial ?? 'waiting'} ${run.repo} ${run.event} ${run.title}`)
  ]

  if (box.failed && box.latestFailure !== undefined) {
    const { repo, title, job, test } = box.latestFailure

    const failing = job === undefined ? '' : `, ${job}`
    const where = test === undefined ? '' : ` (${test})`

    lines.push(`  last run failed: ${repo} ${title}${failing}${where}`)
  }

  for (const run of box.stranded) {
    lines.push(
      [
        `  STRANDED: ${run.repo} run ${run.id} is admitted, but the minter no longer mints`,
        `for ${run.repo}`
      ].join(' ')
    )
  }

  return lines
}

/**
 * `merge-queue status`: each queue's entries, `merge-queue`'s GitHub use, and the box's CI when
 * there is one.
 */
export const formatStatus = (status: Status) => [
  `merge-queue ${status.version}; GitHub ${status.github.used}/${status.github.budget} this hour`,
  ...status.queues.flatMap(queue =>
    queue.entries.length === 0
      ? [`${queue.repo}: empty`]
      : [`${queue.repo}:`, ...queue.entries.map(entry => `  ${formatEntry(entry)}`)]
  ),
  ...(status.box === undefined ? ['box: no minter here'] : formatBox(status.box))
]

const check = (name: string, result: ParityCheck) => {
  const sides =
    result.result === 'differ' || result.result === 'expected'
      ? `: tm.sh ${JSON.stringify(result.tm)}, merge-queue ${JSON.stringify(result.mergeQueue)}`
      : ''

  const note = result.note === undefined ? '' : ` (${result.note})`

  return `  ${name}: ${result.result}${sides}${note}`
}

const tmGateLine = ({ pr, tmGate }: ParityReport) => {
  if (tmGate === undefined) return `#${pr}: tm.sh's gate commit not found`

  const run = tmGate.run === undefined ? '' : `, run ${tmGate.run}`

  return `#${pr}: tm.sh's gate ${tmGate.sha} on ${tmGate.base} (${tmGate.source}${run})`
}

const unwritten =
  "box-hints.json not written: the minter does not see these hints (merge-queue's log says why)"

/**
 * The urgent hints, one line each (a run, or every run on a branch), and a last line when the file
 * could not be written: then the minter does not see them.
 */
export const formatHints = (answer: BoxHintsAnswer) => [
  ...(answer.hints.length === 0 ? ['no urgent hints'] : []),
  ...answer.hints.map(hint => {
    const what = 'run' in hint ? `run ${hint.run}` : `every run on ${hint.branch}`
    const until = new Date(hint.until * 1000).toISOString()

    return `${hint.repo} ${what} urgent until ${until} (${hint.by})`
  }),
  ...(answer.written ? [] : [unwritten])
]

/** `merge-queue parity`: tm.sh's gate commit, then each check. */
export const formatParity = (report: ParityReport) => [
  tmGateLine(report),
  check('tree', report.tree),
  check('review', report.review),
  check('title', report.title),
  check('body', report.body)
]

/**
 * Whether a check holds: a match, an expected difference (a known one of the two tools) or one not
 * told yet. Exhaustive, so a new result is a decision here.
 */
const holds = (check: ParityCheck) =>
  Match.value(check.result).pipe(
    Match.when('match', () => true),
    Match.when('expected', () => true),
    Match.when('unknown', () => true),
    Match.when('differ', () => false),
    Match.exhaustive
  )

/** Whether every check holds (`holds`). */
export const parityHolds = (report: ParityReport) =>
  [report.tree, report.review, report.title, report.body].every(holds)

/** Whether the entry is done: ended or cancelled, and its deploy (if watched) watched. */
export const isSettled = (entry: StatusEntry) =>
  (entry.state === 'ended' || entry.state === 'cancelled') &&
  (entry.deploy === undefined || !DeployWatch.guards.Watching(entry.deploy))

/**
 * `merge-queue merge` and `merge-queue wait`'s exit code, from how the gate ended and how its
 * deploy went (tm.sh's codes): 0 merged as gated (and deployed, when watched), or a dry gate
 * passed; 1 not merged (refused, failed, cancelled); 3 merged, but not provably what was gated (a
 * tree mismatch, or unverified: look at once); 4 merged as gated, but its deploy failed.
 */
export const exitCodeOf = (entry: StatusEntry) => {
  const result = entry.result

  if (result === undefined) return 1

  return GateOutcome.match(result, {
    DryPassed: () => 0,
    Refused: () => 1,
    Failed: () => 1,
    Merged: ({ verification }) => {
      if (!Verification.guards.Verified(verification)) return 3

      const watched =
        entry.deploy !== undefined && DeployWatch.guards.Watched(entry.deploy)
          ? Option.some(entry.deploy.outcome)
          : Option.none()

      return Option.exists(watched, outcome => !deployPassed(outcome)) ? 4 : 0
    }
  })
}
