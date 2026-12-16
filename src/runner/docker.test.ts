import { expect, it } from 'vitest'
import { RunId } from '../protocol/run.ts'
import { containerArgs } from './docker.ts'

it('isolates a non-root job with only its read-only snapshot mounted', () => {
  const id = RunId.make(`run-1797406160896-${'a'.repeat(32)}`)
  const job = { id, sha: 'a'.repeat(40), script: 'node --test' }
  const args = containerArgs('/spool', job, 1001, 'node:24')

  expect(args).toEqual(
    expect.arrayContaining([
      '--network=none',
      '--cap-drop=ALL',
      '--security-opt=no-new-privileges',
      '--read-only',
      '--pull=never'
    ])
  )
  expect(args[args.indexOf('--user') + 1]).toBe('1001:1001')
  expect(args.filter(arg => arg.startsWith('--mount') || arg.startsWith('--volume'))).toEqual([
    '--mount'
  ])
  expect(args[args.indexOf('--mount') + 1]).toBe(
    `type=bind,src=/spool/${id}.tar,dst=/source.tar,readonly`
  )
  expect(args.join(' ')).not.toContain('docker.sock')
})
