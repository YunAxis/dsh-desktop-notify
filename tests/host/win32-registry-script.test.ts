// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { spawn } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { windowsPowerShellPath } from '../../src/host/native/system-paths.ts'
import { registrationRequest } from '../../src/host/native/win32-registration.ts'
import { POWERSHELL_FLAGS, REGISTRY_TIMEOUT_MS } from '../../src/host/native/win32-toast-config.ts'

function fixtureScript(): string {
  const source = registrationRequest('identity')?.args.at(-1)
  if (!source) throw new Error('missing registry script')
  const script = source
    .replaceAll('[Microsoft.Win32.Registry]::CurrentUser', '$fixtureUser')
    .replaceAll('[Microsoft.Win32.Registry]::ClassesRoot', '$fixtureRoot')
    .replace('yunaxis.dsh-desktop-notify.registration', 'ddn-test.registry')
  const unsafe =
    /\[Microsoft\.Win32\.Registry\]|HKCU|HKCR|yunaxis\.dsh-desktop-notify\.registration/i
  if (unsafe.test(script)) {
    throw new Error('fixture must not access the system registry or the production mutex')
  }
  return script
}

it('isolates the production registration script from the real registry in fixtures', () => {
  const script = fixtureScript()
  expect(script).toContain('$fixtureUser.OpenSubKey')
  expect(script).toContain('$merged = $fixtureRoot')
  expect(script).toContain('DoNotExpandEnvironmentNames')
  expect(script).not.toContain('DeleteSubKeyTree')
})

// The fixture replaces both .NET roots before PowerShell sees the script.
const REGISTRY_SCRIPT_FIXTURE = String.raw`
$ErrorActionPreference = 'Stop'
Remove-PSDrive -Name HKCU

class FixtureRegistryKey {
  [hashtable] $Values = @{}
  [hashtable] $Kinds = @{}
  [hashtable] $Children = @{}
  [int] $ValueCount
  [int] $SubKeyCount

  [FixtureRegistryKey] OpenSubKey([string] $name) { return $this.Children[$name] }
  [FixtureRegistryKey] OpenSubKey([string] $name, [bool] $writable) { return $this.Children[$name] }
  [FixtureRegistryKey] CreateSubKey([string] $path) {
    $current = $this
    foreach ($part in $path.Split('\')) {
      if (-not $current.Children.ContainsKey($part)) {
        $current.Children[$part] = [FixtureRegistryKey]::new()
        $current.SubKeyCount = $current.Children.Count
      }
      $current = $current.Children[$part]
    }
    return $current
  }
  [void] SetValue([string] $name, [string] $value) {
    $this.Values[$name] = $value
    $this.ValueCount = $this.Values.Count
  }
  [void] DeleteSubKey([string] $path) {
    $parts = $path.Split('\')
    $current = $this
    for ($i = 0; $i -lt $parts.Length - 1; $i++) { $current = $current.Children[$parts[$i]] }
    $key = $current.Children[$parts[-1]]
    if ($null -eq $key -or $key.SubKeyCount -ne 0) { throw 'unexpected removal' }
    $current.Children.Remove($parts[-1])
    $current.SubKeyCount = $current.Children.Count
    if ($path -ceq 'dsh-notify') { [Console]::Out.WriteLine('removed fixture') }
  }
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

$fixtureUser = [FixtureRegistryKey]::new()
$fixtureRoot = [FixtureRegistryKey]::new()
$fixtureUser.Children['Software\Classes'] = $fixtureRoot
$fixtureScheme = $fixtureRoot.CreateSubKey('dsh-notify')
$fixtureCommand = $fixtureScheme.CreateSubKey('shell\open\command')
$fixtureScheme.SetValue('', 'URL:dsh-notify Protocol')
$fixtureScheme.SetValue('URL Protocol', '')
$fixtureScheme.SetValue('Owner', 'yunaxis:dsh-desktop-notify')
$fixtureCommand.SetValue('', $env:DDN_TEST_REGISTRY_COMMAND)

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
  'extra-subkey' { $fixtureScheme.CreateSubKey('foreign') | Out-Null }
  'extra-value' { $fixtureCommand.SetValue('foreign', 'value') }
}
`

function runRegistryScript(
  operation: 'register' | 'unregister' | 'unregister-if-present',
  mode: string,
  command: string,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(
      windowsPowerShellPath(),
      [...POWERSHELL_FLAGS, '-Command', REGISTRY_SCRIPT_FIXTURE + fixtureScript()],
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
    child.stdin.end(JSON.stringify({ operation, command }), 'utf8')
  })
}

describe.skipIf(process.platform !== 'win32')(
  'fixed registry operations against an in-memory fixture',
  () => {
    it.each([
      ['verifies the four exact values', 'register', 'exact', 0],
      ['creates a missing key', 'register', 'absent', 0],
      ['does not report an unreadable key as absent', 'register', 'unreadable', 1],
      ['does not accept an owner with different case', 'register', 'owner-case', 1],
      ['does not accept an owner with a different type', 'register', 'owner-kind', 1],
      ['rejects a changed description', 'register', 'description-case', 1],
      ['rejects a missing empty marker', 'register', 'marker-missing', 1],
      ['rejects a changed command', 'register', 'command-case', 1],
      ['removes only after the exact checks', 'unregister', 'exact', 0],
      ['accepts a missing legacy button during COM cleanup', 'unregister-if-present', 'absent', 0],
      [
        'still refuses unreadable keys during COM cleanup',
        'unregister-if-present',
        'unreadable',
        1,
      ],
      [
        'still refuses unowned subtrees during COM cleanup',
        'unregister-if-present',
        'extra-subkey',
        1,
      ],
      ['refuses to remove an absent key', 'unregister', 'absent', 1],
      ['leaves a changed command alone', 'unregister', 'command-case', 1],
      ['leaves differently normalized text alone', 'unregister', 'command-normalization', 1],
      ['leaves a mistyped command alone', 'unregister', 'command-kind', 1],
      ['leaves an unknown subtree alone', 'unregister', 'extra-subkey', 1],
      ['leaves extra command values alone', 'unregister', 'extra-value', 1],
    ] as const)(
      '%s',
      async (_label, operation, mode, code) => {
        const command = `"C:\\通知\\O'Brien\\caf\u00e9\\notify-click.ps1" "%1"`
        const outcome = await runRegistryScript(operation, mode, command)
        expect(outcome.stderr).toBe('')
        expect(outcome.code).toBe(code)
        const output = operation === 'unregister' ? ['removed fixture', 'verified'] : ['verified']
        expect(outcome.stdout.trim().split(/\r?\n/)).toEqual(code === 0 ? output : [''])
      },
      10_000,
    )
  },
)
