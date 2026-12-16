/**
 * @fileoverview Disallow running an Effect with `Effect.run*` straight from a test or hook body.
 *
 * `patterns/EFFECT_TESTING.md` says Effect programs are tested with `@effect/vitest` (`it.effect`,
 * or `it.live` for real time and IO), not by wrapping `Effect.runPromise` in a plain Vitest test:
 * `it.effect` gives the test `TestClock` and a Scope and reports a failure as the typed error, not
 * a `FiberFailure`. The finding recurred in #181 and #187; the review-findings `convention`
 * decision promotes it to this rule.
 *
 * No shipped check covers it: Oxlint's `vitest`/`jest` plugin rules check test structure and
 * matchers, not which runner executes an Effect; the `@effect/tsgo` presets, Oxlint's built-in and
 * type-aware rules and the vendored anti-slop rules (`tools/oxlint/anti-slop/`) name no
 * `Effect.run*` call. So this syntax-only local rule, per `eslint-local-rules/AGENTS.md`.
 *
 * Flags, in a `*.test.ts`/`*.test.tsx` file, a call to `Effect.runPromise`, `runPromiseExit`,
 * `runSync`, `runSyncExit`, `runFork` or `runCallback` whose nearest enclosing function is the
 * callback of a test (`it`, `test`, and their members and `.each`/`.for` forms, a tagged-template
 * table included, `it.effect` included) or a hook (`beforeEach`, `afterEach`, `beforeAll`,
 * `afterAll`), whichever library the name comes from, so changing an import does not silence it. A
 * call inside a nested function (a fake that adapts an Effect to a Promise port, a helper) or at
 * module scope is out of scope, as is a `describe` body. Syntax-only: it matches the names, not
 * their bindings, so a helper that runs its argument (`const run = effect =>
 * Effect.runPromise(effect)`) and an aliased `Effect` bypass it.
 */

const isTestFile = file => file.endsWith('.test.ts') || file.endsWith('.test.tsx')

const runMethods = new Set([
  'runPromise',
  'runPromiseExit',
  'runSync',
  'runSyncExit',
  'runFork',
  'runCallback'
])

const testRoots = new Set(['it', 'test', 'beforeEach', 'afterEach', 'beforeAll', 'afterAll'])

const isFunction = node =>
  node.type === 'ArrowFunctionExpression' ||
  node.type === 'FunctionExpression' ||
  node.type === 'FunctionDeclaration'

const propertyName = member => {
  if (!member.computed)
    return member.property.type === 'Identifier' ? member.property.name : undefined

  return member.property.type === 'Literal' ? String(member.property.value) : undefined
}

// `Effect.runPromise(...)` (dotted or a computed string key) on the bare name `Effect`.
const effectRunMethod = call => {
  const callee = call.callee

  if (callee.type !== 'MemberExpression') return undefined

  if (callee.object.type !== 'Identifier' || callee.object.name !== 'Effect') return undefined

  const name = propertyName(callee)

  return name !== undefined && runMethods.has(name) ? name : undefined
}

// The name a test API call starts from: `it` in `it.only(...)`, `it.each(table)(...)`.
const rootName = callee => {
  if (callee.type === 'Identifier') return callee.name

  if (callee.type === 'MemberExpression') return rootName(callee.object)

  if (callee.type === 'CallExpression') return rootName(callee.callee)

  // ``it.each`table`(name, fn)``: the table is a tagged template.
  if (callee.type === 'TaggedTemplateExpression') return rootName(callee.tag)

  return undefined
}

const isTestCallback = fn => {
  const call = fn.parent

  if (call === null || call === undefined || call.type !== 'CallExpression') return false

  if (!call.arguments.includes(fn)) return false

  const root = rootName(call.callee)

  return root !== undefined && testRoots.has(root)
}

const nearestFunction = node => {
  let current = node.parent

  while (current !== null && current !== undefined) {
    if (isFunction(current)) return current

    current = current.parent
  }

  return undefined
}

export const noEffectRunInTest = {
  meta: {
    type: 'problem',
    docs: {
      description: 'Disallow running an Effect with Effect.run* straight from a test or hook body',
      category: 'Best Practices',
      recommended: true
    },
    messages: {
      noEffectRunInTest: [
        'A test runs an Effect with `Effect.{{method}}`. Write it as `it.effect` (or `it.live` for',
        'real time and IO) from `@effect/vitest` and `yield*` the program; hook setup moves into',
        "the test's Effect or a `layer(...)`. See patterns/EFFECT_TESTING.md"
      ].join(' ')
    },
    schema: []
  },
  create(context) {
    const filename = context.filename ?? context.getFilename()

    if (!isTestFile(filename.replaceAll('\\', '/'))) return {}

    return {
      CallExpression(node) {
        const method = effectRunMethod(node)

        if (method === undefined) return

        const fn = nearestFunction(node)

        if (fn !== undefined && isTestCallback(fn)) {
          context.report({ node, messageId: 'noEffectRunInTest', data: { method } })
        }
      }
    }
  }
}
