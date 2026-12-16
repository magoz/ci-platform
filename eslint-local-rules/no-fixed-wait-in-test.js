/**
 * @fileoverview Disallow a fixed wall-time wait in a test: wait on the event instead.
 *
 * A test that waits a fixed time before it asserts passes only while the work it waits for is
 * faster than the wait, so a loaded run samples too early and fails though the code works (#563's
 * `Effect.sleep('50 millis')` before a fence, #566's 30 ms in the world crash test). The
 * review-findings `transient-assertion` decision: wait on the event (join the fiber, a `Deferred`,
 * `TestClock.adjust`, `expect.poll` or `vi.waitFor`, a Playwright web assertion), never on a fixed
 * duration; a fixed wait only proves absence ("nothing happens within N ms"), bounded and named.
 * An unjoined fork (#564) has no syntax of its own and stays the reviewers'.
 *
 * Searched before writing it: Oxlint 1.94 ships no rule for it (its `vitest` and `jest` rules check
 * test structure and matchers, and `oxlint --help` lists no `playwright` plugin, whose
 * `no-wait-for-timeout` would cover only Playwright); the `@effect/tsgo` presets' sleep rules
 * (`effect-sleep-zero-to-yield-now`, `race-first-with-sleep-to-timeout`) rewrite a sleep, never
 * flag a wait; and the vendored anti-slop rules have none. So this syntax-only local rule, per
 * `eslint-local-rules/AGENTS.md`.
 *
 * Reads test files only, by name: `*.test.ts[x]` (unit, `*.dom.test.ts`, the DB and RPC
 * integration suites), `*.workers-spec.ts` and Playwright's `*.spec.ts` (`e2e/`,
 * `e2e-extension/`). A helper module (a `testing/` folder, `e2e/utils/`) and a clock's
 * implementation, which live outside test files, are never read. Flags:
 * - `Effect.sleep(…)` and `Effect.delay(…)` (dotted or a computed string key, on `Effect`, an
 *   alias imported from `effect` or a namespace import of `effect/Effect`, or `sleep` and `delay`
 *   imported from `effect/Effect`) that run on the wall clock. One inside a test's callback runs
 *   under `TestClock`, which ends it only when the test adjusts the clock, when the test call's
 *   chain has `.effect` and no `.live` (`it.effect`, `it.effect.each`). One outside every test's
 *   callback (a helper, a fake) runs on the clock of the tests that call it: `TestClock` when the
 *   file calls `TestClock.*` and runs no wall-clock test (a test call with a callback whose chain
 *   lacks `.effect` or has `.live`; a `layer` call only groups tests), the wall clock otherwise;
 * - `setTimeout` used as a wait: its callback is the `resolve` of the `new Promise` around it
 *   (`new Promise(resolve => setTimeout(resolve, n))`, or a function that only calls `resolve`),
 *   unless it runs on fake timers, whose `setTimeout`s wait only as long as a test advances them:
 *   in a test, when `vi.useFakeTimers()` came last before it in the test's callback (no
 *   `vi.useRealTimers()` after it), or when the test calls neither before it and inherits fake
 *   timers from the top level or an enclosing describe (its body, or a `beforeEach`/`beforeAll`
 *   there); outside every test (a helper), only when every test of the file runs on them. A
 *   `setTimeout` that schedules other work, rejects as a deadline, or resolves a promise raced
 *   against the event (`Promise.race([event, deadline])`) waits for nothing, and one with no delay
 *   or a literal `0` takes a macrotask turn, which waits for queued work, not a time, unless it
 *   runs in rounds (in a `for`, `while` or `do` body, or the callback of an array's iteration
 *   method, `.map` on a value but not a namespace's one-shot `Effect.map`, or of Effect's
 *   `forEach`, `loop`, `whileLoop`, `iterate` or `repeat`, up to its test; a concurrent
 *   `Promise.all(xs.map(…))` of turns, one turn, is read as rounds): turns in rounds are a poll;
 * - the promise `setTimeout` and `scheduler.wait` of `node:timers/promises`, named or through a
 *   namespace import, but for no delay or a literal `0` outside rounds;
 * - Playwright's `waitForTimeout(…)`, on any object (`page`, a frame, a tab).
 * A hand-rolled poll's interval is reported too: the shared poll helpers (`until` in
 * `src/app/testing/TestDocument.ts`, `untilTrue` in the session object's `testing/`, `pollUntil`
 * and `pollUntilPromise` (Effect and Promise code) in `src/lib/testing/poll.ts` for an outside
 * condition with no event, such as the OS's process table or a Durable Object's state) or
 * `expect.poll` and `vi.waitFor` replace it.
 *
 * A wait that proves absence (`-- absence: <what never happens>`) or whose elapsed time is the
 * input (`-- elapsed: <the time under test>`, a long press) is kept under an
 * `eslint-disable-next-line local/no-fixed-wait-in-test` (or `oxlint-disable-next-line`) directive
 * right above the line the wait starts on, which Oxfmt can move: a `setTimeout` wrapped onto the
 * line after its `new Promise` needs the directive above it, not above the `await`. Under
 * `it.effect`, `TestClock.adjust` proves absence with no wall wait and no directive. The rule reads
 * its own directives, ESLint's and Oxlint's: a `-next-line` one with no reason after `--` is
 * reported on itself, and a `-line` or block one, which hides its own line and can hide more than
 * one wait, on the line above it (on itself on a file's first line, where it hides its own report),
 * as is a directive with no rule list, which disables every rule, where it hides a wait (a bare
 * block one up to its bare `-enable`). A kept wait is still reported, for its directive to
 * suppress, so `--report-unused-disable-directives` never reads a reasoned directive as unused; it
 * does not count toward its file's cap, and a wait under any other directive does.
 *
 * `no-fixed-wait-in-test-caps.js` caps the files that held waits when the rule landed, and the rule
 * enforces the cap both ways: above it, every wait of the file is reported; below it, the cap is
 * reported on line 1 to be lowered, so `bun run lint` keeps the list exact. Known bypasses,
 * syntax-only: a local helper's call (`await sleep(50)`, whose definition is reported once), an
 * aliased `setTimeout`, a `Schedule`, `Effect.timeoutOption` asserted `None` on the wall clock, a
 * race used as an absence wait (`Promise.race([event, sleep])`, then asserting the event did not
 * fire, which reads as a deadline), `waitForTimeout` through a variable or `.bind`, a
 * `layer(…, { excludeTestServices: true })` whose `it.effect` runs on the wall clock, fake timers
 * turned on outside the file or by a helper, run order other than source order (a test-local
 * `const restore = () => vi.useRealTimers()` defined before a wait reads as real timers, a
 * `const fake = () => vi.useFakeTimers()` never called as fake ones), a `vi.useRealTimers()` in a
 * nested describe's `beforeEach` under a fake outer one, which is ignored, a settle by a count of
 * `Effect.yieldNow` rounds (no timer to read), and an unjoined fork.
 */

