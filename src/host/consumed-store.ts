// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * Persisted reservations of consumed capability-token ids.
 *
 * A token is single-use, and the signing key survives restarts, so an
 * in-memory reservation set protects only the current process: after a restart
 * the same click URL would verify again. This journal appends one record per
 * reservation or release and replays it on start, so a token clicked before a
 * restart is still refused afterwards. Expired records are dropped during the
 * replay, and the journal is rewritten when it outgrows the live set.
 *
 * Failure policy is fail-closed: a journal that cannot be read, and a write
 * that fails, refuse further reservations instead of silently reopening a
 * replay window. A crash can leave a partial last line. Replay repairs that
 * tail before accepting another append; a malformed complete line is
 * corruption, not a crash artifact, and fails closed.
 */

import {
  type BigIntStats,
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { dirname, join } from 'node:path'

/** One reservation attempt's outcome. */
export type ReserveOutcome = 'reserved' | 'full' | 'unusable'

/** Options for a consumed-token store. */
export interface ConsumedStoreOptions {
  /** Journal path; omitted keeps reservations in memory only. */
  readonly path?: string
  readonly maxEntries?: number
  readonly now?: () => number
}

/** How many live reservations are kept before a new one is refused. */
export const MAX_RESERVED = 4096

/** Pruning runs on use at most this often. */
const PRUNE_INTERVAL_MS = 60_000

/** Compact only above both this floor and four times the live set. */
const COMPACT_MIN_LINES = 256
// Even four records for each of 4096 live ids fit in under 1 MiB.
const MAX_JOURNAL_BYTES = 2 * 1024 * 1024
const SAFE_OPEN = (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)

const JTI_PATTERN = /^[0-9a-f]{16}$/

interface ReservationRecord {
  readonly jti: string
  readonly expiresAtMs: number
  readonly release: boolean
}

/** Parse one journal line; `null` means the line is not a valid record. */
function parseRecord(line: string): ReservationRecord | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null) return null
  const record = parsed as Record<string, unknown>
  const jti = record.j
  if (typeof jti !== 'string' || !JTI_PATTERN.test(jti)) return null
  if (Object.keys(record).length !== 2) return null
  if (record.r === 1) return { jti, expiresAtMs: 0, release: true }
  const expiresAtMs = record.e
  if (typeof expiresAtMs !== 'number' || !Number.isSafeInteger(expiresAtMs)) return null
  return { jti, expiresAtMs, release: false }
}

function errorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined
}

/** Refuse a stale snapshot before appending or replacing another writer's file. */
function checkJournal(actual: BigIntStats, expected?: BigIntStats, added = 0): BigIntStats {
  if (!actual.isFile() || actual.nlink !== 1n || actual.size > MAX_JOURNAL_BYTES)
    throw new Error('unsafe notification journal')
  if (
    expected &&
    (actual.dev !== expected.dev ||
      actual.ino !== expected.ino ||
      actual.size !== expected.size + BigInt(added))
  )
    throw new Error('notification journal changed')
  return actual
}

function readJournal(path: string, expected: BigIntStats): string {
  const handle = openSync(path, constants.O_RDONLY | SAFE_OPEN)
  try {
    checkJournal(fstatSync(handle, { bigint: true }), expected)
    const bytes = Buffer.alloc(Number(expected.size))
    let offset = 0
    while (offset < bytes.length) {
      const count = readSync(handle, bytes, offset, bytes.length - offset, null)
      if (!count) throw new Error('incomplete notification journal')
      offset += count
    }
    checkJournal(fstatSync(handle, { bigint: true }), expected)
    return bytes.toString('utf8')
  } finally {
    closeSync(handle)
  }
}

function writeAll(handle: number, text: string): void {
  const bytes = Buffer.from(text, 'utf8')
  let offset = 0
  while (offset < bytes.length) {
    const written = writeSync(handle, bytes, offset, bytes.length - offset)
    if (written <= 0) throw new Error('short write in the token journal')
    offset += written
  }
}

