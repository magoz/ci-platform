declare const view: { class: (...classes: ReadonlyArray<string | false>) => void }
declare const Icon: (h: unknown, name: string, classes: string) => void
declare const active: boolean

// Class strings, read by context.
export const badgeClass =
  'inline-flex shrink-0 items-center gap-1 rounded-full bg-muted px-1.5 py-0.5 text-[11px] leading-none font-medium'

export const tabClass = (current: boolean) =>
  [
    'flex min-w-0 flex-1 items-center gap-2 rounded-lg px-3 py-[7px] outline-none focus-visible:ring-2',
    current
      ? 'bg-sidebar-accent text-sidebar-accent-foreground font-medium hover:bg-sidebar-accent'
      : ''
  ].join(' ')

export const variants = {
  outline:
    'border-border bg-input/30 hover:bg-input/50 hover:text-foreground aria-expanded:bg-muted aria-expanded:text-foreground'
}

view.class(
  'flex min-w-0 flex-1 items-center gap-2 rounded-lg px-3 py-[7px] outline-none focus-visible:ring-2 pointer-coarse:min-h-11',
  active &&
    'mr-1.5 text-sidebar-foreground/65 opacity-0 group-hover/session:opacity-100 hover:text-sidebar-foreground'
)

Icon(
  view,
  'loader',
  'absolute -right-1 -bottom-1 size-3.5 animate-spin rounded-full bg-muted motion-reduce:animate-none'
)

export const props = {
  className:
    'inline-flex min-h-7 items-center rounded-4xl px-3 text-sm whitespace-nowrap transition-colors outline-none'
}

// Whitespace-free tokens: a URL, base64.
export const url =
  'https://example.com/a/very/long/path/that/has/no/whitespace/in/it/at/all/and/keeps/going/on/and/on'

export const font =
  'd09GMgABAAAAAHJoABMAAAABAPAAAHH1AAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGoYFG4GfHhyHTD9IVkFSh1s/TVZBUjwG'

// Strings that fit.
export const short = 'A message that fits the width.'

// Positions no split can reach: a literal type, a quoted property key, a module source.
export type Reason =
  'a literal type that runs past the width of the line, which no split could keep as its own type at all'

export const table = {
  'a quoted property key that runs past the width of the line, which no split can keep as a key at all': 1
}

export * from './a module path with spaces that runs past the width of the line, which nobody splits'

// A template whose only whitespace is inside an interpolation, where no split can fall.
export const neonUrl = (endpoint: string, pooled = false) =>
  `postgresql://owner:secret@${endpoint}${pooled ? '-pooler' : ''}.eu-central-1.aws.neon.tech/neondb`

// More positions no split can reach: a type member's key, an enum member's name, a declared
// module's name, a string export name.
export type Shape = {
  'a quoted type member key that runs past the width of the line, which no split could reach': string
}

export enum Labels {
  'an enum member name that runs past the width of the line, which no split can ever reach at all' = 1
}

declare module 'a module name with spaces that runs past the width of the line, which nobody splits' {}

const local = 1

export { local as 'an export name with spaces that runs past the width of the line, which no split reaches' }
