/**
 * @fileoverview Disallow Effect combinators that recover from defects
 *
 * Effect.catchCause (and its If/Filter variants) catches both expected errors AND defects (bugs);
 * Effect.catchDefect catches defects only. Use Effect.catch or Effect.mapError instead to only
 * catch expected errors. A deliberate exception needs an oxlint-disable comment with its reason.
 *
 * The other Effect combinators that can recover from a defect are banned too: ignoreCause
 * (swallows it), sandbox (turns it into a catchable error) and the matchCause family (handles the
 * full cause). Use Effect.ignore or Effect.match, which see expected errors only. Observing
 * combinators (tapCause, tapDefect) re-raise and stay allowed. Not covered: Effect.exit (turns a
 * defect into a value, used to inspect outcomes) and the Stream, Channel, Layer and Sink
 * equivalents; see eslint-local-rules/AGENTS.md.
 *
 * Also detects the v3 names (catchAllCause, catchSomeCause, catchAllDefect, catchSomeDefect) for
 * safety.
 */

const BANNED_METHODS = [
  'catchCause',
  'catchCauseIf',
  'catchCauseFilter',
  'catchDefect',
  'catchAllCause',
  'catchSomeCause',
  'catchAllDefect',
  'catchSomeDefect',
  'ignoreCause',
  'sandbox',
  'matchCause',
  'matchCauseEager',
  'matchCauseEffect',
  'matchCauseEffectEager'
]

const REPLACEMENTS = {
  ignoreCause: 'Effect.ignore',
  sandbox: 'Effect.catch or Effect.mapError',
  matchCause: 'Effect.match',
  matchCauseEager: 'Effect.matchEager',
  matchCauseEffect: 'Effect.matchEffect',
  matchCauseEffectEager: 'Effect.matchEffect'
}

const reportData = name => ({
  name,
  replacement: REPLACEMENTS[name] ?? 'Effect.catch or Effect.mapError'
})

export const noCatchCause = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow Effect combinators that recover from defects - use Effect.catch or mapError',
      category: 'Best Practices',
      recommended: true
    },
    messages: {
      noCatchCause: [
        'Avoid Effect.{{name}} - it can recover from defects (bugs) that should crash.',
        'Use {{replacement}} to only catch expected errors. See patterns/EFFECT_BEST_PRACTICES.md'
      ].join(' ')
    },
    schema: []
  },
  create(context) {
    return {
      // Match Effect.<banned>(...)
      CallExpression(node) {
        if (
          node.callee.type === 'MemberExpression' &&
          node.callee.object.type === 'Identifier' &&
          node.callee.object.name === 'Effect' &&
          node.callee.property.type === 'Identifier' &&
          BANNED_METHODS.includes(node.callee.property.name)
        ) {
          context.report({
            node,
            messageId: 'noCatchCause',
            data: reportData(node.callee.property.name)
          })
        }
      },
      // Match a banned combinator passed by reference: .pipe(Effect.<banned>, ...)
      MemberExpression(node) {
        if (
          node.object.type === 'Identifier' &&
          node.object.name === 'Effect' &&
          node.property.type === 'Identifier' &&
          BANNED_METHODS.includes(node.property.name)
        ) {
          if (node.parent.type === 'CallExpression' && node.parent.callee === node) return

          context.report({
            node,
            messageId: 'noCatchCause',
            data: reportData(node.property.name)
          })
        }
      }
    }
  }
}
