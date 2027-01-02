// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { type CustomSound, isCustomSound } from './custom-sound.ts'
import { PRESETS } from './sound-presets.ts'

export const BROWSER_SOUNDS = ['silent', 'system', ...PRESETS] as const
export type BrowserSound = (typeof BROWSER_SOUNDS)[number] | CustomSound
export type BrowserSwitch = 'browserEnabled' | 'focusGateEnabled'

/** Notification choices owned by this browser profile and origin. */
export interface BrowserPreferences {
  readonly browserEnabled: boolean
  /** `undefined` inherits the host default without writing to this browser. */
  readonly focusGateEnabled: boolean | undefined
  readonly sound: BrowserSound
}

export type PageOnlyPreferences = Readonly<Record<keyof BrowserPreferences, boolean>>
type SaveResult = 'saved' | 'page-only'

export interface BrowserPreferencesStore {
  get(): BrowserPreferences
  getPageOnly(): PageOnlyPreferences
  set<K extends keyof BrowserPreferences>(
    field: K,
    value: NonNullable<BrowserPreferences[K]>,
  ): SaveResult
  resetFocusGate(): SaveResult
  subscribe(listener: (value: BrowserPreferences) => void): () => void
  dispose(): void
}

const KEYS = {
  browserEnabled: 'dsh-desktop-notify:browser-notifications:v1',
  focusGateEnabled: 'dsh-desktop-notify:focus-gate:v1',
  sound: 'dsh-desktop-notify:sound:v1',
} as const satisfies Record<keyof BrowserPreferences, string>

const FIELDS = Object.keys(KEYS) as (keyof BrowserPreferences)[]
const SAVED: PageOnlyPreferences = { browserEnabled: false, focusGateEnabled: false, sound: false }

type PreferenceWindow = Pick<Window, 'localStorage' | 'addEventListener' | 'removeEventListener'>

function storedBoolean(value: string | null): boolean | undefined {
  return value === 'true' ? true : value === 'false' ? false : undefined
}

function storedSound(value: string | null): BrowserSound {
  if (isCustomSound(value)) return value
  return BROWSER_SOUNDS.find((sound) => sound === value) ?? 'system'
}

function initialPreferences(window: PreferenceWindow): BrowserPreferences {
  const read = (field: keyof BrowserPreferences): string | null => {
    try {
      return window.localStorage.getItem(KEYS[field])
    } catch {
      return null
    }
  }
  return {
    browserEnabled: storedBoolean(read('browserEnabled')) ?? true,
    focusGateEnabled: storedBoolean(read('focusGateEnabled')),
    sound: storedSound(read('sound')),
  }
}

/** Same-origin tabs read committed values; unavailable storage leaves a page-local choice. */
export function createBrowserPreferences(
  window: PreferenceWindow,
): BrowserPreferencesStore & { allowsNotifications(): boolean } {
  const listeners = new Set<(value: BrowserPreferences) => void>()
  let value = initialPreferences(window)
  let pageOnly = SAVED
  const update = (next: BrowserPreferences, unsaved: PageOnlyPreferences): void => {
    if (FIELDS.every((key) => next[key] === value[key] && unsaved[key] === pageOnly[key])) return
    value = next
    pageOnly = unsaved
    for (const listener of listeners) listener(value)
  }
  const sync = (event?: StorageEvent): void => {
    const key = event?.key ?? null
    if (key !== null && !FIELDS.some((field) => key === KEYS[field])) return
    try {
      const storage = window.localStorage
      if (event !== undefined && event.storageArea !== storage) return
      // A restored page rereads committed settings without overwriting the
      // page-only choices it still owns. A specific storage event can replace them.
      const readKey = (field: keyof BrowserPreferences): boolean =>
        (key === KEYS[field] || key === null) && (event !== undefined || !pageOnly[field])
      const next = { ...value }
      const unsaved = { ...pageOnly }
      if (readKey('browserEnabled')) {
        next.browserEnabled = storedBoolean(storage.getItem(KEYS.browserEnabled)) ?? true
        unsaved.browserEnabled = false
      }
      if (readKey('focusGateEnabled')) {
        next.focusGateEnabled = storedBoolean(storage.getItem(KEYS.focusGateEnabled))
        unsaved.focusGateEnabled = false
      }
      if (readKey('sound')) {
        next.sound = storedSound(storage.getItem(KEYS.sound))
        unsaved.sound = false
      }
      update(next, unsaved)
    } catch {
      // A denied read does not replace an existing page-only choice.
    }
  }
  const restore = (event: PageTransitionEvent): void => {
    if (event.persisted) sync()
  }
  const save = <K extends keyof BrowserPreferences>(
    field: K,
    next: BrowserPreferences[K],
  ): SaveResult => {
    let result: SaveResult = 'saved'
    try {
      const storage = window.localStorage
      if (next === undefined) storage.removeItem(KEYS[field])
      else storage.setItem(KEYS[field], String(next))
    } catch {
      result = 'page-only'
    }
    update({ ...value, [field]: next }, { ...pageOnly, [field]: result === 'page-only' })
    return result
  }
  window.addEventListener('storage', sync)
  window.addEventListener('pageshow', restore)
  return {
    get: () => value,
    getPageOnly: () => pageOnly,
    // A queued storage event can trail a click or a display. Check only the
    // consent key at the side effect, without turning an unseen opt-in into
    // permission or overriding an explicit page-only choice.
    allowsNotifications() {
      if (!value.browserEnabled || pageOnly.browserEnabled) return value.browserEnabled
      try {
        return window.localStorage.getItem(KEYS.browserEnabled) !== 'false'
      } catch {
        return value.browserEnabled
      }
    },
    set: save,
    resetFocusGate: () => save('focusGateEnabled', undefined),
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    dispose() {
      window.removeEventListener('storage', sync)
      window.removeEventListener('pageshow', restore)
      listeners.clear()
    },
  }
}
