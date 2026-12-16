/**
 * @fileoverview Comment lines fit the 100-character line width.
 *
 * Oxfmt wraps code but never comments, so a comment line past the width stays there until a
 * reviewer spots it. A line is reported only when its comment is the overflow and can be fixed:
 * whitespace inside the comment falls within the width, or a trailing comment can move above code
 * that fits. A lone long token (a URL, a path) and code after the comment closes are left alone.
 */

const maxWidth = 100

// A comment's own markers: `//`, `/*`, and the `*` that opens a JSDoc continuation line.
const markerLength = text => /^(?:\/\/|\/\*+|\s*\*(?!\/))?\s*/.exec(text)[0].length

/** Whether the comment spanning `start`–`end` of `text` is the overflow and can be fixed. */
const canFix = (text, start, end) => {
  if (end <= maxWidth) return false

  const before = text.slice(0, start)

  // A trailing comment moves above code that fits; a JSX comment's `{` is not code.
  const code = before.trim()

  if (code !== '' && code !== '{' && before.trimEnd().length <= maxWidth) return true

  const contentStart = start + markerLength(text.slice(start, end))

  for (let index = contentStart + 1; index <= maxWidth; index += 1) {
    if (/\s/.test(text[index])) return true
  }

  return false
}

export const maxCommentWidth = {
  meta: {
    type: 'layout',
    docs: {
      description: 'Comment lines fit the 100-character line width',
      category: 'Stylistic Issues',
      recommended: true
    },
    messages: {
      tooWide: [
        'Comment line is {{width}} characters, over the 100-character width.',
        'Oxfmt does not wrap comments: wrap it, move a trailing comment above its line, or shorten',
        "a directive's reason. See AGENTS.md CODE STYLE"
      ].join(' ')
    },
    schema: []
  },
  create(context) {
    const sourceCode = context.sourceCode

    return {
      Program() {
        const lines = sourceCode.lines

        for (const comment of sourceCode.getAllComments()) {
          for (let line = comment.loc.start.line; line <= comment.loc.end.line; line += 1) {
            const text = lines[line - 1] ?? ''

            if (text.length <= maxWidth) continue

            const start = line === comment.loc.start.line ? comment.loc.start.column : 0
            const end = line === comment.loc.end.line ? comment.loc.end.column : text.length

            if (!canFix(text, start, end)) continue

            context.report({
              loc: {
                start: { line, column: maxWidth },
                end: { line, column: text.length }
              },
              messageId: 'tooWide',
              data: { width: String(text.length) }
            })
          }
        }
      }
    }
  }
}
