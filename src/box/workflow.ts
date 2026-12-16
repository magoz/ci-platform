import { Option, Predicate, Result, Schema } from 'effect'
import type { Types } from 'effect'
import { Base64, Yaml } from 'effect/encoding'
import type { WorkflowStage } from '../api/box.ts'

/**
 * A run's stages: the jobs of its workflow file, read at the run's commit (GitHub's contents API),
 * so a run that waits shows what it will run before GitHub lists any job of it.
 */

/** A workflow file at a commit (`GET /repos/{repo}/contents/{path}?ref={sha}`). */
export const contentsPath = (repo: string, path: string, ref: string) =>
  `repos/${repo}/contents/${path.split('/').map(encodeURIComponent).join('/')}?ref=${encodeURIComponent(ref)}`

/** The contents API's answer for a file: its blob and its text, base64 (in lines). */
const FileContents = Schema.Struct({
  sha: Schema.String,
  encoding: Schema.Literal('base64'),
  content: Schema.String
})

const decodeContents = Schema.decodeUnknownOption(FileContents)

/** The file's blob and text, from the contents API's answer; none for anything else. */
export const parseContents = (json: Schema.Json) =>
  Option.flatMap(decodeContents(json), file =>
    Result.match(Base64.decodeString(file.content.replace(/\s+/gu, '')), {
      onFailure: () => Option.none(),
      onSuccess: text => Option.some({ blob: file.sha, text })
    })
  )

// A job's two fields read here, each on its own: a bad one drops itself, never the other.
const decodeName = Schema.decodeUnknownOption(Schema.String)

const decodeNeeds = Schema.decodeUnknownOption(
  Schema.Union([Schema.String, Schema.Array(Schema.String)])
)

const decodeJob = Schema.decodeUnknownOption(
  Schema.Struct({
    name: Schema.optionalKey(Schema.Unknown),
    needs: Schema.optionalKey(Schema.Unknown)
  })
)

/** An expression in a job's name (`unit (${{ matrix.part }})`): GitHub fills it in, `…` here. */
const expression = /\$\{\{[^}]*\}\}/gu

/**
 * The jobs a workflow file declares, in its order; none when it is not YAML or has no `jobs`. A
 * `name` that is not text leaves the job its id; `needs` that are not job ids, none.
 *
 * Anchors and aliases (web's verify.yml has `&runner`, `*quarantine-verdict`) resolve as YAML has
 * them. Their expansion is bounded: Effect's parser shares an alias's value rather than copying it
 * (a document of nested aliases parses in time and memory of its own size), copies at most
 * 100,000 keys per document for merge keys (`<<`), nests at most 1000 levels, and refuses recursive
 * aliases; this reads only each job's `name` and `needs`, never walking a value whole.
 */
export const workflowStages = (text: string): Option.Option<ReadonlyArray<WorkflowStage>> => {
  // Effect's YAML parser is marked unstable: a breaking change of it fails `workflow.test.ts` (the
  // stages are a display, absent when unread), which beats a parser of our own for workflow files.
  // @effect-diagnostics-next-line unstableApiUsage:off
  const parsed = Yaml.parse(text)

  if (Result.isFailure(parsed)) return Option.none()

  const jobs = Predicate.hasProperty(parsed.success, 'jobs') ? parsed.success.jobs : undefined

  if (!Predicate.isObject(jobs) || Array.isArray(jobs)) return Option.none()

  const stages = Object.entries(jobs).map(([job, value]): WorkflowStage => {
    const fields = Option.getOrUndefined(decodeJob(value))

    const named = Option.getOrUndefined(decodeName(fields?.name))?.replace(expression, '…').trim()

    const needs = Option.getOrUndefined(decodeNeeds(fields?.needs))

    const stage: Types.Mutable<WorkflowStage> = {
      job,
      name: named === undefined || named === '' || named === '…' ? job : named
    }

    if (needs !== undefined) stage.needs = Predicate.isString(needs) ? [needs] : needs

    return stage
  })

  return stages.length === 0 ? Option.none() : Option.some(stages)
}
