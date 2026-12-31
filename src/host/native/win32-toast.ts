// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * The Windows toast backend.
 *
 * Two Windows facts shape this module. An unpackaged process has no package
 * identity, so its AppUserModelId must exist under HKCU before the toast
 * manager will show anything for it. Desktop session clicks use a dedicated
 * COM activator even after the host exits. Web toasts keep their landing URL.
 *
 * WinRT has no dependency-free binding for Node, so each toast is shown by a
 * short-lived PowerShell process. The toast XML travels on that process's
 * stdin and never on its command line: local processes can read command
 * lines, and the XML carries the notification text. The helper script itself
 * is a constant, written once to a private temp directory and removed on
 * dispose; no user text is ever written into it.
 *
 * Pure formatting, registry values, PowerShell sources and the child-process
 * runner live in sibling modules; this file keeps the backend lifecycle and
 * re-exports the public surface.
 */

import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type {
  BackendResult,
  ClickStatus,
  LaunchStatus,
  NativeDiagnostics,
  NotificationBackend,
  NotificationItem,
} from './backend.ts'
import { ProcessPool } from './process-pool.ts'
import { windowsPowerShellPath, windowsRegPath } from './system-paths.ts'
import { createSpawnRunner } from './win32-process-runner.ts'
import { clickPort, toastLaunch } from './win32-toast-activation.ts'
import { protocolCommand, toastTag } from './win32-toast-command.ts'
import {
  APP_ID,
  CLEAR_TIMEOUT_MS,
  CLICK_SCHEME,
  DESKTOP_APP_ID,
  DESKTOP_HISTORY_MS,
  HELPER_DIRECTORY_PREFIX,
  HELPER_FILE,
  POWERSHELL_FLAGS,
  PROCESS_TIMEOUT_MS,
  REGISTRATION_RETRY_MS,
  REGISTRY_TIMEOUT_MS,
  TOAST_CONCURRENCY,
  TOAST_QUEUE_DEPTH,
  TOAST_QUEUE_WAIT_MS,
} from './win32-toast-config.ts'
import {
  clickWrites,
  identityWrites,
  parseRegQueryValue,
  regAddArgs,
  regQueryArgs,
} from './win32-toast-registry.ts'
import {
  CLICK_SCRIPT_URL,
  OWNER_QUERY_SCRIPT,
  REMOVE_PROTOCOL_SCRIPT,
  TOAST_HELPER_SCRIPT,
  VERIFY_PROTOCOL_SCRIPT,
} from './win32-toast-scripts.ts'
import type {
  ProcessOutcome,
  ProcessRequest,
  RegistryWrite,
  Win32PortIo,
  Win32ProcessRunner,
  Win32ToastOptions,
} from './win32-toast-types.ts'
import { buildToastXml, hasInvalidXmlCharacter } from './win32-toast-xml.ts'

export {
  activationPort,
  clickPort,
  toastLaunch,
  windowsActivationPortFile,
} from './win32-toast-activation.ts'
export { protocolCommand, toastTag } from './win32-toast-command.ts'
export {
  clickWrites,
  identityWrites,
  parseRegQueryValue,
  regAddArgs,
  registryWrites,
  regQueryArgs,
} from './win32-toast-registry.ts'
export type {
  ProcessOutcome,
  ProcessOutcomeKind,
  ProcessRequest,
  RegistryWrite,
  Win32PortIo,
  Win32ProcessRunner,
  Win32ToastOptions,
} from './win32-toast-types.ts'
export type { ToastXmlInput } from './win32-toast-xml.ts'
export { buildToastXml, escapeXml, hasInvalidXmlCharacter } from './win32-toast-xml.ts'

const FAILURE_REGISTRATION = { ok: false, reason: 'registration-failed' } as const
const FAILURE_TEXT_INVALID = { ok: false, reason: 'text-invalid' } as const
const FAILURE_TEXT_EMPTY = { ok: false, reason: 'text-empty' } as const
const FAILURE_HELPER = { ok: false, reason: 'helper-unavailable' } as const
const FAILURE_PLATFORM = { ok: false, reason: 'unsupported-platform' } as const
const FAILURE_DISPOSED = { ok: false, reason: 'disposed' } as const

