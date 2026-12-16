class Private extends Data.TaggedError('Private') {}

export class Shared extends Schema.TaggedError<Shared>()('Shared', {}) {}
export class Other extends Library.TaggedError('Other') {}
export class Plain extends Data.Class {}
export class Struct extends Data.TaggedClass('Struct') {}
export const make = () => new Private()

// An error class defined in another module is checked there.
export { Private as Elsewhere } from './elsewhere'
export { Shared as Renamed }
