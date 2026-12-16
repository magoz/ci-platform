// Each long string the fix splits: the test runs this file before and after the fix (twice), and
// `show` must receive the same values.
show(
  'First sentence of a message that runs on. Second sentence that pushes it past the width of the line here.'
)
show(
  `Café crème, résumé, naïve déjà vu ${total}: a template with non-ASCII text before its interpolation and past it.`
)
show(
  ` A template with a leading space ${total}, whose quasi starts at that space, and which runs past the width of it.`
)
show(
  'Runs  of   spaces,\ttabs and \\n escapes sit next to a split\u0020here, with 𝒜 astral 😀 characters, and more.'
)
show(
  `A template part with an escaped \` backtick and an escaped \${brace}, then ${total} and more text past the width.`
)
show(
  'aaa bbb ccc ddd eee fff ggg hhh iii jjj kkk lll mmm nnn ooo ppp qqq rrr sss ttt uuu vvv www endword12'
)

// A template with an interpolation is a string already, so binding it to a const changes nothing.
const bound = `A template bound alone to a const ${total}, which the fix splits, as it was a string already, and on.`

show(bound)

// A hand-wrapped list with one element a little past the width: the whole list is refilled.
show(
  [
    'A first element of a wrapped description that fits its line, as a hand-wrapped list has it,',
    'and a second element that runs a little past the width of its line, by a word or two, right here,',
    'then a third element that is short.'
  ].join(' ')
)

// A comment inside a list stays: only the run of strings after it is refilled.
show(
  [
    'A first element of a commented list that fits its line, as a hand-wrapped list has it, too,',
    // why: the second element runs long on purpose, and this note must survive the fix.
    'and a second element that runs a little past the width of its line, by a word or two, right here,',
    'then a third element, long enough that no end of the second fits before it on its line.'
  ].join(' ')
)

// A part is not judged against an element past a comment: the long element is split in place.
show(
  [
    'A long element that runs past the width of its line by a few more words, which the fix splits now,',
    // why: the next element is a sentence of its own.
    'Then a second element, long enough that the tail of the first element could not join its line.'
  ].join(' ')
)

// A string on its own line after its key: Oxfmt puts the list's `[` on the key's line, so the
// parts sit at the string's indent, and each is filled to that width.
show({
  entry: {
    teaches:
      'Reading every value from data: filtering on a must-have before choosing the cheapest, a decision sentence built from computed differences, then a Grid of 3 option Cards with the same 4 KeyValue rows (the must-have among them, so the option that lacks it shows why), the pick marked and the assumptions as KeyValue rows.'
  }
})
