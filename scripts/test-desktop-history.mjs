// SPDX-License-Identifier: GPL-3.0-or-later
// Opt-in Windows integration test: no production identity, popup, audio or DSH launch.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import {
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { DesktopInbox } from '../src/host/desktop-inbox.ts'
import { createSpawnRunner } from '../src/host/native/process-runner.ts'
import { windowsPowerShellPath } from '../src/host/native/system-paths.ts'
import { createWin32ToastBackend } from '../src/host/native/win32-toast.ts'
import { DESKTOP_APP_ID, POWERSHELL_FLAGS } from '../src/host/native/win32-toast-config.ts'
import { TOAST_HELPER_SCRIPT } from '../src/host/native/win32-toast-scripts.ts'
import { PageRegistry } from '../src/host/page-registry.ts'
import { makePageId } from '../src/shared/ids.ts'

const checkOnly = process.argv[2] === '--check'
assert.equal(process.argv.length, checkOnly ? 3 : 2)
if (!checkOnly) assert.equal(process.platform, 'win32')
const root = dirname(import.meta.dirname)
const temporary = await realpath(tmpdir())
const app = `Notify.History.${randomUUID().replaceAll('-', '')}`
const cls = `{${randomUUID().toUpperCase()}}`
const scratch = await mkdtemp(join(temporary, 'DDN history '))
const directory = join(scratch, 'desktop-clicks')
const icon = join(root, 'assets', 'deepseek-whale.png')
const executable = join(scratch, 'lib', 'desktop-activator.exe')
const probe = join(scratch, 'probe.exe')
const secret = randomBytes(32)
const target = { kind: 'session', sessionId: 'test-only' }
const helper = join(scratch, 'silent.ps1')
const shell = windowsPowerShellPath()
let shownTicket
// CI validates both ends of the handoff without starting a process or displaying a toast.
const runner = checkOnly
  ? {
      async run(request) {
        if (request.stdin) {
          assert.equal(request.file, shell)
          assert(request.args.includes(app) && request.args.includes(helper))
          assert(!request.args.includes(DESKTOP_APP_ID))
          shownTicket = /activationType="foreground" launch="([0-9a-f]{64})"/.exec(
            request.stdin,
          )?.[1]
          assert(shownTicket)
        }
        return { kind: 'ok', code: 0, stdout: request.args.includes('-Probe') ? 'Enabled' : 'ok' }
      },
    }
  : createSpawnRunner()
const tag = 'ddn:d_0022446688aaccee'
const settings = { cwd: scratch, windowsHide: true, timeout: 15000, encoding: 'utf8' }
const runPs = (source) =>
  execFileSync(
    shell,
    [...POWERSHELL_FLAGS, '-Command', `$ErrorActionPreference='Stop';${source}`],
    settings,
  ).trim()
const keys = `@('HKCU:\\Software\\Classes\\AppUserModelId\\${app}','HKCU:\\Software\\Classes\\CLSID\\${cls}')`
const checkKeys = () =>
  runPs(
    `foreach ($k in ${keys}) {if (Test-Path -LiteralPath $k) {throw 'unexpected registration'}}`,
  )
const history = `$h=[Windows.UI.Notifications.ToastNotificationManager,Windows.UI.Notifications,ContentType=WindowsRuntime]::History;`

