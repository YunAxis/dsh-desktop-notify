// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { describe, expect, it } from 'vitest'
import {
  DEFAULT_KIND_SETTINGS,
  isFixedNeverSilence,
  kindSettingOf,
  NOTIFICATION_KINDS,
  normalizeKindSettings,
} from '../../src/shared/kinds.ts'

describe('notification kinds', () => {
  it('offers the question and denied rows the v2 profile used', () => {
    expect(NOTIFICATION_KINDS).toContain('question')
    expect(NOTIFICATION_KINDS).toContain('denied')
    expect(new Set(NOTIFICATION_KINDS).size).toBe(NOTIFICATION_KINDS.length)
  })

  it('ignores inherited property names in legacy rows', () => {
    const rows = ['constructor', 'toString', '__proto__'].map((kind) => ({ kind }))
    expect(normalizeKindSettings(rows)).toEqual(DEFAULT_KIND_SETTINGS)
  })

  it('maps the v2 ask row to the question kind, not to approval', () => {
    const settings = normalizeKindSettings([{ kind: 'ask', enabled: false }])
    expect(kindSettingOf(settings, 'question').enabled).toBe(false)
    expect(kindSettingOf(settings, 'approval-asked').enabled).toBe(true)
  })

  it('uses the last row within each generation without changing the canonical order', () => {
    const settings = normalizeKindSettings(
      [
        { kind: 'question', enabled: false, silence: 'never' },
        { kind: 'ask', enabled: true, silence: 'tab' },
        { kind: 'jobs', enabled: false, silence: 'never' },
        { kind: 'question', silence: 'invalid' },
        { kind: 'jobs', enabled: true },
        { kind: 'ask', enabled: false, silence: 'never' },
      ],
      'tab',
    )

    expect(settings.map((row) => row.kind)).toEqual(NOTIFICATION_KINDS)
    expect(kindSettingOf(settings, 'question')).toEqual({
      kind: 'question',
      enabled: true,
      silence: 'tab',
    })
    expect(kindSettingOf(settings, 'job-settled')).toEqual({
      kind: 'job-settled',
      enabled: true,
      silence: 'tab',
    })
  })

  it('maps the v2 denied row to the denied kind', () => {
    const settings = normalizeKindSettings([{ kind: 'denied', enabled: false }])
    expect(kindSettingOf(settings, 'denied').enabled).toBe(false)
  })

  it('exposes Ralph and Timeline as independently configurable kinds', () => {
    expect(DEFAULT_KIND_SETTINGS).toEqual(
      expect.arrayContaining([
        { kind: 'ralph', enabled: true, silence: 'session' },
        { kind: 'timeline', enabled: true, silence: 'session' },
      ]),
    )
    const settings = normalizeKindSettings([{ kind: 'ralph', enabled: false, silence: 'never' }])
    expect(kindSettingOf(settings, 'ralph')).toMatchObject({ enabled: false, silence: 'never' })
    expect(kindSettingOf(settings, 'timeline')).toMatchObject({ enabled: true, silence: 'session' })
  })

  it('keeps the startup brief fixed to never silence', () => {
    expect(isFixedNeverSilence('startup')).toBe(true)
    expect(isFixedNeverSilence('question')).toBe(false)
    const settings = normalizeKindSettings([{ kind: 'startup', enabled: true, silence: 'tab' }])
    expect(kindSettingOf(settings, 'startup').silence).toBe('never')
    expect(kindSettingOf(settings, 'question').silence).toBe('session')
  })
})
