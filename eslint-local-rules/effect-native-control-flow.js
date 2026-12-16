/**
 * @fileoverview Effect-native modules write control flow as Effects, never as Promise code.
 *
 * Every module in the rule's scopes (option `scopes`, path prefixes; `merge-queue`'s default:
 * `src/` and `scripts/`), except its process entries (option `entries`, regular expressions;
 * default: each `main.ts`), is composed and run by an entry. Inside them, `try`/`catch`, `async`
 * functions, `await` and `new Promise` hide failures from the error channel and cleanup from
 * interruption, so they are `Effect.try`/`Effect.tryPromise` with a tagged error,
 * `Effect.acquireRelease`/`Effect.ensuring` or `Effect.callback` instead. See
 * patterns/LINTING_AND_FORMATTING.md ("Effect-native control flow"). From web, whose scopes (its
 * `src/lib/**`, session runtime and `cli/**`) the rule's own corpus passes as options.
 *
 * Searched before writing it: nothing shipped bans `try`. `@effect/tsgo`'s effect-native preset
 * has `effecttsgo/async-function` and `effecttsgo/new-promise`, but web loads no `effecttsgo`
 * Oxlint plugin (`bun run tsc` is the Effect gate) and their `diagnosticSeverity` form is
 * project-wide, so using them would split one scope and allowlist across two mechanisms and still
 * leave `try` and `await` here; `tryCatchInEffectGen` (gated in `bun run tsc`) sees only a `try`
 * inside `Effect.gen`. Oxlint's `oxc/no-async-await` misses `try` and `new Promise` too. The
 * vendored anti-slop rules have none of these.
 */

import path from 'node:path'

// Boundary files inside the scopes, each with its reason. Keep it to code a framework calls with a
// Promise contract that an Effect cannot meet; never add one to save a conversion. None today: the
// route runner that threw TanStack Router's redirects went with the React app.
const ALLOWED_FILES = new Map()

const DEFAULT_SCOPES = ['src/', 'scripts/']

// `src/main.ts` and each script's `main.ts`.
const DEFAULT_ENTRIES = ['^src/main\\.ts$', '^scripts/[^/]+/main\\.ts$']

const FIXTURE_ROOT = /^eslint-local-rules\/fixtures\/(?:valid|invalid)\//

// Repository-relative path; committed rule fixtures are checked as if rooted at the repository.
const scopedPath = (filename, cwd) =>
  path.relative(cwd, filename).split(path.sep).join('/').replace(FIXTURE_ROOT, '')

// Tests and test fakes drive Effects from Vitest and fake Promise ports, so they stay out.
const isTestFile = file => /\.test\.tsx?$/.test(file) || file.split('/').includes('testing')

// A process entry (`main.ts`) runs the program once, at the outermost boundary.
const isCheckedFile = (file, scopes, entries) =>
  scopes.some(scope => file.startsWith(scope)) &&
  !isTestFile(file) &&
  !entries.some(entry => entry.test(file)) &&
  !ALLOWED_FILES.has(file)

export const effectNativeControlFlow = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow try/catch, async functions, await and new Promise in Effect-native modules',
      category: 'Best Practices',
      recommended: true
    },
    messages: {
      try: [
        '`try` in an Effect-native module. Use Effect.try or Effect.tryPromise with a tagged',
        'error, or Effect.acquireRelease or Effect.ensuring for cleanup. See',
        'patterns/LINTING_AND_FORMATTING.md'
      ].join(' '),
      async: [
        'An `async` function in an Effect-native module. Return an Effect (Effect.gen,',
        'Effect.tryPromise with a tagged error); a Promise port returns Effect.runPromise(...) at',
        'its boundary. See patterns/LINTING_AND_FORMATTING.md'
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
    },
    schema: [
      {
        type: 'object',
        properties: {
          scopes: { type: 'array', items: { type: 'string' } },
          entries: { type: 'array', items: { type: 'string' } }
        },
        additionalProperties: false
      }
    ]
  },
  create(context) {
    const filename = context.filename ?? context.getFilename()
    const cwd = context.cwd ?? process.cwd()
    const options = context.options[0] ?? {}
    const scopes = options.scopes ?? DEFAULT_SCOPES
    const entries = (options.entries ?? DEFAULT_ENTRIES).map(entry => new RegExp(entry))

    if (!isCheckedFile(scopedPath(filename, cwd), scopes, entries)) {
      return {}
    }

    const reportAsync = node => {
      if (node.async === true) context.report({ node, messageId: 'async' })
    }

    return {
      TryStatement(node) {
        context.report({ node, messageId: 'try' })
      },
      FunctionDeclaration: reportAsync,
      FunctionExpression: reportAsync,
      ArrowFunctionExpression: reportAsync,
      AwaitExpression(node) {
        context.report({ node, messageId: 'await' })
      },
      ForOfStatement(node) {
        if (node.await === true) context.report({ node, messageId: 'await' })
      },
      NewExpression(node) {
        if (node.callee.type === 'Identifier' && node.callee.name === 'Promise') {
          context.report({ node, messageId: 'promiseConstructor' })
        }
      }
    }
  }
}
