import { describe, expect, it } from 'vitest'
import { Option } from 'effect'
import { parseTmStatus, tmEntries, tmStatuses } from './tm.ts'
import type { TmStatusFile } from './tm.ts'

// Moved from Panel (`src/lib/data/panel/ci-gate.test.ts`): tm.sh's entries, now with their source,
// repository and head.

const now = Date.UTC(2026, 11, 8, 10, 0, 0)

const seconds = (minutesAgo: number) => (now - minutesAgo * 60_000) / 1000

const status = (pr: number, fields: Partial<TmStatusFile> = {}): TmStatusFile => ({
  version: 1,
  repo: 'acme/web',
  pr,
  head: 'a'.repeat(40),
  stage: 'waiting',
  outcome: 'running',
  startedAt: seconds(30),
  updatedAt: seconds(30),
  pid: pr,
  dry: false,
  ...fields
})

describe('parseTmStatus', () => {
  it("reads tm.sh's file and refuses anything else", () => {
    const file = status(820, { title: 'Schedules', gateRun: 7 })

    expect(parseTmStatus(JSON.stringify(file))).toEqual(Option.some(file))
    expect(Option.isNone(parseTmStatus('{"version":2}'))).toBe(true)
    expect(Option.isNone(parseTmStatus('{"version":1,"pr":'))).toBe(true)
    expect(tmStatuses([JSON.stringify(file), 'nonsense'])).toEqual([file])
  })
})

describe("tm.sh's file", () => {
  it('reads one as the merge script writes it (jq, pretty, empty fields left out)', () => {
    const written = `{
  "version": 1,
  "repo": "acme/web",
  "pr": 999,
  "head": "${'a'.repeat(40)}",
  "title": "Say \\"hi\\" & bye",
  "stage": "gate",
  "outcome": "failed",
  "detail": "FAIL ci: run 4711 failed",
  "startedAt": 1796725430,
  "updatedAt": 1796725430,
  "pid": 2601722,
  "dry": false,
  "gateRun": 4711
}
`

    expect(parseTmStatus(written)).toEqual(
      Option.some({
        version: 1,
        repo: 'acme/web',
        pr: 999,
        head: 'a'.repeat(40),
        title: 'Say "hi" & bye',
        stage: 'gate',
        outcome: 'failed',
        detail: 'FAIL ci: run 4711 failed',
        startedAt: 1796725430,
        updatedAt: 1796725430,
        pid: 2601722,
        dry: false,
        gateRun: 4711
      })
    )
  })
})

describe('stages', () => {
  it("times a stage from its start, the file's last write when it has none", () => {
    const [timed, older] = tmEntries(
      [
        status(821, { stage: 'gate', stageAt: seconds(9), updatedAt: seconds(1) }),
        status(822, { updatedAt: seconds(4) })
      ],
      () => true,
      now
    )

    expect(timed?.stageAt).toBe(now - 9 * 60_000)
    expect(older?.stageAt).toBe(now - 4 * 60_000)
  })

  it('reads a gate stopped by an interrupt as stopped, whatever its pid', () => {
    expect(
      tmEntries(
        [status(823, { outcome: 'stopped', detail: 'interrupted at waiting' })],
        () => true,
        now
      )[0]
    ).toMatchObject({ outcome: 'stopped', detail: 'interrupted at waiting' })
  })
})

describe('tmEntries', () => {
  const alive = (pid: number) => pid !== 999

  it('the one gating, those waiting by arrival, merged ones watched, then ended ones', () => {
    const entries = tmEntries(
      [
        status(830, { startedAt: seconds(10) }),
        status(828, { startedAt: seconds(20) }),
        status(821, { stage: 'gate', startedAt: seconds(15) }),
        status(827, { stage: 'deploy', startedAt: seconds(60), updatedAt: seconds(18) }),
        status(826, { stage: 'smoke', outcome: 'passed', updatedAt: seconds(5) }),
        status(825, {
          stage: 'gate',
          outcome: 'failed',
          updatedAt: seconds(40),
          detail: 'FAIL e2e'
        }),
        status(824, { stage: 'waiting', pid: 999, updatedAt: seconds(50) }),
        // Ended over an hour ago: gone.
        status(800, { stage: 'smoke', outcome: 'passed', updatedAt: seconds(90) })
      ],
      alive,
      now
    )

    expect(entries.every(entry => entry.source === 'tm.sh' && entry.repo === 'acme/web')).toBe(true)
    expect(entries.map(entry => [entry.pr, entry.stage, entry.outcome])).toEqual([
      [821, 'gate', 'active'],
      [828, 'waiting', 'active'],
      [830, 'waiting', 'active'],
      [827, 'deploy', 'active'],
      [826, 'smoke', 'passed'],
      [825, 'gate', 'failed'],
      [824, 'waiting', 'stopped']
    ])
    expect(entries.find(entry => entry.pr === 825)).toMatchObject({
      detail: 'FAIL e2e',
      startedAt: now - 30 * 60_000,
      updatedAt: now - 40 * 60_000
    })
  })

  it("keeps a stopped gate's entry only an hour, like any ended one", () => {
    expect(tmEntries([status(824, { pid: 999, updatedAt: seconds(61) })], alive, now)).toEqual([])
  })

  it('takes the newest file of a pull request', () => {
    expect(
      tmEntries(
        [
          status(821, { stage: 'gate', updatedAt: seconds(5) }),
          status(821, { updatedAt: seconds(9) })
        ],
        alive,
        now
      ).map(entry => entry.stage)
    ).toEqual(['gate'])
  })
})
