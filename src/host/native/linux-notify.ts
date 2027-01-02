// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * Linux native notifications over the D-Bus session bus.
 *
 * The backend speaks to `org.freedesktop.Notifications` directly: SASL
 * EXTERNAL against `$DBUS_SESSION_BUS_ADDRESS`, `Hello`, and match rules for
 * notification actions and notification service ownership. `Notify` and action
 * signals are bound to the current unique service owner. The activation URL
 * stays inside this process: the daemon sees only the fixed action key
 * `default`, and the host resolves its notification id back to the URL.
 *
 * Bytes and socket access are split: the wire codec in `dbus-wire.ts` is pure,
 * and this file only drives a {@link DbusTransport} injected at construction.
 * Tests supply a fake transport, so the backend is exercised without a Linux
 * socket.
 */

import { connect as connectSocket, type Socket } from 'node:net'
import {
  type BackendResult,
  type ClickStatus,
  currentBody,
  type NotificationBackend,
  type NotificationItem,
  type RefreshBody,
  WITHDRAWN,
} from './backend.ts'
import {
  type DbusMessage,
  encodeMessage,
  MAX_FRAME_BYTES,
  parseSessionBusAddress,
  readFrame,
  type UnixBusAddress,
  type WireValue,
} from './dbus-wire.ts'

/** Name shown by the notification daemon as the sender. */
const APP_NAME = 'DSH'

/** Action key returned by `ActionInvoked` when the user activates the body. */
const DEFAULT_ACTION = 'default'

/** Label for the single notification action. */
const ACTION_LABEL = '打开'

/**
 * Hints ask the daemon for its system event sound.
 *
 * `sound-name` is the documented request; a server that does not implement it
 * falls back to its own behaviour, which is the platform default we want.
 */
const NOTIFICATION_HINTS: ReadonlyMap<string, WireValue> = new Map([
  ['sound-name', 'message-new-instant'],
])

/**
 * Resolve the session bus address with the v2 fallbacks.
 *
 * The environment is authoritative when present. A missing
 * `DBUS_SESSION_BUS_ADDRESS` is common under ssh, systemd user services, and
 * minimal containers; `XDG_RUNTIME_DIR/bus` and `/run/user/<uid>/bus` are the
 * conventional locations for the same per-user bus. `null` for `uid` disables
 * the process fallback when the caller already knows no user bus exists.
 */
export function resolveSessionBusAddress(
  env: NodeJS.ProcessEnv = process.env,
  uid: number | null | undefined = process.getuid?.(),
): string | undefined {
  const explicit = env.DBUS_SESSION_BUS_ADDRESS
  if (typeof explicit === 'string' && explicit.trim() !== '') return explicit
  const runtime = env.XDG_RUNTIME_DIR
  if (typeof runtime === 'string' && runtime.trim() !== '') {
    return `unix:path=${encodeURIComponent(`${runtime.replace(/\/+$/, '')}/bus`)}`
  }
  if (uid !== undefined && uid !== null) {
    return `unix:path=${encodeURIComponent(`/run/user/${uid}/bus`)}`
  }
  return undefined
}

const DBUS_DESTINATION = 'org.freedesktop.DBus'
const DBUS_PATH = '/org/freedesktop/DBus'
const DBUS_INTERFACE = 'org.freedesktop.DBus'
const NOTIFICATIONS_DESTINATION = 'org.freedesktop.Notifications'
const NOTIFICATIONS_PATH = '/org/freedesktop/Notifications'
const NOTIFICATIONS_INTERFACE = 'org.freedesktop.Notifications'

// One match covers both ActionInvoked and NotificationClosed.
const NOTIFICATION_SIGNAL_RULE =
  `type='signal',sender='${NOTIFICATIONS_DESTINATION}',path='${NOTIFICATIONS_PATH}',` +
  `interface='${NOTIFICATIONS_INTERFACE}'`
const OWNER_CHANGED_RULE =
  `type='signal',sender='${DBUS_DESTINATION}',path='${DBUS_PATH}',` +
  `interface='${DBUS_INTERFACE}',member='NameOwnerChanged',arg0='${NOTIFICATIONS_DESTINATION}'`
