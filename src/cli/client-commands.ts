import { Clock, Console, Duration, Effect, FileSystem, Option, Schema } from 'effect'
import type { Types } from 'effect'
import { Argument, Command, Flag } from 'effect/cli'
import type { MergeBody, MoveTo, UrgentBody } from '../api/merges.ts'
import { resolveRepo } from '../api/repo.ts'
import { Status } from '../api/status.ts'
import type { StatusEntry } from '../api/status.ts'
import { Sha } from '../github/types.ts'
import { RunId } from '../protocol/run.ts'
import { cancelRun } from './runner.ts'
import { loadServiceConfig } from '../service/config.ts'
import { readToken } from '../service/token.ts'
import { MergeQueueClient, ServiceUnreachable, mergeQueueClientLayer } from './client.ts'
import {
  exitCodeOf,
  formatEntry,
  formatHints,
  formatParity,
  formatStatus,
  isSettled,
  parityHolds
} from './format.ts'

/** The process should end with `code`: 1 the merge did not pass, 2 the request was refused. */
export class ExitCode extends Schema.TaggedError<ExitCode>()('ExitCode', { code: Schema.Int }) {}

/** How often `merge-queue wait` looks. */
export const waitPoll = Duration.seconds(2)

/**
 * `effect` with the client to the service this machine's config names (its port; its token,
 * read when a write needs it).
 */
const withClient = <A, E>(effect: Effect.Effect<A, E, MergeQueueClient>) =>
  Effect.gen(function* () {
    const config = yield* loadServiceConfig(process.env, Option.none(), process.getuid?.() ?? 0)
    const fs = yield* FileSystem.FileSystem

    const token = readToken(config.tokenFile).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.mapError(
        error => new ServiceUnreachable({ message: `no API token: ${error.message}` })
      )
    )

    return yield* effect.pipe(
      Effect.provide(mergeQueueClientLayer({ port: config.port, configFile: config.file, token }))
    )
  })

/**
 * How long `merge-queue wait` waits out a service that does not answer (a restart) before it gives
 * up.
 */
export const waitPatience = Duration.minutes(2)

/**
 * Follows entry `id` until it settles (ended or cancelled, its deploy watched when it is), printing
 * its log as it grows, then its last word; the entry as it settled. A service that stops answering
 * (`merge-queue serve` restarting: the merge goes on) is waited out for `patience`, said once; a
 * refusal (an entry that is not there) ends it at once.
 */
export const waitFor = (
  id: string,
  poll: Duration.Duration,
  patience: Duration.Duration = waitPatience
) =>
  Effect.gen(function* () {
    const client = yield* MergeQueueClient
    let seen = 0
    let downSince = Option.none<number>()

    const look = Effect.all({ lines: client.log(id), entry: client.entry(id) }).pipe(
      Effect.asSome,
      Effect.catchTag('ServiceUnreachable', error =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis

          if (Option.isNone(downSince)) {
            downSince = Option.some(now)
            yield* Console.error('merge-queue serve not answering, waiting')
          }

          if (now - Option.getOrElse(downSince, () => now) >= Duration.toMillis(patience)) {
            return yield* error
          }

          return Option.none<{ lines: ReadonlyArray<string>; entry: StatusEntry }>()
        })
      )
    )

    for (;;) {
      const looked = yield* look

      if (Option.isSome(looked)) {
        const { lines, entry } = looked.value

        if (Option.isSome(downSince)) yield* Console.error('merge-queue serve answers again')

        downSince = Option.none()

        for (const line of lines.slice(seen)) yield* Console.log(line)

        seen = lines.length

        if (isSettled(entry)) {
          yield* Console.log(formatEntry(entry))

          return entry
        }
      }

      yield* Effect.sleep(poll)
    }
  })

/** Ends with the entry's exit code when it is not 0. */
const exitWith = (code: number) => (code === 0 ? Effect.void : Effect.fail(new ExitCode({ code })))

/**
 * `merge-queue merge <repo> <pr> --head <sha> --review <text>`: queues one merge, then follows it
 * to its end (exit 0 merged, deployed with `--watch-deploy`; 1 refused or failed; 2 the request
 * refused), unless `--detach`: then it prints the entry's id and leaves it
 * (`merge-queue wait <id>`). Stopping the command stops nothing: the service runs the merge.
 */