async function buildFixture() {
  const src = (await readFile(join(root, 'assets', 'DesktopActivator.cs'), 'utf8'))
    .replaceAll(DESKTOP_APP_ID, app)
    .replaceAll('{51CFF9F0-32D4-4A22-966D-E837ED2E9D41}', cls)
    .replace(
      'Process.Start(new ProcessStartInfo("dsh://open") { UseShellExecute = true });',
      'File.AppendAllText(Path.Combine(state, "calls"), "x");',
    )
  assert(src.includes(app) && src.includes(cls) && src.includes('File.AppendAllText'))
  assert(!/Process\.Start|dsh:|51CFF9F0|YunAxis\.DSH\.DesktopNotify/i.test(src))
  const silent = TOAST_HELPER_SCRIPT.replace(
    '$notifier.Show($toast)',
    `
    $toast.SuppressPopup = $true
    if ($toast.SuppressPopup -ne $true -or $Aumid -cne '${app}') { throw 'not suppressed' }
    if ($xml.SelectSingleNode('/toast/audio').GetAttribute('silent') -cne 'true') { throw 'not silent' }
    $notifier.Show($toast)`,
  )
  assert(silent.includes('$toast.SuppressPopup = $true') && silent.split('.Show(').length === 2)
  if (checkOnly) return
  await mkdir(join(scratch, 'assets'))
  await mkdir(join(scratch, 'scripts'))
  await writeFile(join(scratch, 'assets', 'DesktopActivator.cs'), src)
  const build = join(scratch, 'scripts', 'build-activator.mjs')
  await copyFile(join(import.meta.dirname, 'build-activator.mjs'), build)
  execFileSync(process.execPath, [build], settings)
  const csc = join(process.env.SystemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe')
  execFileSync(
    csc,
    ['/nologo', '/target:winexe', `/out:${probe}`, join(import.meta.dirname, 'ActivationProbe.cs')],
    settings,
  )
  await writeFile(helper, silent)
}

const processes = {
  async run(request, signal) {
    const args = [...request.args]
    if (request.file === shell) {
      assert(args.includes('-File') && args.includes(DESKTOP_APP_ID))
      args[args.indexOf('-File') + 1] = helper
      args[args.indexOf(DESKTOP_APP_ID)] = app
      if (request.stdin) {
        assert(args.includes('-ExpiresAt'))
        args[args.indexOf('-ExpiresAt') + 1] = String(Date.now() + 60000)
        const stdin = request.stdin.replace(/<audio [^>]*\/>/, '<audio silent="true"/>')
        assert(stdin.includes('<audio silent="true"/>') && !stdin.includes('ms-winsoundevent'))
        return runner.run({ ...request, args, stdin }, signal)
      }
    } else
      assert(
        request.file === executable || (request.file.endsWith('reg.exe') && args[0] === 'query'),
      )
    return runner.run({ ...request, args }, signal)
  },
}

async function show() {
  const backend = createWin32ToastBackend({
    platform: 'win32',
    desktop: { directory, executable, icon },
    processes,
  })
  const inbox = new DesktopInbox({
    directory,
    secret,
    now: Date.now,
    registry: new PageRegistry({ now: Date.now }),
    allowed: () => true,
    send: () => false,
    deepLink: () => '',
    record: assert.fail,
    warn: assert.fail,
  })
  try {
    await inbox.start()
    assert(await backend.prepareDesktop(), JSON.stringify(backend.describe()))
    const desktopTicket = await inbox.issue(target)
    const result = await backend.show({
      deliveryId: 'd_0022446688aaccee',
      desktopTicket,
      title: 'Notification history test',
      body: 'This silent test expires automatically.',
      tag,
      targetKind: 'session',
      activationUrl: null,
      iconPath: icon,
      createdAtMs: Date.now(),
    })
    assert.deepEqual(result, { ok: true })
    assert(await backend.clearHistory())
    return desktopTicket
  } finally {
    await inbox.dispose()
    await backend.dispose()
  }
}

async function activateAfterShutdown(launch) {
  // Call the registered class as a separate COM client; replace just the actual
  // URI launch, so the test never steals focus from the user's desktop.
  if (checkOnly) {
    assert.equal(launch, shownTicket)
    await rename(join(directory, `${launch}.ticket`), join(directory, `${launch}.pending`))
  } else {
    execFileSync(probe, [cls, app, launch, app, launch], settings)
    assert.equal(await readFile(join(directory, 'calls'), 'utf8'), 'x')
  }
  const remaining = checkOnly ? [] : ['calls']
  assert.deepEqual((await readdir(directory)).sort(), [`${launch}.pending`, ...remaining].sort())
  const registry = new PageRegistry({ now: Date.now })
  const commands = []
  const records = []
  const inbox = new DesktopInbox({
    directory,
    secret,
    now: Date.now,
    registry,
    allowed: () => true,
    send(page, command) {
      commands.push({ page, command })
      return true
    },
    deepLink: () => 'http://127.0.0.1:2843/#test',
    record: (record) => records.push(record),
    warn: assert.fail,
  })
  try {
    await inbox.start()
    assert.equal(commands.length, 0)
    const page = makePageId()
    const stream = registry.prepareStream(page, true, { seq: 1, reportAfter: 0, bindReports: true })
    assert(stream.ok && stream.attach())
    registry.report(
      page,
      {
        runtime: 'desktop',
        streamSeq: 1,
        seq: 1,
        focused: false,
        visibility: 'hidden',
        path: '/',
        sessionId: null,
      },
      true,
    )
    await inbox.refresh()
    assert.equal(commands.length, 1)
    assert.equal(commands[0].page, page)
    const { command } = commands[0]
    assert.deepEqual(command.target, target)
    assert(
      inbox.ack({
        entry: 'desktop',
        pageId: page,
        streamSeq: 1,
        targetKind: 'session',
        result: 'navigated',
        clickId: command.clickId,
        deliveryId: command.deliveryId,
      }),
    )
    await inbox.refresh()
    assert.equal(records.length, 1)
    assert.equal(records[0].result, 'navigated')
    assert.deepEqual(await readdir(directory), remaining)
    console.log(
      checkOnly
        ? 'PASS desktop history fixture, toast XML and local ACK'
        : 'PASS COM: cold start, one launch stub, restart, local desktop target and ACK',
    )
  } finally {
    await inbox.dispose()
  }
}

async function runWindowsTest() {
  checkKeys()
  try {
    const ticket = await show()
    const result = runPs(`${history}
      for($i=0;$i -lt 20;$i++) {
        foreach ($row in $h.GetHistory('${app}')) {
          if($row.Tag -cne '${tag}') { continue }
          $node=$row.Content.SelectSingleNode('/toast')
          if($node.GetAttribute('activationType') -cne 'foreground' -or $node.GetAttribute('launch') -cne '${ticket}') { throw 'activation mismatch' }
          if($row.ExpirationTime -le [DateTimeOffset]::Now) { throw 'missing expiration' }
          $node.GetAttribute('launch'); exit 0
        }
        Start-Sleep -Milliseconds 100
      };throw 'silent test missing from history'`)
    assert.equal(result, ticket)
    console.log(
      'PASS WinRT: silent history, exact tag, expiration and activation after sender shutdown',
    )
    await activateAfterShutdown(result)
  } finally {
    try {
      execFileSync(executable, ['--unregister', directory], settings)
    } finally {
      runPs(
        `${history} $h.Clear('${app}'); if ($h.GetHistory('${app}').Count -gt 0) { throw 'cleanup failed' }`,
      )
      checkKeys()
      console.log('PASS cleanup: temporary history and both isolated identity keys removed')
    }
  }
}

try {
  await mkdir(directory)
  await buildFixture()
  if (checkOnly) await activateAfterShutdown(await show())
  else await runWindowsTest()
} finally {
  if (!checkOnly)
    runPs(`$exe=Join-Path $PWD 'lib\\desktop-activator.exe';
    Get-Process -Name desktop-activator -ErrorAction SilentlyContinue | Where-Object Path -EQ $exe |
      ForEach-Object {if (!$_.WaitForExit(10000)) {throw 'activator still running'}}`)
  assert.equal(await realpath(scratch), scratch)
  assert(dirname(scratch) === temporary && basename(scratch).startsWith('DDN history '))
  await rm(scratch, { recursive: true, maxRetries: 6, retryDelay: 100 })
}