const NO_OWNER_ERROR = 'org.freedesktop.DBus.Error.NameHasNoOwner'
const UNIQUE_BUS_NAME = /^:[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)+$/

/** SASL, Hello, match rules, and the owner snapshot share this budget. */
const SETUP_TIMEOUT_MS = 2000

/** Every method call waits at most this long for its reply. */
const CALL_TIMEOUT_MS = 2000

/** Starting a transport socket is itself bounded. */
const CONNECT_TIMEOUT_MS = 2000

/** Concurrent unacknowledged calls; the notifier never has more than a few. */
const MAX_PENDING_CALLS = 32

/** Notification ids kept for click routing; older ids are forgotten. */
const MAX_TRACKED_NOTIFICATIONS = 16

/** Bytes accepted before a frame is parsed; two maximum frames plus slack. */
const MAX_INBOUND_BYTES = MAX_FRAME_BYTES * 2

/** Authentication responses cannot be larger than this. */
const MAX_AUTH_BYTES = 8 * 1024

/** Bounds the SASL line loop against a peer that only sends CRLFs. */
const MAX_AUTH_LINES = 16

/** Defensive cap for notification text crossing the D-Bus boundary. */
const MAX_TEXT_CODE_POINTS = 4096

/** One bidirectional byte stream to the bus. */
export interface DbusTransport {
  write(chunk: Buffer): void
  close(): void
  onData(listener: (chunk: Buffer) => void): void
  onClose(listener: (reason: string) => void): void
}

/** Opens the transport for a parsed address; injected by tests. */
export type DbusConnector = (
  address: UnixBusAddress,
  signal: AbortSignal,
) => DbusTransport | Promise<DbusTransport>

/** Construction options for {@link createLinuxDbusBackend}. */
export interface LinuxDbusBackendOptions {
  /** Raw `$DBUS_SESSION_BUS_ADDRESS` value; defaults to the process environment. */
  readonly address?: string | undefined
  /** Transport factory; defaults to a Unix socket. */
  readonly connect?: DbusConnector | undefined
  /**
   * Receives the opaque activation URL of an accepted click. A boolean or a
   * resolved boolean means "keep the notification id mapped for another
   * attempt"; `void` or `false` consumes/forgets the mapping immediately.
   */
  readonly onActivate?:
    | ((activationUrl: string) => undefined | boolean | Promise<boolean>)
    | undefined
  /**
   * Receives a fixed failure code for an error the backend caught while
   * driving an injected callback. Must not throw; it exists so a bug in the
   * composition root cannot disappear without a trace.
   */
  readonly onError?: ((reason: string) => void) | undefined
}

/** A failure code safe to log or return; never derived from bus text. */
type FailureReason =
  | 'disposed'
  | 'no-address'
  | 'bus-unavailable'
  | 'connect-timeout'
  | 'connect-failed'
  | 'auth-rejected'
  | 'auth-too-large'
  | 'auth-too-many-lines'
  | 'setup-timeout'
  | 'hello-rejected'
  | 'match-rejected'
  | 'owner-rejected'
  | 'call-timeout'
  | 'bus-closed'
  | 'bus-busy'
  | 'protocol-error'
  | 'write-failed'
  | 'notify-rejected'
  | 'notify-invalid-reply'
  | 'notify-failed'
  | 'setup-failed'
  | 'stale-session'

class DbusCallError extends Error {
  readonly reason: FailureReason

  constructor(reason: FailureReason) {
    super(reason)
    this.name = 'DbusCallError'
    this.reason = reason
  }
}

interface NotificationService {
  readonly destination: string
  capabilities: { readonly actions: boolean; readonly markup: boolean } | null
  query: Promise<void> | null
}

interface Activation {
  readonly url: string
  pending: boolean
}

interface PendingCall {
  readonly destination: string
  readonly onReply: CallSpec['onReply']
  readonly resolve: (message: DbusMessage) => void
  readonly reject: (error: DbusCallError) => void
  readonly timer: ReturnType<typeof setTimeout>
}

