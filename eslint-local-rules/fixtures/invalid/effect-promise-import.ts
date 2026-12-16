import { Effect } from 'effect'

export const direct = Effect.promise(() => import('./module'))
export const chained = Effect.promise(() => import('./module').then(module => module.value))
export const all = Effect.promise(() => Promise.all([import('./a'), import('./b')]))
export const block = Effect.promise(() => {
  return import('./module')
})
export const computed = Effect['promise'](() => import('./module'))
export const named = Effect.promise(function load() {
  return import('./module')
})
