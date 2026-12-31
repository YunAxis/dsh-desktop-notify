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

// A failed open is only treated as absent if the readable parent confirms it.
// Values, unlike registry key names, are compared as exact, unexpanded strings.
const PROTOCOL_REGISTRY_HELPERS = String.raw`
$ErrorActionPreference = 'Stop'
$classesPath = 'HKCU:\Software\Classes'
$schemeName = '${CLICK_SCHEME}'
$owner = '${REGISTRY_OWNER}'

function Open-ProtocolKey {
  $classes = Get-Item -LiteralPath $classesPath
  if ($null -eq $classes) { throw 'Registry classes key is unreadable' }
  try {
    $key = $classes.OpenSubKey($schemeName)
    if ($null -eq $key) {
      foreach ($name in $classes.GetSubKeyNames()) {
        if ([string]::Equals($name, $schemeName, [System.StringComparison]::OrdinalIgnoreCase)) {
          throw 'Protocol key is unreadable'
        }
      }
    }
    return $key
  } finally { $classes.Dispose() }
}

function Test-RegistryString($key, $name, $expected) {
  if ($null -eq $key) { return $false }
  $actual = $key.GetValue($name, $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
  if ($actual -isnot [string]) { return $false }
  if ($key.GetValueKind($name) -ne [Microsoft.Win32.RegistryValueKind]::String) { return $false }
  return [string]::Equals($actual, $expected, [System.StringComparison]::Ordinal)
}

function Test-RegistryCommand($key) {
  $encoding = [System.Text.UTF8Encoding]::new($false, $true)
  $reader = [System.IO.StreamReader]::new([Console]::OpenStandardInput(), $encoding, $false)
  try { $expected = $reader.ReadToEnd() } finally { $reader.Dispose() }
  if ([string]::IsNullOrEmpty($expected)) { return $false }

  $commandKey = $key.OpenSubKey('shell\open\command')
  try {
    return (Test-RegistryString $commandKey '' $expected)
  } finally {
    if ($null -ne $commandKey) { $commandKey.Dispose() }
  }
}
`

/** Exit codes: 10 absent, 12 ours, 13 does not match, 14 unknown. */
export const OWNER_QUERY_SCRIPT = `${PROTOCOL_REGISTRY_HELPERS}
try {
  $key = Open-ProtocolKey
  if ($null -eq $key) { exit 10 }
  try {
    if (Test-RegistryString $key 'Owner' $owner) { exit 12 }
  } finally { $key.Dispose() }
} catch { exit 14 }
exit 13
`

/**
 * Verify the fixed set of protocol values after writing them. The expected
 * command is UTF-8 stdin data, and only the exit code reports the result.
 */
export const VERIFY_PROTOCOL_SCRIPT = `${PROTOCOL_REGISTRY_HELPERS}
try {
  $key = Open-ProtocolKey
  if ($null -eq $key) { exit 13 }
  try {
    if (-not (Test-RegistryString $key '' 'URL:${CLICK_SCHEME} Protocol')) { exit 13 }
    if (-not (Test-RegistryString $key 'URL Protocol' '')) { exit 13 }
    if (-not (Test-RegistryString $key 'Owner' $owner)) { exit 13 }
    if (-not (Test-RegistryCommand $key)) { exit 13 }
  } finally { $key.Dispose() }
} catch { exit 14 }
exit 0
`

/**
 * Fixed uninstall script. The expected command arrives on UTF-8 stdin.
 * Exit codes: 10 absent, 12 removed, 13 does not match, 14 unknown.
 */
export const REMOVE_PROTOCOL_SCRIPT = String.raw`${PROTOCOL_REGISTRY_HELPERS}
try {
  $key = Open-ProtocolKey
  if ($null -eq $key) { exit 10 }
  try {
    if (-not (Test-RegistryString $key 'Owner' $owner)) { exit 13 }
    if (-not (Test-RegistryCommand $key)) { exit 13 }
  } finally { $key.Dispose() }
  Remove-Item -LiteralPath ($classesPath + '\' + $schemeName) -Recurse -Force
} catch { exit 14 }
exit 12
`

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
  [long]$ExpiresAt = 0,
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
  if ($ExpiresAt -gt 0) {
    $setting = [string]$notifier.Setting
    if ($setting -and $setting -ne 'Enabled') {
      [Console]::Out.WriteLine($setting)
      exit 4
    }
    $toast.ExpirationTime = [DateTimeOffset]::FromUnixTimeMilliseconds($ExpiresAt)
  }
  $notifier.Show($toast)
  [Console]::Out.WriteLine('shown')
  exit 0
} catch {
  [Console]::Error.WriteLine('toast-helper: ' + $_.Exception.GetType().Name)
  exit 1
}
`