class Win32ToastBackend implements NotificationBackend {
  readonly kind = 'win32-toast' as const

  private readonly platform: NodeJS.Platform
  private readonly runner: Win32ProcessRunner
  private readonly now: () => number
  private readonly portFile: string | undefined
  private readonly portIo: Win32PortIo
  private readonly clickScriptPath: string
  private readonly activationOrigin: (() => string) | undefined
  private readonly desktop: Win32ToastOptions['desktop']
  private desktopReady = false
  private desktopDisabled = false
  private desktopRetryAt = 0
  private desktopPreparing: Promise<boolean> | undefined
  private desktopSetting: string | null = null
  /** The loopback port already written, or `undefined` before a write / after a retryable failure. */
  private portFileWritten: number | undefined = undefined
  /** Incremented on every desired-state change and on close. */
  private portGeneration = 0
  /** Serializes port-file updates so the last request always wins on disk. */
  private portWrites: Promise<void> = Promise.resolve()
  private readonly pool = new ProcessPool({
    maxActive: TOAST_CONCURRENCY,
    maxQueued: TOAST_QUEUE_DEPTH,
    queueWaitMs: TOAST_QUEUE_WAIT_MS,
  })

  private readonly powershellPath = windowsPowerShellPath()
  private readonly regPath = windowsRegPath()

  private identityOk = false
  private identity: Promise<boolean> | undefined
  /** When the last identity write failed; a retry waits out the window. */
  private identityFailedAt = 0
  private clickOk = false
  private click: Promise<boolean> | undefined
  /** When the last click registration failed; a retry waits out the window. */
  private clickFailedAt = 0
  /** The protocol key is owned by another program; registration must not adopt it. */
  private clickConflicted = false
  /** Why the last probe failed; exposed through `/status` while it stays down. */
  private unavailableReason: string | null = null
  /** The platform setting read by the last successful probe. */
  private setting: string | null = null
  /** Whether the desktop `dsh://` entrance was observed as registered. */
  private launch: LaunchStatus = 'unknown'
  private lastError: NativeDiagnostics['lastError'] = null
  private probing: Promise<boolean> | undefined
  private probeSucceeded = false
  /** Whether a show helper actually started; a shutdown clear is only needed then. */
  private showStarted = false
  /** Set before the pool closes, so an admitted show cannot start afterwards. */
  private stopping = false
  private helper: Promise<string> | undefined
  private tempDirectory: string | undefined
  /** The icon asset does not change, so its `file:` URI is resolved once. */
  private iconSource: { readonly path: string; readonly uri: string | null } | null = null
  private disposing: Promise<void> | undefined
  private disposed = false

  private readonly active = new Set<AbortController>()
  private readonly pending = new Set<Promise<void>>()

  /** Serializes protocol-key registration and removal. */
  private clickChain: Promise<unknown> = Promise.resolve()
  /** Set by unregister(): this process must not re-register afterwards. */
  private clickDisabled = false

  constructor(options: Win32ToastOptions) {
    this.platform = options.platform ?? process.platform
    this.runner = options.processes ?? createSpawnRunner()
    this.desktop = options.desktop
    this.now = options.now ?? Date.now
    this.portFile = options.portFile
    this.clickScriptPath = options.clickScriptPath ?? fileURLToPath(CLICK_SCRIPT_URL)
    this.activationOrigin = options.activationOrigin
    this.portIo = options.portIo ?? {
      mkdir: async (path) => {
        await mkdir(path, { recursive: true })
      },
      writeFile: async (path, text) => {
        await writeFile(path, text, 'utf8')
      },
      unlink: async (path) => {
        await unlink(path)
      },
    }
  }