import path from 'node:path'
import { FIXED_WAIT_CAPS } from './no-fixed-wait-in-test-caps.js'

const testFile = /\.(?:test\.tsx?|workers-spec\.ts|spec\.ts)$/

const ruleName = 'local/no-fixed-wait-in-test'

// An ESLint or Oxlint disable directive: its form, then its rule list and reason, if any.
const directive = /^\s*(?:es|ox)lint-disable(-next-line|-line)?(?:\s+([\s\S]*))?$/

// A block enable directive, which ends a block disable: its rule list, if any.
const enableDirective = /^\s*(?:es|ox)lint-enable(?:\s+([\s\S]*))?$/

// A directive's rule list and the reason after its `--`.
const directiveParts = rest => {
  const at = rest.search(/(?:^|\s)--(?:\s|$)/)
  const rules = (at < 0 ? rest : rest.slice(0, at)).split(/[\s,]+/).filter(rule => rule !== '')
  const reason = at < 0 ? '' : rest.slice(at).trim().slice(2).trim()

  return { rules, reason }
}

const FIXTURE_ROOT = /^eslint-local-rules\/fixtures\/(?:valid|invalid)\//

// Repository-relative path; committed rule fixtures are checked as if rooted at the repository.
const scopedPath = (filename, cwd) =>
  path.relative(cwd, filename).split(path.sep).join('/').replace(FIXTURE_ROOT, '')

const isFunction = node =>
  node.type === 'ArrowFunctionExpression' ||
  node.type === 'FunctionExpression' ||
  node.type === 'FunctionDeclaration'

