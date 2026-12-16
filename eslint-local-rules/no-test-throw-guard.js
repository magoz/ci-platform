/**
 * @fileoverview Disallow `throw new Error(...)` used as a narrowing guard in Vitest test files.
 *
 * `patterns/EFFECT_TESTING.md` says a narrowing guard uses `assert(condition, message)` from
 * `@effect/vitest` (which narrows types), not a thrown `Error`. The finding recurred in #95, #157
 * and #169; the review-findings `convention` decision promotes the throw-guard form to this rule.
 *
 * No shipped check covers it: `bun run tsc` only fails a `new Error(...)` inline in `Effect.fail`
 * or a `catch`/`mapError` callback (Effect's diagnostics), never a bare
 * `if (...) throw new Error(...)` guard; the `@effect/tsgo` presets, Oxlint's built-in and
 * type-aware rules, the vendored anti-slop rules (`tools/oxlint/anti-slop/`), and the
 * Oxlint/`vitest`/`jest` plugins (`no-conditional-in-test` flags every conditional, far wider than
 * a guard) ship nothing for it. So this syntax-only local rule, per `eslint-local-rules/AGENTS.md`.
 *
 * Flags, in a `*.test.ts`/`*.test.tsx` file, an `if` one of whose branches is only
 * `throw new Error(...)` or `throw Error(...)` (the statement itself or a one-statement block): the
 * throw as the whole consequent (`if (cond) throw`, `assert(!cond, msg)` replaces it) or the whole
 * `else` (`if (cond) work else throw`, `assert(cond, msg)` replaces it; an `else if` is reported on
 * its own inner `if`). Only the native `Error` constructor, since a simulated native cause
 * (`TypeError`, `DOMException`) is kept under test; a conditional `new Error` inside a fake is
 * flagged too, but its fix is a local tagged error, not `assert` (message names both). Production
 * code is out of scope (test files only); the `expect(...).toThrow(...)` matcher call itself is not
 * inspected (an `if`-guard inside its callback is), and `Effect.fail`, an unconditional trap and a
 * branch with work beyond the throw are not bare guards, so they are never flagged. Syntax-only: it
 * matches the bare name `Error`, not its binding, so a local binding named `Error` is still
 * flagged, while an alias under another name (`const ErrorAlias = Error`) and a member callee
 * (`globalThis.Error`) are out of scope (no test outside the fixtures uses any of them).
 */

const isTestFile = file => file.endsWith('.test.ts') || file.endsWith('.test.tsx')

const isNativeErrorThrow = statement => {
  if (statement.type !== 'ThrowStatement' || statement.argument === null) return false

  const thrown = statement.argument

  // `throw new Error(...)` and the rarer `throw Error(...)` (a call, no `new`).
  return (
    (thrown.type === 'NewExpression' || thrown.type === 'CallExpression') &&
    thrown.callee.type === 'Identifier' &&
    thrown.callee.name === 'Error'
  )
}

// The lone `throw new Error(...)` of a branch: the statement itself, or a one-statement block.
const guardThrow = branch => {
  if (isNativeErrorThrow(branch)) return branch

  if (
    branch.type === 'BlockStatement' &&
    branch.body.length === 1 &&
    isNativeErrorThrow(branch.body[0])
  ) {
    return branch.body[0]
  }

  return undefined
}

export const noTestThrowGuard = {
  meta: {
    type: 'problem',
    docs: {
      description: 'Disallow a thrown Error used as a narrowing guard in Vitest test files',
      category: 'Best Practices',
      recommended: true
    },
    messages: {
      noThrowGuard: [
        'A test guards with a thrown `Error`. Use `assert(condition, message)` from',
        '`@effect/vitest` (it narrows types) for a narrowing guard, or throw a local tagged error',
        'for a fake failure. See patterns/EFFECT_TESTING.md'
      ].join(' ')
    },
    schema: []
  },
  create(context) {
    const filename = context.filename ?? context.getFilename()

    if (!isTestFile(filename.replaceAll('\\', '/'))) return {}

    return {
      IfStatement(node) {
        // `if (cond) throw new Error(...)` — the throw is the whole consequent (with or without an
        // `else`): `assert(!cond, message)` replaces it.
        const consequentThrow = guardThrow(node.consequent)

        if (consequentThrow !== undefined) {
          context.report({ node: consequentThrow, messageId: 'noThrowGuard' })

          return
        }

        // `if (cond) <work> else throw new Error(...)` — the throw is the whole `else`:
        // `assert(cond, message)` replaces it. An `else if` reaches here as an `IfStatement`
        // alternate, which `guardThrow` rejects, so its inner `if` is reported on its own visit.
        if (node.alternate === null) return

        const alternateThrow = guardThrow(node.alternate)

        if (alternateThrow !== undefined) {
          context.report({ node: alternateThrow, messageId: 'noThrowGuard' })
        }
      }
    }
  }
}
