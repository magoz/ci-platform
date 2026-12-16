import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { runInNewContext } from 'node:vm'
import { describe, expect, it } from 'vitest'
import { raggedParts } from './string-split.js'

// `bun run lint` runs Oxlint through effect-tsgo, whose tsrs runs the type-aware rules
// (`oxlint-tsgolint` is not installed); the corpus runs the same command.
const effectTsgoPath = path.join(
  process.cwd(),
  'node_modules',
  '@effect',
  'tsgo',
  'dist',
  'effect-tsgo.cjs'
)

// One Oxlint process per case, run without blocking the worker so the cases go side by side.
const spawnOxlint = (args, cwd) =>
  new Promise(resolve => {
    const child = spawn(process.execPath, [effectTsgoPath, '--tsrs-lint', 'oxlint', ...args], {
      cwd
    })

    const stdout = []
    const stderr = []
    let error

    child.stdout.on('data', chunk => stdout.push(chunk))
    child.stderr.on('data', chunk => stderr.push(chunk))
    child.on('error', failure => {
      error = failure
    })
    child.on('close', (status, signal) => {
      resolve({
        error,
        signal,
        status,
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8')
      })
    })
  })

const runOxlint = async (args, expectedStatus = 1, cwd = process.cwd()) => {
  const result = await spawnOxlint(args, cwd)

  if (result.error !== undefined || result.signal !== null) {
    throw new Error(
      `Oxlint process failed to run: ${result.error?.message ?? `signal ${result.signal}`}`
    )
  }

  let output

  try {
    output = JSON.parse(result.stdout)
  } catch (error) {
    throw new Error(
      [
        `Oxlint returned non-JSON output (status ${String(result.status)}).`,
        `stdout: ${result.stdout}`,
        `stderr: ${result.stderr}`,
        `parse error: ${error instanceof Error ? error.message : String(error)}`
      ].join('\n'),
      { cause: error }
    )
  }

  if (result.status !== expectedStatus || !Array.isArray(output.diagnostics)) {
    throw new Error(
      [
        [
          `Unexpected Oxlint result (expected status ${expectedStatus},`,
          `got ${String(result.status)}).`
        ].join(' '),
        `stdout: ${result.stdout}`,
        `stderr: ${result.stderr}`
      ].join('\n')
    )
  }

  return output.diagnostics
}

const diagnosticSummary = diagnostic => ({
  code: diagnostic.code,
  file: diagnostic.filename.replaceAll('\\', '/'),
  line: diagnostic.labels[0]?.span.line,
  message: diagnostic.message,
  severity: diagnostic.severity
})

const httpTransportDiagnostic = (fixture, line, name) => ({
  code: 'local(no-http-transport-outside-boundary)',
  file: `eslint-local-rules/fixtures/invalid/${fixture}`,
  line,
  message: [
    `${name} builds the real network client outside a runtime boundary.`,
    'Require HttpClient.HttpClient in layers, and provide the transport in a process entry',
    '(main.ts). See AGENTS.md'
  ].join(' '),
  severity: 'error'
})

const commentWidthDiagnostic = (file, line, width) => ({
  code: 'local(max-comment-width)',
  file,
  line,
  message: [
    `Comment line is ${width} characters, over the 100-character width.`,
    'Oxfmt does not wrap comments: wrap it, move a trailing comment above its line, or shorten a',
    `directive's reason. See AGENTS.md CODE STYLE`
  ].join(' '),
  severity: 'error'
})

const stringWidthFixes = {
  'test title': 'shorten the title, or move part of it into a describe',
  description: [
    "split it into a [...].join(' '): fill each part; a sentence may end a part only near the",
    'width'
  ].join(' '),
  message:
    'split it into joined parts: fill each part; a sentence may end a part only near the width',
  prompt: 'wrap the line inside the prompt, or split it into joined parts',
  'sql template': 'put each interpolation on its own line',
  template: 'wrap the line inside the template where a newline is safe, or split it into parts',
  string: [
    'split it at word boundaries into joined parts: fill each part; a sentence may end a part only',
    'near the width'
  ].join(' '),
  'literal-typed string': "shorten it; if it can't be, it goes on the annotated data list",
  'value under as const': [
    "the value's literal type may be read through typeof: shorten it, or split it by hand once",
    'nothing reads it (no typeof, keyof typeof or indexed type over its object)'
  ].join(' '),
  'string bound alone to a const': [
    "split it by hand into [...].join(' ') once nothing reads its literal type (no typeof,",
    'Literal, case or key); else shorten it'
  ].join(' '),
  'tagged template': 'shorten it, or break it where its tag reads a line break as the space it was'
}

const stringWidthDiagnostic = (line, width, label, fixture = 'max-string-width.ts') => ({
  code: 'local(max-string-width)',
  file: `eslint-local-rules/fixtures/invalid/${fixture}`,
  line,
  message: [
    `Line is ${width} characters, over the 100-character width, because of a ${label} Oxfmt keeps`,
    `whole: ${stringWidthFixes[label]}. See AGENTS.md CODE STYLE`
  ].join(' '),
  severity: 'error'
})

const testThrowGuardDiagnostic = (file, line) => ({
  code: 'local(no-test-throw-guard)',
  file,
  line,
  message: [
    'A test guards with a thrown `Error`. Use `assert(condition, message)` from `@effect/vitest`',
    '(it narrows types) for a narrowing guard, or throw a local tagged error for a fake failure.',
    'See patterns/EFFECT_TESTING.md'
  ].join(' '),
  severity: 'error'
})