let temporaryCounter = 0

/** Reservations, optionally journaled next to the signing key. */
export class ConsumedStore {
  private readonly entries = new Map<string, number>()
  private readonly path: string | undefined
  private readonly maxEntries: number
  private readonly now: () => number
  private nextPruneAt = 0
  private lines = 0
  private unusable = false
  private journal: BigIntStats | undefined

  constructor(options: ConsumedStoreOptions = {}) {
    this.path = options.path
    this.maxEntries = options.maxEntries ?? MAX_RESERVED
    this.now = options.now ?? Date.now
    if (this.path !== undefined) this.replay()
  }

  /** Whether a `jti` was already reserved in this or an earlier process. */
  has(jti: string): boolean {
    return this.entries.has(jti)
  }

  /** Number of live reservations. */
  get size(): number {
    return this.entries.size
  }

  /**
   * Persist a reservation before remembering it.
   *
   * `full` means the live set reached its bound with every entry still valid;
   * refusing the new token is the fail-closed answer, because evicting one
   * would let a replayed URL through. `unusable` means the journal could not be
   * read or written, which is also a refusal.
   */
  reserve(jti: string, expiresAtMs: number, nowMs: number): ReserveOutcome {
    if (this.unusable) return 'unusable'
    this.pruneOnCadence(nowMs)
    if (this.entries.size >= this.maxEntries) {
      this.prune(nowMs)
      if (this.entries.size >= this.maxEntries) return 'full'
    }
    if (!this.append({ jti, expiresAtMs, release: false })) {
      this.unusable = true
      return 'unusable'
    }
    this.entries.set(jti, expiresAtMs)
    this.compactIfNeeded()
    return 'reserved'
  }

  /** Return a reservation whose click produced no effect. */
  release(jti: string): void {
    if (this.unusable || !this.entries.has(jti)) return
    if (!this.append({ jti, expiresAtMs: 0, release: true })) {
      this.unusable = true
      return
    }
    this.entries.delete(jti)
    this.compactIfNeeded()
  }

  /** Replay the journal, dropping expired reservations and partial tail lines. */
  private replay(): void {
    const path = this.path
    if (!path) return
    let text: string
    try {
      const info = lstatSync(path, { bigint: true, throwIfNoEntry: false })
      if (!info) return
      this.journal = checkJournal(info)
      text = readJournal(path, info)
    } catch {
      this.unusable = true
      return
    }
    const lines = text.split('\n')
    const hasPartialTail = lines.pop() !== ''
    for (const line of lines) {
      if (line.trim() === '') continue
      const record = parseRecord(line)
      if (record === null) {
        this.unusable = true
        break
      }
      if (record.release) this.entries.delete(record.jti)
      else this.entries.set(record.jti, record.expiresAtMs)
      this.lines += 1
    }
    if (this.unusable) return
    this.prune(this.now())
    // Ignoring a torn tail in memory alone lets the next append turn it into
    // a corrupt complete line. Replace the journal before any new reservation.
    if (hasPartialTail || this.lines > Math.max(COMPACT_MIN_LINES, this.entries.size * 4)) {
      this.compact()
    }
  }

  private pruneOnCadence(nowMs: number): void {
    if (this.nextPruneAt === 0 || nowMs >= this.nextPruneAt) {
      this.prune(nowMs)
      this.nextPruneAt = nowMs + PRUNE_INTERVAL_MS
    }
  }

  private prune(nowMs: number): void {
    for (const [jti, expiresAtMs] of this.entries) {
      if (expiresAtMs <= nowMs) this.entries.delete(jti)
    }
  }