const propertyName = member => {
  if (!member.computed) {
    return member.property.type === 'Identifier' ? member.property.name : undefined
  }

  return member.property.type === 'Literal' ? String(member.property.value) : undefined
}

// The Effect clock waits: `Effect.sleep` and `Effect.delay`.
const effectWaits = new Set(['sleep', 'delay'])

const testRoots = new Set(['it', 'test'])

// The names along a test call's callee: `['it', 'effect', 'each']` for `it.effect.each(t)(…)`.
const calleeChain = callee => {
  if (callee.type === 'Identifier') return [callee.name]

  if (callee.type === 'MemberExpression') {
    const name = propertyName(callee)

    return [...calleeChain(callee.object), ...(name === undefined ? [] : [name])]
  }

  if (callee.type === 'CallExpression') return calleeChain(callee.callee)

  if (callee.type === 'TaggedTemplateExpression') return calleeChain(callee.tag)

  return []
}

// The chain of the nearest test call whose callback holds the node, if any.
const enclosingTestChain = node => {
  for (let current = node.parent; current !== null && current !== undefined;) {
    const call = current.parent

    if (
      isFunction(current) &&
      call?.type === 'CallExpression' &&
      call.arguments.includes(current)
    ) {
      const chain = calleeChain(call.callee)

      if (testRoots.has(chain[0])) return chain
    }

    current = call
  }

  return undefined
}

const isLive = chain => chain.includes('live') || chain.includes('scopedLive')

// Whether a call is `TestClock.<method>(…)`: the file drives the test clock.
const isTestClockCall = call =>
  call.callee.type === 'MemberExpression' &&
  call.callee.object.type === 'Identifier' &&
  call.callee.object.name === 'TestClock'

const nearestFunction = node => {
  for (let current = node.parent; current !== null && current !== undefined;) {
    if (isFunction(current)) return current

    current = current.parent
  }

  return undefined
}

const paramNames = fn =>
  fn.params.flatMap(param => {
    if (param.type === 'Identifier') return [param.name]

    if (param.type === 'AssignmentPattern' && param.left.type === 'Identifier') {
      return [param.left.name]
    }

    return []
  })

// The `new Promise` whose executor holds a `setTimeout` call, and its `resolve`, if any.
const enclosingPromise = call => {
  for (let fn = nearestFunction(call); fn !== undefined; fn = nearestFunction(fn)) {
    const parent = fn.parent

    if (
      parent?.type === 'NewExpression' &&
      parent.callee.type === 'Identifier' &&
      parent.callee.name === 'Promise' &&
      parent.arguments[0] === fn
    ) {
      const [resolve] = paramNames(fn)

      return { promise: parent, resolve }
    }
  }

  return undefined
}

// `resolve`, or an arrow that only calls it: `() => resolve()`, `() => { resolve(value) }`.
const onlyResolves = (callback, resolve) => {
  if (callback?.type === 'Identifier') return callback.name === resolve

  if (callback?.type !== 'ArrowFunctionExpression' && callback?.type !== 'FunctionExpression') {
    return false
  }

  const body =
    callback.body.type === 'BlockStatement' && callback.body.body.length === 1
      ? callback.body.body[0].expression
      : callback.body

  return (
    body?.type === 'CallExpression' &&
    body.callee.type === 'Identifier' &&
    body.callee.name === resolve
  )
}

const isPromiseRace = node =>
  node?.type === 'CallExpression' &&
  node.callee.type === 'MemberExpression' &&
  node.callee.object.type === 'Identifier' &&
  node.callee.object.name === 'Promise' &&
  propertyName(node.callee) === 'race'

// A promise raced against the event (`Promise.race([event, deadline])`) bounds it: no wait.
const isRaced = promise =>
  isPromiseRace(promise.parent) ||
  (promise.parent?.type === 'ArrayExpression' && isPromiseRace(promise.parent.parent))

const loopStatements = new Set([
  'ForStatement',
  'ForInStatement',
  'ForOfStatement',
  'WhileStatement',
  'DoWhileStatement'
])

