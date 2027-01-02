// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { detectRuntime } from './runtime.ts'

/** Mobile browsers can expose Notification even when its constructor throws. */
export function mobilePlatform(): 'ios' | 'android' | null {
  if (typeof navigator === 'undefined') return null
  if (typeof location !== 'undefined' && detectRuntime(location) === 'desktop') return null
  const { userAgent, platform, maxTouchPoints } = navigator
  if (/Android/i.test(userAgent)) return 'android'
  // iPadOS can present a desktop Safari user agent.
  if (
    /iPhone|iPad|iPod/i.test(userAgent) ||
    (maxTouchPoints > 1 && (platform === 'MacIntel' || /Macintosh/i.test(userAgent)))
  )
    return 'ios'
  return null
}

export function isHomeScreenApp(): boolean {
  return (
    ('standalone' in navigator && navigator.standalone === true) ||
    (typeof window !== 'undefined' &&
      window.matchMedia?.('(display-mode: standalone)')?.matches === true)
  )
}

/** Storage policies can deny access to the container itself. */
export function workerContainer(): ServiceWorkerContainer | undefined {
  try {
    const worker = navigator.serviceWorker
    return typeof worker?.register === 'function' && typeof worker.getRegistration === 'function'
      ? worker
      : undefined
  } catch {
    return undefined
  }
}