  /**
   * Record the port this process serves so the protocol forwarder only sends a
   * token back to it. Best effort: the toast never waits on this write.
   */
  private recordClickPort(launchUrl: string | null): void {
    if (this.portFile === undefined || this.disposed) return
    const port = clickPort(launchUrl)
    // A notification without a verified loopback click target must leave the
    // last usable port in place for toasts that are still on screen.
    if (port === null || port === this.portFileWritten) return
    this.portFileWritten = port
    const generation = ++this.portGeneration
    const path = this.portFile
    this.portWrites = this.portWrites
      .then(async () => {
        // A newer show or close superseded this request.
        if (generation !== this.portGeneration) return
        await this.portIo.mkdir(dirname(path))
        if (generation !== this.portGeneration) return
        await this.portIo.writeFile(path, `${port}\n`)
      })
      .catch(() => {
        // A stale failure must not cancel a newer same-value request.
        if (generation === this.portGeneration) this.portFileWritten = undefined
      })
  }

  /**
   * Register the display identity (best-effort click handler), then read the
   * Windows notification setting in a throwaway PowerShell process.
   *
   * Only the identity gates display: a toast whose protocol handler could not
   * be registered is still shown, and `clickStatus()` reports `failed`.
   */
  async probe(): Promise<boolean> {
    if (this.disposed || this.platform !== 'win32') return false
    if (this.probeSucceeded) return true
    this.probing ??= this.probeOnce().finally(() => {
      this.probing = undefined
    })
    return this.probing
  }

  private async probeOnce(): Promise<boolean> {
    try {
      if (!(await this.ensureIdentity())) {
        this.unavailableReason = 'registration-failed'
        return false
      }
      // The click handler is optional; a failure only shows in the status.
      void this.ensureClick()
      if (this.disposed) return false
      const helper = await this.prepareHelper()
      if (helper === null) {
        this.unavailableReason = 'helper-unavailable'
        return false
      }
      const outcome = await this.runProcess({
        file: this.powershellPath,
        args: [...POWERSHELL_FLAGS, '-File', helper, '-Probe', '-Aumid', APP_ID],
        timeoutMs: PROCESS_TIMEOUT_MS,
      })
      if (outcome.kind !== 'ok') {
        this.unavailableReason = `toast-${outcome.kind}`
        return false
      }
      // `CreateToastNotifier(...).Setting` is the only cheap signal that the
      // OS will actually display; a disabled app/user/group policy shows up
      // here instead of silently accepting `Show`.
      const setting = outcome.stdout.trim()
      if (setting !== 'Enabled') {
        this.unavailableReason = 'notifications-disabled'
        this.setting = setting
        return false
      }
      this.setting = setting
      this.launch = await this.probeLaunch()
      if (this.disposed) return false
      this.unavailableReason = null
      this.probeSucceeded = true
      return true
    } catch {
      this.unavailableReason = 'probe-failed'
      return false
    }
  }

  /**
   * Whether the shell has a `dsh://` handler. A desktop toast's launch value is
   * `dsh://open`; when that entrance is absent the toast still displays but the
   * click is inert, so `/status` reports `launch: unavailable` instead of
   * silently promising a working click.
   */
  private async probeLaunch(): Promise<LaunchStatus> {
    const outcome = await this.runProcess({
      file: this.regPath,
      args: ['query', 'HKCU\\Software\\Classes\\dsh', '/v', 'URL Protocol'],
      timeoutMs: REGISTRY_TIMEOUT_MS,
    })
    return outcome.kind === 'ok' && outcome.stdout.trim() !== '' ? 'available' : 'unavailable'
  }

  clickStatus(): ClickStatus {
    if (this.platform !== 'win32') return 'unsupported'
    if (this.desktopReady) return 'ready'
    if (this.clickConflicted) return 'failed'
    if (this.clickOk) return 'ready'
    if (this.clickFailedAt !== 0) return 'failed'
    return 'pending'
  }

