/**
 * @fileoverview String and template literals do not push their line past the 100-character width.
 *
 * Oxfmt wraps code but keeps a string literal whole, so a long test title, tool description,
 * message, prompt template or `sql` template stays past the width until a reviewer spots it (the
 * `format` category of docs/review-findings.md). A line past the width is reported once, when a
 * string or template literal on it pushes it there (without the literal the line fits) and can be
 * split: its text has whitespace within the width. A whitespace-free token (a URL, a path, base64)
 * is left alone, and so is a class string, read by context: an argument of `.class(…)`, `cn(…)`
 * and the like, a `class` or `className` attribute or property, or a binding named like
 * `badgeClass` or `variants`, and any array, conditional, object or function result inside them.
 * Each kind is told how its siblings are split; a string that keeps a literal type
 * (`Schema.Literal`, a `case` label, `as const`) and a tagged template other than `sql` are told
 * apart, as joined parts would change them. A line long only for its trailing comment is
 * `max-comment-width`'s. A string bound alone to a `const` is told to be split by hand, once
 * nothing reads its literal type. A literal type, a property or type member key, an enum member's
 * or declared module's name, a module source and a string import or export name are never read: no
 * split can reach them.
 *
 * Data that only looks like prose (SVG paths, gallery code, email markup, a format fixture) is held
 * in `ALLOWED`, an annotated list that pins each file's count per property; generated files
 * (`GENERATED`) are not read at all. Every other file holds no long string, and every list joined
 * with ' ' is held to `raggedParts` and `bareParts`. Known bypasses, which reviewers read for:
 * folders the lint ignores (the vendored `src/vendor/browse/` and `tools/oxlint/anti-slop/`), files
 * it does not read (YAML, TLA+, CSS, Markdown), JSX text, a regular expression literal, a disable
 * directive, and raggedness inside a template literal or a comment, which no rule reads.
 *
 * Searched before writing it: Oxlint 1.94 ships no line-length rule (`oxlint --rules`), and
 * neither do the `@effect/tsgo` presets nor the vendored anti-slop rules. A sibling of
 * `max-comment-width`, not an option on it: a string's fix depends on its kind.
 */

import path from 'node:path'
import { bareParts, raggedParts, splitStringSource } from './string-split.js'

const maxWidth = 100

// Data that only looks like prose: per file, the property holding it (or `kind:<kind>`, or `*`),
// with its reason and how many reported lines it holds. A count that changes, up or down, fails at
// the end of the file (`checker-scope`: an allow-list pins each entry's count). Never add one to
// keep a long message, title or description; split it instead. Option `allowed` replaces it (the
// rule's corpus passes web's list, where the rule came from).
const ALLOWED = {
  // `wrapping.tsx`'s source, which Oxfmt formats: its config line is long so that Oxfmt wraps it.
  'tools/oxlint/anti-slop.test.js': { 'wrapping.tsx': 1 }
}

// Generated files, not read at all: a tool writes them, so no hand splits a line, and a count
// pinned on them would fail the lane that regenerates one. None in `merge-queue`; option
// `generated` (file to the tool that writes it) replaces it.
const GENERATED = {}

const FIXTURE_ROOT = /^eslint-local-rules\/fixtures\/(?:valid|invalid)\//

// Repository-relative path; committed rule fixtures are checked as if rooted at the repository.
const scopedPath = (filename, cwd) =>
  path.relative(cwd, filename).split(path.sep).join('/').replace(FIXTURE_ROOT, '')

// Calls whose string arguments are class lists.
// `Icon(h, name, classes)` takes its classes after the icon's name, a whitespace-free token.
const classCallees = new Set([
  'class',
  'cn',
  'cx',
  'clsx',
  'twMerge',
  'tv',
  'cva',
  'classes',
  'Icon'
])

// A property, attribute or binding that holds a class list.
const classNamed = name =>
  name !== undefined &&
  /^(?:class|className|classes|variants)$|(?:Class|ClassName|Classes|Variants)$/.test(name)

const calleeName = callee => {
  if (callee.type === 'Identifier') return callee.name

  if (callee.type === 'MemberExpression' && !callee.computed) return callee.property.name

  return undefined
}

const keyName = key => {
  if (key.type === 'Identifier') return key.name

  if (key.type === 'Literal') return String(key.value)

  return undefined
}

