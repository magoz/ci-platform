/**
 * @fileoverview A doc comment sits directly on the code it documents.
 *
 * Editors and readers attach a `/** … *\/` block to the declaration right after it. Code added
 * between the two (a helper put above "the next export") takes the comment over, and the
 * declaration it was written for loses it: #520 did this three times in one PR. Oxlint ships no
 * rule for it (its `jsdoc/*` rules check tags and params), so this one reports the cheap sound
 * case: a doc comment that a blank line, a plain comment or the end of its block separates from the
 * next code. Only whitespace and directive comments (`eslint-`, `oxlint-`, `@ts-`, `prettier-`,
 * `@vitest-environment`) may stand between. A file's header is exempt, any doc comment before its
 * first code, and so is the module's note, the first doc comment right after the imports when code
 * or a doc comment follows it (a plain comment there opens code slipped in). Not seen: a doc
 * comment on the wrong declaration with nothing between (that needs reading what it says), and code
 * put between the file's first declaration and its doc where that doc opens the file or follows the
 * imports, which reads as the header.
 */

// A comment that tells a tool something and documents nothing itself.
const directive = /^\s*(?:eslint-|oxlint-|@ts-|prettier-|@vitest-environment)/

/**
 * What follows `from` in `text`: the next comment or code, past whitespace, and whether a blank
 * line came first.
 */
const nextAfter = (text, from) => {
  let index = from
  let newlines = 0

  while (index < text.length && /\s/.test(text[index])) {
    if (text[index] === '\n') newlines += 1

    index += 1
  }

  return { index, blank: newlines > 1 }
}

export const docCommentAttached = {
  meta: {
    type: 'layout',
    docs: {
      description: 'A doc comment sits directly on the code it documents',
      category: 'Stylistic Issues',
      recommended: true
    },
    messages: {
      detached: [
        'This doc comment is not attached to the code it documents: a blank line, a plain comment',
        'or the end of its block separates them. Put new code above the doc comment or after the',
        'declaration it documents, never between (docs/review-findings.md doc-placement)'
      ].join(' ')
    },
    schema: []
  },
  create(context) {
    const sourceCode = context.sourceCode
    const text = sourceCode.text

    return {
      Program(program) {
        const comments = sourceCode.getAllComments()
        const firstCode = program.body[0]?.range[0] ?? text.length

        // The module's note may follow its imports: before the first statement that is not one.
        const firstNonImport =
          program.body.find(statement => statement.type !== 'ImportDeclaration')?.range[0] ??
          text.length

        for (const comment of comments) {
          if (comment.type !== 'Block' || !comment.value.startsWith('*')) continue

          // The file's header, before any code.
          if (comment.range[1] <= firstCode) continue

          // The module's note, right after its imports, documents the file (the first such one), as
          // long as code or a doc comment follows it: a plain comment there opens code slipped in.
          const afterImports = firstCode < comment.range[0] && comment.range[1] <= firstNonImport
          const { index: nextIndex } = nextAfter(text, comment.range[1])

          const opensPlainComment = comments.some(
            other =>
              other.range[0] === nextIndex &&
              !(other.type === 'Block' && other.value.startsWith('*')) &&
              !directive.test(other.value)
          )

          if (
            afterImports &&
            !opensPlainComment &&
            !comments.some(
              other =>
                other !== comment &&
                other.type === 'Block' &&
                other.value.startsWith('*') &&
                other.range[0] > firstCode &&
                other.range[1] <= comment.range[0]
            )
          ) {
            continue
          }

          let { index, blank } = nextAfter(text, comment.range[1])

          // Directive comments may stand between; anything else is reported where it starts.
          let separated = blank

          while (!separated && text.startsWith('/', index) && /[/*]/.test(text[index + 1] ?? '')) {
            const next = comments.find(other => other.range[0] === index)

            if (next === undefined || !directive.test(next.value)) {
              separated = true

              break
            }

            ;({ index, blank } = nextAfter(text, next.range[1]))
            separated = blank
          }

          // Nothing to document: the end of the file or of the block the comment is in.
          if (!separated && (index >= text.length || /[)\]}]/.test(text[index]))) separated = true

          if (separated) context.report({ loc: comment.loc, messageId: 'detached' })
        }
      }
    }
  }
}