const effectRunInTestDiagnostic = (line, method) => ({
  code: 'local(no-effect-run-in-test)',
  file: 'eslint-local-rules/fixtures/invalid/effect-run-in-test.test.ts',
  line,
  message: [
    `A test runs an Effect with \`Effect.${method}\`. Write it as \`it.effect\` (or \`it.live\``,
    `for real time and IO) from \`@effect/vitest\` and \`yield*\` the program; hook setup moves`,
    `into the test's Effect or a \`layer(...)\`. See patterns/EFFECT_TESTING.md`
  ].join(' '),
  severity: 'error'
})

const exportedDataTaggedErrorDiagnostic = (file, line, name) => ({
  code: 'local(no-exported-data-tagged-error)',
  file,
  line,
  message: [
    `${name} is a Data.TaggedError another module can import. Keep it file-private, or make the`,
    `shared error a Schema.TaggedError (in the owner's errors.ts). See`,
    'patterns/EFFECT_BEST_PRACTICES.md'
  ].join(' '),
  severity: 'error'
})

const effectPromiseImportDiagnostic = line => ({
  code: 'local(no-effect-promise-import)',
  file: 'eslint-local-rules/fixtures/invalid/effect-promise-import.ts',
  line,
  message: [
    '`Effect.promise` around a dynamic `import()` turns a rejected import (a chunk that fails to',
    'load, a module that throws on evaluation) into a defect no typed handler answers.',
    "Use `Effect.tryPromise({ try: () => import(...), catch })` mapped to the feature's own error,",
    'with a test whose loader rejects. See patterns/LINTING_AND_FORMATTING.md'
  ].join(' '),
  severity: 'error'
})

const effectNativeMessages = {
  try: [
    '`try` in an Effect-native module. Use Effect.try or Effect.tryPromise with a tagged error, or',
    'Effect.acquireRelease or Effect.ensuring for cleanup. See patterns/LINTING_AND_FORMATTING.md'
  ].join(' '),
  async: [
    'An `async` function in an Effect-native module. Return an Effect (Effect.gen,',
    'Effect.tryPromise with a tagged error); a Promise port returns Effect.runPromise(...) at its',
    'boundary. See patterns/LINTING_AND_FORMATTING.md'
  ].join(' '),
  await: [
    '`await` in an Effect-native module. Yield an Effect instead',
    '(`yield* Effect.tryPromise({ try, catch })`). See patterns/LINTING_AND_FORMATTING.md'
  ].join(' '),
  promiseConstructor: [
    '`new Promise` in an Effect-native module. Use Effect.callback for a callback API, or',
    'Effect.tryPromise around the call that returns a Promise. See',
    'patterns/LINTING_AND_FORMATTING.md'
  ].join(' ')
}

const effectNativeDiagnostic = (file, line, kind) => ({
  code: 'local(effect-native-control-flow)',
  file,
  line,
  message: effectNativeMessages[kind],
  severity: 'error'
})

const fixedWaitMessage = wait =>
  [
    `A test waits a fixed time (${wait}): a loaded run can still be short of the event. Wait on`,
    'the event instead (join the fiber, a `Deferred`, `TestClock.adjust` under `it.effect`,',
    '`expect.poll`, `vi.waitFor` or a shared poll helper, a Playwright web assertion). A wait that',
    'proves nothing happens within a bounded time, or whose elapsed time is the input, stays under',
    '`eslint-disable-next-line local/no-fixed-wait-in-test` right above its line, with',
    '`-- absence: <what never happens>` or `-- elapsed: <the time under test>`. See',
    'patterns/EFFECT_TESTING.md'
  ].join(' ')

const fixedWaitDirectiveMessages = {
  noReason: [
    'This directive keeps a fixed wait with no reason: give one after `--`',
    '(`-- absence: <what never happens>` or `-- elapsed: <the time under test>`). See',
    'patterns/EFFECT_TESTING.md'
  ].join(' '),
  wideDisable: [
    'The directive on the next line hides more than one fixed wait, or every rule: keep one wait',
    'with `eslint-disable-next-line local/no-fixed-wait-in-test` and a reason after `--`',
    '(`-- absence: …` or `-- elapsed: …`). See patterns/EFFECT_TESTING.md'
  ].join(' ')
}

const fixedWaitDiagnostic = (fixture, line, message) => ({
  code: 'local(no-fixed-wait-in-test)',
  file: `eslint-local-rules/fixtures/invalid/${fixture}`,
  line,
  message,
  severity: 'error'
})

const sleepWait = '`Effect.sleep`'

const promiseWait = '`setTimeout` in a `new Promise`'

