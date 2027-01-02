// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { describe, expect, it } from 'vitest'
import { Config, parseConfig, readKindSetting } from '../../src/host/config.ts'
import { DEFAULT_KIND_SETTINGS, kindSettingOf, NOTIFICATION_KINDS } from '../../src/shared/kinds.ts'

function volatile<T>(read: () => T): { get(): T } {
  return { get: read }
}

interface StandardSchemaLike {
  readonly '~standard': {
    validate(value: unknown): { readonly value?: unknown; readonly issues?: unknown }
  }
}

/** Exercise the same normalization path the DSH Loader uses before apply(). */
function throughLoader(raw: unknown) {
  const validated = (Config as unknown as StandardSchemaLike)['~standard'].validate(raw)
  if (validated.issues !== undefined) throw new Error('invalid config fixture')
  return parseConfig(validated.value)
}

describe('live plugin config', () => {
  it('requires explicit opt-in for experimental Windows tab selection and reads live revocations', () => {
    expect(throughLoader({}).experimentalNativeJump).toBe(false)
    expect(throughLoader({ experimentalNativeJump: true }).experimentalNativeJump).toBe(true)
    let enabled: unknown = false
    const config = parseConfig({ experimentalNativeJump: volatile(() => enabled) })
    enabled = true
    expect(config.experimentalNativeJump).toBe(true)
    enabled = 'true'
    expect(config.experimentalNativeJump).toBe(false)
    enabled = undefined
    expect(config.experimentalNativeJump).toBe(false)
  })
  it('reads volatile fields through the accepted wrappers on every access', () => {
    let browser = true
    let native = true
    let silence: 'session' | 'tab' | 'never' = 'session'
    let debug = false
    let api = true
    let types: unknown = DEFAULT_KIND_SETTINGS

    const config = parseConfig({
      browser: volatile(() => browser),
      native: volatile(() => native),
      silence: volatile(() => silence),
      debug: volatile(() => debug),
      api: volatile(() => api),
      types: volatile(() => types),
    })

    expect(config.browser).toBe(true)
    expect(config.native).toBe(true)
    expect(config.silence).toBe('session')
    expect(config.debug).toBe(false)
    expect(config.api).toBe(true)
    expect(kindSettingOf(config.kindSettings, 'turn-end')).toEqual({
      kind: 'turn-end',
      enabled: true,
      silence: 'session',
    })

    browser = false
    native = false
    silence = 'never'
    debug = true
    api = false
    types = [{ kind: 'turn-end', enabled: false, silence: 'never' }]

    expect(config.browser).toBe(false)
    expect(config.native).toBe(false)
    expect(config.silence).toBe('never')
    expect(config.debug).toBe(true)
    expect(config.api).toBe(false)
    expect(kindSettingOf(config.kindSettings, 'turn-end')).toEqual({
      kind: 'turn-end',
      enabled: false,
      silence: 'never',
    })
    expect(kindSettingOf(config.kindSettings, 'job-settled')).toEqual({
      kind: 'job-settled',
      enabled: false,
      silence: 'never',
    })
  })

  it('validates the focus gate default as a volatile boolean in both schemas', () => {
    expect(Config({}).defaultFocusGateEnabled.get()).toBe(true)
    expect(throughLoader({}).defaultFocusGateEnabled).toBe(true)
    expect(throughLoader({ defaultFocusGateEnabled: false }).defaultFocusGateEnabled).toBe(false)
    expect(() => parseConfig({ defaultFocusGateEnabled: 'false' })).toThrow(
      /defaultFocusGateEnabled/,
    )
  })

  it('reads the live focus gate default, including a return to the unset value', () => {
    let enabled: boolean | undefined = false
    const config = parseConfig({ defaultFocusGateEnabled: volatile(() => enabled) })
    expect(config.defaultFocusGateEnabled).toBe(false)
    enabled = true
    expect(config.defaultFocusGateEnabled).toBe(true)
    enabled = false
    expect(config.defaultFocusGateEnabled).toBe(false)
    enabled = undefined
    expect(config.defaultFocusGateEnabled).toBe(true)
  })

  it('defaults active integrations on and keeps this setting independent of the API', () => {
    expect(throughLoader({ api: false }).activeIntegrations).toBe(true)
    const disabled = throughLoader({ activeIntegrations: false })
    expect(disabled.activeIntegrations).toBe(false)
    expect(disabled.api).toBe(true)
    expect(() => parseConfig({ activeIntegrations: 'false' })).toThrow(/activeIntegrations/)
  })

  it('reads a live active integrations toggle without changing the API', () => {
    let active = true
    const config = parseConfig({ activeIntegrations: volatile(() => active), api: false })
    expect(config.activeIntegrations).toBe(true)
    active = false
    expect(config.activeIntegrations).toBe(false)
    expect(config.api).toBe(false)
    active = true
    expect(config.activeIntegrations).toBe(true)
  })

  it('accepts the legacy master switch without gating delivery', () => {
    const config = parseConfig({ enabled: false })
    expect(config.browser).toBe(true)
    expect(config.native).toBe(true)
    expect(kindSettingOf(config.kindSettings, 'turn-end').enabled).toBe(true)
  })

  it('matches full normalization on live edits, duplicate rows and legacy aliases', () => {
    const types = [
      { kind: 'job-settled', enabled: true },
      { kind: 'job-settled', enabled: false },
      { kind: 'jobs', enabled: true },
      { kind: 'ask', enabled: false },
      { kind: 'ask', enabled: true, silence: 'never' },
      { kind: 'startup', enabled: false, silence: 'tab' },
    ]
    let silence: string | undefined
    const config = parseConfig({ types: volatile(() => types), silence: volatile(() => silence) })
    const check = () =>
      expect(NOTIFICATION_KINDS.map((kind) => readKindSetting(config, kind))).toEqual(
        config.kindSettings,
      )
    check()
    silence = 'never'
    types.splice(1, 1)
    check()
    types.splice(0, 1)
    types[0] = { kind: 'jobs', enabled: false }
    check()
  })

  it('normalizes a partial types array to one row per kind', () => {
    const config = parseConfig({
      types: [{ kind: 'job-settled', enabled: false }],
    })
    expect(config.kindSettings).toHaveLength(NOTIFICATION_KINDS.length)
    expect(kindSettingOf(config.kindSettings, 'job-settled')).toEqual({
      kind: 'job-settled',
      enabled: false,
      silence: 'tab',
    })
    expect(kindSettingOf(config.kindSettings, 'turn-end')).toEqual({
      kind: 'turn-end',
      enabled: true,
      silence: 'session',
    })
  })

  it('uses each kind own defaults when no top-level silence is configured', () => {
    const config = parseConfig(undefined)
    expect(kindSettingOf(config.kindSettings, 'job-settled')).toEqual({
      kind: 'job-settled',
      enabled: false,
      silence: 'tab',
    })
    expect(kindSettingOf(config.kindSettings, 'turn-end').silence).toBe('session')
  })

  it('applies an explicit top-level silence only where a row omits its own', () => {
    const config = parseConfig({
      silence: 'never',
      types: [
        { kind: 'job-settled', enabled: false },
        { kind: 'turn-end', enabled: true, silence: 'tab' },
      ],
    })
    expect(kindSettingOf(config.kindSettings, 'job-settled').silence).toBe('never')
    expect(kindSettingOf(config.kindSettings, 'turn-end').silence).toBe('tab')
    expect(kindSettingOf(config.kindSettings, 'question').silence).toBe('never')
  })

  it('keeps v2 apiEnabled false and a top-level silence after Loader normalization', () => {
    expect(throughLoader({ apiEnabled: false }).api).toBe(false)
    const silence = throughLoader({ silence: 'never' })
    expect(kindSettingOf(silence.kindSettings, 'turn-end').silence).toBe('never')
    expect(kindSettingOf(silence.kindSettings, 'job-settled').silence).toBe('never')
    expect(kindSettingOf(silence.kindSettings, 'startup').silence).toBe('never')
  })

  it('keeps partial types rows through Loader normalization', () => {
    const withFallback = throughLoader({
      silence: 'never',
      types: [
        { kind: 'turn-end', enabled: true },
        { kind: 'job-settled', enabled: false, silence: 'session' },
      ],
    })
    expect(kindSettingOf(withFallback.kindSettings, 'turn-end').silence).toBe('never')
    expect(kindSettingOf(withFallback.kindSettings, 'job-settled').silence).toBe('session')
    expect(kindSettingOf(withFallback.kindSettings, 'question').silence).toBe('never')

    const withoutFallback = throughLoader({
      types: [{ kind: 'job-settled', enabled: false }],
    })
    expect(kindSettingOf(withoutFallback.kindSettings, 'job-settled')).toMatchObject({
      enabled: false,
      silence: 'tab',
    })
    expect(kindSettingOf(withoutFallback.kindSettings, 'turn-end').silence).toBe('session')
  })

  it('carries v2 per-kind settings onto the v3 kinds that survived', () => {
    const config = parseConfig({
      types: [
        { kind: 'jobs', enabled: false, silence: 'tab' },
        { kind: 'startup', enabled: false, silence: 'never' },
      ],
    })
    expect(kindSettingOf(config.kindSettings, 'job-settled')).toEqual({
      kind: 'job-settled',
      enabled: false,
      silence: 'tab',
    })
    expect(kindSettingOf(config.kindSettings, 'turn-end')).toEqual({
      kind: 'turn-end',
      enabled: true,
      silence: 'session',
    })
  })

  it('lets an explicit v3 row win over its v2 alias', () => {
    const config = parseConfig({
      types: [
        { kind: 'jobs', enabled: false, silence: 'tab' },
        { kind: 'job-settled', enabled: true, silence: 'session' },
      ],
    })
    expect(kindSettingOf(config.kindSettings, 'job-settled')).toEqual({
      kind: 'job-settled',
      enabled: true,
      silence: 'session',
    })
  })

  it('keeps the startup brief at never silence regardless of a stored row', () => {
    const config = parseConfig({
      types: [{ kind: 'startup', enabled: true, silence: 'session' }],
    })
    expect(kindSettingOf(config.kindSettings, 'startup')).toEqual({
      kind: 'startup',
      enabled: true,
      silence: 'never',
    })
  })

  it('rejects a malformed types row instead of hiding the typo', () => {
    expect(() => parseConfig({ types: [{ kind: 'turn-end', enabled: 'yes' }] })).toThrow(
      /invalid config: types/,
    )
  })
})
