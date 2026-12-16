import { assert } from '@effect/vitest'
import { Data } from 'effect'

class FakeOutage extends Data.TaggedError('FakeOutage')<{ message: string }> {}

const value: string | undefined = 'x'

// Narrowing uses assert with the negated condition, not a thrown Error.
assert(value !== undefined, 'missing value')

// A simulated native cause under test (not the Error constructor) stays.
if (value === 'trap') throw new TypeError('permission is not readable')

// A fake failure throws a local tagged error, not Error.
if (value === 'fail') throw new FakeOutage({ message: 'fake failure' })

// A branch with work beyond the throw is not a bare guard.
if (value === 'log') {
  assert(value === 'log', 'still log')

  throw new Error('after work')
}

if (value === 'b') {
  void value
} else {
  void value.length

  throw new Error('after else work')
}

// Documented limit, not a pattern to copy: the rule matches the bare name Error only, so a
// member callee is out of scope.
if (value === 'g') throw new globalThis.Error('member callee')

// Documented limit: an aliased Error binding matches by its own name, not `Error`, so it is out
// of scope.
const ErrorAlias = Error
if (value === 'a') throw new ErrorAlias('aliased binding')

// A thrown Error that is not an if guard (a trap, or a fake under test) stays.
const run = () => {
  throw new Error('must not run')
}

void run
export const used = value
