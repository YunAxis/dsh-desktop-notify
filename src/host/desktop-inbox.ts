// SPDX-License-Identifier: GPL-3.0-or-later

/** The COM callback moves a ticket to .pending *before* invoking dsh://open. */
import { createHash, randomBytes } from 'node:crypto'
import { constants, type FSWatcher, watch } from 'node:fs'
import { lstat, mkdir, open, opendir, realpath, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { pickAttachedPage } from '../domain/page-selection.ts'
import {
  type AckReport,
  type DesktopAck,
  DESKTOP_HANDOFF_MS as HANDOFF_MS,
  LIMITS,
  type NavigateCommand,
} from '../shared/contract.ts'
import { type ClickTarget, SESSION_ID_PATTERN } from '../shared/target.ts'
import type { DeepLink } from './entry-url.ts'
import type { ClickRecord } from './ledger.ts'
import { DESKTOP_HISTORY_MS as HISTORY_MS } from './native/win32-toast-config.ts'
import type { PageRegistry } from './page-registry.ts'
import { createTokenService, type TokenService } from './token.ts'

const CLOCK_SKEW_MS = 30_000
const MAX_HISTORY = 128
const ENTRY = /^([0-9a-f]{64})\.(ticket|pending|claim)$/
type SessionTarget = Extract<ClickTarget, { kind: 'session' }>

interface InboxOptions {
  readonly directory: string
  readonly secret: Uint8Array
  readonly now: () => number
  readonly registry: PageRegistry
  /** Undefined while the listener is unbound. Never issue or dispatch in that state. */
  readonly allowed: () => boolean | undefined
  readonly deepLink: DeepLink
  readonly onFirstDispatch?: () => void
  readonly send: (page: string, command: NavigateCommand) => boolean
  readonly record: (row: ClickRecord) => void
  readonly warn: (reason: string) => void
}

interface Entry {
  readonly name: string
  readonly at: number
  readonly dev: number
  readonly ino: number
}

interface Pending extends Entry {
  readonly clickId: string
  readonly deliveryId: string
  readonly target: SessionTarget
  readonly jti: string
  attempts: number
  streamSeq: number | undefined
  pageId: string | null
  retryAt: number
}

function digest(raw: string): string {
  return createHash('sha256').update(raw).digest('hex')
}

/** An isolated token audience survives changes of the host's loopback port. */
export class DesktopInbox {
  private readonly options: InboxOptions
  private tokens: TokenService | undefined
  private readonly directory: string
  private watcher: FSWatcher | undefined
  private pending: Pending | undefined
  private timer: ReturnType<typeof setTimeout> | undefined
  private chain = Promise.resolve()
  private closed = false
  private scheduled = false
  private writing = 0
  private supersededAt = Number.NEGATIVE_INFINITY

  constructor(options: InboxOptions) {
    this.options = options
    this.directory = options.directory
  }

  private async checkDirectory(): Promise<void> {
    const path = this.directory
    if (
      basename(path) !== 'desktop-clicks' ||
      relative(resolve(path), await realpath(path)) !== ''
    ) {
      throw new Error('desktop-directory-redirected')
    }
    const stat = await lstat(path)
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('desktop-directory-invalid')
  }

  async start(): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 })
    await this.checkDirectory()
    this.tokens = createTokenService({
      secret: this.options.secret,
      audience: 'urn:yunaxis:dsh-desktop-notify:windows:v1',
      ttlMs: HISTORY_MS,
      now: this.options.now,
      consumedPath: join(dirname(this.directory), 'desktop-consumed.jsonl'),
    })
    // Install the watcher first so a click during the startup scan is not lost.
    try {
      this.watcher = watch(this.directory, { persistent: false }, (_, name) => {
        if (name === null || name.endsWith('.pending')) this.wake()
      })
      this.watcher.on('error', () => this.options.warn('watch-failed'))
    } catch {
      // Attached page reports and startup scans also discover pending entries.
      this.options.warn('watch-failed')
    }
    await this.entries('ticket', MAX_HISTORY)
    await this.refresh()
  }

  /** Serialize scans with ticket creation; cap callers before any disk IO. */
  private run<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.chain.then(operation)
    this.chain = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }

  async issue(target: SessionTarget): Promise<string> {
    if (
      this.closed ||
      !this.options.allowed() ||
      this.writing >= 16 ||
      !SESSION_ID_PATTERN.test(target.sessionId)
    ) {
      throw new Error('desktop-issue-refused')
    }
    this.writing++
    try {
      return await this.run(async () => {
        await this.entries('ticket', MAX_HISTORY - 1)
        if (this.closed || !this.options.allowed() || !this.tokens)
          throw new Error('desktop-closed')
        const raw = this.tokens.issue(target, undefined, 'windows-desktop')
        const id = digest(raw)
        await writeFile(join(this.directory, `${id}.ticket`), raw, { flag: 'wx', mode: 0o600 })
        return id
      })
    } finally {
      this.writing--
    }
  }

  discard(id: string): Promise<void> {
    return this.run(() => this.remove(`${id}.ticket`))
  }

  private async remove(name: string): Promise<void> {
    if (!ENTRY.test(name)) return
    await this.checkDirectory()
    await unlink(join(this.directory, name)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') this.options.warn('unlink-failed')
    })
  }

  /** Ignore unrelated files. Never follow links or read arbitrary-size payloads. */
  private async entries(kind: 'pending' | 'ticket', keep: number): Promise<Entry[]> {
    await this.checkDirectory()
    const files: Entry[] = []
    const now = this.options.now()
    const ttl = kind === 'ticket' ? HISTORY_MS : HANDOFF_MS
    let count = 0
    for await (const file of await opendir(this.directory)) {
      if (++count > 512) throw new Error('desktop-directory-full')
      if (!file.isFile()) continue
      const suffix = ENTRY.exec(file.name)?.[2]
      // A short-lived .claim belongs to a COM callback that may still be running.
      if (suffix !== kind && !(kind === 'ticket' && suffix === 'claim')) continue
      const stat = await lstat(join(this.directory, file.name)).catch(() => null)
      if (!stat?.isFile() || stat.nlink !== 1) continue
      const age = now - stat.mtimeMs
      if (
        (kind === 'pending' && Math.floor(stat.mtimeMs) <= this.supersededAt) ||
        age > ttl ||
        age < -CLOCK_SKEW_MS ||
        stat.size > LIMITS.tokenBytes ||
        stat.size === 0
      ) {
        await this.remove(file.name)
        continue
      }
      if (suffix === kind)
        files.push({ name: file.name, at: stat.mtimeMs, dev: stat.dev, ino: stat.ino })
    }
    files.sort((a, b) => b.at - a.at || b.name.localeCompare(a.name))
    for (const file of files.splice(keep)) await this.remove(file.name)
    return files
  }

  private async claim(entry: Entry): Promise<Pending | undefined> {
    const handle = await open(
      join(this.directory, entry.name),
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    )
    let raw: string
    try {
      const info = await handle.stat()
      if (
        !info.isFile() ||
        info.nlink !== 1 ||
        info.ino !== entry.ino ||
        info.dev !== entry.dev ||
        info.mtimeMs !== entry.at
      )
        return
      const bytes = Buffer.alloc(LIMITS.tokenBytes + 1)
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0)
      raw = bytes.toString('utf8', 0, bytesRead)
    } finally {
      await handle.close()
    }
    if (`${digest(raw)}.pending` !== entry.name) return
    const verified = this.tokens?.consume(raw, undefined, 'windows-desktop')
    if (!verified?.ok || verified.target.kind !== 'session') return
    return {
      ...entry,
      clickId: `c_${randomBytes(8).toString('hex')}`,
      deliveryId: `d_${randomBytes(8).toString('hex')}`,
      jti: verified.claims.jti,
      target: verified.target,
      attempts: 0,
      pageId: null,
      streamSeq: undefined,
      retryAt: 0,
    }
  }

  /** Keep only the newest valid selection. A forged newer file cannot displace it. */
  private async scan(): Promise<void> {
    const entries = await this.entries('pending', MAX_HISTORY)
    if (this.closed) return
    clearTimeout(this.timer)
    const allowed = this.options.allowed()
    if (allowed === false || (allowed === undefined && this.pending)) {
      this.pending = undefined
      for (const entry of entries) await this.remove(entry.name)
      return
    }
    const current = this.pending
    const now = this.options.now()
    if (current && now - current.at > HANDOFF_MS) this.finish(current, 'not-ready')
    // Don't spend a one-shot ticket while booting. An attached desktop report
    // wakes us immediately; this deadline just cleans up abandoned starts.
    if (!this.pending && (!allowed || !this.receiver(now))) {
      const oldest = entries.at(-1)
      if (oldest) this.retry(oldest.at + HANDOFF_MS - now + 1)
      return
    }
    let winner: Pending | undefined
    for (const entry of entries) {
      if (!winner) {
        winner = this.pending?.name === entry.name ? this.pending : await this.claim(entry)
        if (winner) {
          this.pending = winner
          continue
        }
      }
      await this.remove(entry.name)
    }
    // ACKs are synchronous and can arrive during the removals above.
    if (!winner) this.pending = undefined
    if (!winner || this.closed || this.pending !== winner) return
    if (winner.attempts >= 4 && now >= winner.retryAt) {
      this.finish(winner, 'not-ready')
      await this.remove(winner.name)
      return
    }
    this.dispatch(winner)
  }

  private receiver(time: number, recipient?: string | null) {
    const { registry } = this.options
    return pickAttachedPage(
      registry
        .nativeDesktopPages()
        .filter(
          (page) =>
            (!recipient || page.pageId === recipient) &&
            registry.desktopStream(page.pageId) !== undefined,
        ),
      time,
    )
  }

  private dispatch(item: Pending): void {
    const { registry, now, deepLink, send } = this.options
    const time = now()
    if (
      !this.options.allowed() ||
      Math.floor(item.at) <= this.supersededAt ||
      time - item.at > HANDOFF_MS
    ) {
      this.finish(item, 'not-ready')
      this.wake()
      return
    }
    // A lost receipt is not permission to repeat the click in another window.
    const page = this.receiver(time, item.pageId)
    if (page && time >= item.retryAt && item.attempts < 4) {
      const streamSeq = registry.desktopStream(page.pageId)
      const command = {
        clickId: item.clickId,
        deliveryId: item.deliveryId,
        target: item.target,
        atMs: Math.floor(item.at),
        deepLink: deepLink(item.target),
      }
      if (streamSeq !== undefined && send(page.pageId, command)) {
        item.streamSeq = streamSeq
        item.pageId = page.pageId
        item.attempts++
        if (item.attempts === 1) this.options.onFirstDispatch?.()
        item.retryAt = time + 6000
      } else item.retryAt = time + 1000
    }
    // The same click id lets the renderer resend an ACK without navigating twice.
    this.retry(page ? item.retryAt - time : 2000)
  }

  private retry(delay: number): void {
    this.timer = setTimeout(() => this.wake(), Math.max(1000, delay))
    this.timer.unref()
  }

  refresh(): Promise<void> {
    return this.run(async () => {
      if (!this.closed) await this.scan()
    })
  }

  wake(): void {
    if (this.closed || this.scheduled) return
    this.scheduled = true
    void this.run(async () => {
      this.scheduled = false
      if (!this.closed) await this.scan()
    }).catch(() => this.options.warn('scan-failed'))
  }

  /** A page or protocol click can arrive before the file watcher or during claim(). */
  cancelPending(): void {
    if (this.closed) return
    this.supersededAt = this.options.now()
    this.pending = undefined
    clearTimeout(this.timer)
    this.wake()
  }

  ack(ack: DesktopAck): boolean {
    const item = this.pending
    if (
      this.closed ||
      !this.options.allowed() ||
      !item?.pageId ||
      ack.pageId !== item.pageId ||
      ack.streamSeq !== item.streamSeq ||
      this.options.registry.desktopStream(ack.pageId) !== ack.streamSeq ||
      this.options.now() - item.at > HANDOFF_MS ||
      ack.entry !== 'desktop' ||
      ack.targetKind !== 'session' ||
      ack.clickId !== item.clickId ||
      ack.deliveryId !== item.deliveryId
    )
      return false
    this.finish(item, ack.result)
    void this.run(() => this.remove(item.name)).catch(() => this.options.warn('unlink-failed'))
    return true
  }

  private finish(item: Pending, result: AckReport['result']): void {
    this.pending = undefined
    clearTimeout(this.timer)
    this.options.record({
      clickId: item.clickId,
      pageId: item.pageId,
      entry: 'desktop',
      targetKind: 'session',
      result,
      atMs: this.options.now(),
    })
  }

  /** Explicit uninstall only. Normal disposal leaves history and cold clicks intact. */
  async clear(): Promise<void> {
    await this.dispose()
    await this.checkDirectory()
    // Explicit removal includes interrupted claims, and must surface IO errors.
    let count = 0
    for await (const file of await opendir(this.directory)) {
      if (++count > 512) throw new Error('desktop-directory-full')
      if (!file.isFile() || !ENTRY.test(file.name)) continue
      await this.checkDirectory()
      const path = join(this.directory, file.name)
      const stat = await lstat(path)
      if (!stat.isFile() || stat.nlink !== 1) throw new Error('desktop-entry-invalid')
      await unlink(path)
    }
  }

  async dispose(): Promise<void> {
    this.closed = true
    this.watcher?.close()
    clearTimeout(this.timer)
    await this.chain
    if (this.pending && !this.pending.attempts) this.tokens?.release(this.pending.jti)
    this.pending = undefined
  }
}
