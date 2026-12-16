import { describe, expect, it } from 'vitest'
import type { BoxSummary } from '../api/box.ts'
import type { StatusEntry, TmEntry } from '../api/status.ts'
import type { ParityReport } from '../gate/parity.ts'
import { dryPassed, failed, merged, refused, Verification } from '../gate/model.ts'
import { Sha } from '../github/types.ts'
import { DeployWatch } from '../queue/entry.ts'
import {
  formatHints,
  exitCodeOf,
  formatBox,
  formatEntry,
  formatParity,
  isSettled,
  parityHolds
} from './format.ts'

const entry = (fields: Partial<StatusEntry> = {}): StatusEntry => ({
  pr: 5,
  stage: 'gate',
  outcome: 'active',
  startedAt: 1,
  stageAt: 2,
  updatedAt: 3,
  dry: false,
  id: 'web-5-x',
  repo: 'acme/web',
  source: 'merge-queue',
  head: 'a'.repeat(40),
  lane: 'normal',
  state: 'running',
  gateStage: 'gate',
  ...fields
})

const tm: TmEntry = {
  pr: 821,
  stage: 'deploy',
  outcome: 'active',
  startedAt: 1,
  stageAt: 2,
  updatedAt: 3,
  dry: false,
  source: 'tm.sh',
  repo: 'acme/web',
  head: 'b'.repeat(40)
}

describe('formatEntry', () => {
  it("says the PR, Panel's stage and outcome, its place, who runs it and what it said", () => {
    expect(formatEntry(entry({ detail: 'gate run 7 admitted' }))).toBe(
      '#5 gate/active (web-5-x): gate run 7 admitted'
    )
    expect(formatEntry(entry({ stage: 'waiting', position: 2, dry: true }))).toBe(
      '#5 waiting/active dry #2 in line (web-5-x)'
    )
    expect(formatEntry(tm)).toBe('#821 deploy/active (tm.sh)')
  })
})

describe('settling', () => {
  it('waits for an entry to end, and for its deploy when it is watched', () => {
    const watching = DeployWatch.cases.Watching.make({ since: 1, run: null })

    expect(isSettled(entry())).toBe(false)
    expect(isSettled(entry({ state: 'ended', outcome: 'passed' }))).toBe(true)
    expect(isSettled(entry({ state: 'ended', outcome: 'active', deploy: watching }))).toBe(false)
    expect(isSettled(entry({ state: 'cancelled', outcome: 'stopped' }))).toBe(true)
  })
})

describe('exitCodeOf', () => {
  const squash = Sha.make('5'.repeat(40))
  const verified = Verification.cases.Verified.make({})

  const landed = (verification: Verification = verified) =>
    merged.make({ sha: squash, gateRun: 7, verification })

  const watched = (conclusion: string, smoke: string) =>
    DeployWatch.cases.Watched.make({
      endedAt: 9,
      outcome: { run: 500, conclusion, smoke, detail: `${conclusion}, smoke ${smoke}` }
    })

  const ended = (fields: Partial<StatusEntry>) => entry({ state: 'ended', ...fields })

  it('is 0 merged as gated (deployed, when watched), or a dry gate that passed', () => {
    expect(exitCodeOf(ended({ result: landed() }))).toBe(0)
    expect(exitCodeOf(ended({ result: landed(), deploy: watched('success', 'success') }))).toBe(0)
    expect(exitCodeOf(ended({ result: landed(), deploy: watched('none', 'none') }))).toBe(0)

    const dry = dryPassed.make({
      base: squash,
      merge: squash,
      tree: squash,
      review: 'opus: passed',
      title: 't (#5)',
      summary: 's'
    })

    expect(exitCodeOf(ended({ result: dry }))).toBe(0)
  })

  it('is 1 not merged: refused, failed, cancelled', () => {
    expect(
      exitCodeOf(ended({ result: refused.make({ reason: 'HEAD_MOVED', detail: 'moved' }) }))
    ).toBe(1)
    expect(exitCodeOf(ended({ result: failed.make({ stage: 'gate', detail: 'red' }) }))).toBe(1)
    expect(exitCodeOf(entry({ state: 'cancelled', outcome: 'stopped' }))).toBe(1)
  })

  it('is 3 merged but not provably what was gated (look at once), whatever the deploy', () => {
    const mismatch = Verification.cases.TreeMismatch.make({
      landed: squash,
      gated: Sha.make('6'.repeat(40))
    })

    const unverified = Verification.cases.Unverified.make({ reason: 'git fetch failed' })

    // The gated tree, landed on another base: not what the gate tested either.
    const otherBase = Verification.cases.BaseMismatch.make({
      landed: Sha.make('7'.repeat(40)),
      gated: Sha.make('6'.repeat(40))
    })

    expect(exitCodeOf(ended({ result: landed(otherBase), outcome: 'passed' }))).toBe(3)
    expect(exitCodeOf(ended({ result: landed(mismatch), outcome: 'passed' }))).toBe(3)
    expect(exitCodeOf(ended({ result: landed(unverified) }))).toBe(3)
    expect(
      exitCodeOf(ended({ result: landed(mismatch), deploy: watched('failure', 'none') }))
    ).toBe(3)
  })

  it('is 4 merged as gated, but its deploy (or its smoke) failed', () => {
    expect(exitCodeOf(ended({ result: landed(), deploy: watched('failure', 'none') }))).toBe(4)
    expect(exitCodeOf(ended({ result: landed(), deploy: watched('success', 'failure') }))).toBe(4)
    expect(exitCodeOf(ended({ result: landed(), deploy: watched('timed-out', 'unknown') }))).toBe(4)
  })
})