const expectedCorpusDiagnostics = [
  ...[3, 4, 5, 6, 9, 10].map(effectPromiseImportDiagnostic),
  ...[
    [1, 144],
    [2, 149],
    [4, 152],
    [5, 117],
    [7, 114],
    [8, 146],
    [9, 110],
    [10, 105],
    [11, 114],
    [12, 101],
    [13, 117]
  ].map(([line, width]) =>
    commentWidthDiagnostic('eslint-local-rules/fixtures/invalid/max-comment-width.ts', line, width)
  ),
  commentWidthDiagnostic('eslint-local-rules/fixtures/invalid/max-comment-width.tsx', 3, 140),
  ...[
    [6, 107, 'test title'],
    // a description property, and a part of an array joined into a description binding
    [10, 107, 'description'],
    [14, 101, 'description'],
    // an Error's argument, and a template bound to a name ending in Hint
    [19, 101, 'message'],
    [22, 115, 'message'],
    [24, 114, 'sql template'],
    [27, 104, 'prompt'],
    [31, 103, 'template'],
    // A string bound alone to a `const`: split by hand once nothing reads its literal type.
    [35, 106, 'string bound alone to a const'],
    // A literal type kept by `Schema.Literal`, a `case` label and `as const`, and a tag not `sql`
    [41, 107, 'literal-typed string'],
    [46, 105, 'literal-typed string'],
    [54, 103, 'value under as const'],
    [57, 110, 'tagged template'],
    // Whitespace in both the template's text and its interpolation: the text can split.
    [60, 115, 'string'],
    // A name that says what the string is comes first: a prompt bound to a `const`.
    [63, 108, 'prompt'],
    // A conditional and a nullish fallback bound to a `const` infer the literal type too.
    [68, 103, 'string bound alone to a const'],
    [72, 105, 'string bound alone to a const'],
    // `satisfies` keeps the literal type as well.
    [74, 114, 'string bound alone to a const']
  ].map(([line, width, label]) => stringWidthDiagnostic(line, width, label)),
  // A doc comment set apart from what it documents: by a blank line, a plain comment, or nothing.
  {
    code: 'local(doc-comment-attached)',
    file: 'eslint-local-rules/fixtures/invalid/doc-comment-after-imports.ts',
    line: 3,
    message: [
      'This doc comment is not attached to the code it documents: a blank line, a plain comment or',
      'the end of its block separates them. Put new code above the doc comment or after the',
      'declaration it documents, never between (docs/review-findings.md doc-placement)'
    ].join(' '),
    severity: 'error'
  },
  ...[3, 7, 15].map(line => ({
    code: 'local(doc-comment-attached)',
    file: 'eslint-local-rules/fixtures/invalid/doc-comment-attached.ts',
    line,
    message: [
      'This doc comment is not attached to the code it documents: a blank line, a plain comment or',
      'the end of its block separates them. Put new code above the doc comment or after the',
      'declaration it documents, never between (docs/review-findings.md doc-placement)'
    ].join(' '),
    severity: 'error'
  })),
  // A part of a list joined with ' ' that is only an interpolation, with no text of its own.
  {
    code: 'local(max-string-width)',
    file: 'eslint-local-rules/fixtures/invalid/ragged-list.ts',
    line: 43,
    message: [
      "This part of a list joined with ' ' has no text of its own (only an interpolation or",
      'punctuation): join it to the part before it, or name what it adds (AGENTS.md STRING WIDTH)'
    ].join(' '),
    severity: 'error'
  },
  // A part of a list joined with ' ' that ends short, in an area the rule holds lists in.
  {
    code: 'local(max-string-width)',
    file: 'eslint-local-rules/fixtures/invalid/ragged-list.ts',
    line: 7,
    message: [
      "This part of a list joined with ' ' ends short: its line could still take the next part's",
      'first word. Rewrap the list whole, each part filled to the width, as `raggedParts` reads it',
      '(AGENTS.md STRING WIDTH)'
    ].join(' '),
    severity: 'error'
  },
  {
    code: 'local(max-string-width)',
    file: 'eslint-local-rules/fixtures/invalid/src/app/kit/Icon.ts',
    line: 1,
    message: [
      'This file has 1 long `d` data lines where its `ALLOWED` entry pins 36. Split a new long',
      'string; change the pinned count, with its reason, only for data that looks like prose.',
      'See eslint-local-rules/AGENTS.md'
    ].join(' '),
    severity: 'error'
  },
  ...[
    // Data, an aliased Data, a module namespace, named and renamed imports, a computed key
    [5, 'Declared'],
    [6, 'Aliased'],
    [7, 'Module'],
    [8, 'Named'],
    [9, 'Renamed'],
    [10, 'Computed'],
    // a class expression, an anonymous default export, a string-named import, a named class
    // expression (reported by its binding), export { … } before the declarations
    [11, 'Expression'],
    [12, 'The default export'],
    [13, 'StringNamed'],
    [14, 'Outer'],
    [15, 'Bound'],
    [16, 'Later'],
    [16, 'Hidden']
  ].map(([line, name]) =>
    exportedDataTaggedErrorDiagnostic(
      'eslint-local-rules/fixtures/invalid/data-tagged-error.ts',
      line,
      name
    )
  ),
  exportedDataTaggedErrorDiagnostic(
    'eslint-local-rules/fixtures/invalid/data-tagged-error-default.ts',
    3,
    'DefaultLater'
  ),
  {
    code: 'local(no-disable-validation)',
    file: 'eslint-local-rules/fixtures/invalid/local-rules.ts',
    line: 2,
    message: [
      'Never use { disableValidation: true }. Fix the data or schema instead.',
      'See patterns/EFFECT_BEST_PRACTICES.md'
    ].join(' '),
    severity: 'error'
  },
  {
    code: 'local(no-catch-cause)',
    file: 'eslint-local-rules/fixtures/invalid/local-rules.ts',
    line: 3,
    message: [
      'Avoid Effect.catchCause - it can recover from defects (bugs) that should crash.',
      'Use Effect.catch or Effect.mapError to only catch expected errors.',
      'See patterns/EFFECT_BEST_PRACTICES.md'
    ].join(' '),
    severity: 'error'
  },
  {
    code: 'local(no-catch-cause)',
    file: 'eslint-local-rules/fixtures/invalid/local-rules.ts',
    line: 4,
    message: [
      'Avoid Effect.catchAllCause - it can recover from defects (bugs) that should crash.',
      'Use Effect.catch or Effect.mapError to only catch expected errors.',
      'See patterns/EFFECT_BEST_PRACTICES.md'
    ].join(' '),
    severity: 'error'
  },
  ...[
    [10, 'catchDefect'],
    [11, 'catchCauseIf'],
    [12, 'catchCauseFilter'],
    [13, 'catchAllDefect'],
    [14, 'catchSomeCause'],
    [15, 'catchSomeDefect']
  ].map(([line, name]) => ({
    code: 'local(no-catch-cause)',
    file: 'eslint-local-rules/fixtures/invalid/local-rules.ts',
    line,
    message: [
      `Avoid Effect.${name} - it can recover from defects (bugs) that should crash.`,
      'Use Effect.catch or Effect.mapError to only catch expected errors.',
      'See patterns/EFFECT_BEST_PRACTICES.md'
    ].join(' '),
    severity: 'error'
  })),
  ...[
    [16, 'ignoreCause', 'Effect.ignore'],
    [17, 'sandbox', 'Effect.catch or Effect.mapError'],
    [18, 'matchCause', 'Effect.match'],
    [19, 'matchCauseEager', 'Effect.matchEager'],
    [20, 'matchCauseEffect', 'Effect.matchEffect'],
    [21, 'matchCauseEffectEager', 'Effect.matchEffect']
  ].map(([line, name, replacement]) => ({
    code: 'local(no-catch-cause)',
    file: 'eslint-local-rules/fixtures/invalid/local-rules.ts',
    line,
    message: [
      `Avoid Effect.${name} - it can recover from defects (bugs) that should crash.`,
      `Use ${replacement} to only catch expected errors. See patterns/EFFECT_BEST_PRACTICES.md`
    ].join(' '),
    severity: 'error'
  })),
  {
    code: 'local(no-schema-from-self)',
    file: 'eslint-local-rules/fixtures/invalid/local-rules.ts',
    line: 5,
    message: [
      'Schema.OptionFromSelf does not exist in Effect v4. Use Schema.Option instead.',
      'See patterns/EFFECT_BEST_PRACTICES.md'
    ].join(' '),
    severity: 'error'
  },
  {
    code: 'local(no-schema-decode-sync)',
    file: 'eslint-local-rules/fixtures/invalid/local-rules.ts',
    line: 6,
    message: [
      'Avoid Schema.decodeUnknownSync - it throws exceptions. Use Schema.decodeUnknownEffect which',
      'returns an Effect. See patterns/EFFECT_BEST_PRACTICES.md'
    ].join(' '),
    severity: 'error'
  },
  {
    code: 'local(prefer-option-from-nullable)',
    file: 'eslint-local-rules/fixtures/invalid/local-rules.ts',
    line: 7,
    message: [
      'Use Option.fromNullishOr(value) instead of ternary with Option.some/Option.none.',
      'See patterns/EFFECT_BEST_PRACTICES.md'
    ].join(' '),
    severity: 'warning'
  },
  ...[
    [2, 'layerNodeHttp imported from @effect/platform-node/NodeHttpClient'],
    [2, 'layerNodeHttpNoAgent imported from @effect/platform-node/NodeHttpClient'],
    [4, 'layer imported from effect/http/FetchHttpClient'],
    [5, 'layerNodeHttp imported from @effect/platform-node/NodeHttpClient'],
    [7, 'NodeHttpClient.layerNodeHttp'],
    [8, 'NodeHttpClient.layerNodeHttpNoAgent'],
    [9, 'NodeHttpClient.layerNodeHttp'],
    [10, 'FetchHttpClient.layer'],
    [11, 'NodeHttpClient.layerUndici'],
    [12, 'NodeHttpClient.makeNodeHttp'],
    [13, 'NodeHttpClient.layerUndiciNoDispatcher'],
    [13, 'NodeHttpClient.makeUndici'],
    [14, 'export * from @effect/platform-node/NodeHttpClient']
  ].map(([line, name]) =>
    httpTransportDiagnostic('src/lib/services/example/live-layer.ts', line, name)
  ),
  httpTransportDiagnostic('src/example/route.ts', 3, 'FetchHttpClient.layer'),
  ...[
    // an async arrow and its awaits, a try around an await
    [1, 'async'],
    [2, 'await'],
    [4, 'try'],
    [5, 'await'],
    // an async declaration awaiting a new Promise
    [11, 'async'],
    [12, 'await'],
    [12, 'promiseConstructor'],
    // an async generator and its for await
    [15, 'async'],
    [16, 'await'],
    // async object and class methods
    [19, 'async'],
    [22, 'async']
  ].map(([line, kind]) =>
    effectNativeDiagnostic(
      'eslint-local-rules/fixtures/invalid/src/lib/services/example/control-flow.ts',
      line,
      kind
    )
  ),
  // Every home of a module phase 4's move set took out of the classic folders is in scope.
  effectNativeDiagnostic(
    'eslint-local-rules/fixtures/invalid/src/server/sessions/session-object/turn-helper.ts',
    2,
    'promiseConstructor'
  ),
  effectNativeDiagnostic(
    'eslint-local-rules/fixtures/invalid/src/server/sessions/snapshot/payload-helper.ts',
    2,
    'promiseConstructor'
  ),
  effectNativeDiagnostic(
    'eslint-local-rules/fixtures/invalid/src/server/sessions/agent-access.ts',
    2,
    'promiseConstructor'
  ),
  testThrowGuardDiagnostic('eslint-local-rules/fixtures/invalid/test-throw-guard.test.ts', 5),
  testThrowGuardDiagnostic('eslint-local-rules/fixtures/invalid/test-throw-guard.test.ts', 8),
  testThrowGuardDiagnostic('eslint-local-rules/fixtures/invalid/test-throw-guard.test.ts', 11),
  testThrowGuardDiagnostic('eslint-local-rules/fixtures/invalid/test-throw-guard.test.ts', 16),
  testThrowGuardDiagnostic('eslint-local-rules/fixtures/invalid/test-throw-guard.test.ts', 21),
  testThrowGuardDiagnostic('eslint-local-rules/fixtures/invalid/test-throw-guard.test.ts', 23),
  testThrowGuardDiagnostic('eslint-local-rules/fixtures/invalid/test-throw-guard.test.ts', 28),
  testThrowGuardDiagnostic('eslint-local-rules/fixtures/invalid/test-throw-guard.test.ts', 35),
  testThrowGuardDiagnostic('eslint-local-rules/fixtures/invalid/test-throw-guard.test.tsx', 3),
  ...[
    [16, 'runPromise'],
    [19, 'runSync'],
    [22, 'runPromiseExit'],
    [26, 'runPromise'],
    [31, 'runPromise'],
    [35, 'runSyncExit'],
    [40, 'runFork'],
    [45, 'runCallback'],
    [49, 'runSync'],
    [53, 'runSync'],
    [60, 'runSync'],
    [64, 'runSync']
  ].map(([line, method]) => effectRunInTestDiagnostic(line, method)),
  {
    ...effectRunInTestDiagnostic(6, 'runSync'),
    file: 'eslint-local-rules/fixtures/invalid/effect-run-in-vitest.test.ts'
  },
  ...[
    [7, sleepWait],
    [8, sleepWait],
    [14, promiseWait],
    [15, promiseWait],
    [17, promiseWait],
    [21, '`setTimeout` of `node:timers/promises`'],
    [22, '`scheduler.wait` of `node:timers/promises`'],
    [26, sleepWait]
  ].map(([line, wait]) => fixedWaitDiagnostic('fixed-wait.test.ts', line, fixedWaitMessage(wait))),
  fixedWaitDiagnostic('fixed-wait.test.ts', 28, fixedWaitDirectiveMessages.noReason),
  fixedWaitDiagnostic('fixed-wait.test.ts', 31, fixedWaitDirectiveMessages.noReason),
  fixedWaitDiagnostic('fixed-wait.test.ts', 33, fixedWaitDirectiveMessages.wideDisable),
  fixedWaitDiagnostic('fixed-wait.test.ts', 35, fixedWaitDirectiveMessages.wideDisable),
  fixedWaitDiagnostic('fixed-wait-helper.test.ts', 5, fixedWaitMessage(sleepWait)),
  ...[5, 7].map(line =>
    fixedWaitDiagnostic(
      'fixed-wait.spec.ts',
      line,
      fixedWaitMessage("Playwright's `waitForTimeout`")
    )
  ),
  ...[4, 6].map(line =>
    fixedWaitDiagnostic('fixed-wait-capped.test.ts', line, fixedWaitMessage(sleepWait))
  ),
  fixedWaitDiagnostic('fixed-wait-oxlint.test.ts', 3, fixedWaitDirectiveMessages.noReason),
  ...[5, 7, 10].map(line =>
    fixedWaitDiagnostic('fixed-wait-oxlint.test.ts', line, fixedWaitDirectiveMessages.wideDisable)
  ),
  ...[
    [10, sleepWait],
    [11, sleepWait],
    [12, sleepWait],
    [13, '`Effect.delay`'],
    [14, '`Effect.delay`'],
    [19, '`setTimeout` of `node:timers/promises`'],
    [20, '`scheduler.wait` of `node:timers/promises`']
  ].map(([line, wait]) =>
    fixedWaitDiagnostic('fixed-wait-imports.test.ts', line, fixedWaitMessage(wait))
  ),
  fixedWaitDiagnostic('fixed-wait-plain.test.ts', 5, fixedWaitMessage(sleepWait)),
  ...[
    [9, promiseWait],
    [10, promiseWait],
    [18, promiseWait],
    [23, promiseWait],
    [27, '`setTimeout` of `node:timers/promises`'],
    [33, '`setTimeout` of `node:timers/promises`'],
    [38, '`setTimeout` of `node:timers/promises`']
  ].map(([line, wait]) =>
    fixedWaitDiagnostic('fixed-wait-turn.test.ts', line, fixedWaitMessage(wait))
  ),
  ...[17, 23, 29].map(line =>
    fixedWaitDiagnostic('fixed-wait-fake-describe.test.ts', line, fixedWaitMessage(promiseWait))
  ),
  fixedWaitDiagnostic(
    'fixed-wait-under-cap.test.ts',
    1,
    [
      'This file holds 1 fixed waits where its cap allows 2: lower its cap to 1 (at 0, drop the',
      'file) in eslint-local-rules/no-fixed-wait-in-test-caps.js'
    ].join(' ')
  ),
  fixedWaitDiagnostic(
    'fixed-wait-capped.test.ts',
    1,
    [
      'This file has 2 fixed waits where its cap allows 1: wait on the event in the new one (or',
      'any one). Caps only fall (eslint-local-rules/no-fixed-wait-in-test-caps.js); never raise one'
    ].join(' ')
  )
]

