import { Effect } from 'effect'
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  test
} from '@effect/vitest'

const program = Effect.succeed(1)

it('runs a promise', async () => {
  expect(await Effect.runPromise(program)).toBe(1)
})

it('runs sync', () => expect(Effect.runSync(program)).toBe(1))

test.only('runs an exit', async () => {
  void (await Effect.runPromiseExit(program))
})

it.each([1, 2])('each %s', async value => {
  expect(await Effect.runPromise(Effect.succeed(value))).toBe(value)
})

describe('hooks', () => {
  beforeEach(async () => {
    await Effect.runPromise(program)
  })

  afterEach(() => {
    Effect.runSyncExit(program)
  })
})

it('a computed key', () => {
  Effect['runFork'](program)
})

describe('more test forms', () => {
  beforeAll(() => {
    Effect.runCallback(program)
  })

  afterAll(() => {
    Effect.runSync(program)
  })

  it.for([1])('for %s', () => {
    Effect.runSync(program)
  })

  it.each`
    value
    ${1}
  `('tagged table $value', () => {
    Effect.runSync(program)
  })

  it.effect('a run before the returned Effect', () => {
    Effect.runSync(program)

    return program
  })
})
