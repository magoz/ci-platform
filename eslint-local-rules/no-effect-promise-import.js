/**
 * @fileoverview Disallow a dynamic `import()` inside `Effect.promise`.
 *
 * `Effect.promise` treats a rejection as a defect. A dynamic import rejects when its chunk fails to
 * load or its module throws on evaluation (and the reject is cached for the isolate or page), so
 * the failure reaches no typed handler: in #456 a Command's `match` never answered and a card
 * stayed "Restoring…"; in #470 the native runtime's lazy provider-SDK import would have died on the
 * first turn that selected the provider. The review-findings `defect-feedback` decision promotes it
 * to this rule: the import goes through `Effect.tryPromise` mapped to the feature's own error.
 *
 * No shipped check covers it: the `@effect/tsgo` presets read Effect calls but have no rule on what
 * an `Effect.promise` callback returns, Oxlint's built-in and type-aware rules and the vendored
 * anti-slop rules (`tools/oxlint/anti-slop/`) name neither. So this syntax-only local rule, per
 * `eslint-local-rules/AGENTS.md`.
 *
 * Flags, outside `*.test.ts`/`*.test.tsx` files and `testing/` directories (a rejected import
 * there fails the test, as it should), a call to `Effect.promise` (dotted or a computed string
 * key, on the bare name `Effect`) whose arguments contain an `ImportExpression` anywhere: returned
 * directly, chained (`import(…).then(…)`), gathered (`Promise.all([import(…), …])`) or in a block
 * body, unless an inner `Effect.tryPromise` holds it (that call answers the reject). Syntax-only:
 * it matches the name, not its binding, so an aliased `Effect`, a loader passed in
 * (`Effect.promise(load)`), and an import built in another function bypass it.
 */

import path from 'node:path'

const FIXTURE_ROOT = /^eslint-local-rules\/fixtures\/(?:valid|invalid)\//

// Repository-relative path; committed rule fixtures are checked as if rooted at the repository.
const scopedPath = (filename, cwd) =>
  path.relative(cwd, filename).split(path.sep).join('/').replace(FIXTURE_ROOT, '')

// A test, or test support in a `testing/` directory: a rejected import there fails the test.
const isTestFile = file => /\.test\.tsx?$/.test(file) || file.split('/').includes('testing')

const propertyName = member => {
  if (!member.computed)
    return member.property.type === 'Identifier' ? member.property.name : undefined

  return member.property.type === 'Literal' ? String(member.property.value) : undefined
}

// `Effect.<method>(...)` (dotted or a computed string key) on the bare name `Effect`.
const isEffectCall = (call, method) => {
  const callee = call.callee

  return (
    callee.type === 'MemberExpression' &&
    callee.object.type === 'Identifier' &&
    callee.object.name === 'Effect' &&
    propertyName(callee) === method
  )
}

// The `Effect.promise(...)` call whose arguments hold `node`, if any: its nearest such ancestor.
// An inner `Effect.tryPromise(...)` answers the import's reject itself, so the walk stops there.
const enclosingEffectPromise = node => {
  for (
    let child = node;
    child.parent !== undefined && child.parent !== null;
    child = child.parent
  ) {
    const parent = child.parent

    if (parent.type === 'CallExpression' && parent.arguments.includes(child)) {
      if (isEffectCall(parent, 'tryPromise')) return undefined

      if (isEffectCall(parent, 'promise')) return parent
    }
  }

  return undefined
}

export const noEffectPromiseImport = {
  meta: {
    type: 'problem',
    docs: {
      description: 'Disallow a dynamic import() inside Effect.promise',
      category: 'Best Practices',
      recommended: true
    },
    messages: {
      noEffectPromiseImport: [
        '`Effect.promise` around a dynamic `import()` turns a rejected import (a chunk that fails',
        'to load, a module that throws on evaluation) into a defect no typed handler answers.',
        "Use `Effect.tryPromise({ try: () => import(...), catch })` mapped to the feature's own",
        'error, with a test whose loader rejects. See patterns/LINTING_AND_FORMATTING.md'
      ].join(' ')
    },
    schema: []
  },
  create(context) {
    const filename = context.filename ?? context.getFilename()

    if (isTestFile(scopedPath(filename, context.cwd ?? process.cwd()))) return {}

    // One report per call, however many imports it holds.
    const reported = new Set()

    return {
      ImportExpression(node) {
        const call = enclosingEffectPromise(node)

        if (call === undefined || reported.has(call)) return

        reported.add(call)
        context.report({ node: call, messageId: 'noEffectPromiseImport' })
      }
    }
  }
}