  launchStatus(): LaunchStatus {
    return this.platform === 'win32' ? this.launch : 'unknown'
  }

  describe(): NativeDiagnostics {
    return {
      identity: this.desktopReady
        ? { aumid: DESKTOP_APP_ID, source: 'registry' }
        : this.identityOk
          ? { aumid: APP_ID, source: 'registry' }
          : null,
      setting: this.desktopReady ? this.desktopSetting : this.setting,
      launch: this.launchStatus(),
      lastError: this.lastError,
    }
  }

  private recordError(
    stage: 'registration' | 'activation' | 'show' | 'history',
    code: string,
  ): void {
    this.lastError = { stage, code, atMs: this.now() }
  }

  /** The reason the last probe failed, or `null` when it succeeded. */
  unavailable(): string | null {
    return this.unavailableReason
  }

  /** Do not register the legacy protocol or use its AUMID for durable clicks. */
  async prepareDesktop(): Promise<boolean> {
    if (!this.desktop || this.platform !== 'win32' || this.stopping || this.desktopDisabled)
      return false
    if (this.desktopReady) return true
    if (this.now() < this.desktopRetryAt) return false
    this.desktopPreparing ??= this.registerDesktop(this.desktop)
      .catch(() => false)
      .then((ok) => {
        this.desktopReady = ok && !this.stopping && !this.desktopDisabled
        if (!ok) {
          this.desktopRetryAt = this.now() + REGISTRATION_RETRY_MS
          this.recordError('registration', 'desktop-registration-failed')
        }
        return this.desktopReady
      })
      .finally(() => {
        this.desktopPreparing = undefined
      })
    return this.desktopPreparing
  }

  private async registerDesktop(
    config: NonNullable<Win32ToastOptions['desktop']>,
  ): Promise<boolean> {
    this.launch = await this.probeLaunch()
    if (this.launch !== 'available' || this.desktopDisabled || this.stopping) return false
    const registration = await this.runProcess({
      file: config.executable,
      args: ['--register', config.directory, config.icon],
      timeoutMs: REGISTRY_TIMEOUT_MS,
    })
    if (registration.kind !== 'ok' || this.desktopDisabled || this.stopping) return false
    const helper = await this.prepareHelper()
    if (!helper) return false
    const probe = await this.runProcess({
      file: this.powershellPath,
      args: [...POWERSHELL_FLAGS, '-File', helper, '-Probe', '-Aumid', DESKTOP_APP_ID],
      timeoutMs: PROCESS_TIMEOUT_MS,
    })
    if (probe.kind !== 'ok') return false
    // Newly registered unpackaged identities may have no Setting until the first Show.
    this.desktopSetting = probe.stdout.trim() || null
    return true
  }

  desktopAlertsDisabled(): boolean {
    return this.desktopReady && this.desktopSetting !== null && this.desktopSetting !== 'Enabled'
  }

  async unregisterDesktop(): Promise<boolean> {
    if (this.platform !== 'win32' || !this.desktop || this.stopping) return false
    this.desktopDisabled = true
    this.desktopReady = false
    await this.desktopPreparing
    // The pool rejects later desktop shows. Drain any process already in Show
    // before clearing history so a late toast cannot survive unregistration.
    await Promise.all([...this.pending])
    const removed = await this.runProcess({
      file: this.desktop.executable,
      args: ['--unregister', this.desktop.directory],
      timeoutMs: REGISTRY_TIMEOUT_MS,
    })
    if (removed.kind !== 'ok') return false
    const helper = await this.prepareHelper()
    if (!helper) return false
    const cleared = await this.runProcess({
      file: this.powershellPath,
      args: [...POWERSHELL_FLAGS, '-File', helper, '-Clear', '-Aumid', DESKTOP_APP_ID],
      timeoutMs: CLEAR_TIMEOUT_MS,
    })
    return cleared.kind === 'ok'
  }

