import { Effect, Option, Schema } from 'effect'
import { Git } from '../git/git.ts'

/**
 * How a repository is gated (`.github/merge-queue.json` on its main branch, read at the gate's
 * base, so a change to it is reviewed in a pull request like any other). Every field but
 * `quarantine` has web's value as its default, so a repository needs to write only what differs;
 * the quarantine is opt-in (web's file names it).
 */
export const RepoConfig = Schema.Struct({
  /** The branch every pull request targets and the gate merges into. */
  base: Schema.String,
  /** The full suite: its workflow file and the inputs its gate dispatch takes. */
  verify: Schema.Struct({
    workflow: Schema.String,
    inputs: Schema.Record(Schema.String, Schema.String)
  }),
  /** The jobs of the verify run that must succeed (the ruleset's required checks). */
  requiredJobs: Schema.Array(Schema.String),
  /** The commit status set on the head once the gate passed (the ruleset's), or none. */
  reviewStatus: Schema.NullOr(Schema.String),
  mergeMethod: Schema.Literals(['squash', 'merge', 'rebase']),
  /** The squash body's trailer naming the gate run (`gate-verified` reads it on main's push). */
  trailer: Schema.String,
  /**
   * Once per merge: the repository variable that turns it on, and the workflow that turns the gate
   * run into the head's required checks (commit statuses). Otherwise keep ordinary PR checks.
   */
  gateOnly: Schema.Struct({ variable: Schema.String, statusWorkflow: Schema.String }),
  /**
   * What defines the CI itself: a change there needs `--ci-changes-reviewed`. Path prefixes (a
   * trailing `/`), exact paths, or `*` globs within one segment; and `package.json` keys whose
   * change counts (a dependency bump does not).
   */
  ciDefinition: Schema.Struct({
    paths: Schema.Array(Schema.String),
    packageJsonKeys: Schema.Array(Schema.String)
  }),
  /** The push run's deploy job and its smoke step, for `--watch-deploy`; none to watch. */
  deploy: Schema.NullOr(
    Schema.Struct({ job: Schema.String, smokeStep: Schema.NullOr(Schema.String) })
  ),
  /**
   * The minter's runner labels (box's `ci-runner/config.env`: `CI_DEMAND_LABEL`, `CI_LIGHT_LABEL`):
   * a run is admitted when a job on a full runner starts; a light job starts at once and is not
   * the run's admission.
   */
  runnerLabels: Schema.Struct({ full: Schema.String, light: Schema.String }),
  /**
   * Its quarantine (`src/gate/quarantine.ts`), when it has one (opt-in: none by default, never
   * computed): the artifact its trusted runs publish the list as (`quarantine-list`), and the
   * repository variable naming more trusted branches than the base (`QUARANTINE_BRANCHES`, or
   * none). That variable mirrors the repository's own trust rule, which must agree with the gate's:
   * web's `cli/ci-history` decides which runs publish a list by the same variable (unset since its
   * move day: the base alone). The gate passes the list only to a verify workflow that declares
   * the quarantine inputs.
   */
  quarantine: Schema.NullOr(
    Schema.Struct({ artifact: Schema.String, branchesVariable: Schema.NullOr(Schema.String) })
  )
})

export type RepoConfig = typeof RepoConfig.Type

/** web's gate, the default for every field. */
export const defaultRepoConfig: RepoConfig = {
  base: 'main',
  verify: { workflow: 'verify.yml', inputs: { runner: 'box' } },
  requiredJobs: ['static', 'test', 'e2e'],
  reviewStatus: 'review',
  mergeMethod: 'squash',
  trailer: 'Gate-Run',
  gateOnly: { variable: 'CI_GATE_ONLY', statusWorkflow: 'gate-status.yml' },
  ciDefinition: {
    paths: ['.github/', 'vitest*.config.ts', 'playwright.config.ts'],
    packageJsonKeys: ['scripts', 'packageManager']
  },
  deploy: { job: 'deploy-production', smokeStep: 'Smoke check' },
  runnerLabels: { full: 'box', light: 'box-light' },
  quarantine: null
}

/** `.github/merge-queue.json` as written: any of the fields, each replacing its default whole. */
const RepoConfigFile = Schema.Record(Schema.String, Schema.Json)

const decodeFile = Schema.decodeUnknownEffect(Schema.fromJsonString(RepoConfigFile))

const decodeConfig = Schema.decodeUnknownEffect(RepoConfig)

const knownKeys = new Set(Object.keys(RepoConfig.fields))

export class RepoConfigInvalid extends Schema.TaggedError<RepoConfigInvalid>()(
  'RepoConfigInvalid',
  { message: Schema.String }
) {}

export const configPath = '.github/merge-queue.json'

/** The repository's config at `rev` of the bare repository `dir`: its file over the defaults. */
export const readRepoConfig = (dir: string, rev: string) =>
  Effect.gen(function* () {
    const git = yield* Git
    const text = yield* git.showFile(dir, rev, configPath)

    if (Option.isNone(text)) return defaultRepoConfig

    const written = yield* decodeFile(text.value).pipe(
      Effect.mapError(
        error => new RepoConfigInvalid({ message: `${configPath}: ${error.message}` })
      )
    )

    // A key `merge-queue` does not know is a typo, not a setting to ignore.
    const unknown = Object.keys(written).filter(key => !knownKeys.has(key))

    if (unknown.length > 0) {
      return yield* new RepoConfigInvalid({
        message: `${configPath}: unknown keys ${unknown.join(', ')}`
      })
    }

    return yield* decodeConfig({ ...defaultRepoConfig, ...written }).pipe(
      Effect.mapError(
        error => new RepoConfigInvalid({ message: `${configPath}: ${error.message}` })
      )
    )
  })

// A `*` glob within one path segment (`vitest*.config.ts`), anchored.
const globPattern = (glob: string) =>
  new RegExp(`^${glob.replaceAll(/[.+?^${}()|[\]\\]/gu, '\\$&').replaceAll('*', '[^/]*')}$`, 'u')

/** Whether `path` is one the CI definition names. */
export const isCiDefinitionPath = (config: RepoConfig, path: string) =>
  config.ciDefinition.paths.some(entry =>
    entry.endsWith('/') ? path.startsWith(entry) : globPattern(entry).test(path)
  )