  /** Append one record with an fsync, so the refusal survives a power loss. */
  private append(record: ReservationRecord): boolean {
    const path = this.path
    if (path === undefined) return true
    const line = record.release
      ? JSON.stringify({ j: record.jti, r: 1 })
      : JSON.stringify({ j: record.jti, e: record.expiresAtMs })
    const directory = dirname(path)
    let handle: number | undefined
    try {
      const previous = this.journal
      if (!previous) mkdirSync(directory, { recursive: true, mode: 0o700 })
      else checkJournal(lstatSync(path, { bigint: true }), previous)
      // An absent path is created exclusively. Never recreate a journal
      // removed after replay or adopt a file created by a different writer.
      const create = previous ? 0 : constants.O_CREAT | constants.O_EXCL
      handle = openSync(path, constants.O_WRONLY | constants.O_APPEND | SAFE_OPEN | create, 0o600)
      const before = checkJournal(fstatSync(handle, { bigint: true }), previous)
      const recordLine = `${line}\n`
      writeAll(handle, recordLine)
      fsyncSync(handle)
      this.journal = checkJournal(
        lstatSync(path, { bigint: true }),
        before,
        Buffer.byteLength(recordLine),
      )
      // The first record may also have created the journal's directory entry.
      if (!previous) this.syncDirectory(directory)
      return true
    } catch {
      return false
    } finally {
      if (handle !== undefined) {
        try {
          closeSync(handle)
        } catch {
          // The append already reported success or failure; closing is best effort.
        }
      }
    }
  }

  /**
   * Rewrite the journal as one line per live reservation.
   *
   * The temporary file is fsynced before the atomic rename and the parent
   * directory is fsynced afterwards, so a crash cannot replace the old journal
   * with a non-durable copy. A failed replacement never removes the old file
   * first: on Windows an in-use destination makes rename fail, and deleting
   * the previous journal would silently reset replay protection. Any failure
   * marks the store unusable and refuses later reservations until restart.
   */
  private compact(): void {
    const path = this.path
    if (path === undefined) return
    const body = `${[...this.entries]
      .map(([jti, expiresAtMs]) => JSON.stringify({ j: jti, e: expiresAtMs }))
      .join('\n')}\n`
    const temporary = `${path}.${process.pid}.${String(++temporaryCounter)}.tmp`
    let ownsTemporary = false
    try {
      const handle = openSync(temporary, 'wx', 0o600)
      ownsTemporary = true
      let replacement: BigIntStats
      try {
        writeAll(handle, body)
        fsyncSync(handle)
        replacement = checkJournal(fstatSync(handle, { bigint: true }))
      } finally {
        closeSync(handle)
      }
      checkJournal(lstatSync(path, { bigint: true }), this.journal)
      renameSync(temporary, path)
      ownsTemporary = false
      this.journal = checkJournal(lstatSync(path, { bigint: true }), replacement)
      this.syncDirectory(dirname(path))
      this.lines = this.entries.size
    } catch {
      this.unusable = true
      if (ownsTemporary) {
        try {
          unlinkSync(temporary)
        } catch {
          // Failure to clean up an unpublished file cannot reset reservations.
        }
      }
    }
  }

  /** Sync directory entries where the platform and filesystem support it. */
  private syncDirectory(directory: string): void {
    if (process.platform === 'win32') return
    let handle: number | undefined
    try {
      handle = openSync(directory, constants.O_RDONLY)
      try {
        fsyncSync(handle)
      } catch (error) {
        const code = errorCode(error)
        if (code !== 'EINVAL' && code !== 'ENOTSUP' && code !== 'EOPNOTSUPP') throw error
      }
    } finally {
      if (handle !== undefined) {
        try {
          closeSync(handle)
        } catch {
          // Closing the best-effort directory descriptor cannot change the journal.
        }
      }
    }
  }

  private compactIfNeeded(): void {
    if (this.path === undefined || this.unusable) return
    this.lines += 1
    if (this.lines > Math.max(COMPACT_MIN_LINES, this.entries.size * 4)) this.compact()
  }
}

/** Journal path next to the signing key. */
export function consumedLogPath(home: string): string {
  return join(home, 'state', 'dsh-desktop-notify', 'consumed.jsonl')
}