/** The key of the property a string is the value of, directly or as a part, or undefined. */
const holderKey = node => {
  let child = node
  let parent = node.parent

  while (parent !== undefined && parent !== null) {
    if (parent.type === 'Property' && parent.value === child) return keyName(parent.key)

    if (!partOf.has(parent.type)) return undefined

    child = parent
    parent = parent.parent
  }

  return undefined
}

// The name of the call a test title is the first argument of: `it`, `it.effect`, `describe.skip`.
const testCallee = callee => {
  let node = callee

  while (node.type === 'MemberExpression') node = node.object

  return node.type === 'Identifier' && /^(?:it|test|describe|bench|suite)$/.test(node.name)
}

// Nodes a class list passes through on its way to its context.
const passThrough = new Set([
  'ArrayExpression',
  'ConditionalExpression',
  'LogicalExpression',
  'ObjectExpression',
  'TSAsExpression',
  'TSSatisfiesExpression',
  'ParenthesizedExpression',
  // A function that returns a class list: `const tabClass = (active: boolean) => [...]`.
  'ArrowFunctionExpression',
  'ReturnStatement',
  'BlockStatement'
])

/** Whether the literal is a class list, by where it sits. */
const isClassString = node => {
  let child = node
  let parent = node.parent

  while (parent !== undefined && parent !== null) {
    if (parent.type === 'Property' && parent.value === child) {
      if (classNamed(keyName(parent.key))) return true

      child = parent
      parent = parent.parent

      continue
    }

    if (parent.type === 'JSXAttribute') return classNamed(parent.name.name)

    if (parent.type === 'JSXExpressionContainer') {
      child = parent
      parent = parent.parent

      continue
    }

    if (parent.type === 'VariableDeclarator') {
      return parent.id.type === 'Identifier' && classNamed(parent.id.name)
    }

    // A method called on a class list, as `[...].join(' ')` is.
    if (
      (parent.type === 'MemberExpression' && parent.object === child) ||
      (parent.type === 'CallExpression' && parent.callee === child)
    ) {
      child = parent
      parent = parent.parent

      continue
    }

    if (parent.type === 'CallExpression' || parent.type === 'NewExpression') {
      return parent.arguments.includes(child) && classCallees.has(calleeName(parent.callee))
    }

    if (!passThrough.has(parent.type)) return false

    child = parent
    parent = parent.parent
  }

  return false
}

// A name that says what a string is: `toolDescription`, `systemPrompt`, `retryHint`.
const kindNamed = name => {
  if (name === undefined) return undefined

  if (/description$/i.test(name)) return 'description'

  if (/(?:prompt|instructions)$/i.test(name)) return 'prompt'

  if (/(?:message|hint|reason|error)$/i.test(name)) return 'message'

  return undefined
}

// Nodes a string passes through on its way to what names it: parts joined, concatenated or chosen.
const partOf = new Set([
  'ArrayExpression',
  'ConditionalExpression',
  'LogicalExpression',
  'BinaryExpression',
  'TemplateLiteral',
  'TSAsExpression',
  'TSSatisfiesExpression',
  'ParenthesizedExpression'
])

// Where a string is a name or a type, not a value, so nothing can split it: a literal type; a
// property, class field or type member key; an enum member's or a declared module's name; a
// module source; a string import or export name.
const keyParents = new Set(['Property', 'PropertyDefinition', 'TSPropertySignature'])

const sourceParents = new Set([
  'ImportDeclaration',
  'ExportNamedDeclaration',
  'ExportAllDeclaration',
  'ImportExpression'
])

const unsplittable = node => {
  const parent = node.parent

  return (
    parent.type === 'TSLiteralType' ||
    (keyParents.has(parent.type) && parent.key === node) ||
    ((parent.type === 'TSEnumMember' || parent.type === 'TSModuleDeclaration') &&
      parent.id === node) ||
    (sourceParents.has(parent.type) && parent.source === node) ||
    (parent.type === 'ExportSpecifier' && (parent.exported === node || parent.local === node)) ||
    (parent.type === 'ImportSpecifier' && parent.imported === node) ||
    (parent.type === 'ExportAllDeclaration' && parent.exported === node)
  )
}

