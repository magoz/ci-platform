import { Data as D } from 'effect'
import * as DataModule from 'effect/Data'
import { TaggedError, TaggedError as Tagged, 'TaggedError' as Quoted } from 'effect/Data'

export class Declared extends Data.TaggedError('Declared')<{ readonly cause: unknown }> {}
export class Aliased extends D.TaggedError('Aliased') {}
export class Module extends DataModule.TaggedError('Module') {}
export class Named extends TaggedError('Named') {}
export class Renamed extends Tagged('Renamed') {}
export class Computed extends Data['TaggedError']('Computed') {}
export const Expression = class extends Data.TaggedError('Expression') {}
export default class extends Data.TaggedError('Default') {}
export class StringNamed extends Quoted('StringNamed') {}
export const Outer = class Inner extends Data.TaggedError('Inner') {}
export { Bound }
export { Later, Hidden as Public }

class Later extends Data.TaggedError('Later') {}
class Hidden extends Data.TaggedError('Hidden') {}
const Bound = class Shadow extends Data.TaggedError('Shadow') {}
