import { Effect } from 'effect'

// Effects, a Promise returned to a port, `.then` interop and the words async/await in text pass.
export const load = (url: string) =>
  Effect.tryPromise({ try: () => fetch(url), catch: () => 'unreachable' as const })

export const port = { load: (url: string) => Effect.runPromise(Effect.option(load(url))) }

export const text = 'async work that we await'

export const next = Promise.resolve(1).then(value => value + 1)
