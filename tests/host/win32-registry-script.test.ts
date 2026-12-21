// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { spawn } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { windowsPowerShellPath } from '../../src/host/native/system-paths.ts'
import { POWERSHELL_FLAGS, REGISTRY_TIMEOUT_MS } from '../../src/host/native/win32-toast-config.ts'
import {
  OWNER_QUERY_SCRIPT,
  REMOVE_PROTOCOL_SCRIPT,
  VERIFY_PROTOCOL_SCRIPT,
} from '../../src/host/native/win32-toast-scripts.ts'

// Shadow registry commands in this process; none of the scripts sees a real HKCU drive.
const REGISTRY_SCRIPT_FIXTURE = String.raw`
$ErrorActionPreference = 'Stop'
Remove-PSDrive -Name HKCU

class FixtureRegistryKey {
  [hashtable] $Values = @{}
  [hashtable] $Kinds = @{}
  [hashtable] $Children = @{}

  [FixtureRegistryKey] OpenSubKey([string] $name) { return $this.Children[$name] }
  [string[]] GetSubKeyNames() { return @($this.Children.Keys) }
  [void] Dispose() {}

  [object] GetValue([string] $name, [object] $fallback, [Microsoft.Win32.RegistryValueOptions] $options) {
    if ($options -ne [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames) {
      throw 'Fixture requires a raw registry read'
    }
    if ($this.Values.ContainsKey($name)) { return $this.Values[$name] }
    return $fallback
  }

  [Microsoft.Win32.RegistryValueKind] GetValueKind([string] $name) {
    if ($this.Kinds.ContainsKey($name)) { return $this.Kinds[$name] }
    return [Microsoft.Win32.RegistryValueKind]::String
  }
}

$fixtureRoot = [FixtureRegistryKey]::new()
$fixtureScheme = [FixtureRegistryKey]::new()
$fixtureCommand = [FixtureRegistryKey]::new()
$fixtureRoot.Children['dsh-notify'] = $fixtureScheme
$fixtureScheme.Children['shell\open\command'] = $fixtureCommand
$fixtureScheme.Values[''] = 'URL:dsh-notify Protocol'
$fixtureScheme.Values['URL Protocol'] = ''
$fixtureScheme.Values['Owner'] = 'yunaxis:dsh-desktop-notify'
$fixtureCommand.Values[''] = $env:DDN_TEST_REGISTRY_COMMAND

switch ($env:DDN_TEST_REGISTRY_MODE) {
  'absent' { $fixtureRoot.Children.Remove('dsh-notify') }
  'unreadable' { $fixtureRoot.Children['dsh-notify'] = $null }
  'owner-case' { $fixtureScheme.Values['Owner'] = 'Yunaxis:dsh-desktop-notify' }
  'owner-kind' { $fixtureScheme.Kinds['Owner'] = [Microsoft.Win32.RegistryValueKind]::ExpandString }
  'description-case' { $fixtureScheme.Values[''] = 'URL:Dsh-notify Protocol' }
  'marker-missing' { $fixtureScheme.Values.Remove('URL Protocol') }
  'command-case' { $fixtureCommand.Values[''] = $env:DDN_TEST_REGISTRY_COMMAND.Replace('notify-click', 'Notify-click') }
  'command-normalization' { $fixtureCommand.Values[''] = $env:DDN_TEST_REGISTRY_COMMAND.Normalize([System.Text.NormalizationForm]::FormD) }
  'command-kind' { $fixtureCommand.Kinds[''] = [Microsoft.Win32.RegistryValueKind]::ExpandString }
}

function Get-Item([string] $LiteralPath) {
  if ($LiteralPath -cne 'HKCU:\Software\Classes') { throw 'Unexpected fixture root' }
  return $fixtureRoot
}

function Remove-Item([string] $LiteralPath, [switch] $Recurse, [switch] $Force) {
  if ($LiteralPath -cne 'HKCU:\Software\Classes\dsh-notify' -or -not $Recurse -or -not $Force) {
    throw 'Unexpected fixture removal'
  }
  $fixtureRoot.Children.Remove('dsh-notify')
  [Console]::Out.WriteLine('removed fixture')
}
`

function runRegistryScript(
  script: string,
  mode: string,
  command: string,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(
      windowsPowerShellPath(),
      [...POWERSHELL_FLAGS, '-Command', REGISTRY_SCRIPT_FIXTURE + script],
      {
        windowsHide: true,
        timeout: REGISTRY_TIMEOUT_MS,
        env: { ...process.env, DDN_TEST_REGISTRY_MODE: mode, DDN_TEST_REGISTRY_COMMAND: command },
      },
    )
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk
    })
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr += chunk
    })
    child.on('error', rejectRun)
    child.on('close', (code) => resolveRun({ code, stdout, stderr }))
    child.stdin.on('error', () => undefined)
    child.stdin.end(script === OWNER_QUERY_SCRIPT ? '' : command, 'utf8')
  })
}

describe.skipIf(process.platform !== 'win32')(
  'fixed registry scripts against an in-memory fixture',
  () => {
    it.each([
      ['identifies its exact owner', OWNER_QUERY_SCRIPT, 'exact', 12],
      ['confirms a missing key', OWNER_QUERY_SCRIPT, 'absent', 10],
      ['does not report an unreadable key as absent', OWNER_QUERY_SCRIPT, 'unreadable', 14],
      ['does not accept an owner with different case', OWNER_QUERY_SCRIPT, 'owner-case', 13],
      ['does not accept an owner with a different type', OWNER_QUERY_SCRIPT, 'owner-kind', 13],
      ['verifies the four exact values', VERIFY_PROTOCOL_SCRIPT, 'exact', 0],
      ['rejects a changed description', VERIFY_PROTOCOL_SCRIPT, 'description-case', 13],
      ['rejects a missing empty marker', VERIFY_PROTOCOL_SCRIPT, 'marker-missing', 13],
      ['rejects a mistyped owner', VERIFY_PROTOCOL_SCRIPT, 'owner-kind', 13],
      ['rejects a changed command', VERIFY_PROTOCOL_SCRIPT, 'command-case', 13],
      ['removes only after the exact checks', REMOVE_PROTOCOL_SCRIPT, 'exact', 12],
      ['leaves a changed command alone', REMOVE_PROTOCOL_SCRIPT, 'command-case', 13],
      [
        'leaves differently normalized text alone',
        REMOVE_PROTOCOL_SCRIPT,
        'command-normalization',
        13,
      ],
      ['leaves a mistyped command alone', REMOVE_PROTOCOL_SCRIPT, 'command-kind', 13],
    ] as const)(
      '%s',
      async (_label, script, mode, code) => {
        const command = `"C:\\通知\\O'Brien\\caf\u00e9\\notify-click.ps1" "%1"`
        const outcome = await runRegistryScript(script, mode, command)
        expect(outcome.stderr).toBe('')
        expect(outcome.code).toBe(code)
        expect(outcome.stdout.trim()).toBe(
          script === REMOVE_PROTOCOL_SCRIPT && code === 12 ? 'removed fixture' : '',
        )
      },
      10_000,
    )
  },
)
