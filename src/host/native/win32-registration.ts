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

export type RegistrationOperation = 'identity' | 'register' | 'unregister' | 'unregister-if-present'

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
$encoding = [Text.UTF8Encoding]::new($false, $true)
$reader = [IO.StreamReader]::new([Console]::OpenStandardInput(), $encoding, $false)
try { $plan = $reader.ReadToEnd() | ConvertFrom-Json } finally { $reader.Dispose() }

function Test-Value($key, $name, $expected) {
  if ($null -eq $key) { return $false }
  $actual = $key.GetValue($name, $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
  if ($actual -isnot [string]) { return $false }
  if ($key.GetValueKind($name) -ne [Microsoft.Win32.RegistryValueKind]::String) { return $false }
  return [string]::Equals($actual, $expected, [System.StringComparison]::Ordinal)
}
function Open-ProtocolKey($root) {
  $key = $root.OpenSubKey($scheme)
  if ($null -eq $key) {
    # An unreadable key must not be mistaken for an absent key.
    foreach ($name in $root.GetSubKeyNames()) {
      if ([string]::Equals($name, $scheme, [StringComparison]::OrdinalIgnoreCase)) {
        throw 'unreadable'
      }
    }
  }
  return $key
}
function Test-Protocol($key) {
  if ($null -eq $key -or $key.ValueCount -ne 3 -or $key.SubKeyCount -ne 1) { return $false }
  if (-not (Test-Value $key 'Owner' $owner)) { return $false }
  if (-not (Test-Value $key '' $description)) { return $false }
  if (-not (Test-Value $key 'URL Protocol' '')) { return $false }
  $shell = $key.OpenSubKey('shell')
  try {
    if ($null -eq $shell -or $shell.ValueCount -ne 0 -or $shell.SubKeyCount -ne 1) { return $false }
    $open = $shell.OpenSubKey('open')
    if ($null -eq $open -or $open.ValueCount -ne 0 -or $open.SubKeyCount -ne 1) { return $false }
    $command = $open.OpenSubKey('command')
    return ($null -ne $command -and $command.SubKeyCount -eq 0 -and $command.ValueCount -eq 1 -and
      (Test-Value $command '' $plan.command))
  } finally {
    foreach ($part in $command, $open, $shell) { if ($null -ne $part) { $part.Dispose() } }
  }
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
  if ([string]::IsNullOrEmpty($plan.command)) { throw 'command' }
  $key = Open-ProtocolKey $classes
  if ($plan.operation -eq 'unregister-if-present' -and $null -eq $key) { return }
  if ($plan.operation -in 'unregister','unregister-if-present') {
    if (-not (Test-Protocol $key)) { throw 'conflict' }
    $key.Dispose()
    # Never recursively delete an unexamined subtree.
    foreach ($suffix in '\shell\open\command','\shell\open','\shell','') {
      $classes.DeleteSubKey($scheme + $suffix)
    }
    if ($null -ne (Open-ProtocolKey $classes)) { throw 'remove' }
    return
  }
  if ($plan.operation -ne 'register') { throw 'operation' }
  $choice = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Software\Microsoft\Windows\Shell\Associations\UrlAssociations\' + $scheme + '\UserChoice')
  if ($null -ne $choice -and $choice.GetValue('ProgId') -ne $scheme) { throw 'choice' }
  if ($null -eq $key) {
    if ($null -ne (Open-ProtocolKey $merged)) { throw 'conflict' }
    $key = $classes.CreateSubKey($scheme)
    if ($key.ValueCount -ne 0 -or $key.SubKeyCount -ne 0) { throw 'conflict' }
    $key.SetValue('Owner', $owner)
    $key.SetValue('', $description)
    $key.CreateSubKey('shell\open\command').SetValue('', $plan.command)
    # Publish only after the command exists.
    $key.SetValue('URL Protocol', '')
  }
  if (-not (Test-Protocol $key) -or -not (Test-Protocol (Open-ProtocolKey $merged))) { throw 'conflict' }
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
export function registrationRequest(
  operation: RegistrationOperation,
  script = fileURLToPath(CLICK_SCRIPT_URL),
): ProcessRequest | null {
  const command = operation === 'identity' ? null : protocolCommand(script)
  if (operation !== 'identity' && (command === null || !existsSync(script))) return null
  return {
    file: windowsPowerShellPath(),
    args: [...POWERSHELL_FLAGS, '-Command', REGISTRATION],
    stdin: JSON.stringify({ operation, command }),
    timeoutMs: REGISTRY_TIMEOUT_MS,
  }
}
