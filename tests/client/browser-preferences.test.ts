// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { describe, expect, it, vi } from 'vitest'
import { createBrowserPreferences } from '../../src/client/browser-preferences.ts'

const BROWSER_KEY = 'dsh-desktop-notify:browser-notifications:v1'
const FOCUS_KEY = 'dsh-desktop-notify:focus-gate:v1'
type PreferenceWindow = Parameters<typeof createBrowserPreferences>[0]

function makeTab(values = new Map<string, string>()) {
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
  }
  const window = Object.assign(new EventTarget(), { localStorage: storage })
  const notify = (key: string | null, storageArea: unknown = storage) => {
    window.dispatchEvent(
      Object.assign(new Event('storage'), { key, storageArea, newValue: 'true' }),
    )
  }
  return { window: window as unknown as PreferenceWindow, notify }
}

describe('browser notification choices', () => {
  it('saves independent switches, updates this tab immediately, and shares only same-site profile storage', () => {
    const values = new Map<string, string>()
    const first = createBrowserPreferences(makeTab(values).window)
    const siblingTab = makeTab(values)
    const sibling = createBrowserPreferences(siblingTab.window)
    const independent = createBrowserPreferences(makeTab().window)
    const listener = vi.fn()
    const off = first.subscribe(listener)
    expect(first.get()).toEqual({ browserEnabled: true, focusGateEnabled: true })
    expect(first.set('browserEnabled', false)).toBe('saved')
    expect(listener).toHaveBeenCalledExactlyOnceWith({
      browserEnabled: false,
      focusGateEnabled: true,
    })
    expect(sibling.set('focusGateEnabled', false)).toBe('saved')
    siblingTab.notify(BROWSER_KEY, {})
    expect(sibling.get()).toEqual({ browserEnabled: true, focusGateEnabled: false })
    siblingTab.notify(BROWSER_KEY)
    expect(sibling.get()).toEqual({ browserEnabled: false, focusGateEnabled: false })
    expect(independent.get()).toEqual({ browserEnabled: true, focusGateEnabled: true })
    const reloaded = createBrowserPreferences(makeTab(values).window)
    expect(reloaded.get()).toEqual(sibling.get())
    off()
    first.set('browserEnabled', true)
    expect(listener).toHaveBeenCalledOnce()
    for (const prefs of [first, sibling, independent, reloaded]) prefs.dispose()
  })

  it('reads committed values, resets on clearing storage, and detaches on disposal', () => {
    const values = new Map([
      [BROWSER_KEY, 'false'],
      [FOCUS_KEY, 'false'],
    ])
    const tab = makeTab(values)
    const prefs = createBrowserPreferences(tab.window)
    const listener = vi.fn()
    prefs.subscribe(listener)
    values.clear()
    tab.notify(null)
    expect(listener).toHaveBeenCalledExactlyOnceWith({
      browserEnabled: true,
      focusGateEnabled: true,
    })
    prefs.dispose()
    values.set(BROWSER_KEY, 'false')
    tab.notify(BROWSER_KEY)
    expect(listener).toHaveBeenCalledOnce()
    expect(prefs.get().browserEnabled).toBe(true)
  })

  it('keeps an in-memory choice without claiming it was saved when storage is denied', () => {
    const disabled = Object.defineProperty(new EventTarget(), 'localStorage', {
      get() {
        throw new Error('storage disabled')
      },
    }) as unknown as PreferenceWindow
    const prefs = createBrowserPreferences(disabled)
    expect(prefs.set('browserEnabled', false)).toBe('page-only')
    expect(prefs.get()).toEqual({ browserEnabled: false, focusGateEnabled: true })
    expect(prefs.getPageOnly()).toEqual({ browserEnabled: true, focusGateEnabled: false })
    const reset = createBrowserPreferences(disabled)
    expect(reset.get().browserEnabled).toBe(true)
    prefs.dispose()
    reset.dispose()
  })
})