  private async showDesktop(item: NotificationItem, ticket: string): Promise<BackendResult> {
    if (
      item.targetKind !== 'session' ||
      item.activationUrl !== null ||
      !/^[0-9a-f]{64}$/.test(ticket)
    ) {
      return { ok: false, reason: 'desktop-ticket-invalid' }
    }
    if (!this.desktopReady || this.desktopDisabled) return FAILURE_REGISTRATION
    const helper = await this.prepareHelper()
    if (!helper) return FAILURE_HELPER
    const xml = buildToastXml({
      title: item.title,
      body: item.body,
      launch: null,
      desktopTicket: ticket,
      iconSrc: this.iconUriFor(item.iconPath),
    })
    const outcome = await this.runShowProcess(
      {
        file: this.powershellPath,
        args: [
          ...POWERSHELL_FLAGS,
          '-File',
          helper,
          '-Aumid',
          DESKTOP_APP_ID,
          '-Tag',
          toastTag(item.tag, item.deliveryId),
          '-ExpiresAt',
          String(item.createdAtMs + DESKTOP_HISTORY_MS),
        ],
        stdin: xml,
        timeoutMs: PROCESS_TIMEOUT_MS,
      },
      true,
    )
    if (outcome.kind === 'ok') {
      this.lastError = null
      this.desktopSetting = 'Enabled'
      return { ok: true }
    }
    const disabled = outcome.kind === 'exit' && outcome.code === 4
    if (disabled) this.desktopSetting = outcome.stdout.trim() || null
    const reason = disabled ? 'toast-disabled' : `toast-${outcome.kind}`
    this.recordError('show', reason)
    return { ok: false, reason }
  }

  async show(item: NotificationItem): Promise<BackendResult> {
    if (this.disposed || this.stopping) return FAILURE_DISPOSED
    if (this.platform !== 'win32') return FAILURE_PLATFORM
    if (hasInvalidXmlCharacter(item.title) || hasInvalidXmlCharacter(item.body)) {
      return FAILURE_TEXT_INVALID
    }
    if (item.title.trim() === '' && item.body.trim() === '') return FAILURE_TEXT_EMPTY
    if (item.desktopTicket !== undefined) return this.showDesktop(item, item.desktopTicket)

    // A click target that cannot be represented must not cost the notification
    // itself: show it without activation and report the click-stage problem in
    // `/status`, instead of failing the whole toast. The desktop shell link
    // does not need the HTTP origin; resolve that only for host-click URLs so a
    // WebApp callback failure cannot strip an otherwise valid `dsh://open`.
    let launch: string | null = null
    let activationInvalid = false
    if (item.activationUrl !== null) {
      if (item.activationUrl === 'dsh://open') {
        launch = item.activationUrl
      } else {
        let allowedOrigin: string | undefined
        let originFailed = false
        if (this.activationOrigin !== undefined) {
          try {
            allowedOrigin = this.activationOrigin()
          } catch {
            originFailed = true
          }
        }
        launch = originFailed ? null : toastLaunch(item.activationUrl, allowedOrigin)
        activationInvalid = launch === null
        if (activationInvalid) this.recordError('activation', 'activation-url-invalid')
      }
    }
    if (launch !== null) this.recordClickPort(launch)
    const iconSrc = this.iconUriFor(item.iconPath)
    const xml = buildToastXml({ title: item.title, body: item.body, launch, iconSrc })
    // The identity is required for the OS to accept the toast; the click
    // handler is not. The first show pays for both, the click one in the
    // background, so a broken protocol never costs the notification.
    if (!(await this.ensureIdentity())) {
      this.recordError('registration', 'registration-failed')
      return FAILURE_REGISTRATION
    }
    void this.ensureClick()
    if (this.disposed) return FAILURE_DISPOSED
    const helper = await this.prepareHelper()
    if (helper === null) return FAILURE_HELPER
    if (this.disposed) return FAILURE_DISPOSED
    const tag = toastTag(item.tag, item.deliveryId)
    const args = [...POWERSHELL_FLAGS, '-File', helper, '-Aumid', APP_ID]
    if (tag !== '') args.push('-Tag', tag)
    const outcome = await this.runShowProcess({
      file: this.powershellPath,
      args,
      stdin: xml,
      timeoutMs: PROCESS_TIMEOUT_MS,
    })
    if (outcome.kind === 'ok') {
      if (!activationInvalid) this.lastError = null
      return { ok: true }
    }
    this.recordError('show', `toast-${outcome.kind}`)
    return { ok: false, reason: `toast-${outcome.kind}` }
  }

