// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/** Notification choices owned by this browser profile and origin. */
export interface BrowserPreferences {
  readonly browserEnabled: boolean
  /** `undefined` inherits the host default without writing to this browser. */
  readonly focusGateEnabled: boolean | undefined
}

export type PageOnlyPreferences = Readonly<Record<keyof BrowserPreferences, boolean>>
type SaveResult = 'saved' | 'page-only'

export interface BrowserPreferencesStore {
  get(): BrowserPreferences
  getPageOnly(): PageOnlyPreferences
  set(field: keyof BrowserPreferences, value: boolean): SaveResult
  resetFocusGate(): SaveResult
  subscribe(listener: (value: BrowserPreferences) => void): () => void
  dispose(): void
}

const KEYS = {
  browserEnabled: 'dsh-desktop-notify:browser-notifications:v1',
  focusGateEnabled: 'dsh-desktop-notify:focus-gate:v1',
} as const

type PreferenceWindow = Pick<Window, 'localStorage' | 'addEventListener' | 'removeEventListener'>

function storedBoolean(value: string | null): boolean | undefined {
  return value === 'true' ? true : value === 'false' ? false : undefined
}

/** Same-origin tabs read committed values; unavailable storage leaves a page-local choice. */
export function createBrowserPreferences(window: PreferenceWindow): BrowserPreferencesStore {
  const listeners = new Set<(value: BrowserPreferences) => void>()
  const read = (field: keyof BrowserPreferences): boolean | undefined => {
    try {
      return storedBoolean(window.localStorage.getItem(KEYS[field]))
    } catch {
      return undefined
    }
  }
  let value: BrowserPreferences = {
    browserEnabled: read('browserEnabled') ?? true,
    focusGateEnabled: read('focusGateEnabled'),
  }
  let pageOnly: PageOnlyPreferences = { browserEnabled: false, focusGateEnabled: false }
  const update = (next: BrowserPreferences, unsaved: PageOnlyPreferences): void => {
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
      if (event.key === KEYS.browserEnabled || event.key === null) {
        next.browserEnabled = storedBoolean(storage.getItem(KEYS.browserEnabled)) ?? true
        unsaved.browserEnabled = false
      }
      if (event.key === KEYS.focusGateEnabled || event.key === null) {
        next.focusGateEnabled = storedBoolean(storage.getItem(KEYS.focusGateEnabled))
        unsaved.focusGateEnabled = false
      }
      update(next, unsaved)
    } catch {
      // A denied read does not replace an existing page-only choice.
    }
  }
  const save = (field: keyof BrowserPreferences, next: boolean | undefined): SaveResult => {
    let result: SaveResult = 'saved'
    try {
      const storage = window.localStorage
      if (next === undefined) storage.removeItem(KEYS[field])
      else storage.setItem(KEYS[field], String(next))
    } catch {
      result = 'page-only'
    }
    const preferences =
      field === 'focusGateEnabled'
        ? { ...value, focusGateEnabled: next }
        : { ...value, browserEnabled: next ?? true }
    update(preferences, { ...pageOnly, [field]: result === 'page-only' })
    return result
  }
  window.addEventListener('storage', sync)
  return {
    get: () => value,
    getPageOnly: () => pageOnly,
    set: save,
    resetFocusGate: () => save('focusGateEnabled', undefined),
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