/** A literal's text, as source offsets: between its quotes, or a template's quasis. */
const textRanges = node =>
  node.type === 'TemplateLiteral'
    ? node.quasis.map(quasi => ({ start: quasi.range[0], end: quasi.range[1] }))
    : [{ start: node.range[0] + 1, end: node.range[1] - 1 }]

const isConstAssertion = node =>
  node.type === 'TSAsExpression' &&
  node.typeAnnotation.type === 'TSTypeReference' &&
  node.typeAnnotation.typeName.type === 'Identifier' &&
  node.typeAnnotation.typeName.name === 'const'

/**
 * The expression whose value the string may be: walked up through parentheses, `satisfies`, a
 * conditional's branches and either side of `??`, `||` or `&&`, each of which keeps a branch's
 * literal type.
 */
const valueReaching = node => {
  let current = node

  while (
    current.parent?.type === 'ParenthesizedExpression' ||
    current.parent?.type === 'TSSatisfiesExpression' ||
    current.parent?.type === 'LogicalExpression' ||
    (current.parent?.type === 'ConditionalExpression' && current.parent.test !== current)
  ) {
    current = current.parent
  }

  return current
}

/**
 * Whether the string is a `const`'s initializer and has the type of its value: a one-line string,
 * or a template with no interpolation (one with `${}` is a `string` already), bound alone or as a
 * branch (`c ? '…' : '…'`, `y ?? '…'`), which infers its literal type too. Joined parts would widen
 * it, which only a person can tell is safe.
 */
const boundAlone = node => {
  const value = valueReaching(node)
  const parent = value.parent

  return (
    parent.type === 'VariableDeclarator' &&
    parent.init === value &&
    parent.parent?.kind === 'const' &&
    node.loc.start.line === node.loc.end.line &&
    (node.type === 'Literal' || node.expressions.length === 0)
  )
}

/**
 * Whether the string keeps a literal type where it sits: `'asConst'` for a value under `as const`
 * (read through `typeof` its object), true for an argument of `Schema.Literal` (or `Literals`) or a
 * `case` label, else false. Joined parts would widen it to string.
 */
const keepsLiteralType = node => {
  const parent = node.parent

  if (parent.type === 'SwitchCase' && parent.test === node) return true

  // An element of `Schema.Literals([...])`.
  if (
    parent.type === 'ArrayExpression' &&
    parent.parent?.type === 'CallExpression' &&
    parent.parent.arguments.includes(parent) &&
    /^Literals$/.test(calleeName(parent.parent.callee) ?? '')
  ) {
    return true
  }

  if (
    parent.type === 'CallExpression' &&
    parent.arguments.includes(node) &&
    /^Literals?$/.test(calleeName(parent.callee) ?? '')
  ) {
    return true
  }

  let ancestor = parent

  while (
    ancestor !== undefined &&
    ancestor !== null &&
    (partOf.has(ancestor.type) ||
      ancestor.type === 'Property' ||
      ancestor.type === 'ObjectExpression')
  ) {
    if (isConstAssertion(ancestor)) return 'asConst'

    ancestor = ancestor.parent
  }

  return false
}

/** The kind of a reported literal, by what it is part of, which decides how it is split. */
const kindOf = node => {
  const literal = keepsLiteralType(node)

  if (literal === 'asConst') return 'asConstMember'

  if (literal) return 'literalType'

  let child = node
  let parent = node.parent

  while (parent !== undefined && parent !== null) {
    if (parent.type === 'TaggedTemplateExpression') {
      return /^sql$/.test(calleeName(parent.tag) ?? '') ? 'sql' : 'tagged'
    }

    if (parent.type === 'Property' && parent.value === child) {
      return kindNamed(keyName(parent.key)) ?? 'other'
    }

    // A name that says what the string is comes first (`systemPrompt`), then a string bound alone.
    if (parent.type === 'VariableDeclarator') {
      return (
        (parent.id.type === 'Identifier' && kindNamed(parent.id.name)) ||
        (boundAlone(node) ? 'constBinding' : fallback(node))
      )
    }

    if (
      (parent.type === 'MemberExpression' && parent.object === child) ||
      (parent.type === 'CallExpression' && parent.callee === child)
    ) {
      child = parent
      parent = parent.parent

      continue
    }

    if (parent.type === 'CallExpression' && parent.arguments[0] === child) {
      if (child === node && testCallee(parent.callee)) return 'testTitle'
    }

    if (parent.type === 'NewExpression' && /Error$/.test(calleeName(parent.callee) ?? '')) {
      return 'message'
    }

    if (!partOf.has(parent.type)) return fallback(node)

    child = parent
    parent = parent.parent
  }

  return fallback(node)
}