/** One method call; grouped so the call site stays within the parameter budget. */
interface CallSpec {
  readonly destination: string
  readonly path: string
  readonly interface: string
  readonly member: string
  readonly signature: string
  readonly body: readonly WireValue[]
  readonly onReply?: (message: DbusMessage) => void
}

interface Deferred<T> {
  readonly promise: Promise<T>
  resolve(value: T): void
  reject(error: Error): void
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

interface AuthPhase {
  buffer: Buffer
  lines: number
  readonly deferred: Deferred<void>
}

type BackendState = 'idle' | 'connecting' | 'ready' | 'closed' | 'disposed'

/**
 * Create the Linux D-Bus notification backend.
 *
 * Construction reads the address without connecting. Probes and deliveries
 * share in-flight bus setup, and reconnect only when called.
 */
export function createLinuxDbusBackend(options: LinuxDbusBackendOptions = {}): NotificationBackend {
  return new LinuxDbusBackend(options)
}

class LinuxDbusBackend implements NotificationBackend {
  readonly kind = 'linux-dbus' as const
  readonly #address: UnixBusAddress | null
  readonly #connect: DbusConnector
  readonly #onActivate: LinuxDbusBackendOptions['onActivate']
  readonly #onError: (reason: string) => void
  readonly #pending = new Map<number, PendingCall>()
  readonly #activations = new Map<number, Activation>()

  #state: BackendState = 'idle'
  #transport: DbusTransport | null = null
  #cancelConnect: (() => void) | null = null
  #generation = 0
  #service: NotificationService | null = null
  #notificationEpoch = 0
  #ownerSetup: Promise<void> | null = null
  #serial = 1
  #inbound: Buffer = Buffer.alloc(0)
  #auth: AuthPhase | null = null
  #setup: Promise<void> | null = null

  constructor(options: LinuxDbusBackendOptions) {
    this.#address = parseSessionBusAddress(options.address ?? resolveSessionBusAddress())
    this.#connect = options.connect ?? connectUnixTransport
    this.#onActivate = options.onActivate
    this.#onError = options.onError ?? (() => {})
  }

  clickStatus(): ClickStatus {
    const capabilities = this.#service?.capabilities
    if (!capabilities) return 'pending'
    return capabilities.actions && this.#onActivate !== undefined ? 'ready' : 'unsupported'
  }