export const mergeCommand = Command.make(
  'merge',
  {
    repo: Argument.String('repo').pipe(Argument.withDescription('owner/repo or known short name')),
    pr: Argument.Int('pr').pipe(Argument.withDescription('The pull request')),
    head: Flag.String('head').pipe(
      Flag.withSchema(Sha),
      Flag.withDescription('The 40-hex head the review covered')
    ),
    review: Flag.String('review').pipe(
      Flag.withDescription('The review status description: who reviewed, and the verdict')
    ),
    dry: Flag.Boolean('dry').pipe(
      Flag.withDefault(false),
      Flag.withDescription('Prepare and build the exact merge only: nothing pushed or dispatched')
    ),
    ciChangesReviewed: Flag.Boolean('ci-changes-reviewed').pipe(
      Flag.withDefault(false),
      Flag.withDescription("The review covered a change to the CI's own definition")
    ),
    watchDeploy: Flag.Boolean('watch-deploy').pipe(
      Flag.withDefault(false),
      Flag.withDescription("After the merge, watch main's push run and its deploy")
    ),
    urgent: Flag.Boolean('urgent').pipe(
      Flag.withDefault(false),
      Flag.withDescription('Into the urgent lane, ahead of every normal entry')
    ),
    detach: Flag.Boolean('detach').pipe(
      Flag.withDefault(false),
      Flag.withDescription('Print the entry and leave it: follow it with ci wait <id>')
    )
  },
  options =>
    withClient(
      Effect.gen(function* () {
        const client = yield* MergeQueueClient

        const body: MergeBody = {
          repo: options.repo,
          pr: options.pr,
          head: options.head,
          review: options.review,
          dry: options.dry,
          ciChangesReviewed: options.ciChangesReviewed,
          watchDeploy: options.watchDeploy,
          urgent: options.urgent
        }

        const entry = yield* client.merge(body)

        yield* Console.log(`queued ${entry.id}: ${formatEntry(entry)}`)

        if (options.detach) return

        yield* exitWith(exitCodeOf(yield* waitFor(entry.id, waitPoll)))
      })
    )
).pipe(Command.withDescription('Queue a merge, and follow it to its end'))

/** `merge-queue wait <id>`: follows an entry to its end, with `merge-queue merge`'s exit codes. */
export const waitCommand = Command.make('wait', { id: Argument.String('id') }, ({ id }) =>
  withClient(
    Effect.gen(function* () {
      yield* exitWith(exitCodeOf(yield* waitFor(id, waitPoll)))
    })
  )
).pipe(Command.withDescription('Follow a queued merge to its end'))

/**
 * `merge-queue cancel <id>`: cancels an entry (its gate run cancelled, its gate branch deleted).
 */
export const cancelCommand = Command.make('cancel', { id: Argument.String('id') }, ({ id }) =>
  Effect.gen(function* () {
    if (Schema.is(RunId)(id)) return yield* cancelRun(id)

    return yield* withClient(
      MergeQueueClient.use(client => client.cancel(id)).pipe(
        Effect.flatMap(entry => Console.log(`cancelled: ${formatEntry(entry)}`))
      )
    )
  })
).pipe(Command.withDescription('Cancel a merge or private run'))

/** `merge-queue log <id>`: an entry's log. */
export const logCommand = Command.make('log', { id: Argument.String('id') }, ({ id }) =>
  withClient(
    MergeQueueClient.use(client => client.log(id)).pipe(
      Effect.flatMap(lines => Effect.forEach(lines, line => Console.log(line), { discard: true }))
    )
  )
).pipe(Command.withDescription("A merge's log"))

/** `merge-queue status [--json]`: the queues and the box's CI. */
export const statusCommand = Command.make(
  'status',
  {
    json: Flag.Boolean('json').pipe(
      Flag.withDefault(false),
      Flag.withDescription('The API answer, as JSON')
    )
  },
  ({ json }) =>
    withClient(
      Effect.gen(function* () {
        const status = yield* MergeQueueClient.use(client => client.status)

        if (json) {
          yield* Console.log(yield* Schema.encodeEffect(Schema.fromJsonString(Status))(status))

          return
        }

        for (const line of formatStatus(status)) yield* Console.log(line)
      })
    )
).pipe(Command.withDescription('The merge queues and the box CI'))

/** `merge-queue queue move <repo> <pr> --first | --after <pr> | --urgent | --normal`. */
export const moveCommand = Command.make(
  'move',
  {
    repo: Argument.String('repo'),
    pr: Argument.Int('pr'),
    first: Flag.Boolean('first').pipe(
      Flag.withDefault(false),
      Flag.withDescription("To its lane's front")
    ),
    after: Flag.Int('after').pipe(
      Flag.withDescription('Right behind this waiting PR of the same lane'),
      Flag.optional
    ),
    urgent: Flag.Boolean('urgent').pipe(
      Flag.withDefault(false),
      Flag.withDescription('Into the urgent lane')
    ),
    normal: Flag.Boolean('normal').pipe(
      Flag.withDefault(false),
      Flag.withDescription('Into the normal lane')
    )
  },
  ({ repo, pr, first, after, urgent, normal }) =>
    withClient(
      Effect.gen(function* () {
        const chosen: ReadonlyArray<MoveTo> = [
          ...(first ? ['first' as const] : []),
          ...Option.match(after, { onNone: () => [], onSome: anchor => [{ after: anchor }] }),
          ...(urgent ? ['urgent' as const] : []),
          ...(normal ? ['normal' as const] : [])
        ]

        const [to] = chosen

        if (to === undefined || chosen.length > 1) {
          yield* Console.error(
            'merge-queue queue move: give one of --first, --after <pr>, --urgent, --normal'
          )

          return yield* new ExitCode({ code: 2 })
        }

        const queue = yield* MergeQueueClient.use(client => client.move({ repo, pr, to }))

        yield* Console.log(`${queue.repo}:`)

        for (const entry of queue.entries) yield* Console.log(`  ${formatEntry(entry)}`)
      })
    )
).pipe(Command.withDescription("Reorder a queue's waiting entries"))

