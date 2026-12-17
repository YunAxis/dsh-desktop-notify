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
  let storage: Storage
  let value: string | undefined
  try {
    storage = window.localStorage
    value = read(storage)
    if (value === undefined) {
      const bytes = window.crypto.getRandomValues(new Uint8Array(16))
      const id = `r_${Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')}`
      storage.setItem(STORAGE_KEY, id)
      value = read(storage)
    }
  } catch {
    return { current: () => undefined, dispose: () => undefined }
  }

  // Two tabs can initialize concurrently. Read the committed value, not the
  // event payload, so a delayed storage event cannot restore an old group.
  const sync = (event: StorageEvent): void => {
    if (event.storageArea !== storage || (event.key !== STORAGE_KEY && event.key !== null)) return
    let next: string | undefined
    try {
      next = read(storage)
    } catch {
      next = undefined
    }
    if (next === value) return
    value = next
    onChange()
  }
  window.addEventListener('storage', sync)
  return {
    current: () => value,
    dispose: () => window.removeEventListener('storage', sync),
  }
}
