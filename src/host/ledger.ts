// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * The click ledger: one append-only JSONL file per plugin state directory.
 *
 * A row is diagnostic evidence, never a source of truth: writes are
 * best-effort, rotations are bounded, and no token, cookie, URL, or
 * notification body is ever stored. The in-memory tail powers `/status`.
 */

import { constants, type Stats } from 'node:fs'
import { lstat, mkdir, open, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { ClickEntry, RecentClick } from '../shared/contract.ts'
import type { TargetKind } from '../shared/target.ts'

/** One stored click row. */
export interface ClickRecord {
  readonly clickId: string
  readonly entry: ClickEntry
  readonly result: RecentClick['result']
  readonly targetKind: TargetKind
  readonly pageId: string | null
  readonly atMs: number
}

/** Options of the ledger. */
export interface LedgerOptions {
  readonly path: string
  /** Disable disk writes when startup cannot establish a trusted state directory. */
  readonly persist?: boolean
  /** Rotate before a write would push the current file past this size. */
  readonly maxBytes?: number
  /** Number of rotated files kept beside the current one. */
  readonly rotations?: number
  /** Most recent rows exposed to `/status`. */
  readonly maxRecent?: number
  /** Maximum accepted rows awaiting disk I/O, including the active write. */
  readonly maxPending?: number
  /** Upper bound on waiting for the final diagnostic writes during disposal. */
  readonly flushTimeoutMs?: number
}

const DEFAULT_MAX_BYTES = 1024 * 1024
const DEFAULT_ROTATIONS = 5
const DEFAULT_RECENT = 10
const DEFAULT_PENDING = 64
const ROW_TIMEOUT_MS = 500
const DEFAULT_FLUSH_TIMEOUT_MS = 500

interface PendingRecord {
  readonly line: Buffer
  readonly resolve: (written: boolean) => void
}

function isMissing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'
}

/** Bounded JSONL ledger. */
export class ClickLedger {
  private readonly path: string
  private readonly persist: boolean
  private readonly maxBytes: number
  private readonly rotations: number
  private readonly maxRecent: number
  private readonly maxPending: number
  private readonly flushTimeoutMs: number
  private readonly recentRows: ClickRecord[] = []
  private readonly waiting: PendingRecord[] = []
  private io = new AbortController()
  private rowDeadline: NodeJS.Timeout | undefined
  private active: PendingRecord | undefined
  private draining: Promise<void> | undefined
  private flushing: Promise<void> | undefined
  private closed = false
  private droppedRecords = 0

  constructor(options: LedgerOptions) {
    this.path = options.path
    this.persist = options.persist ?? true
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES
    this.rotations = options.rotations ?? DEFAULT_ROTATIONS
    this.maxRecent = options.maxRecent ?? DEFAULT_RECENT
    this.maxPending = options.maxPending ?? DEFAULT_PENDING
    this.flushTimeoutMs = options.flushTimeoutMs ?? DEFAULT_FLUSH_TIMEOUT_MS
  }

  /** Append one row; failure is swallowed because the click already happened. */
  record(row: ClickRecord): Promise<boolean> {
    const snapshot: ClickRecord = {
      clickId: row.clickId,
      entry: row.entry,
      result: row.result,
      targetKind: row.targetKind,
      pageId: row.pageId,
      atMs: row.atMs,
    }
    this.recentRows.push(snapshot)
    if (this.recentRows.length > this.maxRecent) this.recentRows.shift()
    const pending = this.waiting.length + Number(this.active !== undefined)
    if (!this.persist || this.closed || this.io.signal.aborted || pending >= this.maxPending)
      return Promise.resolve(this.drop())

    const line = Buffer.from(`${JSON.stringify(snapshot)}\n`, 'utf8')
    if (line.byteLength > this.maxBytes) return Promise.resolve(this.drop())
    return new Promise<boolean>((resolve) => {
      this.waiting.push({ line, resolve })
      this.draining ??= this.writePending()
    })
  }

  /** Diagnostic writes refused, failed or abandoned during this ledger's life. */
  get dropped(): number {
    return this.droppedRecords
  }

