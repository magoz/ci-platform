declare const it: (title: string, body: () => void) => void
declare const sql: (strings: TemplateStringsArray, ...values: ReadonlyArray<unknown>) => string
declare const id: string
declare const total: number

it('reports a test title that runs past the width, which a reviewer would otherwise spot by eye', () => {})

export const tool = {
  description:
    'A tool description that runs past the width, which its siblings split into joined sentences, as told.'
}

export const toolDescription = [
  'A part of a description array that alone runs past the width, so it is split into two sentences.',
  'Short.'
].join(' ')

export const failure = new Error(
  'A message that runs past the width; a message is split at a sentence boundary into parts instead.'
)

export const retryHint = `Retry ${total} times at most, and read the record in Fortnox before retrying the change.`

export const query = sql`select * from record where id = ${id} and total > ${total} and the clause runs on and on`

export const systemPrompt = `You are an agent.
This line of the prompt runs past the width, so it is wrapped inside the prompt where a newline is safe.
`

export const page = `<p>
A template over several lines whose line runs past the width is wrapped inside it, or split into parts.
</p>`

export const copy =
  'A plain string with no name to say what it is runs past the width, and is split at a sentence instead.'

declare const Schema: { Literal: (...literals: ReadonlyArray<string>) => unknown }
declare const reason: string

export const Reason = Schema.Literal(
  'a literal kept as its own type by Schema.Literal, which a split into joined parts would widen to string'
)

export const describeReason = () => {
  switch (reason) {
    case 'a case label that runs past the width of the line, which a split would widen to a string type':
      return 1
    default:
      return 0
  }
}

export const reasons = {
  long: 'a value kept as its literal type by as const, which a split into joined parts would widen too'
} as const

export const pattern = String.raw`a tagged template that is not sql, which its tag reads as written, so it is`

// Whitespace in both a template's text and its interpolation: the text can split, so it is read.
export const both = `Retry ${total > 1 ? 'every call' : 'the call'}, then read the record again before the change.`

export const reviewPrompt =
  'You are reviewing one change at a time; read the whole diff before you answer the owner of it, as asked.'

// A conditional and a nullish fallback bound to a `const` infer literal types too.
export const chosen =
  total > 1
    ? 'A plain string a conditional picks for a const, whose type stays the literal the string spells.'
    : ''
export const fallback =
  reason ??
  'A plain string behind a nullish fallback for a const, whose type stays the literal the string spells.'
export const satisfied =
  'A plain string checked by satisfies for a const, whose type stays the literal that it spells.' satisfies string
