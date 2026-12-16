import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { Option, Result, Schema } from 'effect'
import { Base64, Yaml } from 'effect/encoding'
import { contentsPath, parseContents, workflowStages } from './workflow.ts'

// The shape of web's verify.yml: matrix names, `needs` as a list and as one job, a job unnamed.
const verify = `
name: verify
on:
  workflow_dispatch:
jobs:
  quarantine-plan:
    runs-on: ubuntu-latest
    steps: [{ run: echo }]
  unit:
    name: unit (\${{ matrix.part }})
    needs: [quarantine-plan]
    runs-on: [self-hosted, box]
  e2e:
    name: \${{ inputs.label }}
    needs:
      - unit
      - quarantine-plan
  deploy:
    name: "Deploy production"
    needs: e2e
  odd:
    name: 42
    needs: [static]
  bad-needs:
    name: kept
    needs: { not: ids }
`

// Synthetic workflows with aliases for runners and verdict steps.
const fixture = (name: string) =>
  readFileSync(new URL(`./testing/workflows/${name}`, import.meta.url), 'utf8')

const ooVerify = fixture('web-verify.yml')

const ooFast = fixture('web-fast.yml')

describe('workflowStages', () => {
  it("lists a workflow's jobs in its order, with their names and needs", () => {
    expect(workflowStages(verify)).toEqual(
      Option.some([
        { job: 'quarantine-plan', name: 'quarantine-plan' },
        { job: 'unit', name: 'unit (…)', needs: ['quarantine-plan'] },
        // A name that is only an expression says nothing: its id.
        { job: 'e2e', name: 'e2e', needs: ['unit', 'quarantine-plan'] },
        { job: 'deploy', name: 'Deploy production', needs: ['e2e'] },
        // A name that is not text: its id; its needs kept all the same.
        { job: 'odd', name: 'odd', needs: ['static'] },
        // Needs that are not job ids: none; its name kept all the same.
        { job: 'bad-needs', name: 'kept' }
      ])
    )
  })

  it("reads web's verify.yml and fast.yml, their anchors and aliases resolved", () => {
    const stages = Option.getOrThrow(workflowStages(ooVerify))

    expect(stages.map(stage => stage.name)).toEqual([
      'gate-verified',
      'static',
      'quarantine-plan',
      'unit (…)',
      'db',
      'workers',
      'browser',
      'test',
      'e2e (…)',
      'e2e',
      'quarantined-tests',
      'test-history',
      'test-history-issues',
      'deploy-production'
    ])
    expect(stages.find(stage => stage.job === 'deploy-production')?.needs).toEqual([
      'static',
      'test',
      'e2e',
      'gate-verified'
    ])
    expect(Option.map(workflowStages(ooFast), list => list.map(stage => stage.job))).toEqual(
      Option.some(['fast-static', 'fast-unit', 'fast-db'])
    )

    // The aliases are the anchored values: `runs-on: *runner`, `run: *quarantine-verdict`.
    const Jobs = Schema.Struct({
      jobs: Schema.Record(
        Schema.String,
        Schema.Struct({
          'runs-on': Schema.optionalKey(Schema.Unknown),
          steps: Schema.optionalKey(
            Schema.Array(Schema.Struct({ run: Schema.optionalKey(Schema.String) }))
          )
        })
      )
    })

    // @effect-diagnostics-next-line unstableApiUsage:off
    const parsed = Result.getOrThrow(Yaml.parse(ooVerify))
    const { jobs } = Option.getOrThrow(Schema.decodeUnknownOption(Jobs)(parsed))
    const verdict = (job: string) => jobs[job]?.steps?.find(step => step.run?.includes('verdict'))

    expect(jobs['quarantine-plan']?.['runs-on']).toBe(jobs.static?.['runs-on'])
    expect(jobs.static?.['runs-on']).toMatch(/self-hosted/u)
    expect(verdict('e2e')?.run).toBe(verdict('test')?.run)
    expect(verdict('test')?.run?.length).toBeGreaterThan(100)
  })

  it('is none for a file that is not YAML or has no jobs', () => {
    expect(workflowStages('jobs: [unclosed')).toEqual(Option.none())
    expect(workflowStages('name: x\non: push\n')).toEqual(Option.none())
    expect(workflowStages('jobs: [a, b]\n')).toEqual(Option.none())
    expect(workflowStages('jobs: {}\n')).toEqual(Option.none())
  })
})

describe('the contents API', () => {
  it('asks for a file at a commit, and reads its blob and its text (base64 in lines)', () => {
    expect(contentsPath('acme/web', '.github/workflows/verify.yml', 'abc')).toBe(
      'repos/acme/web/contents/.github/workflows/verify.yml?ref=abc'
    )
    // A branch is a ref too: its `/` (and anything else) encoded.
    expect(contentsPath('acme/web', '.github/workflows/verify.yml', 'release/1.0&x')).toBe(
      'repos/acme/web/contents/.github/workflows/verify.yml?ref=release%2F1.0%26x'
    )

    const encoded = Base64.encode(verify)
    const content = `${encoded.slice(0, 60)}\n${encoded.slice(60)}\n`

    expect(parseContents({ sha: 'b1', encoding: 'base64', content })).toEqual(
      Option.some({ blob: 'b1', text: verify })
    )
    expect(parseContents({ sha: 'b1', encoding: 'none', content: '' })).toEqual(Option.none())
    expect(parseContents([{ name: 'verify.yml' }])).toEqual(Option.none())
  })
})
