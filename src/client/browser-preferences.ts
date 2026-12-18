// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/** Notification choices owned by this browser profile and origin. */
export interface BrowserPreferences {
  readonly browserEnabled: boolean
  readonly focusGateEnabled: boolean
}

export interface BrowserPreferencesStore {
  get(): BrowserPreferences
  getPageOnly(): BrowserPreferences
  set(field: keyof BrowserPreferences, value: boolean): 'saved' | 'page-only'
  subscribe(listener: (value: BrowserPreferences) => void): () => void
  dispose(): void
}

const KEYS = {
  browserEnabled: 'dsh-desktop-notify:browser-notifications:v1',
  focusGateEnabled: 'dsh-desktop-notify:focus-gate:v1',
} as const

type PreferenceWindow = Pick<Window, 'localStorage' | 'addEventListener' | 'removeEventListener'>

/** Same-origin tabs read committed values; unavailable storage leaves a page-local choice. */
export function createBrowserPreferences(window: PreferenceWindow): BrowserPreferencesStore {
  const listeners = new Set<(value: BrowserPreferences) => void>()
  const read = (field: keyof BrowserPreferences, fallback: boolean): boolean => {
    try {
      return window.localStorage.getItem(KEYS[field]) !== 'false'
    } catch {
      return fallback
    }
  }
  let value: BrowserPreferences = {
    browserEnabled: read('browserEnabled', true),
    focusGateEnabled: read('focusGateEnabled', true),
  }
  let pageOnly: BrowserPreferences = { browserEnabled: false, focusGateEnabled: false }
  const update = (next: BrowserPreferences, unsaved: BrowserPreferences): void => {
    if (
      next.browserEnabled === value.browserEnabled &&
      next.focusGateEnabled === value.focusGateEnabled &&
      unsaved.browserEnabled === pageOnly.browserEnabled &&
      unsaved.focusGateEnabled === pageOnly.focusGateEnabled
    )
      return
    value = next
    pageOnly = unsaved
    for (const listener of listeners) listener(value)
  }
  const sync = (event: StorageEvent): void => {
    try {
      const storage = window.localStorage
      if (event.storageArea !== storage) return
      // Independent keys prevent tabs from overwriting unrelated choices.
      const next = { ...value }
      const unsaved = { ...pageOnly }
      for (const field of ['browserEnabled', 'focusGateEnabled'] as const) {
        if (event.key !== KEYS[field] && event.key !== null) continue
        next[field] = storage.getItem(KEYS[field]) !== 'false'
        unsaved[field] = false
      }
      update(next, unsaved)
    } catch {
      // A denied read does not replace an existing page-only choice.
    }
  }
  window.addEventListener('storage', sync)
  return {
    get: () => value,
    getPageOnly: () => pageOnly,
    set(field, next) {
      let result: 'saved' | 'page-only' = 'saved'
      try {
        window.localStorage.setItem(KEYS[field], String(next))
      } catch {
        result = 'page-only'
      }
      update({ ...value, [field]: next }, { ...pageOnly, [field]: result === 'page-only' })
      return result
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    dispose() {
      window.removeEventListener('storage', sync)
      listeners.clear()
    },
  }
}