  /**
   * Remove this app's toasts from the notification center.
   *
   * The host calls it on a normal shutdown; an abnormal termination leaves the
   * OS history untouched because this process no longer runs. The call is
   * terminal: it refuses waiting shows, aborts running ones, and closes the
   * pool, so nothing can reach the history after it.
   */
  async clearHistory(): Promise<boolean> {
    if (this.disposed || this.platform !== 'win32') return false
    // Nothing may be showing or waiting while the history is cleared: a toast
    // that landed after `History.Clear` would survive the shutdown it was
    // meant to be removed by.
    await this.stopShowing()
    // A show that started but whose success flag has not been written yet is
    // exactly the toast a clear must not miss.
    if (!this.showStarted) return true
    const helper = await this.prepareHelper()
    if (helper === null) return false
    const outcome = await this.runProcess({
      file: this.powershellPath,
      args: [...POWERSHELL_FLAGS, '-File', helper, '-Clear', '-Aumid', APP_ID],
      timeoutMs: CLEAR_TIMEOUT_MS,
    })
    if (outcome.kind === 'ok') {
      this.lastError = null
      return true
    }
    this.recordError('history', `clear-${outcome.kind}`)
    return false
  }

  dispose(): Promise<void> {
    this.disposing ??= this.disposeOnce()
    return this.disposing
  }

  /** Refuse waiting shows, abort running ones, and wait for them to settle. */
  private async stopShowing(): Promise<void> {
    this.stopping = true
    this.pool.close()
    for (const controller of this.active) controller.abort()
    await Promise.all([...this.pending])
  }

  private async disposeOnce(): Promise<void> {
    this.disposed = true
    // Invalidate queued file work, then wait for an already-running write so
    // nothing touches the file after dispose resolves.
    this.portGeneration += 1
    await this.stopShowing()
    await this.portWrites
    await this.removeHelper()
  }

  /**
   * The `file:` URI of the notification icon.
   *
   * The asset ships with the plugin and does not change, so the existence
   * check runs once per path instead of once per toast.
   */
  private iconUriFor(path: string | null): string | null {
    if (path === null) return null
    if (this.iconSource?.path === path) return this.iconSource.uri
    const uri = existsSync(path) ? pathToFileURL(path).href : null
    this.iconSource = { path, uri }
    return uri
  }

  private async ensureIdentity(): Promise<boolean> {
    if (this.identityOk) return true
    // A broken registry is not retried on every show: one failed attempt costs
    // a few synchronous `reg.exe` runs, and a caller in a loop would spawn them
    // without bound. The window is short enough that a manual fix is picked up
    // without a restart.
    if (this.identityFailedAt !== 0 && this.now() - this.identityFailedAt < REGISTRATION_RETRY_MS) {
      return false
    }
    this.identity ??= this.writeValues(identityWrites())
      .then((ok) => {
        this.identityOk = ok
        if (!ok) this.identityFailedAt = this.now()
        return ok
      })
      .finally(() => {
        this.identity = undefined
      })
    return this.identity
  }

  private async ensureClick(): Promise<boolean> {
    if (this.clickDisabled) return false
    if (this.clickOk) return true
    if (this.clickFailedAt !== 0 && this.now() - this.clickFailedAt < REGISTRATION_RETRY_MS) {
      return false
    }
    if (this.click !== undefined) return this.click
    const pending = this.runClickTask(async () => {
      if (this.clickDisabled) return false
      const ok = await this.registerClick().catch(() => false)
      if (!this.clickDisabled) {
        this.clickOk = ok
        if (!ok) this.clickFailedAt = this.now()
      }
      return ok
    }).finally(() => {
      this.click = undefined
    })
    this.click = pending
    return pending
  }

