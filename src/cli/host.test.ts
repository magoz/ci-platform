import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { runnerLogsArgs, runnerLogUnits } from './host.ts'

const operatorUnits = join(import.meta.dirname, '../../ci-runner/units/operator')

describe('ci runner logs', () => {
  it('reads the listener, the minter, the mirrors and the tools, the last 100 lines', () => {
    expect(runnerLogUnits).toEqual([
      'box-listener',
      'ci-runner-mint',
      'ci-runner-mirror',
      'ci-runner-tools'
    ])
    expect(runnerLogsArgs).toEqual([
      '--user',
      '-u',
      'box-listener',
      '-u',
      'ci-runner-mint',
      '-u',
      'ci-runner-mirror',
      '-u',
      'ci-runner-tools',
      '-n',
      '100',
      '--no-pager'
    ])
  })

  it('names only services the runtime installs, and every long-running or recurring one', () => {
    for (const unit of runnerLogUnits) {
      expect(existsSync(join(operatorUnits, `${unit}.service`))).toBe(true)
    }

    // The load sampler writes its own log (ci-day-report reads it), not the journal.
    const services = readdirSync(operatorUnits)
      .filter(file => file.endsWith('.service') && file !== 'ci-load-sample.service')
      .map(file => file.replace(/\.service$/u, ''))

    expect([...runnerLogUnits].sort()).toEqual(services.sort())
  })
})