// An array's iteration methods: their callback runs once per element. On a namespace (`Effect.map`,
// `Option.map`) the same names run a callback once, so only a receiver that is not a capitalised
// name counts. A concurrent `Promise.all(xs.map(…))` of turns takes one turn, read as rounds.
const arrayLoops = new Set(['forEach', 'map', 'flatMap', 'reduce', 'every', 'some'])

// Effect's own loops: their callback runs once per round.
const effectLoops = new Set(['forEach', 'loop', 'whileLoop', 'iterate', 'repeat'])

const isNamespace = node => node.type === 'Identifier' && /^[A-Z]/.test(node.name)

// Whether a call's callbacks run in rounds: an array's iteration method, or one of Effect's loops.
const isLoopHelper = callee => {
  if (callee.type !== 'MemberExpression') return false

  const name = propertyName(callee)

  if (callee.object.type === 'Identifier' && callee.object.name === 'Effect') {
    return effectLoops.has(name)
  }

  return arrayLoops.has(name) && !isNamespace(callee.object)
}

// The calls whose callbacks bound the search for a loop: a test, a hook or a describe.
const scopeRoots = new Set([
  'it',
  'test',
  'describe',
  'beforeEach',
  'beforeAll',
  'afterEach',
  'afterAll'
])

/**
 * Whether a node runs in rounds: inside a `for`, `while` or `do` statement, or a loop helper's
 * callback, up to the test, hook or describe that holds it (a test written in a loop is not a
 * round). A helper defined outside the loop that calls it is not seen.
 */
const inLoop = node => {
  for (
    let current = node.parent;
    current !== null && current !== undefined;
    current = current.parent
  ) {
    if (loopStatements.has(current.type)) return true

    if (!isFunction(current)) continue

    const call = current.parent

    if (call?.type !== 'CallExpression' || !call.arguments.includes(current)) continue

    const chain = calleeChain(call.callee)

    if (scopeRoots.has(chain[0])) return false

    if (isLoopHelper(call.callee)) return true
  }

  return false
}

// A delay of none or a literal zero: a macrotask turn, which waits for queued work, not a time.
// Turns taken in rounds are a poll, though: they wait as long as the rounds take.
const isTurn = (delay, call) =>
  (delay === undefined || (delay.type === 'Literal' && delay.value === 0)) && !inLoop(call)

const isTimeoutWait = call => {
  if (call.callee.type !== 'Identifier' || call.callee.name !== 'setTimeout') return false

  const around = enclosingPromise(call)

  return (
    around !== undefined &&
    !isTurn(call.arguments[1], call) &&
    onlyResolves(call.arguments[0], around.resolve) &&
    !isRaced(around.promise)
  )
}

// `vi.<method>(…)`: `useFakeTimers` and `useRealTimers` switch a test's `setTimeout`s.
const isViCall = (call, method) =>
  call.callee.type === 'MemberExpression' &&
  call.callee.object.type === 'Identifier' &&
  call.callee.object.name === 'vi' &&
  propertyName(call.callee) === method

const hookRoots = new Set(['beforeEach', 'beforeAll'])

// The call whose callback is `fn`, and its chain, if `fn` is a call's callback.
const callbackCall = fn => {
  const call = fn.parent

  return call?.type === 'CallExpression' && call.arguments.includes(fn)
    ? { call, chain: calleeChain(call.callee) }
    : undefined
}

// The functions around a node, nearest first.
const enclosingFunctions = node => {
  const functions = []

  for (let fn = nearestFunction(node); fn !== undefined; fn = nearestFunction(fn)) {
    functions.push(fn)
  }

  return functions
}

const startOf = node => node.range?.[0] ?? node.start

// The callback of the nearest test call around a node, if any.
const testCallback = node =>
  enclosingFunctions(node).find(fn => testRoots.has(callbackCall(fn)?.chain[0]))

// The describe callbacks around a node, nearest first.
const describeCallbacks = node =>
  enclosingFunctions(node).filter(fn => callbackCall(fn)?.chain[0] === 'describe')

const importedName = specifier =>
  specifier.imported.type === 'Identifier' ? specifier.imported.name : specifier.imported.value

const timersPromises = new Set(['node:timers/promises', 'timers/promises'])

