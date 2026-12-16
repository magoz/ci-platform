import { Effect, FileSystem, Layer, Option, Path, Schema } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { GitHubTransport, decodeBody } from '../github/transport.ts'
import type { RepoName } from '../github/types.ts'
import { command, commandOutput } from '../process/command-output.ts'
import { QuarantineSource } from './quarantine.ts'
import type { QuarantineSourceOperations } from './quarantine.ts'

/**
 * The quarantine plan's reads (`src/gate/quarantine.ts`) on GitHub: through `merge-queue`'s
 * transport (its budget, its ETags), and an artifact through `gh run download` (GitHub serves an
 * artifact as a redirect to a zip, which `gh` follows and unpacks; web's plan read it so too).
 * Every read that fails is none: the plan fails open.
 */

const Ref = Schema.Struct({ ref: Schema.String, object: Schema.Struct({ sha: Schema.String }) })

const Commits = Schema.Array(
  Schema.Struct({
    sha: Schema.String,
    commit: Schema.Struct({ tree: Schema.Struct({ sha: Schema.String }) }),
    parents: Schema.Array(Schema.Struct({ sha: Schema.String }))
  })
)

const Runs = Schema.Struct({
  workflow_runs: Schema.Array(
    Schema.Struct({
      id: Schema.Number,
      event: Schema.String,
      head_branch: Schema.NullOr(Schema.String),
      created_at: Schema.String,
      head_commit: Schema.NullOr(Schema.Struct({ tree_id: Schema.String }))
    })
  )
})

const Artifacts = Schema.Struct({
  artifacts: Schema.Array(Schema.Struct({ expired: Schema.Boolean }))
})

const Variable = Schema.Struct({ value: Schema.String })

export const makeQuarantineSource = Effect.gen(function* () {
  const transport = yield* GitHubTransport
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

  const read = <S extends Schema.Top>(schema: S, at: string) =>
    transport
      .request({ method: 'GET', path: at })
      .pipe(Effect.flatMap(decodeBody(schema, { method: 'GET', path: at })), Effect.option)

  const enc = encodeURIComponent

  const operations: QuarantineSourceOperations = {
    line: (repo, branch, depth) =>
      Effect.gen(function* () {
        const ref = yield* read(Ref, `repos/${repo}/git/ref/heads/${branch}`)

        // GitHub answers a prefix's first match (`heads/ma` for `main`): exactly this branch only.
        if (Option.isNone(ref) || ref.value.ref !== `refs/heads/${branch}`) return Option.none()

        const commits = yield* read(
          Commits,
          `repos/${repo}/commits?sha=${ref.value.object.sha}&per_page=${depth}`
        )

        return Option.map(commits, list =>
          list.map(commit => ({
            sha: commit.sha,
            tree: commit.commit.tree.sha,
            parent: commit.parents[0]?.sha ?? null
          }))
        )
      }),
    runs: (repo, workflow) =>
      read(Runs, `repos/${repo}/actions/workflows/${enc(workflow)}/runs?per_page=100`).pipe(
        Effect.map(
          Option.map(found =>
            found.workflow_runs.map(run => ({
              id: run.id,
              event: run.event,
              branch: run.head_branch,
              createdAt: run.created_at,
              tree: run.head_commit?.tree_id ?? null
            }))
          )
        )
      ),
    hasArtifact: (repo, run, name) =>
      read(Artifacts, `repos/${repo}/actions/runs/${run}/artifacts?name=${enc(name)}`).pipe(
        Effect.map(found =>
          Option.exists(found, list => list.artifacts.some(artifact => !artifact.expired))
        )
      ),
    download: (repo, run, name) =>
      Effect.scoped(
        Effect.gen(function* () {
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'merge-queue-quarantine-' })

          const done = yield* commandOutput(
            command(dir, 'gh', [
              'run',
              'download',
              String(run),
              '--repo',
              repo,
              '--name',
              name,
              '--dir',
              dir
            ])
          )

          if (done.exitCode !== 0) return Option.none<string>()

          return yield* fs.readFileString(path.join(dir, 'quarantine.json')).pipe(Effect.option)
        })
      ).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.orElseSucceed(() => Option.none<string>())
      ),
    variable: (repo: RepoName, name: string) =>
      transport
        .request({
          method: 'GET',
          path: `repos/${repo}/actions/variables/${enc(name)}`,
          accept: [404]
        })
        .pipe(
          Effect.flatMap(response =>
            response.status === 404
              ? Effect.succeedNone
              : decodeBody(Variable, {
                  method: 'GET',
                  path: `repos/${repo}/actions/variables/${enc(name)}`
                })(response).pipe(Effect.map(found => Option.some(found.value)))
          ),
          Effect.orElseSucceed(() => Option.none<string>())
        )
  }

  return operations
})

/** Over `merge-queue`'s transport, the file system and `gh`. */
export const QuarantineSourceLive = Layer.effect(QuarantineSource)(makeQuarantineSource)