  /** Stop accepting writes and drain for at most the disposal budget. */
  flush(): Promise<void> {
    this.closed = true
    if (this.flushing !== undefined) return this.flushing
    if (this.draining === undefined || this.io.signal.aborted) return Promise.resolve()
    let timer: NodeJS.Timeout | undefined
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        this.abandonPending()
        resolve()
      }, this.flushTimeoutMs)
      timer.unref?.()
    })
    this.flushing = Promise.race([this.draining, deadline]).finally(() => clearTimeout(timer))
    return this.flushing
  }

  /** Recent rows, oldest first. */
  recent(): readonly RecentClick[] {
    return this.recentRows.map((row) => ({
      clickId: row.clickId,
      entry: row.entry,
      result: row.result,
      targetKind: row.targetKind,
      pageId: row.pageId,
      atMs: row.atMs,
    }))
  }

  private drop(): false {
    this.droppedRecords += 1
    return false
  }

  private abandonPending(): void {
    clearTimeout(this.rowDeadline)
    this.io.abort()
    this.active?.resolve(this.drop())
    this.active = undefined
    for (const record of this.waiting.splice(0)) record.resolve(this.drop())
  }

  private async writePending(): Promise<void> {
    for (let record = this.waiting.shift(); record !== undefined; record = this.waiting.shift()) {
      this.active = record
      this.rowDeadline = setTimeout(() => this.abandonPending(), ROW_TIMEOUT_MS)
      this.rowDeadline.unref?.()
      let written = false
      try {
        await this.writeRow(record.line)
        written = true
      } catch {
        // Keep the in-memory row and account for the failed write below.
      } finally {
        clearTimeout(this.rowDeadline)
        this.rowDeadline = undefined
      }
      // A deadline may have already resolved this caller and dropped its row.
      if (this.active === record) {
        this.active = undefined
        record.resolve(written || this.drop())
      }
    }
    // Some filesystem calls cannot be cancelled. Allow a new writer only
    // once the previous call has returned and its handle has been closed.
    if (this.io.signal.aborted && !this.closed) this.io = new AbortController()
    this.draining = undefined
  }

  private async writeRow(line: Buffer): Promise<void> {
    const { signal } = this.io
    signal.throwIfAborted()
    const current = await lstat(this.path).catch((error: unknown) => {
      if (isMissing(error)) return undefined
      throw error
    })
    signal.throwIfAborted()
    if (current === undefined) {
      await mkdir(dirname(this.path), { recursive: true, mode: 0o700 })
    } else {
      if (!current.isFile() || current.nlink !== 1) throw new Error('invalid click ledger')
      if (current.size + line.byteLength <= this.maxBytes && (await this.appendRow(current, line)))
        return
      await this.rotate(current)
    }
    signal.throwIfAborted()
    // Only create a new file here. Never follow a replacement after rotation.
    await writeFile(this.path, line, { flag: 'ax', mode: 0o600, signal })
  }

  /** Rotate a torn last line intact, so the next diagnostic stays independently readable. */
  private async appendRow(current: Stats, line: Buffer): Promise<boolean> {
    const flags = constants.O_RDWR | constants.O_APPEND | (constants.O_NOFOLLOW ?? 0)
    const handle = await open(this.path, flags)
    try {
      const file = await handle.stat()
      if (
        !file.isFile() ||
        file.nlink !== 1 ||
        file.dev !== current.dev ||
        file.ino !== current.ino ||
        file.size !== current.size
      ) {
        throw new Error('click ledger changed before append')
      }
      const { signal } = this.io
      signal.throwIfAborted()
      if (file.size > 0) {
        const tail = Buffer.alloc(1)
        const { bytesRead } = await handle.read(tail, 0, 1, file.size - 1)
        if (bytesRead !== 1) throw new Error('unreadable click ledger tail')
        if (tail[0] !== 0x0a) return false
      }
      signal.throwIfAborted()
      await handle.writeFile(line, { signal })
      return true
    } finally {
      await handle.close()
    }
  }

  private async rotate(current: Stats): Promise<void> {
    if (!Number.isSafeInteger(this.rotations) || this.rotations < 1)
      throw new Error('click ledger rotation is unavailable')
    for (let index = this.rotations; index >= 1; index -= 1) {
      this.io.signal.throwIfAborted()
      const from = index === 1 ? this.path : `${this.path}.${String(index - 1)}`
      const to = `${this.path}.${String(index)}`
      try {
        const file = await lstat(from)
        if (!file.isFile() || file.nlink !== 1) throw new Error('invalid click ledger rotation')
        if (
          index === 1 &&
          (file.dev !== current.dev || file.ino !== current.ino || file.size !== current.size)
        )
          throw new Error('click ledger changed before rotation')
        this.io.signal.throwIfAborted()
        await rename(from, to)
      } catch (error) {
        if (index === 1 || !isMissing(error)) throw error
      }
    }
  }
}
