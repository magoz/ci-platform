import { Option } from 'effect'

/**
 * `web` or `acme/web` (any case) as one of `repos`: none when it names none, or more than one
 * (`owner/name` then tells them apart). The server and the CLI read a repository the same way.
 */
export const resolveRepo = <R extends string>(name: string, repos: ReadonlyArray<R>) => {
  const wanted = name.toLowerCase()

  const found = repos.filter(repo => {
    const known = repo.toLowerCase()

    return known === wanted || known.endsWith(`/${wanted}`)
  })

  return found.length === 1 ? Option.fromNullishOr(found[0]) : Option.none<R>()
}
