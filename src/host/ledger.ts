// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * The click ledger: one append-only JSONL file per plugin state directory.
 *
 * A row is diagnostic evidence, never a source of truth: writes are
 * best-effort, rotations are bounded, and no token, cookie, URL, or
 * notification body is ever stored. The in-memory tail powers `/status`.
 */

import { lstat, mkdir, rename, writeFile } from 'node:fs/promises'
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
  private readonly shutdown = new AbortController()
  private active: PendingRecord | undefined
  private draining: Promise<void> | undefined
  private flushing: Promise<void> | undefined
  private directoryReady = false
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
    if (!this.persist || this.closed || pending >= this.maxPending)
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
    if (this.draining === undefined) return Promise.resolve()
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
    this.shutdown.abort()
    this.active?.resolve(this.drop())
    this.active = undefined
    for (const record of this.waiting.splice(0)) record.resolve(this.drop())
  }

  private async writePending(): Promise<void> {
    for (let record = this.waiting.shift(); record !== undefined; record = this.waiting.shift()) {
      this.active = record
      let written = false
      try {
        await this.writeRow(record.line)
        written = true
      } catch (error) {
        if (isMissing(error)) this.directoryReady = false
      }
      // A disposal deadline may have already resolved this caller and dropped its row.
      if (this.active === record) {
        this.active = undefined
        record.resolve(written || this.drop())
      }
    }
    this.draining = undefined
  }

  private async writeRow(line: Buffer): Promise<void> {
    const { signal } = this.shutdown
    signal.throwIfAborted()
    if (!this.directoryReady) {
      await mkdir(dirname(this.path), { recursive: true, mode: 0o700 })
      this.directoryReady = true
    }
    signal.throwIfAborted()
    await this.rotateIfNeeded(line.byteLength)
    signal.throwIfAborted()
    await writeFile(this.path, line, { flag: 'a', mode: 0o600, signal })
  }

  private async rotateIfNeeded(nextBytes: number): Promise<void> {
    const current = await lstat(this.path).catch((error: unknown) => {
      if (isMissing(error)) return undefined
      throw error
    })
    if (current === undefined) return
    if (!current.isFile()) throw new Error('click ledger is not a regular file')
    if (current.size + nextBytes <= this.maxBytes) return
    if (this.rotations < 1) throw new Error('click ledger rotation is unavailable')
    for (let index = this.rotations; index >= 1; index -= 1) {
      this.shutdown.signal.throwIfAborted()
      const from = index === 1 ? this.path : `${this.path}.${String(index - 1)}`
      const to = `${this.path}.${String(index)}`
      try {
        await rename(from, to)
      } catch (error) {
        if (index === 1 || !isMissing(error)) throw error
      }
    }
  }
}

/** Map free-form ack detail to a target kind without trusting its text. */
export function targetKindOfDetail(detail: string | undefined): TargetKind {
  return detail === 'session' || detail === 'page' || detail === 'url' ? detail : 'none'
}
