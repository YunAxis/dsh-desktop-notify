// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { describe, expect, it, vi } from 'vitest'
import { createBrowserPreferences } from '../../src/client/browser-preferences.ts'

const BROWSER_KEY = 'dsh-desktop-notify:browser-notifications:v1'
const FOCUS_KEY = 'dsh-desktop-notify:focus-gate:v1'
const SOUND_KEY = 'dsh-desktop-notify:sound:v1'
type PreferenceWindow = Parameters<typeof createBrowserPreferences>[0]

function makeTab(values = new Map<string, string>()) {
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => {
      values.delete(key)
    },
  }
  const window = Object.assign(new EventTarget(), { localStorage: storage })
  const notify = (key: string | null, storageArea: unknown = storage) => {
    window.dispatchEvent(
      Object.assign(new Event('storage'), { key, storageArea, newValue: 'true' }),
    )
  }
  return { window: window as unknown as PreferenceWindow & EventTarget, notify }
}

describe('browser notification choices', () => {
  it('observes a committed opt-out immediately and keeps unsaved choices page-local', () => {
    const values = new Map<string, string>()
    const tab = makeTab(values)
    const prefs = createBrowserPreferences(tab.window)
    expect(prefs.allowsNotifications()).toBe(true)
    values.set(BROWSER_KEY, 'false')
    expect(prefs.allowsNotifications()).toBe(false)
    tab.notify(BROWSER_KEY)
    values.set(BROWSER_KEY, 'true')
    expect(prefs.allowsNotifications()).toBe(false)
    values.set(BROWSER_KEY, 'false')
    vi.spyOn(tab.window.localStorage, 'setItem').mockImplementationOnce(() => {
      throw new Error('quota')
    })
    expect(prefs.set('browserEnabled', true)).toBe('page-only')
    expect(prefs.allowsNotifications()).toBe(true)
    tab.notify(BROWSER_KEY)
    expect(prefs.allowsNotifications()).toBe(false)
    prefs.dispose()
  })

  it('persists only known local sounds and shares them without rewriting the switches', () => {
    const values = new Map([[SOUND_KEY, 'https://example.invalid/track']])
    const first = createBrowserPreferences(makeTab(values).window)
    const tab = makeTab(values)
    const other = createBrowserPreferences(tab.window)
    const changed = vi.fn()
    other.subscribe(changed)
    expect(first.get().sound).toBe('system')
    expect(first.set('sound', 'bell')).toBe('saved')
    expect([...values]).toEqual([[SOUND_KEY, 'bell']])
    tab.notify(SOUND_KEY, {})
    expect(other.get().sound).toBe('system')
    tab.notify(SOUND_KEY)
    tab.notify(SOUND_KEY)
    expect(changed).toHaveBeenCalledOnce()
    expect(other.get().sound).toBe('bell')
    first.set('sound', 'silent')
    tab.window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }))
    expect(other.get().sound).toBe('silent')
    const next = createBrowserPreferences(makeTab(values).window)
    expect(next.get().sound).toBe('silent')
    values.clear()
    tab.notify(null)
    expect(other.get().sound).toBe('system')
    for (const prefs of [first, other, next]) prefs.dispose()
  })

  it('shares a validated clip in the sound slot and replaces it without leaving extra keys', () => {
    const values = new Map<string, string>()
    const owner = createBrowserPreferences(makeTab(values).window)
    const sibling = makeTab(values)
    const other = createBrowserPreferences(sibling.window)
    const clip = `pcm1:${'A'.repeat(1280)}` as const
    owner.set('sound', clip)
    sibling.notify(SOUND_KEY)
    const restored = createBrowserPreferences(makeTab(values).window)
    expect(restored.get().sound).toBe(clip)
    expect(other.get().sound).toBe(clip)
    values.set(SOUND_KEY, clip.slice(0, -1))
    sibling.notify(SOUND_KEY)
    expect(other.get().sound).toBe('system')
    owner.set('sound', 'pulse')
    expect([...values]).toEqual([[SOUND_KEY, 'pulse']])
    for (const store of [owner, other, restored]) store.dispose()
  })

  it('keeps a failed sound choice on this page until retry or explicit storage change', () => {
    const tab = makeTab()
    const prefs = createBrowserPreferences(tab.window)
    vi.spyOn(tab.window.localStorage, 'setItem').mockImplementationOnce(() => {
      throw new Error('quota')
    })
    expect(prefs.set('sound', 'drop')).toBe('page-only')
    tab.window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }))
    expect(prefs.get().sound).toBe('drop')
    expect(prefs.getPageOnly().sound).toBe(true)
    expect(prefs.set('sound', 'drop')).toBe('saved')
    expect(prefs.getPageOnly().sound).toBe(false)
    prefs.dispose()
  })

  it('saves independent switches, updates this tab immediately, and shares only same-site profile storage', () => {
    const values = new Map<string, string>()
    const first = createBrowserPreferences(makeTab(values).window)
    const siblingTab = makeTab(values)
    const sibling = createBrowserPreferences(siblingTab.window)
    const independent = createBrowserPreferences(makeTab().window)
    const listener = vi.fn()
    const off = first.subscribe(listener)
    expect(first.get()).toEqual({
      browserEnabled: true,
      focusGateEnabled: undefined,
      sound: 'system',
    })
    expect(first.set('browserEnabled', false)).toBe('saved')
    expect(listener).toHaveBeenCalledExactlyOnceWith({
      browserEnabled: false,
      focusGateEnabled: undefined,
      sound: 'system',
    })
    expect(sibling.set('focusGateEnabled', false)).toBe('saved')
    siblingTab.notify(BROWSER_KEY, {})
    expect(sibling.get()).toEqual({
      browserEnabled: true,
      focusGateEnabled: false,
      sound: 'system',
    })
    siblingTab.notify(BROWSER_KEY)
    expect(sibling.get()).toEqual({
      browserEnabled: false,
      focusGateEnabled: false,
      sound: 'system',
    })
    expect(independent.get()).toEqual({
      browserEnabled: true,
      focusGateEnabled: undefined,
      sound: 'system',
    })
    const reloaded = createBrowserPreferences(makeTab(values).window)
    expect(reloaded.get()).toEqual(sibling.get())
    off()
    first.set('browserEnabled', true)
    expect(listener).toHaveBeenCalledOnce()
    for (const prefs of [first, sibling, independent, reloaded]) prefs.dispose()
  })

  it('preserves an existing explicit on choice and clears only the focus field on reset', () => {
    const values = new Map([
      [BROWSER_KEY, 'false'],
      [FOCUS_KEY, 'true'],
    ])
    const first = createBrowserPreferences(makeTab(values).window)
    const otherTab = makeTab(values)
    const second = createBrowserPreferences(otherTab.window)
    expect(first.get()).toEqual({ browserEnabled: false, focusGateEnabled: true, sound: 'system' })
    expect(first.resetFocusGate()).toBe('saved')
    expect(values.has(FOCUS_KEY)).toBe(false)
    expect(first.get()).toEqual({
      browserEnabled: false,
      focusGateEnabled: undefined,
      sound: 'system',
    })
    otherTab.notify(FOCUS_KEY)
    expect(second.get()).toEqual(first.get())
    first.dispose()
    second.dispose()
  })

  it('allows a failed reset to apply on this page and be retried', () => {
    const values = new Map([[FOCUS_KEY, 'false']])
    const { window } = makeTab(values)
    const remove = vi.spyOn(window.localStorage, 'removeItem').mockImplementationOnce(() => {
      throw new Error('failed')
    })
    const preferences = createBrowserPreferences(window)
    expect(preferences.resetFocusGate()).toBe('page-only')
    expect(preferences.get().focusGateEnabled).toBeUndefined()
    expect(preferences.getPageOnly().focusGateEnabled).toBe(true)
    expect(values.get(FOCUS_KEY)).toBe('false')
    expect(preferences.resetFocusGate()).toBe('saved')
    expect(preferences.getPageOnly().focusGateEnabled).toBe(false)
    expect(values.has(FOCUS_KEY)).toBe(false)
    remove.mockRestore()
    preferences.dispose()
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
      focusGateEnabled: undefined,
      sound: 'system',
    })
    prefs.dispose()
    values.set(BROWSER_KEY, 'false')
    tab.notify(BROWSER_KEY)
    expect(listener).toHaveBeenCalledOnce()
    expect(prefs.get().browserEnabled).toBe(true)
  })

  it('reconciles committed choices on cached page restore without discarding a page-only choice', () => {
    const values = new Map<string, string>()
    const tab = makeTab(values)
    const prefs = createBrowserPreferences(tab.window)
    const write = vi.spyOn(tab.window.localStorage, 'setItem').mockImplementationOnce(() => {
      throw new Error('not writable')
    })
    expect(prefs.set('focusGateEnabled', false)).toBe('page-only')
    values.set(BROWSER_KEY, 'false')
    values.set(FOCUS_KEY, 'true')
    tab.window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }))
    expect(prefs.get()).toEqual({ browserEnabled: false, focusGateEnabled: false, sound: 'system' })
    expect(prefs.getPageOnly().focusGateEnabled).toBe(true)
    tab.notify(FOCUS_KEY)
    expect(prefs.get().focusGateEnabled).toBe(true)
    expect(prefs.getPageOnly().focusGateEnabled).toBe(false)
    write.mockRestore()
    prefs.dispose()
  })

  it('keeps an in-memory choice without claiming it was saved when storage is denied', () => {
    const disabled = Object.defineProperty(new EventTarget(), 'localStorage', {
      get() {
        throw new Error('storage disabled')
      },
    }) as unknown as PreferenceWindow
    const prefs = createBrowserPreferences(disabled)
    expect(prefs.set('browserEnabled', false)).toBe('page-only')
    expect(prefs.get()).toEqual({
      browserEnabled: false,
      focusGateEnabled: undefined,
      sound: 'system',
    })
    expect(prefs.getPageOnly()).toEqual({
      browserEnabled: true,
      focusGateEnabled: false,
      sound: false,
    })
    const reset = createBrowserPreferences(disabled)
    expect(reset.get().browserEnabled).toBe(true)
    prefs.dispose()
    reset.dispose()
  })
})
