// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * Safe process arguments and the fixed protocol command for the Windows toast
 * backend.
 *
 * Both values cross an OS boundary: a toast tag becomes a PowerShell argument
 * and the protocol command becomes a registry value the shell starts. Neither
 * may carry arbitrary text.
 */

import { windowsPowerShellPath } from './system-paths.ts'
import { TAG_PATTERN } from './win32-toast-config.ts'

/**
 * Keep a usable tag for toast replacement.
 *
 * The tag is passed as a process argument, so it is restricted to the charset
 * the delivery generator produces; a malformed tag falls back to the delivery
 * id instead of putting arbitrary text on the command line.
 */
export function toastTag(rawTag: string, deliveryId: string): string {
  if (TAG_PATTERN.test(rawTag)) return rawTag
  const fallback = `ddn:${deliveryId.replace(/[^A-Za-z0-9._:-]/g, '').slice(0, 60)}`
  return fallback === 'ddn:' ? '' : fallback
}

/**
 * The protocol command value. The shape is fixed by the docs: a URI is only
 * ever an argument to a script, never text spliced into a command.
 */
export function protocolCommand(scriptPath: string): string | null {
  if (scriptPath.length === 0 || scriptPath.length > 1024) return null
  if (hasUnsafeCommandPathCharacter(scriptPath)) return null
  // The shell launches this value when the protocol fires, so the interpreter
  // is addressed by its system path instead of being resolved through PATH.
  const shell = windowsPowerShellPath()
  if (hasUnsafeCommandPathCharacter(shell)) return null
  return `"${shell}" -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "${scriptPath}" "%1"`
}

function hasUnsafeCommandPathCharacter(value: string): boolean {
  // Quotes would end the argument; `%` would collide with the `%1` placeholder;
  // any control character would break the one-line REG_SZ value.
  if (value.includes('"') || value.includes('%')) return true
  for (const character of value) {
    const codePoint = character.codePointAt(0) ?? 0
    if (codePoint < 0x20) return true
    if (codePoint >= 0x7f && codePoint <= 0x9f) return true
  }
  return false
}
