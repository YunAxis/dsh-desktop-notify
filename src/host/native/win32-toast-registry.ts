// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * Registry values and `reg.exe` argument shaping for the Windows toast
 * backend.
 *
 * The backend applies and reads back these plain values; the protocol owner
 * and script command are decided here so registration and unregistration use
 * the same identity.
 */

import { protocolCommand } from './win32-toast-command.ts'
import { APP_DISPLAY_NAME, APP_ID, CLICK_SCHEME, REGISTRY_OWNER } from './win32-toast-config.ts'
import type { RegistryWrite } from './win32-toast-types.ts'

/** The registry identity the OS needs to accept a toast for this app. */
export function identityWrites(): readonly RegistryWrite[] {
  return [
    {
      key: `HKCU\\Software\\Classes\\AppUserModelId\\${APP_ID}`,
      value: 'DisplayName',
      data: APP_DISPLAY_NAME,
    },
  ]
}

/** The protocol handler a toast click follows; optional for display. */
export function clickWrites(scriptPath: string): readonly RegistryWrite[] | null {
  const command = protocolCommand(scriptPath)
  if (command === null) return null
  const schemeKey = `HKCU\\Software\\Classes\\${CLICK_SCHEME}`
  return [
    { key: schemeKey, value: null, data: `URL:${CLICK_SCHEME} Protocol` },
    { key: schemeKey, value: 'URL Protocol', data: '' },
    { key: schemeKey, value: 'Owner', data: REGISTRY_OWNER },
    { key: `${schemeKey}\\shell\\open\\command`, value: null, data: command },
  ]
}

/** Everything `probe()` must ensure before a toast can be shown and clicked. */
export function registryWrites(scriptPath: string): readonly RegistryWrite[] | null {
  const click = clickWrites(scriptPath)
  if (click === null) return null
  return [...identityWrites(), ...click]
}

/** Exact `reg.exe add` argv for one write; no shell quoting is involved. */
export function regAddArgs(write: RegistryWrite): readonly string[] {
  const valueArgs = write.value === null ? ['/ve'] : ['/v', write.value]
  return ['add', write.key, ...valueArgs, '/t', 'REG_SZ', '/d', write.data, '/f']
}

/** Exact `reg.exe query` argv for one read-back. */
export function regQueryArgs(key: string, value: string | null): readonly string[] {
  return value === null ? ['query', key, '/ve'] : ['query', key, '/v', value]
}

/**
 * Read one `reg.exe query` value.
 *
 * The table columns are four spaces wide. A `(Default)` label is localized by
 * Windows, so the default value is identified by position (a `/ve` query
 * prints exactly one row) rather than by its label; named values are matched
 * exactly because `URL Protocol` shares the key with the default value.
 */
export function parseRegQueryValue(stdout: string, value: string | null): string | null {
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^ {4}(.*?) {4}REG_SZ {4}(.*)$/.exec(line)
    if (match === null) continue
    if (value === null) return match[2] ?? ''
    if (match[1] === value) return match[2] ?? ''
  }
  return null
}
