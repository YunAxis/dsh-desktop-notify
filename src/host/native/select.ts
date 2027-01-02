// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * Native backend selection by platform.
 *
 * One backend per process: the composition root owns its lifetime, and a
 * platform without an implementation selects `null` instead of failing the
 * plugin. Windows activation returns through the registered protocol route;
 * Linux activation returns through the D-Bus signal callback installed here.
 * macOS Desktop keeps clickable notifications in Electron.
 */

import type { Runtime } from '../../shared/contract.ts'
import type { NotificationBackend } from './backend.ts'
import { createLinuxDbusBackend } from './linux-notify.ts'
import { createMacOSBackend } from './macos-notify.ts'
import { createWin32ToastBackend, windowsActivationPortFile } from './win32-toast.ts'

/** Inputs the selection needs from the composition root. */
export interface SelectBackendOptions {
  readonly desktop?: import('./win32-toast-types.ts').Win32ToastOptions['desktop']
  readonly platform?: NodeJS.Platform
  /** Only host profile metadata can enable the macOS Desktop helper. */
  readonly profile?: Runtime | null
  /**
   * Linux only: receives the opaque activation URL of an accepted click and
   * optionally resolves whether a later click may retry the same URL.
   */
  readonly onActivate?:
    | ((activationUrl: string) => undefined | boolean | Promise<boolean>)
    | undefined
  /** Linux only: receives a fixed failure code from the backend. */
  readonly onError?: ((reason: string) => void) | undefined
  /**
   * Windows only: the origin the notification activation URL is issued for.
   * The backend accepts that origin instead of assuming a loopback HTTP host.
   */
  readonly activationOrigin?: (() => string) | undefined
}

/** Pick the backend for the current platform, or `null` when unsupported. */
export function selectBackend(options: SelectBackendOptions = {}): NotificationBackend | null {
  const platform = options.platform ?? process.platform
  if (platform === 'darwin' && options.profile === 'desktop') return createMacOSBackend()
  if (platform === 'win32') {
    const portFile = windowsActivationPortFile()
    return createWin32ToastBackend({
      platform,
      ...(options.profile === 'desktop' && options.desktop ? { desktop: options.desktop } : {}),
      ...(portFile === null ? {} : { portFile }),
      ...(options.activationOrigin === undefined
        ? {}
        : { activationOrigin: options.activationOrigin }),
    })
  }
  if (platform === 'linux') {
    return createLinuxDbusBackend({
      ...(options.onActivate === undefined ? {} : { onActivate: options.onActivate }),
      ...(options.onError === undefined ? {} : { onError: options.onError }),
    })
  }
  return null
}
