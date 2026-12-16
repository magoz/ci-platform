import { describe, expect, it } from 'vitest'
import { failed, refused } from '../gate/model.ts'
import { historyCap, outcomeWords, withEvent } from './entry.ts'
import type { Entry } from './entry.ts'

/** An entry with nothing happened to it yet (its history is all these tests read). */
const fresh: Pick<Entry, 'history'> = {}

describe('withEvent', () => {
  it('keeps the first event and the latest, capped; cuts long words', () => {
    const entry = Array.from({ length: historyCap + 5 }, (_, at) => at).reduce(
      (current, at) => withEvent(current, at, `event ${at}`),
      withEvent(fresh, -1, 'first')
    )

    const whats = entry.history?.map(event => event.what) ?? []

    expect(whats).toHaveLength(historyCap)
    expect(whats[0]).toBe('first')
    expect(whats.at(-1)).toBe(`event ${historyCap + 4}`)
    expect(whats[1]).toBe('event 6')

    const long =
      withEvent(withEvent(fresh, 0, 'first'), 1, 'x'.repeat(500)).history?.[1]?.what ?? ''

    expect(long).toHaveLength(160)
    expect(long.endsWith('…')).toBe(true)
  })

  it('says how a gate ended in a few words', () => {
    expect(outcomeWords(failed.make({ stage: 'gate', detail: 'run 7: 404 Not Found' }))).toBe(
      'failed at gate: run 7: 404 Not Found'
    )
    expect(outcomeWords(refused.make({ reason: 'MERGE_CONFLICT', detail: 'conflicts' }))).toBe(
      'refused (MERGE_CONFLICT): conflicts'
    )
  })
})