  async probe(): Promise<boolean> {
    if (this.#state === 'disposed' || this.#address === null) return false
    try {
      const service = await this.#getService()
      return service === this.#service && service.capabilities !== null
    } catch {
      return false
    }
  }

  async show(item: NotificationItem, refresh?: RefreshBody): Promise<BackendResult> {
    if (this.#state === 'disposed') return { ok: false, reason: 'disposed' }
    try {
      const service = await this.#getService()
      if (service !== this.#service) return { ok: false, reason: 'stale-session' }
      const body = currentBody(item, refresh)
      if (body === null) return WITHDRAWN
      const url = this.clickStatus() === 'ready' ? item.activationUrl : null
      const reply = await this.#call({
        destination: service.destination,
        path: NOTIFICATIONS_PATH,
        interface: NOTIFICATIONS_INTERFACE,
        member: 'Notify',
        signature: 'susssasa{sv}i',
        body: [
          APP_NAME,
          0,
          item.iconPath ?? '',
          dbusText(item.title),
          notificationBody(body, service.capabilities?.markup ?? true),
          url === null ? [] : [DEFAULT_ACTION, ACTION_LABEL],
          NOTIFICATION_HINTS,
          -1,
        ],
        onReply: (message) => {
          const id = notificationId(message)
          if (service === this.#service && id !== null) this.#rememberActivation(id, url)
        },
      })
      if (service !== this.#service) return { ok: false, reason: 'stale-session' }
      if (reply.kind !== 'method-return') return { ok: false, reason: 'notify-rejected' }
      if (notificationId(reply) === null) return { ok: false, reason: 'notify-invalid-reply' }
      return { ok: true }
    } catch (error) {
      return { ok: false, reason: error instanceof DbusCallError ? error.reason : 'notify-failed' }
    }
  }

  dispose(): Promise<void> {
    if (this.#state === 'disposed') return Promise.resolve()
    this.#state = 'disposed'
    this.#cancelConnect?.()
    this.#generation += 1
    this.#setup = null
    this.#ownerSetup = null
    this.#inbound = Buffer.alloc(0)
    this.#setNotificationOwner(null)

    const auth = this.#auth
    this.#auth = null
    auth?.deferred.reject(new DbusCallError('disposed'))
    this.#rejectPending('disposed')

    const transport = this.#transport
    this.#transport = null
    if (transport !== null) this.#closeTransport(transport)
    return Promise.resolve()
  }

  #ensureReady(): Promise<void> {
    if (this.#state === 'ready') return Promise.resolve()
    if (this.#setup !== null) return this.#setup
    if (this.#address === null) return Promise.reject(new DbusCallError('no-address'))

    this.#state = 'connecting'
    this.#generation += 1
    const generation = this.#generation
    const setup = this.#startSession(generation)
    this.#setup = setup
    setup.then(
      () => {
        if (this.#setup === setup) this.#setup = null
      },
      () => {
        if (this.#setup === setup) this.#setup = null
      },
    )
    return setup
  }

  async #startSession(generation: number): Promise<void> {
    const address = this.#address
    if (address === null) throw new DbusCallError('no-address')

    const transport = await this.#openTransport(address)
    if (generation !== this.#generation || this.#state === 'disposed') {
      this.#closeTransport(transport)
      throw new DbusCallError('stale-session')
    }

    this.#transport = transport
    const authDeferred = createDeferred<void>()
    this.#auth = { buffer: Buffer.alloc(0), lines: 0, deferred: authDeferred }
    const timer = setTimeout(() => this.#fail(generation, 'setup-timeout'), SETUP_TIMEOUT_MS)
    transport.onData((chunk) => this.#handleData(generation, chunk))
    // A transport that closed before the listeners were attached calls the
    // close listener synchronously; the auth deferral must already exist so
    // that path rejects instead of leaving the setup await pending.
    transport.onClose(() => this.#handleClose(generation))

    try {
      this.#writeAuthPreamble()
      await authDeferred.promise
      if (generation !== this.#generation) throw new DbusCallError('stale-session')

      const hello = await this.#callBus('Hello', '', [])
      if (
        hello.kind !== 'method-return' ||
        hello.signature !== 's' ||
        !isUniqueBusName(hello.body[0])
      ) {
        throw new DbusCallError('hello-rejected')
      }

      // A snapshot without a live subscription can miss a subsequent handoff.
      await this.#addMatch(OWNER_CHANGED_RULE)
      await this.#addMatch(NOTIFICATION_SIGNAL_RULE)
      await this.#readNotificationOwner()

      if (generation !== this.#generation) throw new DbusCallError('stale-session')
      this.#state = 'ready'
    } catch (error) {
      const reason = error instanceof DbusCallError ? error.reason : 'setup-failed'
      this.#fail(generation, reason)
      throw error instanceof DbusCallError ? error : new DbusCallError('setup-failed')
    } finally {
      clearTimeout(timer)
    }
  }

  async #addMatch(rule: string): Promise<void> {
    const reply = await this.#callBus('AddMatch', 's', [rule])
    if (reply.kind !== 'method-return' || reply.signature !== '') {
      throw new DbusCallError('match-rejected')
    }
  }

  async #readNotificationOwner(): Promise<void> {
    const generation = this.#generation
    const epoch = this.#notificationEpoch
    const reply = await this.#callBus('GetNameOwner', 's', [NOTIFICATIONS_DESTINATION])
    if (this.#generation !== generation) throw new DbusCallError('stale-session')

    let owner: string | null = null
    if (
      reply.kind === 'method-return' &&
      reply.signature === 's' &&
      isUniqueBusName(reply.body[0])
    ) {
      owner = reply.body[0]
    } else if (reply.kind !== 'error' || reply.errorName !== NO_OWNER_ERROR) {
      throw new DbusCallError('owner-rejected')
    }
    // A subscribed change may already have supplied a newer state by the time
    // this await resumes, even if its signal followed the reply in one chunk.
    if (this.#notificationEpoch === epoch) this.#setNotificationOwner(owner)
  }

  async #getService(): Promise<NotificationService> {
    if (this.#state !== 'ready') await this.#ensureReady()
    if (this.#state !== 'ready') throw new DbusCallError('bus-unavailable')
    if (this.#service === null) {
      if (this.#ownerSetup === null) {
        const setup = this.#startNotificationService().finally(() => {
          if (this.#ownerSetup === setup) this.#ownerSetup = null
        })
        this.#ownerSetup = setup
      }
      await this.#ownerSetup
    }
    const service = this.#service
    if (service === null) throw new DbusCallError('bus-unavailable')
    // The cache and the in-flight query belong to this ownership interval,
    // even if the same unique name later acquires the service again.
    if (service.capabilities === null) {
      service.query ??= this.#readCapabilities(service).finally(() => {
        service.query = null
      })
      await service.query
    }
    return service
  }

  async #startNotificationService(): Promise<void> {
    const generation = this.#generation
    // A call to a unique bus name cannot auto-activate the well-known service.
    const reply = await this.#callBus('StartServiceByName', 'su', [NOTIFICATIONS_DESTINATION, 0])
    if (this.#generation !== generation) throw new DbusCallError('stale-session')
    if (this.#service !== null) return
    const result = reply.body[0]
    if (
      reply.kind !== 'method-return' ||
      reply.signature !== 'u' ||
      (result !== 1 && result !== 2)
    ) {
      throw new DbusCallError('bus-unavailable')
    }
    await this.#readNotificationOwner()
  }

  #callBus(member: string, signature: string, body: readonly WireValue[]): Promise<DbusMessage> {
    return this.#call({
      destination: DBUS_DESTINATION,
      path: DBUS_PATH,
      interface: DBUS_INTERFACE,
      member,
      signature,
      body,
    })
  }

  async #readCapabilities(service: NotificationService): Promise<void> {
    const reply = await this.#call({
      destination: service.destination,
      path: NOTIFICATIONS_PATH,
      interface: NOTIFICATIONS_INTERFACE,
      member: 'GetCapabilities',
      signature: '',
      body: [],
    })
    // An unknown capability set still permits a display-only, escaped Notify.
    const values = reply.body[0]
    if (reply.kind !== 'method-return' || reply.signature !== 'as' || !Array.isArray(values)) return
    service.capabilities = {
      actions: values.includes('actions'),
      markup: values.includes('body-markup'),
    }
  }

  #openTransport(address: UnixBusAddress): Promise<DbusTransport> {
    return new Promise((resolve, reject) => {
      const controller = new AbortController()
      let settled = false
      const settle = (action: () => void): void => {
        if (settled) return
        settled = true
        this.#cancelConnect = null
        clearTimeout(timer)
        action()
      }
      const cancel = (reason: FailureReason): void => {
        settle(() => {
          controller.abort()
          reject(new DbusCallError(reason))
        })
      }
      const timer = setTimeout(() => cancel('connect-timeout'), CONNECT_TIMEOUT_MS)
      this.#cancelConnect = () => cancel('disposed')

      Promise.resolve()
        .then(() => {
          controller.signal.throwIfAborted()
          return this.#connect(address, controller.signal)
        })
        .then(
          (transport) => {
            if (settled) {
              this.#closeTransport(transport)
              return
            }
            settle(() => resolve(transport))
          },
          () => settle(() => reject(new DbusCallError('connect-failed'))),
        )
    })
  }

  #writeAuthPreamble(): void {
    const transport = this.#transport
    if (transport === null) return
    const uid = process.getuid?.() ?? 0
    const token = Buffer.from(String(uid), 'ascii').toString('hex')
    const preamble = Buffer.concat([
      Buffer.from([0]),
      Buffer.from(`AUTH EXTERNAL ${token}\r\n`, 'ascii'),
    ])
    try {
      transport.write(preamble)
    } catch {
      this.#fail(this.#generation, 'write-failed')
    }
  }

  #writeAuthLine(line: string): void {
    const transport = this.#transport
    if (transport === null) return
    try {
      transport.write(Buffer.from(line, 'ascii'))
    } catch {
      this.#fail(this.#generation, 'write-failed')
    }
  }

  #handleData(generation: number, chunk: Buffer): void {
    if (generation !== this.#generation) return
    if (this.#auth !== null) {
      this.#consumeAuth(chunk)
      return
    }
    if (this.#state === 'closed' || this.#state === 'disposed') return
    this.#appendInbound(chunk)
  }

  #appendInbound(chunk: Buffer): void {
    if (this.#inbound.length + chunk.length > MAX_INBOUND_BYTES) {
      this.#fail(this.#generation, 'protocol-error')
      return
    }
    this.#inbound = Buffer.concat([this.#inbound, chunk])
    for (;;) {
      const frame = readFrame(this.#inbound)
      if (frame.kind === 'incomplete') return
      if (frame.kind === 'invalid') {
        this.#fail(this.#generation, 'protocol-error')
        return
      }
      this.#inbound = this.#inbound.subarray(frame.bytes)
      this.#handleMessage(frame.message)
      if (this.#transport === null) {
        // The handler may have closed the session; stop parsing a dead stream.
        return
      }
    }
  }

  #consumeAuth(chunk: Buffer): void {
    const auth = this.#auth
    if (auth === null) return
    if (auth.buffer.length + chunk.length > MAX_AUTH_BYTES) {
      this.#fail(this.#generation, 'auth-too-large')
      return
    }
    auth.buffer = Buffer.concat([auth.buffer, chunk])

    for (;;) {
      const end = auth.buffer.indexOf('\r\n')
      if (end < 0) return
      if (auth.lines >= MAX_AUTH_LINES) {
        this.#fail(this.#generation, 'auth-too-many-lines')
        return
      }
      auth.lines += 1
      const line = auth.buffer.subarray(0, end).toString('ascii')
      auth.buffer = auth.buffer.subarray(end + 2)

      if (line.startsWith('OK')) {
        this.#auth = null
        this.#writeAuthLine('BEGIN\r\n')
        const leftover = auth.buffer
        auth.buffer = Buffer.alloc(0)
        if (leftover.length > 0) this.#appendInbound(leftover)
        auth.deferred.resolve(undefined)
        return
      }
      if (line.startsWith('DATA')) {
        const uid = process.getuid?.() ?? 0
        const response = Buffer.from(String(uid), 'ascii').toString('hex')
        this.#writeAuthLine(`DATA ${response}\r\n`)
        continue
      }
      if (line.startsWith('REJECTED') || line.startsWith('ERROR')) {
        this.#fail(this.#generation, 'auth-rejected')
        return
      }
      // Other SASL lines (AGREE_UNIX_FD and similar) carry no state we use.
    }
  }

  #call(spec: CallSpec): Promise<DbusMessage> {
    const transport = this.#transport
    if (transport === null) return Promise.reject(new DbusCallError('bus-unavailable'))
    if (this.#pending.size >= MAX_PENDING_CALLS) {
      return Promise.reject(new DbusCallError('bus-busy'))
    }

    const serial = this.#allocateSerial()
    let frame: Buffer
    try {
      frame = encodeMessage({
        kind: 'method-call',
        serial,
        destination: spec.destination,
        path: spec.path,
        interface: spec.interface,
        member: spec.member,
        signature: spec.signature,
        body: spec.body,
      })
    } catch {
      return Promise.reject(new DbusCallError('write-failed'))
    }

    return new Promise<DbusMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(serial)
        reject(new DbusCallError('call-timeout'))
      }, CALL_TIMEOUT_MS)
      const { destination, onReply } = spec
      this.#pending.set(serial, { destination, onReply, resolve, reject, timer })
      try {
        transport.write(frame)
      } catch {
        this.#pending.delete(serial)
        clearTimeout(timer)
        reject(new DbusCallError('write-failed'))
      }
    })
  }

  #allocateSerial(): number {
    const serial = this.#serial
    this.#serial = serial >= 0xffffffff ? 1 : serial + 1
    return serial
  }

  #handleMessage(message: DbusMessage): void {
    if (message.kind === 'method-return' || message.kind === 'error') {
      const replySerial = message.replySerial
      if (replySerial === null) return
      const pending = this.#pending.get(replySerial)
      if (pending === undefined) return
      // Routing failures originate at the bus rather than the addressed peer.
      const busError = message.kind === 'error' && message.sender === DBUS_DESTINATION
      if (message.sender !== pending.destination && !busError) return
      this.#pending.delete(replySerial)
      clearTimeout(pending.timer)
      // A following signal in this same read must observe the reply's ID mapping.
      pending.onReply?.(message)
      pending.resolve(message)
      return
    }
    if (message.kind !== 'signal') return
    if (message.interface === DBUS_INTERFACE) this.#handleOwnerChanged(message)
    else this.#handleNotificationSignal(message)
  }

  #handleOwnerChanged(message: DbusMessage): void {
    if (
      message.sender !== DBUS_DESTINATION ||
      message.path !== DBUS_PATH ||
      message.member !== 'NameOwnerChanged' ||
      message.signature !== 'sss' ||
      message.body[0] !== NOTIFICATIONS_DESTINATION
    ) {
      return
    }
    const previous = message.body[1]
    const next = message.body[2]
    if (previous === next || (previous !== '' && !isUniqueBusName(previous))) return
    if (next === '' || isUniqueBusName(next)) this.#setNotificationOwner(next === '' ? null : next)
  }

  #setNotificationOwner(owner: string | null): void {
    if (this.#state === 'ready' && this.#service !== null) {
      this.#rejectPending('stale-session', this.#service.destination)
    }
    this.#service = owner === null ? null : { destination: owner, capabilities: null, query: null }
    this.#notificationEpoch += 1
    this.#activations.clear()
  }

  #handleNotificationSignal(message: DbusMessage): void {
    if (
      message.sender !== this.#service?.destination ||
      message.path !== NOTIFICATIONS_PATH ||
      message.interface !== NOTIFICATIONS_INTERFACE
    ) {
      return
    }
    const id = message.body[0]
    if (typeof id !== 'number' || id === 0) return
    if (message.member === 'NotificationClosed' && message.signature === 'uu') {
      this.#activations.delete(id)
      return
    }
    if (
      message.member !== 'ActionInvoked' ||
      message.signature !== 'us' ||
      message.body[1] !== DEFAULT_ACTION ||
      this.#onActivate === undefined
    ) {
      return
    }
    const activation = this.#activations.get(id)
    if (!activation || activation.pending) return
    activation.pending = true
    const finish = (retryable: boolean | undefined): void => {
      // An ID can be reused even by the same daemon, with the same URL.
      if (this.#activations.get(id) !== activation) return
      if (retryable === true) activation.pending = false
      else this.#activations.delete(id)
    }
    try {
      const result = this.#onActivate(activation.url)
      if (result === undefined || typeof result === 'boolean') {
        finish(result)
        return
      }
      void result.then(finish, () => {
        if (this.#activations.get(id) !== activation) return
        // The token journal gates retry after an unexpected callback error.
        finish(true)
        this.#onError('activation-handler-failed')
      })
    } catch {
      finish(false)
      this.#onError('activation-handler-failed')
    }
  }

  #rememberActivation(id: number, url: string | null): void {
    this.#activations.delete(id)
    if (url === null) return
    if (this.#activations.size >= MAX_TRACKED_NOTIFICATIONS) {
      const oldest = this.#activations.keys().next()
      if (!oldest.done) this.#activations.delete(oldest.value)
    }
    this.#activations.set(id, { url, pending: false })
  }

  #handleClose(generation: number): void {
    if (generation !== this.#generation) return
    this.#fail(generation, 'bus-closed')
  }

  #fail(generation: number, reason: FailureReason): void {
    if (generation !== this.#generation) return
    if (this.#state === 'closed' || this.#state === 'disposed') return
    this.#generation += 1
    this.#state = 'closed'
    this.#ownerSetup = null
    this.#inbound = Buffer.alloc(0)
    this.#setNotificationOwner(null)

    const auth = this.#auth
    this.#auth = null
    auth?.deferred.reject(new DbusCallError(reason))

    const transport = this.#transport
    this.#transport = null
    this.#rejectPending(reason)
    if (transport !== null) this.#closeTransport(transport)
  }

  #closeTransport(transport: DbusTransport): void {
    try {
      transport.close()
    } catch {
      // The port contract says close must not throw; if an implementation
      // breaks it, the socket is already unusable and only reporting remains.
      this.#onError('transport-close-failed')
    }
  }

  #rejectPending(reason: FailureReason, destination?: string): void {
    for (const [serial, pending] of this.#pending) {
      if (destination !== undefined && pending.destination !== destination) continue
      this.#pending.delete(serial)
      clearTimeout(pending.timer)
      pending.reject(new DbusCallError(reason))
    }
  }
}