const sortDiagnostics = diagnostics =>
  diagnostics.toSorted((left, right) =>
    `${left.file}:${String(left.line)}:${left.code}`.localeCompare(
      `${right.file}:${String(right.line)}:${right.code}`
    )
  )

const normalizeCorpusDiagnostics = diagnostics =>
  diagnostics.map(diagnosticSummary).map(diagnostic => ({
    ...diagnostic,
    file: diagnostic.file.slice(diagnostic.file.indexOf('eslint-local-rules/fixtures/'))
  }))

const rootProbeSource = `
/* eslint-disable react-hooks/rules-of-hooks -- compatibility probe */
import { useState } from 'react'

function helper() {
  useState(0)
}
/* eslint-enable react-hooks/rules-of-hooks */

// SAFETY: Deliberately invalid assertion tests the legacy suppression namespace, never executed.
// eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- compatibility probe
const mocked = {} as string

export const Example = () => (
  <>
    {/* eslint-disable-next-line @next/next/no-img-element -- compatibility probe */}
    <img src="/fixture.png" alt="" />
  </>
)

const invalid = { disableValidation: true }

void helper

void mocked

void invalid
`

// The string-width fixer test's inputs: a title too long for its `it(…)` line, which the fixer
// leaves for a person, and the text of a template it splits.
const unfixedTitle =
  'a test title that runs past the width, which the fixer leaves for a person to shorten by hand'

