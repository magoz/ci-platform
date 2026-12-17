import { Effect, FileSystem, Option, Path, Predicate, Schema } from 'effect'
import { RepoName } from '../github/types.ts'
import type { BoxPaths } from '../box/files.ts'
import { isStoreKey } from '../store/store.ts'

/** The service's configuration could not be read: where, and why. */
export class ServiceConfigInvalid extends Schema.TaggedError<ServiceConfigInvalid>()(
  'ServiceConfigInvalid',
  { file: Schema.String, message: Schema.String }
) {}

/**
 * What the box owns about `merge-queue` (`~/.config/merge-queue/config.json`; every key optional):
 * the repositories it keeps a queue for (each fetched and pushed over SSH unless `remote` says
 * otherwise), the loopback port, the state folder, and who the gate's merge commits are by.
 */
export const ServiceConfigFile = Schema.Struct({
  repos: Schema.optionalKey(
    Schema.Array(Schema.Struct({ name: RepoName, remote: Schema.optionalKey(Schema.String) }))
  ),
  port: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_535 }))),
  stateDir: Schema.optionalKey(Schema.String),
  /** The runner's install (`config.env`), the listener's runtime folder, tm.sh's status folder. */
  runnerDir: Schema.optionalKey(Schema.String),
  /**
   * The names before 0.1.4, still read so a config that sets them loads: `minterDir` is
   * `runnerDir` when that is not set; `minterRuntimeDir` (the retired minter's) is ignored.
   */
  minterDir: Schema.optionalKey(Schema.String),
  minterRuntimeDir: Schema.optionalKey(Schema.String),
  listenerRuntimeDir: Schema.optionalKey(Schema.String),
  tmStatusDir: Schema.optionalKey(Schema.String),
  /**
   * Whether tm.sh's status files are read (its entries in the status, a parity's run): off by
   * default since tm.sh was retired (2026-12-08), its fallback only.
   */
  tmStatus: Schema.optionalKey(Schema.Boolean),
  identity: Schema.optionalKey(Schema.Struct({ name: Schema.String, email: Schema.String }))
})

export type ServiceConfigFile = typeof ServiceConfigFile.Type

/** A repository `merge-queue` keeps a queue for, and where its git lives. */
export type ServiceRepo = { readonly name: RepoName; readonly remote: string }

/** The configuration the service runs with: the file's values over the defaults. */
export type ServiceConfig = {
  /** The config file it was read from (or would be: none there means the defaults). */
  readonly file: string
  readonly repos: ReadonlyArray<ServiceRepo>
  readonly port: number
  readonly stateDir: string
  readonly identity: { readonly name: string; readonly email: string }
  /** The API's bearer token: `token` beside the config file (`~/.config/merge-queue/token`). */
  readonly tokenFile: string
  /** Where the box's CI files are (`/proc` included), read-only. */
  readonly box: BoxPaths
}

/** The defaults the file's values go over, from the environment. */
export type ConfigDefaults = {
  readonly stateDir: string
  readonly tokenFile: string
  readonly box: BoxPaths
}

/**
 * Whether `remote` is one `merge-queue` fetches and pushes with the box's own key or the file
 * system: `git@host:path`, `ssh://[user@]host[:port]/path`, or an absolute path. Never one that
 * carries a credential (`user:password@`, a token in an HTTPS address).
 */
export const isPlainRemote = (remote: string) =>
  /^git@[\w.-]+:[\w./-]+$/u.test(remote) ||
  /^ssh:\/\/(?:[\w.-]+@)?[\w.-]+(?::\d+)?\/[\w./-]+$/u.test(remote) ||
  (/^\/[\w./-]+$/u.test(remote) && !remote.split('/').includes('..'))

/** The SSH remote of `repo` on GitHub. */
export const sshRemote = (repo: RepoName) => `git@github.com:${repo}.git`

const knownKeys = new Set(Object.keys(ServiceConfigFile.fields))

const decodeJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json))
)

const decodeFile = Schema.decodeUnknownEffect(ServiceConfigFile)

/**
 * Where the configuration file, the state folder and the box's CI files are, from the environment
 * (XDG, else home; the runtime folder systemd's for `uid`).
 */
export const configPaths = (
  env: Readonly<Record<string, string | undefined>>,
  path: Path.Path,
  uid: number
) => {
  const home = env.HOME ?? '/nonexistent'
  const configHome = env.XDG_CONFIG_HOME ?? path.join(home, '.config')
  const stateHome = env.XDG_STATE_HOME ?? path.join(home, '.local', 'state')
  const runtimeHome = env.XDG_RUNTIME_DIR ?? `/run/user/${uid}`
  const cacheHome = env.XDG_CACHE_HOME ?? path.join(home, '.cache')

  return {
    file: path.join(configHome, 'ci', 'config.json'),
    stateDir: path.join(stateHome, 'ci', 'queue'),
    legacyFile: path.join(configHome, 'merge-queue', 'config.json'),
    legacyState: path.join(stateHome, 'merge-queue'),
    box: {
      runnerDir: '/opt/ci-runner',
      listenerRuntimeDir: path.join(runtimeHome, 'box-listener'),
      tmStatusDir: path.join(cacheHome, 'tm'),
      proc: '/proc'
    }
  }
}