  /**
   * Run one protocol-key operation. Registration and removal both check then
   * write the registry across several processes; serializing them here keeps
   * this plugin's own operations from interleaving with each other.
   */
  private runClickTask<T>(task: () => Promise<T>): Promise<T> {
    const run = this.clickChain.then(task, task)
    this.clickChain = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  private async registerClick(): Promise<boolean> {
    // The script is the only executable part of the click path; a registration
    // pointing at a missing file would turn every click into a no-op.
    const scriptPath = this.clickScriptPath
    if (!existsSync(scriptPath)) return false
    const writes = clickWrites(scriptPath)
    if (writes === null) return false
    const commandKey = `HKCU\\Software\\Classes\\${CLICK_SCHEME}\\shell\\open\\command`
    const expected = writes.find((write) => write.key === commandKey && write.value === null)?.data
    if (expected === undefined) return false
    const owner = await this.clickKeyOwner()
    if (owner !== 'ours' && owner !== 'absent') {
      this.clickConflicted = owner === 'other'
      return false
    }
    this.clickConflicted = false
    if (!(await this.addValues(writes))) return false
    // The install path can contain Unicode that reg.exe's stdout cannot represent.
    return (await this.runProtocolScript(VERIFY_PROTOCOL_SCRIPT, expected)) === 0
  }

  private async runProtocolScript(script: string, stdin?: string): Promise<number | null> {
    const outcome = await this.runProcess({
      file: this.powershellPath,
      args: [...POWERSHELL_FLAGS, '-Command', script],
      ...(stdin === undefined ? {} : { stdin }),
      timeoutMs: REGISTRY_TIMEOUT_MS,
    })
    return outcome.kind === 'ok' || outcome.kind === 'exit' ? outcome.code : null
  }

  /**
   * Ownership is proved by the exact registry value, never inferred from a
   * failed read. A foreign or unreadable key is left untouched.
   */
  private async clickKeyOwner(): Promise<'ours' | 'other' | 'absent' | 'unknown'> {
    switch (await this.runProtocolScript(OWNER_QUERY_SCRIPT)) {
      case 10:
        return 'absent'
      case 12:
        return 'ours'
      case 13:
        return 'other'
      default:
        return 'unknown'
    }
  }

  /**
   * Delete the protocol key this plugin owns.
   *
   * Only the click helper is removed: the AUMID key stays valid for an
   * installed plugin and clearing history happens on disposal. The owner check
   * makes the call a no-op for a key another program owns.
   */
  async unregister(): Promise<boolean> {
    if (this.platform !== 'win32') return false
    // Once removal was requested this process must not register the key again.
    this.clickDisabled = true
    try {
      return await this.runClickTask(async () => {
        const owner = await this.clickKeyOwner()
        this.clickConflicted = owner === 'other'
        if (owner !== 'ours') return false
        const scriptPath = this.clickScriptPath
        const expected = protocolCommand(scriptPath)
        if (expected === null) return false
        if ((await this.runProtocolScript(REMOVE_PROTOCOL_SCRIPT, expected)) !== 12) return false
        this.clickOk = false
        this.clickFailedAt = 0
        return true
      })
    } catch {
      return false
    }
  }

  private async addValues(writes: readonly RegistryWrite[]): Promise<boolean> {
    for (const write of writes) {
      const outcome = await this.runProcess({
        file: this.regPath,
        args: regAddArgs(write),
        timeoutMs: REGISTRY_TIMEOUT_MS,
      })
      if (outcome.kind !== 'ok') return false
    }
    return true
  }

  /** Apply the identity writes, then read each one back and compare exactly. */
  private async writeValues(writes: readonly RegistryWrite[]): Promise<boolean> {
    try {
      if (!(await this.addValues(writes))) return false
      for (const write of writes) {
        const outcome = await this.runProcess({
          file: this.regPath,
          args: regQueryArgs(write.key, write.value),
          timeoutMs: REGISTRY_TIMEOUT_MS,
        })
        if (outcome.kind !== 'ok') return false
        if (parseRegQueryValue(outcome.stdout, write.value) !== write.data) return false
      }
      return true
    } catch {
      return false
    }
  }

  private async prepareHelper(): Promise<string | null> {
    try {
      return await this.helperScript()
    } catch {
      return null
    }
  }

  private helperScript(): Promise<string> {
    if (this.helper === undefined) {
      const created = this.writeHelperScript()
      this.helper = created.catch((error: unknown) => {
        this.helper = undefined
        throw error
      })
    }
    return this.helper
  }

  private async writeHelperScript(): Promise<string> {
    const directory = await mkdtemp(join(tmpdir(), HELPER_DIRECTORY_PREFIX))
    this.tempDirectory = directory
    const file = join(directory, HELPER_FILE)
    try {
      await writeFile(file, TOAST_HELPER_SCRIPT, { encoding: 'utf8', mode: 0o600 })
    } catch (error) {
      this.tempDirectory = undefined
      await this.removeTempDirectory(directory)
      throw error
    }
    return file
  }

  private async removeHelper(): Promise<void> {
    if (this.helper !== undefined) {
      try {
        await this.helper
      } catch {
        // Creation failed; the directory (if any) is removed below.
      }
    }
    const directory = this.tempDirectory
    if (directory === undefined) return
    this.tempDirectory = undefined
    await this.removeTempDirectory(directory)
  }

  private async removeTempDirectory(directory: string): Promise<void> {
    // Only ever delete the directory mkdtemp created under the OS temp root;
    // a path-computing mistake must not reach an unrelated directory.
    if (!basename(directory).startsWith(HELPER_DIRECTORY_PREFIX)) return
    if (resolve(dirname(directory)) !== resolve(tmpdir())) return
    await unlink(join(directory, HELPER_FILE)).catch(() => undefined)
    await rmdir(directory).catch(() => undefined)
  }

  private async runProcess(request: ProcessRequest): Promise<ProcessOutcome> {
    if (this.disposed) return { kind: 'cancelled', code: null, stdout: '' }
    const controller = new AbortController()
    this.active.add(controller)
    const tracked = this.runner
      .run(request, controller.signal)
      .catch((): ProcessOutcome => ({ kind: 'error', code: null, stdout: '' }))
    const settled = tracked.then(() => undefined)
    this.pending.add(settled)
    try {
      return await tracked
    } finally {
      this.active.delete(controller)
      this.pending.delete(settled)
    }
  }

  /**
   * Run one toast helper through the concurrency gate.
   *
   * Registry reads, the probe and the shutdown clear stay outside: they are
   * one-shot per process, and a probe queued behind a full show queue could
   * deadlock the first notification.
   */
  private async runShowProcess(request: ProcessRequest, desktop = false): Promise<ProcessOutcome> {
    if (this.stopping) return { kind: 'cancelled', code: null, stdout: '' }
    const result = await this.pool.run<ProcessOutcome>(() => {
      // A slot can be granted after `stopShowing` already closed the pool: the
      // task body is the last moment that can still refuse to spawn.
      if (this.stopping || (desktop && this.desktopDisabled))
        return Promise.resolve({ kind: 'cancelled', code: null, stdout: '' })
      if (!desktop) this.showStarted = true
      return this.runProcess(request)
    })
    if (result.kind === 'ran') return result.value
    return { kind: 'overloaded', code: null, stdout: '' }
  }
}

/** Create the Windows toast backend; the composition root calls this only on win32. */
export function createWin32ToastBackend(options: Win32ToastOptions = {}): NotificationBackend {
  return new Win32ToastBackend(options)
}