// A template literal over several lines is a prompt or document template.
const fallback = node =>
  node.type === 'TemplateLiteral' && node.loc.start.line !== node.loc.end.line
    ? 'template'
    : 'other'

// Kinds a split into joined parts would change, or that a person words better: a test title, an
// `sql` template, a template over several lines, a literal-typed string, a string bound alone to a
// `const` and a tagged template.
const unfixed = new Set([
  'testTitle',
  'sql',
  'template',
  'literalType',
  'asConstMember',
  'constBinding',
  'tagged'
])

/**
 * Whether the literal starts an expression statement (or a directive): `[...]` there would join
 * the line above as a computed member, as semicolon-free code reads it.
 */
const startsStatement = node => {
  let ancestor = node.parent

  while (ancestor !== undefined && ancestor !== null && ancestor.range[0] === node.range[0]) {
    if (ancestor.type === 'ExpressionStatement') return true

    ancestor = ancestor.parent
  }

  return false
}

/** Whether the literal sits inside a template's interpolation, where a split moves no line. */
const insideInterpolation = node => {
  for (
    let ancestor = node.parent;
    ancestor !== undefined && ancestor !== null;
    ancestor = ancestor.parent
  ) {
    if (ancestor.type === 'TemplateLiteral') return true
  }

  return false
}

/** Whether the literal is a part of an array joined with one space: its parts join in place. */
const joinedPart = node => {
  const array = node.parent
  const member = array.parent
  const call = member?.parent

  return (
    array.type === 'ArrayExpression' &&
    member?.type === 'MemberExpression' &&
    member.object === array &&
    !member.computed &&
    member.property.name === 'join' &&
    call?.type === 'CallExpression' &&
    call.callee === member &&
    call.arguments.length === 1 &&
    call.arguments[0].type === 'Literal' &&
    call.arguments[0].value === ' '
  )
}

/**
 * The source that replaces a long literal (`lineText` its line) with parts joined by one space,
 * or undefined where a split would change it or cannot fit: `[...].join(' ')`, or the parts
 * spliced into the array it is already joined from. Oxfmt lays the parts out afterwards.
 */
const splitFix = (node, kind, lineText, sourceCode) => {
  const literal = sourceCode.getText(node)
  const parent = node.parent

  if (
    unfixed.has(kind) ||
    node.loc.start.line !== node.loc.end.line ||
    parent.type === 'JSXAttribute' ||
    // A `const`'s whole initializer: its literal type may reach code `tsc` would not flag.
    (parent.type === 'VariableDeclarator' && parent.id.typeAnnotation != null) ||
    boundAlone(node) ||
    // An operand of `+`: a join beside a concatenation reads as two styles at once.
    (parent.type === 'BinaryExpression' && parent.operator === '+') ||
    startsStatement(node) ||
    insideInterpolation(node)
  ) {
    return undefined
  }

  const indent = /^\s*/.exec(lineText)[0].length
  const spliced = joinedPart(node)

  // A literal alone on its line after `key:`, `=` or `const x =`: Oxfmt puts a new list's `[` on
  // that line, so its parts sit at the literal's indent, not one step in.
  const hugged =
    lineText.slice(0, node.loc.start.column).trim() === '' &&
    ((parent.type === 'Property' && parent.value === node) ||
      (parent.type === 'VariableDeclarator' && parent.init === node) ||
      (parent.type === 'AssignmentExpression' && parent.right === node))

  // A part sits on its own line, a comma after it: at the literal's indent in its array or a
  // hugged new one, or one step in from it in another new one.
  const partWidth = maxWidth - (spliced || hugged ? indent : indent + 2) - 1
  const [offset] = node.range

  const ranges = textRanges(node).map(({ start, end }) => ({
    start: start - offset,
    end: end - offset
  }))

  // A literal that fits a part, on a line its key or indent pushes long, is not split: its halves
  // would fit on one line together. A person shortens it or names part of it.
  if (literal.length <= partWidth) return undefined

  const parts = splitStringSource(literal, ranges, partWidth)

  if (parts === undefined) return undefined

  if (!spliced) return { range: node.range, text: `[${parts.join(', ')}].join(' ')` }

  return listFix(node, parts, partWidth, sourceCode)
}