/**
 * The file's values over the defaults. A repository is named once, in a form its state can be
 * kept under (lowercase), and a key the file does not know is refused as a typo.
 */
export const resolveServiceConfig = (
  file: string,
  written: ServiceConfigFile,
  defaults: ConfigDefaults
): Effect.Effect<ServiceConfig, ServiceConfigInvalid> => {
  const invalid = (message: string) => new ServiceConfigInvalid({ file, message })

  const repos = (written.repos ?? []).map(repo => ({
    name: repo.name,
    remote: repo.remote ?? sshRemote(repo.name)
  }))

  const names = repos.map(repo => repo.name)
  const unusable = names.filter(name => name !== name.toLowerCase() || !isStoreKey(name))

  if (unusable.length > 0) {
    return Effect.fail(
      invalid(
        `repository names must be lowercase owner/name: write ${unusable.join(', ')} lowercase`
      )
    )
  }

  if (new Set(names).size !== names.length) {
    return Effect.fail(invalid('a repository is named twice: name each once'))
  }

  // Named by its repository only: a remote may carry a credential, which is never printed.
  const credentialed = repos.filter(repo => !isPlainRemote(repo.remote)).map(repo => repo.name)

  if (credentialed.length > 0) {
    return Effect.fail(
      invalid(
        [
          `the remote of ${credentialed.join(', ')} is not git@host:path, ssh://host/path or an`,
          'absolute path'
        ].join(' ')
      )
    )
  }

  return Effect.succeed({
    file,
    repos,
    port: written.port ?? 8321,
    stateDir: written.stateDir ?? defaults.stateDir,
    identity: written.identity ?? { name: 'merge-queue', email: 'merge-queue@localhost' },
    tokenFile: defaults.tokenFile,
    box: {
      runnerDir: written.runnerDir ?? written.minterDir ?? defaults.box.runnerDir,
      listenerRuntimeDir: written.listenerRuntimeDir ?? defaults.box.listenerRuntimeDir,
      tmStatusDir:
        written.tmStatus === true ? (written.tmStatusDir ?? defaults.box.tmStatusDir) : null,
      proc: defaults.box.proc
    }
  })
}

/**
 * Explicit path, CI_CONFIG, MERGE_QUEUE_CONFIG, installed legacy file, else the new XDG path.
 */
export const loadServiceConfig = (
  env: Readonly<Record<string, string | undefined>>,
  given: Option.Option<string> = Option.none(),
  uid = 0
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const paths = configPaths(env, path, uid)

    const installed = yield* Effect.forEach(
      [paths.legacyFile, paths.legacyState, path.join(path.dirname(paths.legacyFile), 'token')],
      candidate =>
        fs
          .exists(candidate)
          .pipe(
            Effect.mapError(
              error => new ServiceConfigInvalid({ file: candidate, message: error.message })
            )
          )
    ).pipe(Effect.map(found => found.includes(true)))

    const file = Option.getOrElse(
      Option.orElse(given, () => Option.fromNullishOr(env.CI_CONFIG ?? env.MERGE_QUEUE_CONFIG)),
      () => (installed ? paths.legacyFile : paths.file)
    )

    const legacy = file === paths.legacyFile || (file !== paths.file && file !== env.CI_CONFIG)

    const defaults: ConfigDefaults = {
      stateDir: legacy ? paths.legacyState : paths.stateDir,
      tokenFile: path.join(path.dirname(file), 'token'),
      box: paths.box
    }

    const invalid = (message: string) => new ServiceConfigInvalid({ file, message })

    const text = yield* fs.readFileString(file).pipe(
      Effect.asSome,
      Effect.catchIf(
        error => Predicate.isTagged(error.reason, 'NotFound'),
        () => Effect.succeedNone
      ),
      Effect.mapError(error => invalid(error.message))
    )

    if (Option.isNone(text)) return { ...(yield* resolveServiceConfig(file, {}, defaults)), legacy }

    const json = yield* decodeJson(text.value).pipe(
      Effect.mapError(error => invalid(error.message))
    )

    const unknown = Object.keys(json).filter(key => !knownKeys.has(key))

    if (unknown.length > 0)
      return yield* invalid(
        `unknown keys ${unknown.join(', ')}: the keys are ${[...knownKeys].join(', ')}`
      )

    const written = yield* decodeFile(json).pipe(Effect.mapError(error => invalid(error.message)))

    return { ...(yield* resolveServiceConfig(file, written, defaults)), legacy }
  })