const retryHint = [
  'Retry ${total} times at most. Then read the record in Fortnox before retrying the change, and',
  'only once more.'
].join(' ')

describe('local Oxlint JavaScript rules', () => {
  // Each at the location `expectedCorpusDiagnostics` gives it.
  it.concurrent('reports every invalid parity case: its location, rule and severity', async () => {
    const diagnostics = await runOxlint([
      '--config',
      'eslint-local-rules/test.oxlintrc.json',
      '--format',
      'json',
      'eslint-local-rules/fixtures/valid',
      'eslint-local-rules/fixtures/invalid'
    ])

    expect(sortDiagnostics(normalizeCorpusDiagnostics(diagnostics))).toEqual(
      sortDiagnostics(expectedCorpusDiagnostics)
    )
    expect(diagnostics.every(diagnostic => diagnostic.filename.includes('/invalid/'))).toBe(true)
  })

  it.concurrent('root config loads the plugin, honors legacy suppression namespaces', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'merge-queue-oxlint-root-probe-'))
    const filename = path.join(directory, 'root-probe.tsx')

    try {
      writeFileSync(filename, rootProbeSource)

      const diagnostics = await runOxlint([
        '--config',
        '.oxlintrc.json',
        '--no-ignore',
        '--format',
        'json',
        filename
      ])

      expect(diagnostics.map(diagnosticSummary)).toEqual([
        {
          code: 'local(no-disable-validation)',
          file: filename.replaceAll('\\', '/'),
          line: 21,
          message: [
            'Never use { disableValidation: true }. Fix the data or schema instead.',
            'See patterns/EFFECT_BEST_PRACTICES.md'
          ].join(' '),
          severity: 'error'
        }
      ])
    } finally {
      rmSync(directory, { force: true, recursive: true })
    }
  })

  // A temporary file, not a fixture: Oxfmt would rewrite a fixture's CRLF.
  it.concurrent('measures comment width per line in a CRLF file', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'merge-queue-oxlint-crlf-'))
    const filename = path.join(directory, 'crlf.ts')

    try {
      writeFileSync(
        filename,
        ['// short', `// ${'word '.repeat(24)}end`, `// ${'x '.repeat(48)}y`, ''].join('\r\n')
      )

      const diagnostics = await runOxlint([
        '--config',
        'eslint-local-rules/test.oxlintrc.json',
        '--format',
        'json',
        filename
      ])

      expect(diagnostics.map(diagnosticSummary)).toEqual([
        commentWidthDiagnostic(filename.replaceAll('\\', '/'), 2, 126)
      ])
    } finally {
      rmSync(directory, { force: true, recursive: true })
    }
  })

  it.concurrent('root config enforces the HTTP transport boundary at error', async () => {
    // The rule scopes by cwd-relative path, so probe a src/ file from a scratch root.
    const directory = mkdtempSync(path.join(tmpdir(), 'merge-queue-oxlint-http-boundary-'))

    try {
      mkdirSync(path.join(directory, 'src'))
      mkdirSync(path.join(directory, 'scripts', 'probe'), { recursive: true })
      // effect-tsgo resolves Oxlint from its cwd; link the repository's installation.
      symlinkSync(path.join(process.cwd(), 'node_modules'), path.join(directory, 'node_modules'))

      const probe = [
        "import { FetchHttpClient } from 'effect/http'",
        '',
        'export const RouteHttp = FetchHttpClient.layer',
        ''
      ].join('\n')

      // A module, and the process entries that may build the transport.
      for (const file of ['src/boundary-probe.ts', 'src/main.ts', 'scripts/probe/main.ts']) {
        writeFileSync(path.join(directory, file), probe)
      }

      const diagnostics = await runOxlint(
        [
          '--config',
          path.join(process.cwd(), '.oxlintrc.json'),
          '--format',
          'json',
          'src/boundary-probe.ts',
          'src/main.ts',
          'scripts/probe/main.ts'
        ],
        1,
        directory
      )

      expect(diagnostics.map(diagnosticSummary)).toEqual([
        {
          ...httpTransportDiagnostic('src/example/route.ts', 3, 'FetchHttpClient.layer'),
          file: 'src/boundary-probe.ts'
        }
      ])
    } finally {
      rmSync(directory, { force: true, recursive: true })
    }
  })

  it.concurrent('root config bans exported Data.TaggedError classes at error', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'merge-queue-oxlint-data-tagged-error-'))
    const filename = path.join(directory, 'error-probe.ts')

    try {
      writeFileSync(
        filename,
        [
          "import { Data } from 'effect'",
          '',
          "export class ProbeError extends Data.TaggedError('ProbeError') {}",
          ''
        ].join('\n')
      )

      const diagnostics = await runOxlint([
        '--config',
        '.oxlintrc.json',
        '--no-ignore',
        '--format',
        'json',
        filename
      ])

      expect(diagnostics.map(diagnosticSummary)).toEqual([
        exportedDataTaggedErrorDiagnostic(filename.replaceAll('\\', '/'), 3, 'ProbeError')
      ])
    } finally {
      rmSync(directory, { force: true, recursive: true })
    }
  })

  it.concurrent('root config bans a thrown-Error guard in test files only, at error', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'merge-queue-oxlint-throw-guard-'))
    const testFile = path.join(directory, 'guard-probe.test.ts')
    const sourceFile = path.join(directory, 'guard-probe.ts')
    const specFile = path.join(directory, 'guard-probe.spec.ts')

    const guard =
      "const value: string | undefined = 'x'\n\nif (!value) throw new Error('missing')\n"

    try {
      writeFileSync(testFile, guard)
      writeFileSync(sourceFile, guard)
      writeFileSync(specFile, guard)

      const diagnostics = await runOxlint([
        '--config',
        '.oxlintrc.json',
        '--no-ignore',
        '--format',
        'json',
        testFile,
        sourceFile,
        specFile
      ])

      // Only the Vitest `.test.ts` file is flagged; a plain `.ts` and a Playwright `.spec.ts` stay.
      expect(diagnostics.map(diagnosticSummary)).toEqual([
        testThrowGuardDiagnostic(testFile.replaceAll('\\', '/'), 3)
      ])
    } finally {
      rmSync(directory, { force: true, recursive: true })
    }
  })

  it.concurrent('root config errors on Promise control flow in an Effect-native file', async () => {
    // The rule scopes by cwd-relative path: probe a src/lib/ module and its test from a scratch
    // root.
    const directory = mkdtempSync(path.join(tmpdir(), 'merge-queue-oxlint-effect-native-'))
    const source = 'export const probe = async () => {\n  await Promise.resolve(1)\n}\n'

    try {
      mkdirSync(path.join(directory, 'src', 'lib', 'data'), { recursive: true })
      symlinkSync(path.join(process.cwd(), 'node_modules'), path.join(directory, 'node_modules'))
      writeFileSync(path.join(directory, 'src', 'lib', 'data', 'probe.ts'), source)
      writeFileSync(path.join(directory, 'src', 'lib', 'data', 'probe.test.ts'), source)

      const diagnostics = await runOxlint(
        [
          '--config',
          path.join(process.cwd(), '.oxlintrc.json'),
          '--format',
          'json',
          'src/lib/data/probe.ts',
          'src/lib/data/probe.test.ts'
        ],
        1,
        directory
      )

      expect(sortDiagnostics(diagnostics.map(diagnosticSummary))).toEqual([
        effectNativeDiagnostic('src/lib/data/probe.ts', 1, 'async'),
        effectNativeDiagnostic('src/lib/data/probe.ts', 2, 'await')
      ])
    } finally {
      rmSync(directory, { force: true, recursive: true })
    }
  })

  it.concurrent('bans Promise control flow in a script module, not its main.ts entry', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'merge-queue-oxlint-effect-native-cli-'))
    const source = 'export const probe = async () => {\n  await Promise.resolve(1)\n}\n'

    try {
      mkdirSync(path.join(directory, 'scripts', 'probe'), { recursive: true })
      mkdirSync(path.join(directory, 'src'))
      symlinkSync(path.join(process.cwd(), 'node_modules'), path.join(directory, 'node_modules'))
      writeFileSync(path.join(directory, 'scripts', 'probe', 'command.ts'), source)
      writeFileSync(path.join(directory, 'scripts', 'probe', 'main.ts'), source)
      writeFileSync(path.join(directory, 'src', 'main.ts'), source)

      const diagnostics = await runOxlint(
        [
          '--config',
          path.join(process.cwd(), '.oxlintrc.json'),
          '--format',
          'json',
          'scripts/probe/command.ts',
          'scripts/probe/main.ts',
          'src/main.ts'
        ],
        1,
        directory
      )

      expect(sortDiagnostics(diagnostics.map(diagnosticSummary))).toEqual([
        effectNativeDiagnostic('scripts/probe/command.ts', 1, 'async'),
        effectNativeDiagnostic('scripts/probe/command.ts', 2, 'await')
      ])
    } finally {
      rmSync(directory, { force: true, recursive: true })
    }
  })

  it.concurrent('splits what it can when asked to fix, and leaves the rest', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'merge-queue-string-width-fix-'))
    const filename = path.join(directory, 'strings.ts')
    const config = path.join(directory, 'oxlintrc.json')

    const source = [
      'declare const it: (title: string, body: () => void) => void',
      'declare const Schema: { Literal: (...literals: ReadonlyArray<string>) => unknown }',
      'declare const total: number',
      'declare const format: (text: string) => string',
      '',
      [
        "export const failure = new Error('First sentence of a message that runs on.",
        "Second sentence that pushes it past the width of the line.')"
      ].join(' '),
      '',
      'export const tool = {',
      '  description: [',
      [
        "    'A first part of a description array that alone runs past the width.",
        "So it is split in place here.',"
      ].join(' '),
      "    'Short.'",
      "  ].join(' ')",
      '}',
      '',
      `export const hint = format(\`${retryHint}\`)`,
      '',
      `it('${unfixedTitle}', () => {})`,
      '',
      [
        "export const Reason = Schema.Literal('a literal kept as its own type by Schema.Literal,",
        "which a split would widen')"
      ].join(' '),
      '',
      [
        'export const pushed = { first: { second: { third: { message:',
        '`Retried ${total} times; the call did not complete, so read the record again.` } } } }'
      ].join(' '),
      ''
    ].join('\n')

    try {
      writeFileSync(filename, source)
      writeFileSync(
        config,
        JSON.stringify({
          plugins: [],
          jsPlugins: [path.join(process.cwd(), 'eslint-local-rules', 'index.js')],
          categories: { correctness: 'off' },
          rules: { 'local/max-string-width': ['error', { fix: true }] }
        })
      )

      const diagnostics = await runOxlint([
        '--config',
        config,
        '--fix',
        '--format',
        'json',
        filename
      ])

      const fixed = readFileSync(filename, 'utf8').split('\n')

      expect(fixed[5]).toBe(
        [
          "export const failure = new Error(['First sentence of a message that runs on. Second",
          "sentence that pushes it past the width of', 'the line.'].join(' '))"
        ].join(' ')
      )
      // The list is refilled whole: its short last element joins the part before it.
      expect(fixed.slice(9, 11)).toEqual([
        [
          "    'A first part of a description array that alone runs past the width.'",
          "'So it is split in place here. Short.'"
        ].join(', '),
        "  ].join(' ')"
      ])
      expect(fixed[13]).toBe(
        [
          'export const hint = format([`Retry ${total} times at most. Then read the record in',
          "Fortnox before retrying the change, and`, 'only once more.'].join(' '))"
        ].join(' ')
      )
      // A test title and a literal type are left for a person, and still reported.
      expect(fixed[15]).toBe(source.split('\n')[16])
      expect(fixed[17]).toBe(source.split('\n')[18])
      // A literal that fits a part, on a line its keys push long, is left: its halves would fit
      // on one line together.
      expect(fixed[19]).toBe(source.split('\n')[20])
      expect(diagnostics.map(diagnostic => diagnostic.labels[0]?.span.line)).toEqual([17, 19, 21])
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it.concurrent('fixes to equal values, twice alike, and leaves what a split breaks', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'merge-queue-string-width-values-'))
    const config = path.join(directory, 'oxlintrc.json')
    const fixtures = path.join(process.cwd(), 'eslint-local-rules', 'fixtures', 'fix')

    // What `show` receives when the file runs, with the names its strings use.
    const shown = source => {
      const values = []

      runInNewContext(source, {
        show: (...value) => values.push(value),
        total: 3,
        prefix: 'p',
        Schema: { Literals: literals => literals }
      })

      return values
    }

    // Oxlint exits 1 while it still reports something, 0 once nothing is left.
    const fix = async filename => {
      const result = await spawnOxlint(
        ['--config', config, '--fix', '--format', 'json', filename],
        process.cwd()
      )

      expect([0, 1]).toContain(result.status)

      // Oxfmt lays the parts out after each pass, as `bun run string-width --fix` does.
      const formatted = spawnSync(
        process.execPath,
        [
          path.join(process.cwd(), 'node_modules', 'oxfmt', 'bin', 'oxfmt'),
          '-c',
          path.join(process.cwd(), '.oxfmtrc.json'),
          filename
        ],
        { encoding: 'utf8' }
      )

      expect(formatted.status).toBe(0)

      return JSON.parse(result.stdout).diagnostics
    }

    try {
      writeFileSync(
        config,
        JSON.stringify({
          plugins: [],
          jsPlugins: [path.join(process.cwd(), 'eslint-local-rules', 'index.js')],
          categories: { correctness: 'off' },
          rules: { 'local/max-string-width': ['error', { fix: true }] }
        })
      )

      for (const name of ['values.js', 'skips.js']) {
        writeFileSync(path.join(directory, name), readFileSync(path.join(fixtures, name), 'utf8'))
      }

      const values = path.join(directory, 'values.js')
      const original = readFileSync(values, 'utf8')

      // Every case in values.js is one the fix splits: none is left reported.
      expect(await fix(values)).toEqual([])

      const once = readFileSync(values, 'utf8')

      await fix(values)

      expect(once).not.toBe(original)
      expect(shown(once)).toEqual(shown(original))
      expect(readFileSync(values, 'utf8')).toBe(once)

      // A comment inside a list survives: such a list is spliced, never refilled whole.
      expect(once).toContain(
        '// why: the second element runs long on purpose, and this note must survive the fix.'
      )

      // No list joined with ' ' has a part its line could still take the next part's word on.
      const listLines = once.split('\n')

      for (const [index, line] of listLines.entries()) {
        if (!line.trimEnd().endsWith('[')) continue

        const end = listLines.findIndex((after, at) => at > index && /^\s*\]/.test(after))

        if (!/^\s*\]\.join\(' '\)/.test(listLines[end] ?? '')) continue

        // A comment line parts the elements around it: no part is judged against one past it.
        const elements = listLines.slice(index + 1, end)

        expect(raggedParts(elements, 100), elements.join('\n')).toEqual([])
      }

      // No part is a lone short word.
      expect(once).not.toMatch(/^\s*['`][^'` ]{1,19}['`],?$/m)

      const skips = path.join(directory, 'skips.js')
      const skipped = readFileSync(skips, 'utf8')
      const diagnostics = await fix(skips)

      expect(readFileSync(skips, 'utf8')).toBe(skipped)
      expect(diagnostics.map(diagnostic => diagnostic.labels[0]?.span.line)).toEqual([
        3, 6, 9, 13, 17, 22, 29, 33, 40
      ])
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  // The holds are gone: no folder sits out of the doc-comment check, and none may join one.
  it('holds no folder out of the doc-comment check', () => {
    const config = JSON.parse(readFileSync(path.join(process.cwd(), '.oxlintrc.json'), 'utf8'))

    const docCommentHolds = config.overrides
      .filter(override => override.rules?.['local/doc-comment-attached'] === 'off')
      .map(override => override.files)

    expect(docCommentHolds).toEqual([])
  })

  // The caps are exact: a PR that waits on the event instead lowers its file's cap.
})
