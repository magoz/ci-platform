import { Effect } from 'effect'

// A dynamic import through `Effect.tryPromise` fails with the caller's own error.
export const tried = Effect.tryPromise({ try: () => import('./module'), catch: () => 'unloadable' })
// `Effect.promise` around a Promise that is not an import.
export const plain = Effect.promise(() => Promise.resolve(1))
// An import outside `Effect.promise`.
export const bare = () => import('./module')
// Another namespace's `promise`.
const Other = { promise: (load: () => Promise<unknown>) => load }
export const other = Other.promise(() => import('./module'))
// An import inside an inner `Effect.tryPromise` fails with that call's own error.
export const nested = Effect.promise(() =>
  Effect.runPromise(
    Effect.tryPromise({ try: () => import('./module'), catch: () => 'unloadable' }).pipe(
      Effect.orElseSucceed(() => undefined)
    )
  )
)