/** A list element's text between its quotes, when it is a one-line plain string literal. */
const plainBody = element =>
  element?.type === 'Literal' && /^['"]/.test(element.raw ?? '') && !element.raw.includes('\n')
    ? element.raw.slice(1, -1)
    : undefined

/** Whether a comment sits between two list elements, where only a comma and whitespace sit else. */
const commentBetween = (sourceCode, left, right) =>
  /\/[/*]/.test(sourceCode.text.slice(left.range[1], right.range[0]))

/**
 * The run of plain strings around a list element, refilled whole: the text of each element joined,
 * then split again to the width, so no part ends short of where the next one could start. The run
 * holds the element's neighbours with its quote and no comment between them (a refill replaces
 * everything from its first element to its last), so a comment bounds it.
 */
const refilledRun = (node, partWidth, sourceCode) => {
  const { elements } = node.parent
  const at = elements.indexOf(node)
  const quote = node.raw?.[0]

  const joins = (left, right) =>
    plainBody(left) !== undefined &&
    plainBody(right) !== undefined &&
    left.raw[0] === quote &&
    right.raw[0] === quote &&
    !commentBetween(sourceCode, left, right)

  let first = at
  let last = at

  while (first > 0 && joins(elements[first - 1], elements[first])) first -= 1

  while (last < elements.length - 1 && joins(elements[last], elements[last + 1])) last += 1

  if (first === last) return undefined

  const run = elements.slice(first, last + 1)
  const combined = `${quote}${run.map(plainBody).join(' ')}${quote}`
  const parts = splitStringSource(combined, [{ start: 1, end: combined.length - 1 }], partWidth)

  if (parts === undefined) return undefined

  return { first, last, parts }
}

/**
 * The fix for a list element: its run refilled, or else its parts spliced in its place. Refused
 * when the first part would fit whole after the element before it, or the last part's line could
 * still take the next element's first word (`raggedParts`): either would leave a short part.
 */
const listFix = (node, parts, partWidth, sourceCode) => {
  const { elements } = node.parent
  const at = elements.indexOf(node)
  const refilled = refilledRun(node, partWidth, sourceCode) ?? { first: at, last: at, parts }
  const line = text => `${' '.repeat(maxWidth - 1 - partWidth)}${text},`

  // A neighbour the parts are judged against: a one-line string or template with no comment
  // between, as a comment parts a list and another expression is no text to fill.
  const neighbour = (element, left, right) =>
    element !== undefined &&
    element !== null &&
    (element.type === 'TemplateLiteral' ||
      (element.type === 'Literal' && /^['"]/.test(element.raw ?? ''))) &&
    element.loc.start.line === element.loc.end.line &&
    !commentBetween(sourceCode, left, right)

  const first = elements[refilled.first]
  const last = elements[refilled.last]
  const before = elements[refilled.first - 1]
  const after = elements[refilled.last + 1]

  if (
    neighbour(before, before, first) &&
    `${sourceCode.getText(before)} ${refilled.parts[0]}`.length - 2 <= partWidth
  ) {
    return undefined
  }

  if (
    neighbour(after, last, after) &&
    raggedParts([line(refilled.parts.at(-1)), line(sourceCode.getText(after))], maxWidth).length > 0
  ) {
    return undefined
  }

  return {
    range: [elements[refilled.first].range[0], elements[refilled.last].range[1]],
    text: refilled.parts.join(', ')
  }
}

const labels = {
  testTitle: 'test title',
  description: 'description',
  message: 'message',
  prompt: 'prompt',
  sql: 'sql template',
  literalType: 'literal-typed string',
  constBinding: 'string bound alone to a const',
  asConstMember: 'value under as const',
  tagged: 'tagged template',
  template: 'template',
  other: 'string'
}

const fixes = {
  // Never "split it": joined parts would widen the type, so what cannot be shorter is data.
  literalType: "shorten it; if it can't be, it goes on the annotated data list",
  asConstMember: [
    "the value's literal type may be read through typeof: shorten it, or split it by hand once",
    'nothing reads it (no typeof, keyof typeof or indexed type over its object)'
  ].join(' '),
  constBinding: [
    "split it by hand into [...].join(' ') once nothing reads its literal type (no typeof,",
    'Literal, case or key); else shorten it'
  ].join(' '),
  tagged: 'shorten it, or break it where its tag reads a line break as the space it was',
  testTitle: 'shorten the title, or move part of it into a describe',
  // As `raggedParts` reads a list: a sentence may end a part only in its last 30%.
  description: [
    "split it into a [...].join(' '): fill each part; a sentence may end a part only near the",
    'width'
  ].join(' '),
  message:
    'split it into joined parts: fill each part; a sentence may end a part only near the width',
  prompt: 'wrap the line inside the prompt, or split it into joined parts',
  sql: 'put each interpolation on its own line',
  template: 'wrap the line inside the template where a newline is safe, or split it into parts',
  other: [
    'split it at word boundaries into joined parts: fill each part; a sentence may end a part only',
    'near the width'
  ].join(' ')
}

export const maxStringWidth = {
  meta: {
    type: 'layout',
    // Only under the `fix` option (`bun run string-width --fix`), never under `bun run lint:fix`.
    fixable: 'code',
    docs: {
      description:
        'String and template literals do not push their line past the 100-character width',
      category: 'Stylistic Issues',
      recommended: true
    },
    messages: {
      tooWide: [
        'Line is {{width}} characters, over the 100-character width, because of a {{label}} Oxfmt',
        'keeps whole: {{fix}}. See AGENTS.md CODE STYLE'
      ].join(' '),
      raggedPart: [
        "This part of a list joined with ' ' ends short: its line could still take the next part's",
        'first word. Rewrap the list whole, each part filled to the width, as `raggedParts` reads',
        'it (AGENTS.md STRING WIDTH)'
      ].join(' '),
      barePart: [
        "This part of a list joined with ' ' has no text of its own (only an interpolation or",
        'punctuation): join it to the part before it, or name what it adds (AGENTS.md STRING',
        'WIDTH)'
      ].join(' '),
      pinned: [
        'This file has {{seen}} long `{{key}}` data lines where its `ALLOWED` entry pins',
        '{{pinned}}. Split a new long string; change the pinned count, with its reason, only for',
        'data that looks like prose. See eslint-local-rules/AGENTS.md'
      ].join(' ')
    },
    schema: [
      {
        type: 'object',
        properties: {
          // Attach the split to each long string it can split (`bun run string-width --fix`).
          fix: { type: 'boolean' },
          allowed: {
            type: 'object',
            additionalProperties: { type: 'object', additionalProperties: { type: 'integer' } }
          },
          generated: { type: 'object', additionalProperties: { type: 'string' } }
        },
        additionalProperties: false
      }
    ]
  },
  create(context) {
    const sourceCode = context.sourceCode
    const lines = sourceCode.lines
    const file = scopedPath(context.filename, context.cwd)
    const options = context.options[0] ?? {}
    const allowedFiles = options.allowed ?? ALLOWED
    const allowedEntry = Object.hasOwn(allowedFiles, file) ? allowedFiles[file] : undefined
    const allowed = allowedEntry === undefined ? undefined : new Map(Object.entries(allowedEntry))

    // A list joined with ' ': each one-line string or template element
    // alone on its line is a part, and a part whose line could take the next part's first word is
    // reported. An element of another kind, or one sharing its line, parts the runs it bounds. A
    // class list is not read: its lines group classes by meaning, not fill a sentence.
    const checkList = call => {
      const { callee } = call
      const [separator] = call.arguments

      if (
        callee.type !== 'MemberExpression' ||
        callee.computed ||
        callee.property.name !== 'join' ||
        callee.object.type !== 'ArrayExpression' ||
        separator?.type !== 'Literal' ||
        separator.value !== ' '
      ) {
        return
      }

      const [first] = callee.object.elements

      if (first != null && isClassString(first)) return

      const runs = [[]]
      let previous

      for (const element of callee.object.elements) {
        // A comment parts the list: no part is judged against an element past it.
        if (previous != null && element !== null && commentBetween(sourceCode, previous, element)) {
          runs.push([])
        }

        previous = element

        const line = element === null ? '' : (lines[element.loc.start.line - 1] ?? '')
        const text = element === null ? '' : sourceCode.getText(element)

        const alone =
          (element?.type === 'Literal' || element?.type === 'TemplateLiteral') &&
          element.loc.start.line === element.loc.end.line &&
          (line.trim() === text || line.trim() === `${text},`)

        if (alone) runs.at(-1).push(element)
        else runs.push([])
      }

      for (const run of runs) {
        const runLines = run.map(element => lines[element.loc.start.line - 1] ?? '')

        for (const index of raggedParts(runLines, maxWidth)) {
          context.report({ node: run[index], messageId: 'raggedPart' })
        }

        for (const index of bareParts(runLines)) {
          context.report({ node: run[index], messageId: 'barePart' })
        }
      }
    }

    // Line → the first literal that pushes it past the width, and whether any of them can split.
    const candidates = new Map()
    // Line → where its first comment starts: a line long only for its trailing comment is
    // `max-comment-width`'s.
    const commentStarts = new Map()

    for (const comment of sourceCode.getAllComments()) {
      const { line, column } = comment.loc.start

      commentStarts.set(line, Math.min(commentStarts.get(line) ?? column, column))
    }

    const visit = node => {
      if (unsplittable(node)) return

      const { start, end } = node.loc

      for (let line = start.line; line <= end.line; line += 1) {
        const full = lines[line - 1] ?? ''
        const text = full.slice(0, commentStarts.get(line) ?? full.length).trimEnd()

        if (text.length <= maxWidth) continue

        const from = line === start.line ? start.column : 0
        const to = line === end.line ? end.column : text.length

        // The literal pushes the line past the width (without it the line fits), and splitting it
        // fixes the line: its text (not an interpolation) has whitespace within the width, as
        // `max-comment-width` asks.
        const pushes = text.length - (to - from) <= maxWidth
        const lineStart = sourceCode.getIndexFromLoc({ line, column: 0 })

        const breaks = textRanges(node).some(range => {
          const first = Math.max(range.start, lineStart + from + 1)
          const last = Math.min(range.end, lineStart + Math.min(to, maxWidth + 1))

          return first < last && /\s/.test(sourceCode.text.slice(first, last))
        })

        const splittable = pushes && breaks && !isClassString(node)
        const seen = candidates.get(line)

        if (seen === undefined || (!seen.splittable && splittable)) {
          candidates.set(line, { node, splittable, width: full.length })
        }
      }
    }

    if (Object.hasOwn(options.generated ?? GENERATED, file)) return {}

    return {
      Literal(node) {
        // A string literal, not a number, boolean, null or regular expression.
        if (/^['"]/.test(node.raw ?? '')) visit(node)
      },
      TemplateLiteral: visit,
      CallExpression(node) {
        checkList(node)
      },
      'Program:exit'(program) {
        const held = new Map()

        for (const [line, { node, splittable, width }] of candidates) {
          if (!splittable) continue

          // An entry holds every long string of the file (`*`), those of one kind (`kind:sql`), or
          // those under one property, in that order: a kind key takes a string before its
          // property's key, so a file keyed by kind never splits its count across the two.
          const key =
            allowed?.has('*') === true
              ? '*'
              : allowed?.has(`kind:${kindOf(node)}`) === true
                ? `kind:${kindOf(node)}`
                : holderKey(node)

          if (allowed !== undefined && key !== undefined && allowed.has(key)) {
            held.set(key, (held.get(key) ?? 0) + 1)

            continue
          }

          const kind = kindOf(node)

          const split =
            options.fix === true
              ? splitFix(node, kind, lines[line - 1] ?? '', sourceCode)
              : undefined

          const finding = {
            loc: { start: { line, column: maxWidth }, end: { line, column: width } },
            messageId: 'tooWide',
            data: { width: String(width), label: labels[kind], fix: fixes[kind] }
          }

          context.report(
            split === undefined
              ? finding
              : { ...finding, fix: fixer => fixer.replaceTextRange(split.range, split.text) }
          )
        }

        for (const [key, pinned] of allowed ?? []) {
          const seen = held.get(key) ?? 0

          if (seen === pinned) continue

          context.report({
            node: program,
            loc: { start: { line: 1, column: 0 }, end: { line: 1, column: 0 } },
            messageId: 'pinned',
            data: { key, seen: String(seen), pinned: String(pinned) }
          })
        }
      }
    }
  }
}
