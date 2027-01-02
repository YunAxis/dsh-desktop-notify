// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { describe, expect, it } from 'vitest'
import { buildSelfCheck, type SelfCheckInput } from '../../src/host/self-check.ts'

const good: SelfCheckInput = {
  version: '3.0.0-rc.10',
  dshVersion: '0.2.2-rc.5',
  tokenDegraded: false,
  routeCount: 10,
  expectedRoutes: 10,
  swAsset: true,
  nativeBackend: 'win32-toast',
  nativeAvailable: true,
  entryReady: true,
}

describe('buildSelfCheck', () => {
  it('passes when every fact is healthy', () => {
    const result = buildSelfCheck(good)
    expect(result.ok).toBe(true)
    expect(result.checks.map((check) => check.name)).toEqual([
      'version',
      'dsh-version',
      'token-key',
      'routes',
      'service-worker',
      'native',
      'entry-url',
    ])
  })

  it('fails on a degraded key or a missing worker', () => {
    expect(buildSelfCheck({ ...good, tokenDegraded: true }).ok).toBe(false)
    expect(buildSelfCheck({ ...good, swAsset: false }).ok).toBe(false)
    expect(buildSelfCheck({ ...good, routeCount: 9 }).ok).toBe(false)
  })

  it('reports optional capability gaps without failing the whole check', () => {
    const result = buildSelfCheck({
      ...good,
      dshVersion: 'unknown',
      nativeBackend: 'none',
      nativeAvailable: false,
      entryReady: false,
    })
    expect(result.ok).toBe(true)
    expect(result.checks.find((check) => check.name === 'native')?.ok).toBe(false)
    expect(result.checks.find((check) => check.name === 'entry-url')?.ok).toBe(false)
  })

  it('fails a known DSH version without route-level auth', () => {
    const result = buildSelfCheck({ ...good, dshVersion: '0.2.2-rc.1' })
    expect(result.ok).toBe(false)
    expect(result.checks.find((check) => check.name === 'dsh-version')?.ok).toBe(false)
  })

  it('accepts supported DSH releases and release candidates', () => {
    for (const dshVersion of [
      '0.3.0-rc.1',
      '0.3.0-rc.2',
      '0.3.0-rc.3',
      '0.3.0-rc.4',
      '0.3.0',
      '0.3.1',
      '0.3.2',
      '0.4.0-rc.2',
      '0.5.0',
    ]) {
      const result = buildSelfCheck({ ...good, dshVersion })
      expect(result.ok, dshVersion).toBe(true)
      expect(result.checks.find((check) => check.name === 'dsh-version')?.ok).toBe(true)
    }
  })

  it('fails a DSH version above the declared ceiling', () => {
    const result = buildSelfCheck({ ...good, dshVersion: '0.5.1' })
    expect(result.ok).toBe(false)
    expect(result.checks.find((check) => check.name === 'dsh-version')?.ok).toBe(false)
  })
})
