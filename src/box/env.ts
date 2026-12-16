import { Option } from 'effect'

// The box's `config.env` as `merge-queue` reads it (box `ci-runner/config.env`): the minter's
// shell sources it, the listener parses it the same way.

/** `KEY=value` lines (`'…'` or `"…"` quoted, `#` comments), as the minter's shell sources them. */
export const parseEnv = (text: string): ReadonlyMap<string, string> =>
  new Map(
    text.split('\n').flatMap(line => {
      const match = /^\s*([A-Z_][A-Z0-9_]*)=(.*)$/u.exec(line)

      if (match?.[1] === undefined || match[2] === undefined) return []

      const raw = match[2].trim()
      const quoted = /^(['"])(.*?)\1(\s+#.*)?$/u.exec(raw)

      return [[match[1], quoted?.[2] ?? raw.replace(/\s+#.*$/u, '')] as const]
    })
  )

/**
 * `CI_LISTENER_SLOTS`: slot numbers (1-19) and ranges (`13-16`), spaces or commas apart, as the
 * box reads it; none when a part is not one (the box then gives the listener every slot).
 */
export const listenerSlotsOf = (value: string): Option.Option<ReadonlyArray<number>> => {
  const slots = new Set<number>()

  for (const field of value.split(/[\s,]+/u).filter(Boolean)) {
    const match = /^(\d{1,2})(?:-(\d{1,2}))?$/u.exec(field)
    const low = Number(match?.[1])
    const high = Number(match?.[2] ?? match?.[1])

    if (match === null || low < 1 || high > 19 || low > high) return Option.none()

    for (let slot = low; slot <= high; slot++) slots.add(slot)
  }

  return Option.some([...slots].toSorted((left, right) => left - right))
}

/**
 * How many slots the minter answers: those up to `CI_SLOTS` (16 when unset) that
 * `CI_LISTENER_SLOTS` does not give the listener. A `CI_LISTENER_SLOTS` the box cannot read gives
 * the listener every slot (it fails closed): none. From step 4d's split, none (box ci-runner.md §
 * The listener, Step 4).
 */
export const minterOwnSlots = (env: ReadonlyMap<string, string>) => {
  const total = Number(env.get('CI_SLOTS') ?? '16')
  const slots = Number.isInteger(total) && total >= 0 ? total : 16

  return Option.match(listenerSlotsOf(env.get('CI_LISTENER_SLOTS') ?? ''), {
    onNone: () => 0,
    onSome: given =>
      Array.from({ length: slots }, (_, at) => at + 1).filter(slot => !given.includes(slot)).length
  })
}