function isUniqueBusName(value: WireValue | undefined): value is string {
  return typeof value === 'string' && value.length <= 255 && UNIQUE_BUS_NAME.test(value)
}

function notificationId(reply: DbusMessage): number | null {
  if (reply.kind !== 'method-return' || reply.signature !== 'u') return null
  const id = reply.body[0]
  return typeof id === 'number' && id > 0 ? id : null
}

function notificationBody(value: string, markup: boolean): string {
  const text = dbusText(value)
  // Escape after truncation so the length cap never splits a markup entity.
  return markup
    ? text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    : text
}

function dbusText(value: string): string {
  const withoutNul = value.replaceAll('\u0000', '')
  if (withoutNul.length <= MAX_TEXT_CODE_POINTS) return withoutNul

  let end = 0
  let points = 0
  for (const point of withoutNul) {
    end += point.length
    points += 1
    if (points === MAX_TEXT_CODE_POINTS) return withoutNul.slice(0, end)
  }
  return withoutNul
}

function connectUnixTransport(
  address: UnixBusAddress,
  signal: AbortSignal,
): Promise<DbusTransport> {
  // Linux abstract namespace sockets are addressed by a leading NUL byte.
  const socketPath = address.kind === 'abstract' ? `\u0000${address.name}` : address.name
  return new Promise((resolve, reject) => {
    const socket = connectSocket({ path: socketPath, signal })
    const transport = new SocketTransport(socket)
    socket.once('connect', () => {
      socket.unref()
      resolve(transport)
    })
    socket.once('error', () => reject(new DbusCallError('connect-failed')))
  })
}

