// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { describe, expect, it, vi } from 'vitest'
import type { BrowserPreferencesStore } from '../../src/client/browser-preferences.ts'
import type { ClientContext, SlotRegisterOptions } from '../../src/client/dsh-ctx.ts'
import { createPagePipeline } from '../../src/client/page-pipeline.ts'
import { applyKindPatch, type ReactLike, registerSettingsUi } from '../../src/client/settings-ui.ts'
import { desktopNativeHint } from '../../src/client/settings-ui-copy.ts'
import {
  deriveFirefoxCompatibility,
  deriveSettingsView,
} from '../../src/client/settings-ui-model.ts'
import type { FirefoxPrefSnapshot } from '../../src/shared/contract.ts'
import { normalizeKindSettings } from '../../src/shared/kinds.ts'

function fakeReact(): ReactLike {
  return {
    createElement: vi.fn(() => ({})),
    useState: vi.fn(),
    useEffect: vi.fn(),
    useRef: vi.fn(),
  }
}

const browserPreferences: BrowserPreferencesStore = {
  get: () => ({ browserEnabled: true, focusGateEnabled: true, sound: 'system' }),
  getPageOnly: () => ({ browserEnabled: false, focusGateEnabled: false, sound: false }),
  set: () => 'saved',
  resetFocusGate: () => 'saved',
  subscribe: () => () => undefined,
  dispose: () => undefined,
}

function fakeContext(withSlots: boolean): {
  readonly ctx: ClientContext
  readonly registered: SlotRegisterOptions[]
} {
  const registered: SlotRegisterOptions[] = []
  const slots = withSlots
    ? {
        inject: (_key: string, callback: () => unknown) => callback(),
        register: (options: SlotRegisterOptions) => {
          registered.push(options)
          return {}
        },
      }
    : undefined
  return {
    ctx: {
      effect: (execute) => {
        execute()
        return () => undefined
      },
      get: () => undefined,
      on: () => () => undefined,
      configForms: {
        get: () => ({
          getSnapshot: () => ({ status: 'ready', value: {}, writable: true }),
          subscribe: () => () => undefined,
          set: async () => true,
        }),
      },
      ...(slots === undefined ? {} : { slots }),
    },
    registered,
  }
}

const unconfiguredFirefox: FirefoxPrefSnapshot = {
  available: true,
  local: true,
  writable: true,
  profile: null,
  configured: false,
  managed: false,
  value: null,
  reason: null,
}

describe('settings status', () => {
  it('only explains durable clicks on the local Windows desktop and links unavailable notifications to system settings', () => {
    const local = { access: 'local', native: 'ready' } as const
    expect(desktopNativeHint(false, local, true)).toBeUndefined()
    expect(desktopNativeHint(true, null, true)).toBeUndefined()
    expect(desktopNativeHint(true, { ...local, access: 'remote' }, true)).toBeUndefined()
    expect(desktopNativeHint(true, { ...local, native: 'blocked' }, true)).toBeUndefined()
    expect(desktopNativeHint(true, local, false)?.zh).toContain('退出')
    expect(desktopNativeHint(true, { ...local, native: 'unavailable' }, true)?.zh).toContain(
      'Windows 设置',
    )
    expect(desktopNativeHint(true, { ...local, native: 'unavailable' }, false)?.en).toContain(
      'reopen',
    )
  })

  it('reports Firefox management separately from browser permission and host configuration', () => {
    const checking = deriveFirefoxCompatibility(true, null)
    const pending = deriveFirefoxCompatibility(true, unconfiguredFirefox)
    const configured = deriveFirefoxCompatibility(true, {
      ...unconfiguredFirefox,
      configured: true,
    })
    const manual = deriveFirefoxCompatibility(true, {
      ...unconfiguredFirefox,
      local: false,
      writable: false,
      reason: 'remote',
    })
    expect(deriveFirefoxCompatibility(false, unconfiguredFirefox)).toBe('not-applicable')
    expect([checking, pending, configured, manual]).toEqual([
      'checking',
      'needs-setup',
      'configured',
      'manual',
    ])
  })

  it('derives the host switches from host values and write authority only', () => {
    const snapshot = {
      status: 'ready' as const,
      writable: true,
      value: { browser: false, native: true, apiEnabled: false },
    }
    expect(
      deriveSettingsView({ snapshot, incoming: snapshot, optimistic: { browser: true } }),
    ).toMatchObject({ browserOn: true, nativeOn: true, writable: true, apiOn: false })
    expect(
      deriveSettingsView({
        snapshot,
        incoming: { status: 'unavailable', writable: false },
        optimistic: {},
      }),
    ).toMatchObject({ browserOn: false, nativeOn: true, writable: false })
  })
})

describe('settings page registration', () => {
  it('registers the bundle configuration seat under the package name', () => {
    const test = fakeContext(true)
    expect(
      registerSettingsUi(test.ctx, {
        react: fakeReact(),
        browserPreferences,
        previewSound: vi.fn(),
        pipeline: createPagePipeline(),
      }),
    ).toBe(true)
    expect(test.registered).toEqual([
      {
        name: 'plugins.bundle.config',
        key: '@yunaxis/dsh-desktop-notify',
        locale: 'dsh-desktop-notify',
      },
    ])
  })

  it('stays out of the way when the shell has no slots', () => {
    const test = fakeContext(false)
    expect(
      registerSettingsUi(test.ctx, {
        react: fakeReact(),
        browserPreferences,
        previewSound: vi.fn(),
        pipeline: createPagePipeline(),
      }),
    ).toBe(false)
  })

  it('patches one kind without mutating or dropping the others', () => {
    const before = normalizeKindSettings(undefined)
    const after = applyKindPatch(before, 'turn-end', { enabled: false, silence: 'tab' })
    expect(after).toHaveLength(before.length)
    expect(after.find((row) => row.kind === 'turn-end')).toEqual({
      kind: 'turn-end',
      enabled: false,
      silence: 'tab',
    })
    expect(before.find((row) => row.kind === 'turn-end')?.enabled).toBe(true)
    expect(after.find((row) => row.kind === 'job-settled')).toEqual(
      before.find((row) => row.kind === 'job-settled'),
    )
  })
})