describe('formatBox', () => {
  it('names a stranded admitted run loudly', () => {
    const box: BoxSummary = {
      at: 1,
      running: [],
      waiting: [],
      failed: false,
      box: { slots: { used: 2, cap: 16 }, full: { used: 2, cap: 2 }, light: { used: 0, cap: 1 } },
      stranded: [{ repo: 'acme/draw-ing', id: 70 }]
    }

    expect(formatBox(box)).toEqual([
      'box: slots 2/16, full 2/2, light 0/1',
      [
        '  STRANDED: acme/draw-ing run 70 is admitted, but the minter no longer mints',
        'for acme/draw-ing'
      ].join(' ')
    ])
  })
})

describe('formatBox, the minter with no slots', () => {
  it('shows the listener’s classes against their budgets instead of the minter’s caps', () => {
    const box: BoxSummary = {
      at: 1,
      running: [],
      waiting: [],
      failed: false,
      box: {
        slots: { used: 7, cap: 16 },
        full: { used: 0, cap: 1 },
        light: { used: 0, cap: 1 },
        minterSlots: 0,
        listener: {
          heavy: { used: 5, cap: 11 },
          reserve: 6,
          light: { used: 2, cap: 3 },
          tail: { used: 0, cap: 2 }
        }
      },
      stranded: []
    }

    expect(formatBox(box)).toEqual(['box: slots 7/16, heavy 5/11 (reserve 6), light 2/3, tail 0/2'])

    const { listener: _, ...stopped } = box.box

    expect(formatBox({ ...box, box: stopped })).toEqual([
      'box: slots 7/16, the minter has no slots, the listener no budgets shown (stopped?)'
    ])
    // With slots of its own, the minter's caps as before.
    expect(formatBox({ ...box, box: { ...box.box, minterSlots: 6 } })).toEqual([
      'box: slots 7/16, full 0/1, light 0/1'
    ])
  })
})

describe('formatHints', () => {
  it('shows each hint, by run or by branch, and says when the minter cannot see them', () => {
    const until = Date.UTC(2026, 11, 8, 12) / 1000

    const hints = [
      { repo: 'acme/web', run: 7, class: 'urgent' as const, until, by: 'hand' as const },
      {
        repo: 'acme/web',
        branch: 'gate/pr-9',
        class: 'urgent' as const,
        until,
        by: 'merge-queue' as const,
        entry: 'web-9-x'
      }
    ]

    expect(formatHints({ hints, written: true })).toEqual([
      'acme/web run 7 urgent until 2026-12-08T12:00:00.000Z (hand)',
      'acme/web every run on gate/pr-9 urgent until 2026-12-08T12:00:00.000Z (merge-queue)'
    ])
    expect(formatHints({ hints: [], written: false })).toEqual([
      'no urgent hints',
      expect.stringMatching(/not written: the minter does not see these hints/u)
    ])
  })
})

describe('parity', () => {
  it('holds while no check differs, and shows both sides of one that does', () => {
    const report: ParityReport = {
      repo: 'acme/web',
      pr: 5,
      head: 'a'.repeat(40),
      tmGate: { sha: 'g', base: 'b', source: 'branch', run: 77 },
      tree: { result: 'match', tm: 't', mergeQueue: 't' },
      review: { result: 'differ', tm: 'opus: passed', mergeQueue: 'opus: passsed' },
      title: { result: 'unknown', note: 'not merged yet' },
      body: { result: 'unknown', note: 'not merged yet' }
    }

    expect(parityHolds(report)).toBe(false)
    expect(parityHolds({ ...report, review: { result: 'match' } })).toBe(true)
    // Each result: match, expected and unknown hold; differ does not.
    expect(
      (['match', 'expected', 'unknown', 'differ'] as const).map(result =>
        parityHolds({ ...report, review: { result } })
      )
    ).toEqual([true, true, true, false])
    expect(formatParity(report)).toEqual([
      "#5: tm.sh's gate g on b (branch, run 77)",
      '  tree: match',
      '  review: differ: tm.sh "opus: passed", merge-queue "opus: passsed"',
      '  title: unknown (not merged yet)',
      '  body: unknown (not merged yet)'
    ])

    // An expected difference holds, and shows both sides and why.
    const expected: ParityReport = {
      ...report,
      review: { result: 'match' },
      title: { result: 'expected', tm: 'Subject (#5)', mergeQueue: 'Title (#5)', note: 'why' }
    }

    expect(parityHolds(expected)).toBe(true)
    expect(formatParity(expected)[3]).toBe(
      '  title: expected: tm.sh "Subject (#5)", merge-queue "Title (#5)" (why)'
    )
  })
})
