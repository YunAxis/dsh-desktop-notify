// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * PowerShell sources and the static click script location for the Windows
 * toast backend.
 *
 * The sources are constants: user text never enters a script. The toast XML
 * travels on the helper process's stdin instead.
 */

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
  [string]$Group = '',
  [switch]$Probe,
  [switch]$Clear
)
$ErrorActionPreference = 'Stop'
function Read-NotificationSetting($notifier) {
  try { return [string]$notifier.get_Setting() }
  catch {
    # A newly registered identity can lack a setting until its first Show.
    if ($_.Exception.GetBaseException().HResult -eq 0x80070490) { return '' }
    throw
  }
}
try {
  [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
  [Windows.UI.Notifications.ToastNotification, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
  [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null
  $notifier = [Windows.UI.Notifications.ToastNotificationManager]::GetDefault().CreateToastNotifier($Aumid)
  if ($Clear) {
    if ($Group.Length -eq 0) { throw 'Missing notification group' }
    [Windows.UI.Notifications.ToastNotificationManager]::History.RemoveGroup($Group, $Aumid)
    [Console]::Out.WriteLine('cleared')
    exit 0
  }
  if ($Probe) {
    [Console]::Out.WriteLine([string](Read-NotificationSetting $notifier))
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
  if ($Group.Length -gt 0) { $toast.Group = $Group }
  if ($ExpiresAt -gt 0) {
    $setting = Read-NotificationSetting $notifier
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