class SocketTransport implements DbusTransport {
  readonly #socket: Socket
  readonly #dataListeners: Array<(chunk: Buffer) => void> = []
  readonly #closeListeners: Array<(reason: string) => void> = []
  #closed = false
  #closeReason = 'socket-closed'

  constructor(socket: Socket) {
    this.#socket = socket
    socket.on('data', (chunk: Buffer) => {
      for (const listener of this.#dataListeners) listener(chunk)
    })
    socket.on('error', () => this.#close('socket-error'))
    socket.on('close', () => this.#close('socket-closed'))
  }

  onData(listener: (chunk: Buffer) => void): void {
    if (this.#closed) return
    this.#dataListeners.push(listener)
  }

  onClose(listener: (reason: string) => void): void {
    if (this.#closed) {
      listener(this.#closeReason)
      return
    }
    this.#closeListeners.push(listener)
  }

  write(chunk: Buffer): void {
    if (this.#closed) throw new DbusCallError('bus-closed')
    this.#socket.write(chunk)
  }

  close(): void {
    this.#close('socket-closed')
  }

  #close(reason: string): void {
    if (this.#closed) return
    this.#closed = true
    this.#closeReason = reason
    this.#socket.destroy()
    for (const listener of this.#closeListeners) listener(reason)
    this.#closeListeners.length = 0
    this.#dataListeners.length = 0
  }
}
