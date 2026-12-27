// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { windowsPowerShellPath } from './system-paths.ts'
import { protocolCommand } from './win32-toast-command.ts'
import {
  APP_DISPLAY_NAME,
  APP_ID,
  CLICK_SCHEME,
  POWERSHELL_FLAGS,
  REGISTRY_OWNER,
  REGISTRY_TIMEOUT_MS,
} from './win32-toast-config.ts'
import { CLICK_SCRIPT_URL } from './win32-toast-scripts.ts'
import type { ProcessRequest } from './win32-toast-types.ts'

export type RegistrationOperation = 'identity' | 'register' | 'unregister'

/** One process per change. Only fixed package constants appear in PowerShell source. */
const REGISTRATION = String.raw`
$ErrorActionPreference = 'Stop'
$classes = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Software\Classes', $true)
$merged = [Microsoft.Win32.Registry]::ClassesRoot
$scheme = '${CLICK_SCHEME}'
$owner = '${REGISTRY_OWNER}'
$description = 'URL:${CLICK_SCHEME} Protocol'
$path = 'AppUserModelId\' + '${APP_ID}'
$display = '${APP_DISPLAY_NAME}'
$reader = [IO.StreamReader]::new([Console]::OpenStandardInput(), [Text.Encoding]::UTF8)
$plan = $reader.ReadToEnd() | ConvertFrom-Json
$reader.Dispose()

function Test-Value($key, $name, $expected) {
  return ($null -ne $key -and $key.GetValueKind($name) -eq 'String' -and
    [string]::Equals($key.GetValue($name), $expected, [StringComparison]::Ordinal))
}
function Test-Protocol($key) {
  if ($null -eq $key -or $key.ValueCount -ne 3 -or $key.SubKeyCount -ne 1) { return $false }
  if (-not (Test-Value $key 'Owner' $owner)) { return $false }
  if (-not (Test-Value $key '' $description)) { return $false }
  if (-not (Test-Value $key 'URL Protocol' '')) { return $false }
  foreach ($part in 'shell','open') {
    $key = $key.OpenSubKey($part)
    if ($null -eq $key -or $key.ValueCount -ne 0 -or $key.SubKeyCount -ne 1) { return $false }
  }
  $command = $key.OpenSubKey('command')
  return ($null -ne $command -and $command.SubKeyCount -eq 0 -and $command.ValueCount -eq 1 -and
    (Test-Value $command '' $plan.command))
}
function Ensure-Identity {
  $key = $merged.OpenSubKey($path)
  if ($null -eq $key) {
    $key = $classes.CreateSubKey($path)
    if ($key.ValueCount -eq 0 -and $key.SubKeyCount -eq 0) { $key.SetValue('DisplayName', $display) }
  }
  if (-not (Test-Value $key 'DisplayName' $display)) { throw 'identity' }
}
function Update-Protocol {
  $key = $classes.OpenSubKey($scheme)
  if ($plan.operation -eq 'unregister') {
    if (-not (Test-Protocol $key)) { throw 'conflict' }
    # Never recursively delete an unexamined subtree.
    foreach ($suffix in '\shell\open\command','\shell\open','\shell','') {
      $classes.DeleteSubKey($scheme + $suffix)
    }
    if ($null -ne $classes.OpenSubKey($scheme)) { throw 'remove' }
    return
  }
  if ($plan.operation -ne 'register') { throw 'operation' }
  $choice = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Software\Microsoft\Windows\Shell\Associations\UrlAssociations\' + $scheme + '\UserChoice')
  if ($null -ne $choice -and $choice.GetValue('ProgId') -ne $scheme) { throw 'choice' }
  if ($null -eq $key) {
    if ($null -ne $merged.OpenSubKey($scheme)) { throw 'conflict' }
    $key = $classes.CreateSubKey($scheme)
    if ($key.ValueCount -ne 0 -or $key.SubKeyCount -ne 0) { throw 'conflict' }
    $key.SetValue('Owner', $owner)
    $key.SetValue('', $description)
    $key.CreateSubKey('shell\open\command').SetValue('', $plan.command)
    # Publish only after the command exists.
    $key.SetValue('URL Protocol', '')
  }
  if (-not (Test-Protocol $key) -or -not (Test-Protocol ($merged.OpenSubKey($scheme)))) { throw 'conflict' }
}
$mutex = [Threading.Mutex]::new($false, 'Local\yunaxis.dsh-desktop-notify.registration')
$held = $false
try {
  $held = $mutex.WaitOne(2000)
  if (-not $held) { throw 'busy' }
  if ($plan.operation -eq 'identity') { Ensure-Identity } else { Update-Protocol }
  [Console]::Out.WriteLine('verified')
} catch { exit 1 } finally {
  if ($held) { $mutex.ReleaseMutex() }
  $mutex.Dispose()
}
`

/** Keep even a non-ASCII installation path out of the script and command line. */
export function registrationRequest(operation: RegistrationOperation): ProcessRequest | null {
  const script = fileURLToPath(CLICK_SCRIPT_URL)
  const command = operation === 'identity' ? null : protocolCommand(script)
  if (operation !== 'identity' && (command === null || !existsSync(script))) return null
  return {
    file: windowsPowerShellPath(),
    args: [...POWERSHELL_FLAGS, '-Command', REGISTRATION],
    stdin: JSON.stringify({ operation, command }),
    timeoutMs: REGISTRY_TIMEOUT_MS,
  }
}
