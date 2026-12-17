import { describe, expect, it } from 'vitest'
import { parseEnv, runnerConfig } from './env.ts'

describe('config.env', () => {
  it('reads values as the shell sources them: quoted, commented', () => {
    const env = parseEnv(
      ["CI_LISTENER_REPOS='acme/web acme/catalog'", 'CI_SLOTS=12', "CI_DNS='1.1.1.1'  # dns"].join(
        '\n'
      )
    )

    expect(env.get('CI_LISTENER_REPOS')).toBe('acme/web acme/catalog')
    expect(env.get('CI_SLOTS')).toBe('12')
    expect(env.get('CI_DNS')).toBe('1.1.1.1')
  })

  it("gives the listener's repositories, its sets, and CI_SLOTS (16 unset, as it reads it)", () => {
    const config = runnerConfig(
      "CI_LISTENER_REPOS='acme/web acme/catalog bad'\nCI_LISTENER_SET_TAG=proof\nCI_SLOTS=12\n"
    )

    expect(config.repos).toEqual(['acme/web', 'acme/catalog'])
    expect(config.slots).toBe(12)
    expect(config.labels.full).toContain('web-proof-gate')
    expect(config.labels.light).toEqual(['web-proof-light', 'catalog-proof-light'])
    expect(runnerConfig('').slots).toBe(16)
    expect(runnerConfig("CI_SLOTS=''\n").slots).toBe(16)
    expect(runnerConfig('CI_SLOTS=x\n').slots).toBe(16)
  })
})
