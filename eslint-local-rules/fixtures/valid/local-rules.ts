const options = { disableValidation: false }
const otherOptions = { validate: true }
Effect.catch(error => recover(error))
Other.catchCause(handler)
Schema.Option(value)
Other.OptionFromSelf(value)
Schema.decodeUnknownEffect(value)
Other.decodeUnknownSync(value)
Option.fromNullishOr(value)
value === null ? Option.none() : Option.some(value)
effect.pipe(Effect.ignore, Effect.tapCause(log), Effect.tapDefect(log))
Effect.match(effect, handlers)
Other.sandbox(effect)

export { options, otherOptions }
