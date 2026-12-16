// Long strings the fix leaves as they are: each is still reported.
const before = total
'A string statement that runs past the width of the line, so a split would join it to the line above.'.trim()

const bound =
  'A plain string bound alone to a const, which the fix leaves, as its literal type may be read elsewhere.'

const Kinds = Schema.Literals([
  'a literal in a Literals array keeps its own literal type there, which joined parts would widen to string'
])

show(
  `${total > 1 ? 'an inner string in an interpolation, which a split would not move off this line' : ''}`
)

show(
  'a xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx'
)

show(
  prefix +
    ' and a long string concatenated with a plus, which the fix leaves alone rather than mixing in a join there'
)

show(bound, Kinds)

const picked =
  total > 1
    ? 'A plain string chosen by a conditional bound alone to a const, which keeps its literal type as it is.'
    : ''
const fallback =
  prefix ??
  'A plain string behind a nullish fallback bound to a const, which keeps its literal type too, as it is.'

show(picked, fallback)

// Split, the first element would leave a short part its line could still take the next word on.
show(
  [
    `A template element ${total} that runs a little past the width of its line, by a word or two, ok`,
    `${total} and then a second template element that is long enough to fill its own line almost.`
  ].join(' ')
)
