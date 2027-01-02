// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * The Windows toast backend.
 *
 * Two Windows facts shape this module. An unpackaged process has no package
 * identity, so its AppUserModelId must exist under HKCU before the toast
 * manager will show anything for it. Only an optional desktop action needs
 * the `dsh-notify:` handler: a fixed command forwards an opaque ticket to
 * the current host. Web toasts use a browser landing URL by default. The
 * optional local tab path binds WinRT events in a shared, live helper.
 *
 * WinRT has no dependency-free binding for Node, so ordinary toasts use a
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

import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rename, rmdir, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { isLoopbackHttpOrigin } from '../advertised-origin.ts'
import {
  type BackendResult,
  type ClickStatus,
  currentBody,
  type LaunchStatus,
  type NativeDiagnostics,
  type NotificationBackend,
  type NotificationItem,
  type RefreshBody,
  WITHDRAWN,
} from './backend.ts'
import { ProcessPool } from './process-pool.ts'
import { createSpawnRunner } from './process-runner.ts'
import { windowsPowerShellPath, windowsRegPath } from './system-paths.ts'
import { Win32Jump } from './win32-jump.ts'
import { type RegistrationOperation, registrationRequest } from './win32-registration.ts'
import { desktopActionPort, toastLaunch } from './win32-toast-activation.ts'
import { toastTag } from './win32-toast-command.ts'
import {
  APP_ID,
  CLEAR_TIMEOUT_MS,
  DESKTOP_APP_ID,
  DESKTOP_GROUP,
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
import { TOAST_HELPER_SCRIPT } from './win32-toast-scripts.ts'
import type {
  ProcessOutcome,
  ProcessRequest,
  Win32PortIo,
  Win32ProcessRunner,
  Win32ToastOptions,
} from './win32-toast-types.ts'
import { buildToastXml, hasInvalidXmlCharacter, type ToastXmlInput } from './win32-toast-xml.ts'

export { activationPort, toastLaunch, windowsActivationPortFile } from './win32-toast-activation.ts'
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

async function writePortFile(file: string, text: string): Promise<void> {
  const temp = `${file}.${randomBytes(8).toString('hex')}.tmp`
  await writeFile(temp, text, { mode: 0o600, flag: 'wx' })
  try {
    await rename(temp, file)
  } catch (error) {
    await unlink(temp).catch(() => undefined)
    throw error
  }
}

class Win32ToastBackend implements NotificationBackend {
  readonly kind = 'win32-toast' as const

  private readonly desktop: Win32ToastOptions['desktop']
  private desktopReady = false
  private desktopDisabled = false
  private desktopRetryAt = 0
  private desktopPreparing: Promise<boolean> | undefined
  private desktopSetting: string | null = null
  private desktopOperation = 0
  private desktopObserved = 0
  private desktopCheckAt = 0
  private readonly platform: NodeJS.Platform
  private readonly runner: Win32ProcessRunner
  private readonly now: () => number
  private readonly portFile: string | undefined
  private readonly portIo: Win32PortIo
  private readonly clickScriptPath: string | undefined
  private readonly activationOrigin: (() => string) | undefined
  private readonly jump = new Win32Jump()
  private readonly group = `ddn-${randomBytes(6).toString('hex')}`
  private portTarget: number | undefined
  private portStatus: ClickStatus = 'pending'
  /** Incremented on every desired-state change and on close. */
  private portGeneration = 0
  /** Serializes port-file updates so the last request always wins on disk. */
  private portWrite: Promise<boolean> = Promise.resolve(false)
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
  private identityFailedAt = Number.NEGATIVE_INFINITY
  private clickOk = false
  private click: Promise<boolean> | undefined
  /** When the last click registration failed; a retry waits out the window. */
  private clickFailedAt = Number.NEGATIVE_INFINITY
  private removing: Promise<boolean> | undefined
  private unregistered = false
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

  /** Set by unregister(): this process must not re-register afterwards. */
  private clickDisabled = false

  constructor(options: Win32ToastOptions) {
    this.desktop = options.desktop
    this.platform = options.platform ?? process.platform
    this.runner = options.processes ?? createSpawnRunner()
    this.now = options.now ?? (() => performance.now())
    this.portFile = options.portFile
    this.clickScriptPath = options.clickScriptPath
    this.activationOrigin = options.activationOrigin
    this.portIo = options.portIo ?? {
      mkdir: async (path) => {
        await mkdir(path, { recursive: true })
      },
      writeFile: writePortFile,
      unlink,
    }
  }

  /** Do not advertise an action until the forwarder can verify its port. */
  private pinPort(port: number): Promise<boolean> {
    const file = this.portFile
    if (!file || this.stopping || this.clickDisabled) return Promise.resolve(false)
    if (port === this.portTarget) return this.portWrite
    const generation = ++this.portGeneration
    this.portTarget = port
    this.portStatus = 'pending'
    this.portWrite = this.portWrite.then(async () => {
      if (generation !== this.portGeneration) return false
      try {
        await this.portIo.mkdir(dirname(file))
        if (generation !== this.portGeneration) return false
        await this.portIo.writeFile(file, `${port}\n`)
        if (generation !== this.portGeneration) return false
        this.portStatus = 'ready'
        return true
      } catch {
        // A stale failure must not cancel a newer same-value request.
        if (generation === this.portGeneration) {
          this.portTarget = undefined
          this.portStatus = 'failed'
        }
        return false
      }
    })
    return this.portWrite
  }

  /** Probe the display only. Web launches and focus-only toasts need no protocol registration. */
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
   * `dsh://open`; when absent, omit the body launch and report `unavailable`.
   * A separate protocol action may still be available.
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
    if (this.desktopActionReady()) return 'ready'
    if (this.clickDisabled || this.stopping || !this.portFile) return 'unsupported'
    if (this.clickOk) return this.portStatus
    if (Number.isFinite(this.clickFailedAt)) return 'failed'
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
    this.lastError = { stage, code, atMs: Date.now() }
  }

  /** The reason the last probe failed, or `null` when it succeeded. */
  unavailable(): string | null {
    return this.unavailableReason
  }

  /** Do not register the legacy protocol or use its AUMID for durable clicks. */
  async prepareDesktop(): Promise<boolean> {
    if (!this.desktop || this.platform !== 'win32' || this.stopping || this.desktopDisabled)
      return false
    if (this.desktopPreparing) return this.desktopPreparing
    if (this.desktopReady) {
      if (!this.desktopAlertsDisabled() || this.now() < this.desktopCheckAt) return true
      // An attached renderer can discover permission changes on its next report.
      // An inconclusive probe must not invalidate a working COM registration.
      this.desktopPreparing = this.probeDesktopSetting()
        .catch(() => false)
        .then(() => this.desktopActionReady())
        .finally(() => {
          this.desktopPreparing = undefined
        })
      return this.desktopPreparing
    }
    if (this.now() < this.desktopRetryAt) return false
    this.desktopPreparing = this.registerDesktop(this.desktop)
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
    return this.probeDesktopSetting()
  }

  private async probeDesktopSetting(): Promise<boolean> {
    const operation = ++this.desktopOperation
    this.desktopCheckAt = this.now() + REGISTRATION_RETRY_MS
    const helper = await this.prepareHelper()
    if (!helper || this.stopping || this.desktopDisabled) return false
    const probe = await this.runProcess({
      file: this.powershellPath,
      args: [...POWERSHELL_FLAGS, '-File', helper, '-Probe', '-Aumid', DESKTOP_APP_ID],
      timeoutMs: PROCESS_TIMEOUT_MS,
    })
    if (probe.kind !== 'ok') return false
    // Newly registered unpackaged identities may have no Setting until the first Show.
    if (operation > this.desktopObserved) {
      this.desktopObserved = operation
      this.desktopSetting = probe.stdout.trim() || null
      if (this.desktopSetting === 'Enabled' && this.lastError?.code === 'toast-disabled')
        this.lastError = null
    }
    return true
  }

  desktopActionReady(): boolean {
    return this.desktopReady && !this.desktopDisabled && !this.stopping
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
      args: [
        ...POWERSHELL_FLAGS,
        '-File',
        helper,
        '-Clear',
        '-Aumid',
        DESKTOP_APP_ID,
        '-Group',
        DESKTOP_GROUP,
      ],
      timeoutMs: CLEAR_TIMEOUT_MS,
    })
    return cleared.kind === 'ok'
  }

  private async showDesktop(
    item: NotificationItem,
    ticket: string,
    refresh?: RefreshBody,
  ): Promise<BackendResult> {
    if (
      item.targetKind !== 'session' ||
      item.activationUrl !== null ||
      item.nativeJump !== undefined ||
      !/^[0-9a-f]{64}$/.test(ticket)
    ) {
      return { ok: false, reason: 'desktop-ticket-invalid' }
    }
    if (!this.desktopReady || this.desktopDisabled) return FAILURE_REGISTRATION
    const operation = ++this.desktopOperation
    const helper = await this.prepareHelper()
    if (!helper) return FAILURE_HELPER
    const result = await this.pool.run<BackendResult>(async () => {
      if (this.stopping || this.disposed || this.desktopDisabled) return FAILURE_DISPOSED
      const body = currentBody(item, refresh)
      if (body === null) return WITHDRAWN
      if (hasInvalidXmlCharacter(body)) return FAILURE_TEXT_INVALID
      if (item.title.trim() === '' && body.trim() === '') return FAILURE_TEXT_EMPTY
      const xml = buildToastXml({
        title: item.title,
        body,
        launch: null,
        desktopTicket: ticket,
        iconSrc: this.iconUriFor(item.iconPath),
      })
      const outcome = await this.runProcess({
        file: this.powershellPath,
        args: [
          ...POWERSHELL_FLAGS,
          '-File',
          helper,
          '-Aumid',
          DESKTOP_APP_ID,
          '-Tag',
          toastTag(item.tag, item.deliveryId),
          '-Group',
          DESKTOP_GROUP,
          '-ExpiresAt',
          String(item.createdAtMs + DESKTOP_HISTORY_MS),
        ],
        stdin: xml,
        timeoutMs: PROCESS_TIMEOUT_MS,
      })
      // Concurrent helpers can exit out of order. Return each delivery's own
      // result but only publish the newest display evidence for lane selection.
      if (outcome.kind === 'ok') {
        if (operation > this.desktopObserved) {
          this.desktopObserved = operation
          this.lastError = null
          this.desktopSetting = 'Enabled'
        }
        return { ok: true }
      }
      const disabled = outcome.kind === 'exit' && outcome.code === 4
      const reason = disabled ? 'toast-disabled' : `toast-${outcome.kind}`
      if (operation > this.desktopObserved) {
        this.desktopObserved = operation
        if (disabled) {
          this.desktopSetting = outcome.stdout.trim() || 'Disabled'
          this.desktopCheckAt = this.now() + REGISTRATION_RETRY_MS
        }
        this.recordError('show', reason)
      }
      return { ok: false, reason }
    })
    if (result.kind === 'ran') return result.value
    return result.reason === 'closed' ? FAILURE_DISPOSED : { ok: false, reason: 'toast-overloaded' }
  }

  async show(item: NotificationItem, refresh?: RefreshBody): Promise<BackendResult> {
    if (this.disposed || this.stopping) return FAILURE_DISPOSED
    if (this.platform !== 'win32') return FAILURE_PLATFORM
    if (hasInvalidXmlCharacter(item.title) || hasInvalidXmlCharacter(item.body)) {
      return FAILURE_TEXT_INVALID
    }
    if (item.title.trim() === '' && item.body.trim() === '') return FAILURE_TEXT_EMPTY

    if (item.desktopTicket !== undefined) return this.showDesktop(item, item.desktopTicket, refresh)
    if (!(await this.ensureIdentity())) {
      this.recordError('registration', 'registration-failed')
      return FAILURE_REGISTRATION
    }
    if (this.disposed || this.stopping) return FAILURE_DISPOSED
    const target = await this.activation(item)
    if (this.stopping) return FAILURE_DISPOSED
    const iconSrc = this.iconUriFor(item.iconPath)
    const helper = await this.prepareHelper()
    if (helper === null) return FAILURE_HELPER
    if (this.disposed) return FAILURE_DISPOSED
    const tag = toastTag(item.tag, item.deliveryId)
    const args = [...POWERSHELL_FLAGS, '-File', helper, '-Aumid', APP_ID, '-Group', this.group]
    if (tag !== '') args.push('-Tag', tag)
    // Never retain a ready-to-run XML document while waiting for a process
    // slot. The host may have revoked this item or changed its permitted copy.
    const result = await this.pool.run<BackendResult>(async () => {
      if (this.stopping || this.disposed) return FAILURE_DISPOSED
      // A desktop button also carries a loopback URL inside its protocol URI.
      // Only a validated Web body launch can be replaced by tab selection.
      const jump =
        item.nativeJump &&
        !target.invalid &&
        !target.action &&
        target.launch &&
        (item.targetKind === 'session' || item.targetKind === 'page') &&
        isLoopbackHttpOrigin(target.launch)
          ? item.nativeJump
          : undefined
      const ready = jump?.current() && (await this.jump.prepare(jump.browser))
      if (this.stopping || this.disposed) return FAILURE_DISPOSED
      const body = currentBody(item, refresh)
      if (body === null) return WITHDRAWN
      if (hasInvalidXmlCharacter(body)) return FAILURE_TEXT_INVALID
      if (item.title.trim() === '' && body.trim() === '') return FAILURE_TEXT_EMPTY
      if (ready && jump?.current()) {
        const xml = buildToastXml({ title: item.title, body, launch: null, iconSrc })
        this.showStarted = true
        if (await this.jump.show(jump, xml, this.group, tag)) {
          this.lastError = null
          return { ok: true }
        }
        this.recordError('show', 'toast-jump-failed')
        return { ok: false, reason: 'toast-jump-failed' }
      }
      const xml = buildToastXml({ title: item.title, body, ...target, iconSrc })
      this.showStarted = true
      const outcome = await this.runProcess({
        file: this.powershellPath,
        args,
        stdin: xml,
        timeoutMs: PROCESS_TIMEOUT_MS,
      })
      if (outcome.kind === 'ok') {
        if (!target.invalid) this.lastError = null
        return target.action ? { ok: true, actionAttached: true } : { ok: true }
      }
      this.recordError('show', `toast-${outcome.kind}`)
      return { ok: false, reason: `toast-${outcome.kind}` }
    })
    if (result.kind === 'ran') return result.value
    return result.reason === 'closed' ? FAILURE_DISPOSED : { ok: false, reason: 'toast-overloaded' }
  }

  private async activation(
    item: NotificationItem,
  ): Promise<Pick<ToastXmlInput, 'launch' | 'action'> & { invalid?: boolean }> {
    const uri = item.activationUrl
    if (uri === null || uri === 'dsh://open') return { launch: uri }
    const desktop = uri.startsWith('dsh-notify:')
    const launch = desktop && this.launch !== 'unavailable' ? 'dsh://open' : null
    let reason = 'activation-url-invalid'
    try {
      const origin = this.activationOrigin?.()
      if (!desktop) {
        const web = toastLaunch(uri, origin)
        if (web !== null) return { launch: web }
      } else if (origin && (item.targetKind === 'session' || item.targetKind === 'page')) {
        const port = desktopActionPort(uri, origin)
        if (port !== null) {
          reason = 'protocol-unavailable'
          if (await this.ensureClick(port)) {
            const label = item.targetKind === 'session' ? '打开会话' : '打开页面'
            return { launch, action: { label, uri } }
          }
        }
      }
    } catch {
      // An unknown origin must not strip the shell entrance or suppress display.
    }
    this.recordError('activation', reason)
    return { launch, invalid: true }
  }

  /**
   * Remove only this instance's toast group from the notification center.
   *
   * The host calls it on a normal shutdown; an abnormal termination leaves the
   * OS history untouched because this process no longer runs. The call is
   * terminal: it refuses waiting shows, aborts running ones, and closes the
   * pool, so nothing can reach the history after it.
   */
  async clearHistory(): Promise<boolean> {
    if (this.disposed || this.platform !== 'win32') return false
    // Nothing may be showing or waiting while the history is cleared: a toast
    // that landed after group removal would survive the shutdown it was
    // meant to be removed by.
    await this.stopShowing()
    // A show that started but whose success flag has not been written yet is
    // exactly the toast a clear must not miss.
    if (!this.showStarted) return true
    const helper = await this.prepareHelper()
    if (helper === null) return false
    const outcome = await this.runProcess({
      file: this.powershellPath,
      args: [
        ...POWERSHELL_FLAGS,
        '-File',
        helper,
        '-Clear',
        '-Aumid',
        APP_ID,
        '-Group',
        this.group,
      ],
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
    this.portGeneration += 1
    this.pool.close()
    this.jump.dispose()
    for (const controller of this.active) controller.abort()
    await Promise.all([...this.pending, this.portWrite])
  }

  private async disposeOnce(): Promise<void> {
    this.disposed = true
    await this.stopShowing()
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
    // a PowerShell process, and a caller in a loop would spawn them
    // without bound. The window is short enough that a manual fix is picked up
    // without a restart.
    if (this.now() - this.identityFailedAt < REGISTRATION_RETRY_MS) {
      return false
    }
    this.identity ??= this.registration('identity')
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

  private async registration(operation: RegistrationOperation): Promise<boolean> {
    if (this.stopping) return false
    const request = registrationRequest(operation, this.clickScriptPath)
    if (!request) return false
    const result = await this.runProcess(request)
    return result.kind === 'ok' && result.stdout.trim() === 'verified'
  }

  private async ensureClick(port: number): Promise<boolean> {
    if (!this.portFile || this.clickDisabled || this.stopping) return false
    if (!this.clickOk) {
      if (this.now() - this.clickFailedAt < REGISTRATION_RETRY_MS) return false
      this.click ??= this.registration('register')
        .then((ok) => {
          this.clickOk = ok
          if (!ok) this.clickFailedAt = this.now()
          return ok
        })
        .finally(() => {
          this.click = undefined
        })
      if (!(await this.click)) return false
    }
    return (await this.pinPort(port)) && !this.clickDisabled && this.portTarget === port
  }

  /** Explicit cleanup fences new actions and waits for any registration already admitted. */
  unregister(): Promise<boolean> {
    if (this.platform !== 'win32' || this.stopping || this.unregistered)
      return Promise.resolve(false)
    this.clickDisabled = true
    this.jump.dispose()
    this.portGeneration += 1
    this.removing ??= this.removeRegistration().finally(() => {
      this.removing = undefined
    })
    return this.removing
  }

  private async removeRegistration(): Promise<boolean> {
    await Promise.all([this.click, this.portWrite])
    this.clickOk = false
    this.unregistered = await this.registration(
      this.desktop ? 'unregister-if-present' : 'unregister',
    )
    if (!this.unregistered) this.clickFailedAt = this.now()
    return this.unregistered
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
}

/** Create the Windows toast backend; the composition root calls this only on win32. */
export function createWin32ToastBackend(options: Win32ToastOptions = {}): NotificationBackend {
  return new Win32ToastBackend(options)
}