export const noFixedWaitInTest = {
  meta: {
    type: 'problem',
    docs: {
      description: 'Disallow a fixed wall-time wait in a test; wait on the event instead',
      category: 'Best Practices',
      recommended: true
    },
    messages: {
      fixedWait: [
        'A test waits a fixed time ({{wait}}): a loaded run can still be short of the event. Wait',
        'on the event instead (join the fiber, a `Deferred`, `TestClock.adjust` under `it.effect`,',
        '`expect.poll`, `vi.waitFor` or a shared poll helper, a Playwright web assertion). A wait',
        'that proves nothing happens within a bounded time, or whose elapsed time is the input,',
        'stays under `eslint-disable-next-line local/no-fixed-wait-in-test` right above its line,',
        'with `-- absence: <what never happens>` or `-- elapsed: <the time under test>`. See',
        'patterns/EFFECT_TESTING.md'
      ].join(' '),
      noReason: [
        'This directive keeps a fixed wait with no reason: give one after `--`',
        '(`-- absence: <what never happens>` or `-- elapsed: <the time under test>`). See',
        'patterns/EFFECT_TESTING.md'
      ].join(' '),
      wideDisable: [
        'The directive on the next line hides more than one fixed wait, or every rule: keep one',
        'wait with `eslint-disable-next-line local/no-fixed-wait-in-test` and a reason after `--`',
        '(`-- absence: …` or `-- elapsed: …`). See patterns/EFFECT_TESTING.md'
      ].join(' '),
      overCap: [
        'This file has {{seen}} fixed waits where its cap allows {{cap}}: wait on the event in the',
        'new one (or any one). Caps only fall (eslint-local-rules/no-fixed-wait-in-test-caps.js);',
        'never raise one'
      ].join(' '),
      underCap: [
        'This file holds {{seen}} fixed waits where its cap allows {{cap}}: lower its cap to',
        '{{seen}} (at 0, drop the file) in eslint-local-rules/no-fixed-wait-in-test-caps.js'
      ].join(' ')
    },
    schema: [
      {
        type: 'object',
        properties: {
          // Per file, the most fixed waits it may hold; the default is `FIXED_WAIT_CAPS`.
          caps: { type: 'object', additionalProperties: { type: 'integer' } },
          // Report every wait as if no file were capped (tests and counting).
          ignoreCaps: { type: 'boolean' }
        },
        additionalProperties: false
      }
    ]
  },
  create(context) {
    const filename = context.filename ?? context.getFilename()
    const cwd = context.cwd ?? process.cwd()
    const file = scopedPath(filename, cwd)

    if (!testFile.test(file)) return {}

    const options = context.options[0] ?? {}

    const caps =
      options.caps === undefined ? FIXED_WAIT_CAPS : new Map(Object.entries(options.caps))

    const cap = options.ignoreCaps === true ? undefined : caps.get(file)
    const sourceCode = context.sourceCode ?? context.getSourceCode()

    // The local names each wait is called by: `Effect` and its aliases, `sleep` and `delay`
    // imported from `effect/Effect`, and `node:timers/promises`'s `setTimeout` and `scheduler`.
    const effectNamespaces = new Set(['Effect'])
    const effectFunctions = new Map()
    const timerWaits = new Set()
    const timerSchedulers = new Set()
    const timerNamespaces = new Set()

    const waits = []
    // Waits whose clock shows only once the file is read: an Effect wait outside every test's
    // callback (a helper, a fake), and a `setTimeout` under fake timers.
    const helperWaits = []
    const timeoutWaits = []
    let drivesTestClock = false
    let runsWallTest = false
    // `vi.useFakeTimers()` and `vi.useRealTimers()` calls, and the test callbacks of the file.
    const fakeCalls = []
    const realCalls = []
    const tests = []

    const wait = (node, name) => waits.push({ node, name })

    // `Effect.sleep`, `Effect.delay` (through any alias), or `sleep` or `delay` imported bare.
    const effectWait = callee => {
      if (callee.type === 'Identifier') return effectFunctions.get(callee.name)

      if (
        callee.type === 'MemberExpression' &&
        callee.object.type === 'Identifier' &&
        effectNamespaces.has(callee.object.name)
      ) {
        const name = propertyName(callee)

        return effectWaits.has(name) ? name : undefined
      }

      return undefined
    }

    // `setTimeout` or `scheduler.wait` of `node:timers/promises`, named or through a namespace.
    const timersWait = callee => {
      if (callee.type === 'Identifier' && timerWaits.has(callee.name)) return 'setTimeout'

      if (callee.type !== 'MemberExpression') return undefined

      const name = propertyName(callee)
      const object = callee.object

      if (object.type === 'Identifier' && timerNamespaces.has(object.name)) {
        return name === 'setTimeout' ? 'setTimeout' : undefined
      }

      const scheduler =
        (object.type === 'Identifier' && timerSchedulers.has(object.name)) ||
        (object.type === 'MemberExpression' &&
          object.object.type === 'Identifier' &&
          timerNamespaces.has(object.object.name) &&
          propertyName(object) === 'scheduler')

      return scheduler && name === 'wait' ? 'scheduler.wait' : undefined
    }

    return {
      ImportDeclaration(node) {
        const source = node.source.value

        for (const specifier of node.specifiers) {
          const local = specifier.local.name

          if (specifier.type === 'ImportNamespaceSpecifier') {
            if (source === 'effect/Effect') effectNamespaces.add(local)

            if (timersPromises.has(source)) timerNamespaces.add(local)

            continue
          }

          if (specifier.type !== 'ImportSpecifier') continue

          const imported = importedName(specifier)

          if (source === 'effect' && imported === 'Effect') effectNamespaces.add(local)

          if (source === 'effect/Effect' && effectWaits.has(imported)) {
            effectFunctions.set(local, imported)
          }

          if (timersPromises.has(source) && imported === 'setTimeout') timerWaits.add(local)

          if (timersPromises.has(source) && imported === 'scheduler') timerSchedulers.add(local)
        }
      },
      CallExpression(node) {
        const callee = node.callee
        const chain = calleeChain(callee)

        // A test that runs on the wall clock: any test call with a callback but `it.effect`'s
        // (a `layer` call only groups tests).
        if (
          testRoots.has(chain[0]) &&
          !chain.includes('layer') &&
          node.arguments.some(isFunction) &&
          (!chain.includes('effect') || isLive(chain))
        ) {
          runsWallTest = true
        }

        if (isTestClockCall(node)) drivesTestClock = true

        if (isViCall(node, 'useFakeTimers')) fakeCalls.push(node)

        if (isViCall(node, 'useRealTimers')) realCalls.push(node)

        if (testRoots.has(chain[0]) && !chain.includes('layer')) {
          tests.push(...node.arguments.filter(isFunction))
        }

        const effect = effectWait(callee)

        if (effect !== undefined) {
          const test = enclosingTestChain(node)
          const name = `\`Effect.${effect}\``

          // `it.effect` provides `TestClock`: its waits end only when the test adjusts the clock.
          if (test === undefined) helperWaits.push({ node, name })
          else if (!test.includes('effect') || isLive(test)) wait(node, name)

          return
        }

        if (isTimeoutWait(node)) {
          timeoutWaits.push({ node, name: '`setTimeout` in a `new Promise`' })

          return
        }

        const timers = timersWait(callee)

        // `scheduler.wait` takes a delay too; its first argument, as the promise `setTimeout`'s.
        if (timers !== undefined && !isTurn(node.arguments[0], node)) {
          wait(node, `\`${timers}\` of \`node:timers/promises\``)

          return
        }

        if (callee.type === 'MemberExpression' && propertyName(callee) === 'waitForTimeout') {
          wait(node, "Playwright's `waitForTimeout`")
        }
      },
      'Program:exit'() {
        // A helper's wait runs on the clock of the tests that call it: `TestClock` when the file
        // drives it and runs no wall-clock test, the wall clock otherwise.
        if (!drivesTestClock || runsWallTest) waits.push(...helperWaits)

        // Where fake timers hold for every test: the file (`'file'`) or a describe callback,
        // from a `vi.useFakeTimers()` at the top level, in a describe's body, or in a
        // `beforeEach`/`beforeAll` there.
        const fakeScopes = new Set()

        for (const call of fakeCalls) {
          const functions = enclosingFunctions(call)
          const [nearest] = functions
          const hook = nearest === undefined ? undefined : callbackCall(nearest)
          const scopeNode = hook !== undefined && hookRoots.has(hook.chain[0]) ? hook.call : call
          const inner = enclosingFunctions(scopeNode)[0]

          if (inner === undefined) fakeScopes.add('file')
          else if (callbackCall(inner)?.chain[0] === 'describe') fakeScopes.add(inner)
        }

        const inheritsFake = test =>
          fakeScopes.has('file') || describeCallbacks(test).some(fn => fakeScopes.has(fn))

        // A `setTimeout` in a test runs on fake timers when the test switched them on last
        // before it, or inherits them and switched nothing off before it.
        const onFakeTimers = node => {
          const test = testCallback(node)
          const at = startOf(node)

          const last = calls =>
            Math.max(
              -1,
              ...calls
                .filter(call => testCallback(call) === test && startOf(call) < at)
                .map(startOf)
            )

          const fake = last(fakeCalls)
          const real = last(realCalls)

          if (fake > real) return true

          return real < 0 && inheritsFake(test)
        }

        // A helper's `setTimeout` runs on fake timers only when every test of the file does.
        const everyTestFake =
          tests.length > 0 &&
          tests.every(
            test => inheritsFake(test) || fakeCalls.some(call => testCallback(call) === test)
          )

        for (const timeout of timeoutWaits) {
          const fake =
            testCallback(timeout.node) === undefined ? everyTestFake : onFakeTimers(timeout.node)

          if (!fake) waits.push(timeout)
        }

        // The lines an absence or elapsed-time directive, with its reason, keeps its wait on.
        const keptLines = new Set()
        const waitLines = waits.map(({ node }) => node.loc.start.line)

        const wide = comment => {
          const line = comment.loc.start.line

          // A `-line` or block directive hides its own line, so it is reported on the line above.
          context.report({
            loc: line > 1 ? { line: line - 1, column: 0 } : comment.loc,
            messageId: 'wideDisable'
          })
        }

        const comments = sourceCode.getAllComments()

        // The line a bare block directive's matching enable ends it on, or the file's end.
        const enabledAt = start => {
          const enable = comments.find(comment => {
            const match = enableDirective.exec(comment.value)

            if (match === null || comment.loc.start.line <= start) return false

            const { rules } = directiveParts(match[1] ?? '')

            return rules.length === 0
          })

          return enable === undefined ? Infinity : enable.loc.start.line
        }

        for (const comment of comments) {
          const match = directive.exec(comment.value)

          if (match === null) continue

          const form = match[1] ?? 'block'
          const { rules, reason } = directiveParts(match[2] ?? '')

          // A directive with no rule list disables every rule: wide, where it hides a wait.
          if (rules.length === 0) {
            const start = comment.loc.start.line
            const next = comment.loc.end.line + 1

            const hidden = {
              '-next-line': line => line === next,
              '-line': line => line === start,
              block: line => line >= start && line < enabledAt(start)
            }[form]

            const hides = waitLines.some(hidden)

            if (hides) wide(comment)

            continue
          }

          if (!rules.includes(ruleName)) continue

          if (form !== '-next-line') {
            wide(comment)

            continue
          }

          if (reason === '') context.report({ loc: comment.loc, messageId: 'noReason' })
          else keptLines.add(comment.loc.end.line + 1)
        }

        const kept = waits.filter(({ node }) => keptLines.has(node.loc.start.line))
        const fixed = waits.filter(({ node }) => !keptLines.has(node.loc.start.line))

        // A kept wait is reported for its directive to suppress, so the directive is never unused.
        for (const { node, name } of kept) {
          context.report({ node, messageId: 'fixedWait', data: { wait: name } })
        }

        // A file at its cap passes; above it, every wait is reported, so none is added; below it,
        // the cap is reported, so it falls with the waits fixed.
        if (cap !== undefined && fixed.length === cap) return

        if (cap !== undefined && fixed.length < cap) {
          context.report({
            loc: { line: 1, column: 0 },
            messageId: 'underCap',
            data: { seen: String(fixed.length), cap: String(cap) }
          })

          return
        }

        for (const { node, name } of fixed) {
          context.report({ node, messageId: 'fixedWait', data: { wait: name } })
        }

        if (cap !== undefined) {
          context.report({
            loc: { line: 1, column: 0 },
            messageId: 'overCap',
            data: { seen: String(fixed.length), cap: String(cap) }
          })
        }
      }
    }
  }
}
