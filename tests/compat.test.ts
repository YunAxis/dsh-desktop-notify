// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { satisfies } from 'semver'
import { describe, expect, it } from 'vitest'
import { isSupportedDshVersion } from '../src/host/compat.ts'
import { SUPPORTED_DSH_RANGE } from '../src/shared/version.ts'

describe('DSH compatibility range', () => {
  it('accepts both bounds and prereleases within the supported range', () => {
    for (const version of [
      '0.2.2-rc.2',
      '0.2.2-rc.5',
      '0.2.2',
      '0.2.3',
      '0.2.3-rc.1',
      '0.2.4',
      '0.3.0-alpha.1',
      '0.3.0-rc.1',
      '0.3.0-rc.2',
      '0.3.0-rc.3',
      '0.3.0-rc.4',
      '0.3.0',
      '0.3.1-rc.1',
      '0.3.1',
      '0.3.2',
      '0.4.0-rc.1',
      '0.4.0-rc.2',
      '0.4.0',
      '0.5.0-rc.1',
      '0.5.0',
    ]) {
      expect(isSupportedDshVersion(version), version).toBe(true)
    }
  })

  it('rejects versions outside the window', () => {
    for (const version of [
      '0.2.2-rc.1',
      '0.2.1',
      '0.5.1-rc.1',
      '0.5.1',
      '1.0.0',
      'not-a-version',
      '',
    ]) {
      expect(isSupportedDshVersion(version), version).toBe(false)
    }
  })

  it('matches package.json engines.dsh', async () => {
    const { readFile } = await import('node:fs/promises')
    const { join } = await import('node:path')
    const manifest = JSON.parse(
      await readFile(join(import.meta.dirname, '..', 'package.json'), 'utf8'),
    ) as { engines?: { dsh?: string } }
    expect(manifest.engines?.dsh).toBe(SUPPORTED_DSH_RANGE)
  })

  it('declares both Node LTS baselines', async () => {
    const { readFile } = await import('node:fs/promises')
    const { join } = await import('node:path')
    const manifest = JSON.parse(
      await readFile(join(import.meta.dirname, '..', 'package.json'), 'utf8'),
    ) as { engines?: { node?: string } }
    const range = manifest.engines?.node ?? ''
    expect(range).toBe('^24.9.0 || >=26.0.0')
    for (const version of ['24.9.0', '24.22.3', '24.24.0', '26.0.0', '26.15.0', '27.0.0']) {
      expect(satisfies(version, range), version).toBe(true)
    }
    for (const version of ['24.8.9', '25.0.0']) {
      expect(satisfies(version, range), version).toBe(false)
    }
  })
})
