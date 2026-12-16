import { expect } from '@effect/vitest'

const value: string | undefined = 'x'

if (value === undefined) throw new Error('missing value')

if (!value) {
  throw new Error('falsy value')
}

if (value.length === 0) throw Error('empty value')

if (value === 'ok') {
  void value
} else {
  throw new Error('not ok')
}

if (value === 'x') {
  void value
} else if (value === 'y') throw new Error('else-if guard')

if (value === 'z') throw new Error('consequent with else')
else void value

// The toThrow matcher call is not inspected, but a guard inside its callback is.
expect(() => {
  if (value === 'w') throw new Error('guard in a toThrow callback')
}).toThrow()

// Documented limit: the rule matches the name, not the binding, so a local `Error` is flagged.
{
  const Error = globalThis.Error

  if (value === 's') throw new Error('shadowed binding')
}

export const used = value
