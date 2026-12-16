import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { Option } from 'effect'
import {
  listenerFresh,
  listenerLeftOut,
  listenerRuns,
  parseListenerQueue,
  queueClassOf
} from './listener.ts'

// The listener's queue.json (version 2, box ci-runner/listener/queue.go): a gate run with two jobs
// running and one starting, a normal run running beside a later normal run waiting for the heavy
// budget, a tail job running, a fast run waiting for a slot, and a placeholder.
const file = parseListenerQueue(
  Option.some(readFileSync(new URL('./testing/listener-queue.json', import.meta.url), 'utf8'))
)

describe('the listener queue', () => {
  it('reads version 2 only', () => {
    expect(Option.isSome(file)).toBe(true)
    expect(parseListenerQueue(Option.some('{"version":1,"at":1,"classes":{}}'))).toEqual(
      Option.none()
    )
    expect(parseListenerQueue(Option.none())).toEqual(Option.none())
  })

  it('holds a run admitted once a job of it has a runner, else waiting, gates first', () => {
    const runs = listenerRuns(file)

    expect(runs.map(run => [run.id, run.state, run.class, run.lane])).toEqual([
      [48_500_000_001, 'admitted', 'gate', 'full'],
      [48_500_000_003, 'admitted', 'normal', 'full'],
      [48_500_000_002, 'waiting', 'normal', 'full'],
      [48_500_000_004, 'waiting', 'light', 'light']
    ])
    // Its jobs as chips: a starting one still queued (its runner sets up). The placeholder (a job
    // no message named) has no run to show.
    expect(runs[0]?.jobs).toEqual([
      { name: 'e2e (chromium)', state: 'queued' },
      { name: 'static', state: 'running' },
      { name: 'unit (all)', state: 'running' }
    ])
    expect(runs.some(run => run.id === 0)).toBe(false)
    expect(runs.map(queueClassOf)).toEqual(['release', 'other', 'other', 'other'])
  })

  it('tells a listener that writes (fresh, a minute)', () => {
    const at = 1_796_864_660_000

    expect(listenerFresh(file, at + 59_000)).toBe(true)
    expect(listenerFresh(file, at + 61_000)).toBe(false)
    expect(listenerFresh(Option.none(), at)).toBe(false)
  })

  it('tells a repository the running listener left out, and why', () => {
    const at = 1_796_864_660_000
    const why = 'scale set app-gate: not found (404)'
    const leaving = Option.map(file, found => ({ ...found, skipped: [{ repo: 'acme/app', why }] }))

    expect(listenerLeftOut(leaving, 'acme/app', at + 59_000)).toEqual(Option.some(why))
    expect(listenerLeftOut(leaving, 'acme/web', at)).toEqual(Option.none())
    // A stopped listener's list says nothing now (its stall: not running), nor an older listener's.
    expect(listenerLeftOut(leaving, 'acme/app', at + 61_000)).toEqual(Option.none())
    expect(listenerLeftOut(file, 'acme/app', at)).toEqual(Option.none())
  })
})
