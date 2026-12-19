// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { RECEIVER_ID_PATTERN } from '../shared/contract.ts'

const STORAGE_KEY = 'dsh-desktop-notify:receiver:v1'

type ReceiverWindow = Pick<
  Window,
  'localStorage' | 'crypto' | 'addEventListener' | 'removeEventListener'
>

function read(storage: Storage): string | undefined {
  const value = storage.getItem(STORAGE_KEY)
  return value !== null && RECEIVER_ID_PATTERN.test(value) ? value : undefined
}

/** Same profile and origin share a receiver. Without storage each page stands alone. */
export function createReceiver(window: ReceiverWindow, onChange: () => void) {
  let value: string | undefined
  try {
    const storage = window.localStorage
    value = read(storage)
    if (value === undefined) {
      const bytes = window.crypto.getRandomValues(new Uint8Array(16))
      const id = `r_${Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')}`
      storage.setItem(STORAGE_KEY, id)
      value = read(storage)
    }
  } catch {
    // A blocked seed is not permanent. A later committed storage value can
    // still establish a group without retaining the rejected candidate.
  }

  const refresh = (event?: StorageEvent): void => {
    let next: string | undefined
    try {
      const storage = window.localStorage
      if (event !== undefined && event.storageArea !== storage) return
      // Read the latest committed value; never apply a delayed event payload,
      // reuse an unreadable ID, or reseed after the user clears site storage.
      next = read(storage)
    } catch {
      next = undefined
    }
    if (next === value) return
    value = next
    onChange()
  }
  const sync = (event: StorageEvent): void => {
    if (event.key === STORAGE_KEY || event.key === null) refresh(event)
  }
  const restore = (event: PageTransitionEvent): void => {
    if (event.persisted) refresh()
  }
  window.addEventListener('storage', sync)
  window.addEventListener('pageshow', restore)
  return {
    current: () => value,
    dispose() {
      window.removeEventListener('storage', sync)
      window.removeEventListener('pageshow', restore)
    },
  }
}
