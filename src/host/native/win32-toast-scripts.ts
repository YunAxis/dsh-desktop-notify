// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * PowerShell sources and the static click script location for the Windows
 * toast backend.
 *
 * The sources are constants: user text never enters a script. The toast XML
 * travels on the helper process's stdin instead.
 */

import { CLICK_SCHEME, REGISTRY_OWNER } from './win32-toast-config.ts'

/**
 * `reg.exe` reports both "key not found" and "query failed" as a non-zero exit
 * with localized stderr, so ownership is confirmed through the registry
 * provider instead. Exit codes: 10 absent, 12 ours, 13 another owner, 14 unknown.
 */
export const OWNER_QUERY_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  `$key = 'HKCU:\\Software\\Classes\\${CLICK_SCHEME}'`,
  'if (-not (Test-Path -LiteralPath $key)) { exit 10 }',
  'try { $owner = (Get-Item -LiteralPath $key).GetValue("Owner") } catch { exit 14 }',
  'if ($null -eq $owner) { exit 13 }',
  `if ($owner -eq '${REGISTRY_OWNER}') { exit 12 }`,
  'exit 13',
].join('; ')

/**
 * Re-check ownership and the exact protocol command inside one PowerShell
 * process, then delete the key. Exit codes: 10 absent, 12 removed, 13 owner or
 * command value changed, 14 unknown. The check and the delete are still two
 * registry operations; a same-user process changing the key between them
 * cannot be excluded by the registry API, but the window is one invocation.
 */
export function removeProtocolScript(expectedCommand: string): string {
  const quoted = `'${expectedCommand.replace(/'/g, "''")}'`
  return [
    "$ErrorActionPreference = 'Stop'",
    `$key = 'HKCU:\\Software\\Classes\\${CLICK_SCHEME}'`,
    'if (-not (Test-Path -LiteralPath $key)) { exit 10 }',
    'try {',
    '  $k = Get-Item -LiteralPath $key',
    `  if ($k.GetValue('Owner') -ne '${REGISTRY_OWNER}') { exit 13 }`,
    "  $commandKey = Get-Item -LiteralPath (Join-Path $key 'shell\\open\\command')",
    `  if ($commandKey.GetValue('') -ne ${quoted}) { exit 13 }`,
    '  Remove-Item -LiteralPath $key -Recurse -Force',
    '} catch { exit 14 }',
    'exit 12',
  ].join('; ')
}

/** The static click forwarder that ships with the plugin. */
export const CLICK_SCRIPT_URL = new URL('../../../assets/notify-click.ps1', import.meta.url)

/**
 * The helper runs once per toast. It is ASCII-only on purpose: Windows
 * PowerShell 5.1 reads a BOM-less script with the ANSI code page, so a
 * non-ASCII constant would be mangled before it ever reached WinRT.
 */
export const TOAST_HELPER_SCRIPT = `param(
  [string]$Aumid = 'DSH',
  [string]$Tag = '',
  [switch]$Probe,
  [switch]$Clear
)
$ErrorActionPreference = 'Stop'
try {
  [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
  [Windows.UI.Notifications.ToastNotification, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
  [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null
  $notifier = [Windows.UI.Notifications.ToastNotificationManager]::GetDefault().CreateToastNotifier($Aumid)
  if ($Clear) {
    [Windows.UI.Notifications.ToastNotificationManager]::History.Clear($Aumid)
    [Console]::Out.WriteLine('cleared')
    exit 0
  }
  if ($Probe) {
    [Console]::Out.WriteLine([string]$notifier.Setting)
    exit 0
  }
  $stdinStream = [Console]::OpenStandardInput()
  $reader = New-Object System.IO.StreamReader($stdinStream, (New-Object System.Text.UTF8Encoding $false))
  $xmlText = $reader.ReadToEnd()
  $reader.Dispose()
  if ([string]::IsNullOrWhiteSpace($xmlText)) { throw 'empty toast xml' }
  $xml = New-Object Windows.Data.Xml.Dom.XmlDocument
  $xml.LoadXml($xmlText)
  $toast = New-Object Windows.UI.Notifications.ToastNotification $xml
  if ($Tag.Length -gt 0) { $toast.Tag = $Tag }
  $notifier.Show($toast)
  [Console]::Out.WriteLine('shown')
  exit 0
} catch {
  [Console]::Error.WriteLine('toast-helper: ' + $_.Exception.GetType().Name)
  exit 1
}
`
