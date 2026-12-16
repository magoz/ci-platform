import { readFileSync } from 'node:fs'
import { BunHttpServer } from '@effect/platform-bun'
import { Effect, Layer, Option } from 'effect'
import type { Redacted } from 'effect'
import { HttpRouter } from 'effect/http'
import { defaultTimings, GateEnv } from '../gate/env.ts'
import { GitLive } from '../git/git.ts'
import { GitHubLive } from '../github/api.ts'
import { GitHubTokenLive } from '../github/token.ts'
import { GitHubTransportLive } from '../github/transport.ts'
import { boxFilesLayer } from '../box/files.ts'
import { listenerDenial, parseListenerQueue } from '../box/listener.ts'
import { parseEnv } from '../box/env.ts'
import { BoxStatusLive } from '../box/summary.ts'
import { boxHintsLayer, hintsFile } from '../box/hints.ts'
import { stallWatchLayer } from '../box/stall.ts'
import { GatesLive } from '../queue/gates.ts'
import { QuarantineSourceLive } from '../gate/quarantine-live.ts'
import { defaultKeepEnded, mergeQueuesLayer } from '../queue/queues.ts'
import { sshRemote } from '../service/config.ts'
import type { ServiceConfig } from '../service/config.ts'
import { lockedFileStoreLayer } from '../store/lock.ts'
import { routes } from './routes.ts'

/** Where the service listens: loopback only (Panel, the CLI and agents all run on box). */
export type Listen = { readonly hostname: '127.0.0.1'; readonly port: number }

/** The default port: `usage` is 8320, subs 8317. */
export const defaultPort = 8321

/** What `merge-queue serve` says about itself: its build, and the nonce it was given. */
export type ServeInfo = { readonly version: string; readonly nonce: string | undefined }

/**
 * The service: its state folder held (flock, for its lifetime) and opened (only this process
 * writes it), GitHub (one transport: the queues' calls and the status's count share it), git, the
 * gate's environment (a bare mirror per repository under the state folder), the queues restored
 * and running, and the HTTP API on `listen` (`token` for its POSTs), until interrupted.
 */
export const serveLayer = (
  listen: Listen,
  info: ServeInfo,
  config: ServiceConfig,
  token: Redacted.Redacted<string>
) => {
  const remotes = new Map(config.repos.map(repo => [repo.name, repo.remote]))

  const store = lockedFileStoreLayer(config.stateDir, process.pid)

  const github = GitHubLive.pipe(
    Layer.provideMerge(GitHubTransportLive),
    Layer.provide(GitHubTokenLive)
  )

  const env = Layer.succeed(GateEnv)({
    mirror: repo => `${config.stateDir}/mirrors/${repo}.git`,
    remote: repo => remotes.get(repo) ?? sshRemote(repo),
    identity: config.identity,
    timings: defaultTimings,
    denial: (repo, id, now) =>
      listenerDenial(
        parseListenerQueue(
          Option.liftThrowable(() =>
            readFileSync(`${config.box.listenerRuntimeDir}/queue.json`, 'utf8')
          )()
        ),
        now,
        repo,
        id
      ),
    // The box listener's set tag, from its config.env (production: none), read when a gate waits.
    listenerSetTag: Effect.sync(() =>
      Option.getOrElse(
        Option.liftThrowable(() => readFileSync(`${config.box.minterDir}/config.env`, 'utf8'))(),
        () => ''
      )
    ).pipe(Effect.map(text => parseEnv(text).get('CI_LISTENER_SET_TAG') ?? ''))
  })

  // The quarantine list a gate run applies, read at its dispatch (web's; `src/gate/quarantine.ts`).
  const quarantine = QuarantineSourceLive.pipe(Layer.provide(github))

  const gates = GatesLive.pipe(Layer.provide(Layer.mergeAll(github, GitLive, env, quarantine)))

  const queues = mergeQueuesLayer({
    repos: config.repos.map(repo => repo.name),
    keepEnded: defaultKeepEnded
  }).pipe(Layer.provide(Layer.mergeAll(store, gates)))

  const repos = config.repos.map(repo => repo.name)
  const box = BoxStatusLive.pipe(Layer.provide(Layer.mergeAll(boxFilesLayer(config.box), github)))

  // The minter's urgent hints (box-hints.json in the state folder), its own following the queues.
  const hints = boxHintsLayer(hintsFile(config.stateDir)).pipe(Layer.provide(queues))

  // Each gate run stalled (never admitted while the minter polls with a slot free) said once.
  const stall = stallWatchLayer.pipe(Layer.provide(Layer.mergeAll(queues, box)))

  return HttpRouter.serve(routes({ ...info, repos, port: listen.port, token })).pipe(
    Layer.provide(Layer.mergeAll(queues, github, box, hints, stall)),
    Layer.provide(BunHttpServer.layer(listen))
  )
}
