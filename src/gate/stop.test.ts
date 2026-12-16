import { describe, expect, it } from 'vitest'
import { GateStage } from './model.ts'
import { nextAfter } from './stop.ts'

describe('nextAfter', () => {
  it('says queue it again only while the pull request is open, and names no placeholder', () => {
    const merged = new Set(['merged', 'deploy', 'done'])

    for (const stage of GateStage.literals) {
      const next = nextAfter(stage)

      expect(next).not.toMatch(/<[a-z]+>/u)
      expect(next.includes('queue it again') || next.includes('queue again')).toBe(
        !merged.has(stage)
      )
    }
  })
})