/** `merge-queue queue [repo]`: the queues (or one), each entry on a line. */
export const queueCommand = Command.make(
  'queue',
  { repo: Argument.String('repo').pipe(Argument.optional) },
  ({ repo }) =>
    withClient(
      Effect.gen(function* () {
        const status = yield* MergeQueueClient.use(client => client.status)

        // A repository named as the server reads it: case-insensitive, an ambiguous name refused.
        const named = Option.map(repo, name =>
          Option.map(
            resolveRepo(
              name,
              status.queues.map(queue => queue.repo)
            ),
            found => status.queues.filter(queue => queue.repo === found)
          )
        )

        if (Option.isSome(named) && Option.isNone(named.value)) {
          yield* Console.error(
            `merge-queue queue: no single queue is ${Option.getOrElse(repo, () => '')}`
          )

          return yield* new ExitCode({ code: 2 })
        }

        const shown = Option.getOrElse(Option.flatten(named), () => status.queues)

        for (const queue of shown) {
          yield* Console.log(`${queue.repo}:${queue.entries.length === 0 ? ' empty' : ''}`)

          for (const entry of queue.entries) yield* Console.log(`  ${formatEntry(entry)}`)
        }
      })
    )
).pipe(
  Command.withDescription('The merge queues'),
  Command.withSubcommands([moveCommand, cancelCommand])
)

/**
 * `merge-queue parity <id>`: a dry entry compared with tm.sh's gate of its pull request (exit 1
 * when a check differs).
 */
export const parityCommand = Command.make('parity', { id: Argument.String('id') }, ({ id }) =>
  withClient(
    Effect.gen(function* () {
      const report = yield* MergeQueueClient.use(client => client.parity(id))

      for (const line of formatParity(report)) yield* Console.log(line)

      yield* exitWith(parityHolds(report) ? 0 : 1)
    })
  )
).pipe(Command.withDescription("A dry merge compared with tm.sh's gate of the same PR"))

/**
 * `merge-queue box urgent <repo> <run> [--hours N] [--clear]`: hints a run urgent to the box's
 * minter (the owner, an orchestrator): it goes ahead of every gate there, until the hint expires
 * (`--hours`, 6 by default) or is cleared. An urgent merge's own gate run is hinted already. Exit
 * 1 when the hints file could not be written (the minter does not see the hint), 2 refused (no
 * such run, or one already finished).
 */
export const urgentCommand = Command.make(
  'urgent',
  {
    repo: Argument.String('repo'),
    run: Argument.Int('run'),
    hours: Flag.Finite('hours').pipe(
      Flag.withDescription('How long the hint stands (0.1 to 24; default 6)'),
      Flag.optional
    ),
    clear: Flag.Boolean('clear').pipe(
      Flag.withDefault(false),
      Flag.withDescription('Drop the hint given by hand for that run')
    )
  },
  ({ repo, run, hours, clear }) =>
    withClient(
      Effect.gen(function* () {
        const body: Types.Mutable<UrgentBody> = { repo, run }

        if (clear) body.clear = true

        if (Option.isSome(hours)) body.hours = hours.value

        const answer = yield* MergeQueueClient.use(client => client.urgent(body))

        for (const line of formatHints(answer)) yield* Console.log(line)

        // The minter sees nothing the file does not hold: not done.
        yield* exitWith(answer.written ? 0 : 1)
      })
    )
).pipe(Command.withDescription("Hint a run urgent to the box's minter (or --clear the hint)"))

/** `merge-queue box`: the box's one queue, as `merge-queue` hints it. */
export const boxCommand = Command.make('box').pipe(
  Command.withDescription("The box's queue: hints to its minter"),
  Command.withSubcommands([urgentCommand])
)

/** Every command that talks to the service. */
export const clientCommands = [
  mergeCommand,
  waitCommand,
  cancelCommand,
  logCommand,
  statusCommand,
  queueCommand,
  parityCommand,
  boxCommand
] as const
