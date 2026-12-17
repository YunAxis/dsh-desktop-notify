// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ClickLedger, type ClickRecord, targetKindOfDetail } from '../../src/host/ledger.ts'

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return { ...fs, lstat: vi.fn(fs.lstat) }
})

const dirs: string[] = []

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'ddn-ledger-'))
  dirs.push(dir)
  return dir
}

function row(n: number): ClickRecord {
  return {
    clickId: `c_${String(n).padStart(16, '0')}`,
    entry: 'browser-sw',
    result: 'navigated',
    targetKind: 'session',
    pageId: null,
    atMs: n,
  }
}

afterEach(async () => {
  vi.useRealTimers()
  vi.mocked(lstat).mockReset()
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('ClickLedger', () => {
  it('appends rows and keeps only the recent tail in memory', async () => {
    const dir = await tempDir()
    const ledger = new ClickLedger({ path: join(dir, 'clicks.jsonl'), maxRecent: 3 })
    for (let n = 1; n <= 5; n += 1) expect(await ledger.record(row(n))).toBe(true)
    expect(ledger.recent().map((item) => item.atMs)).toEqual([3, 4, 5])
    const lines = (await readFile(join(dir, 'clicks.jsonl'), 'utf8')).trim().split('\n')
    expect(lines).toHaveLength(5)
    expect(JSON.parse(lines[0] as string)).toMatchObject({
      result: 'navigated',
      targetKind: 'session',
    })
  })

  it('rotates before adding the encoded bytes of the next row would exceed the ceiling', async () => {
    const path = join(await tempDir(), 'clicks.jsonl')
    const next = { ...row(2), clickId: '示'.repeat(6) }
    const firstLine = `${JSON.stringify(row(1))}\n`
    const nextLine = `${JSON.stringify(next)}\n`
    const maxBytes = Buffer.byteLength(firstLine) + nextLine.length
    const ledger = new ClickLedger({ path, maxBytes })

    expect(await ledger.record(row(1))).toBe(true)
    expect(await ledger.record(next)).toBe(true)
    expect(await readFile(`${path}.1`, 'utf8')).toBe(firstLine)
    expect(await readFile(path, 'utf8')).toBe(nextLine)
  })

  it('serializes concurrent records across a rotation', async () => {
    const dir = await tempDir()
    const ledger = new ClickLedger({
      path: join(dir, 'clicks.jsonl'),
      maxBytes: Buffer.byteLength(`${JSON.stringify(row(10))}\n`),
      rotations: 20,
      maxRecent: 100,
    })
    await Promise.all(Array.from({ length: 10 }, (_, index) => ledger.record(row(index + 1))))
    await ledger.flush()
    const files = (await readdir(dir)).sort()
    expect(files).toContain('clicks.jsonl')
    for (let index = 1; index <= 9; index += 1) {
      expect(files).toContain(`clicks.jsonl.${String(index)}`)
    }
    for (const file of files) {
      const lines = (await readFile(join(dir, file), 'utf8')).trim().split('\n')
      expect(lines).toHaveLength(1)
      expect(() => JSON.parse(lines[0] as string)).not.toThrow()
    }
  })

  it('does not append when stat fails for a reason other than ENOENT', async () => {
    const dir = await tempDir()
    const ledger = new ClickLedger({ path: join(dir, 'clicks.jsonl') })
    vi.mocked(lstat).mockRejectedValueOnce(Object.assign(new Error('unreadable'), { code: 'EIO' }))

    expect(await ledger.record(row(1))).toBe(false)
    expect(await readdir(dir)).toEqual([])
    expect(ledger.dropped).toBe(1)
  })

  it('does not append to the full ledger when rotation cannot replace a backup', async () => {
    const path = join(await tempDir(), 'clicks.jsonl')
    const firstLine = `${JSON.stringify(row(1))}\n`
    const ledger = new ClickLedger({ path, maxBytes: Buffer.byteLength(firstLine), rotations: 1 })
    expect(await ledger.record(row(1))).toBe(true)
    await mkdir(`${path}.1`)

    expect(await ledger.record(row(2))).toBe(false)
    expect(await readFile(path, 'utf8')).toBe(firstLine)
    expect(ledger.dropped).toBe(1)
  })

  it('refuses a row larger than an empty ledger', async () => {
    const dir = await tempDir()
    const ledger = new ClickLedger({ path: join(dir, 'clicks.jsonl'), maxBytes: 1 })
    expect(await ledger.record(row(1))).toBe(false)
    expect(await readdir(dir)).toEqual([])
    expect(ledger.dropped).toBe(1)
  })

  it('bounds pending rows and settles them at the shutdown deadline', async () => {
    const dir = await tempDir()
    const path = join(dir, 'clicks.jsonl')
    const ledger = new ClickLedger({ path, maxPending: 2, flushTimeoutMs: 50 })
    const entered = Promise.withResolvers<void>()
    const stalled = Promise.withResolvers<never>()
    vi.mocked(lstat).mockImplementationOnce(() => {
      entered.resolve()
      return stalled.promise
    })

    const first = ledger.record(row(1))
    // Avoid awaiting a port call that never starts if the queue is broken.
    await Promise.race([entered.promise, first])
    expect(vi.mocked(lstat)).toHaveBeenCalledTimes(1)
    vi.useFakeTimers()
    try {
      const second = ledger.record(row(2))
      const refused = ledger.record(row(3))
      expect(ledger.dropped).toBe(1)
      const flushed = ledger.flush()
      await vi.advanceTimersByTimeAsync(50)
      expect(ledger.dropped).toBe(3)
      await expect(Promise.all([first, second, refused, flushed])).resolves.toEqual([
        false,
        false,
        false,
        undefined,
      ])
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      stalled.reject(Object.assign(new Error('absent'), { code: 'ENOENT' }))
    }
    expect(await readdir(dir)).toEqual([])
    expect(vi.mocked(lstat)).toHaveBeenCalledTimes(1)
    expect(ledger.dropped).toBe(3)
  })

  it('keeps diagnostics in memory without touching an untrusted state directory', async () => {
    const dir = await tempDir()
    const ledger = new ClickLedger({ path: join(dir, 'clicks.jsonl'), persist: false })
    expect(await ledger.record(row(1))).toBe(false)
    expect(ledger.recent()).toEqual([row(1)])
    expect(ledger.dropped).toBe(1)
    expect(await readdir(dir)).toEqual([])
    expect(vi.mocked(lstat)).not.toHaveBeenCalled()
  })

  it('keeps the in-memory tail when the file cannot be written', async () => {
    const dir = await tempDir()
    const blocker = join(dir, 'not-a-dir')
    await writeFile(blocker, 'x')
    const ledger = new ClickLedger({ path: join(blocker, 'clicks.jsonl') })
    expect(await ledger.record(row(1))).toBe(false)
    expect(ledger.recent()).toHaveLength(1)
  })

  it('maps only known ack details to a target kind', () => {
    expect(targetKindOfDetail('session')).toBe('session')
    expect(targetKindOfDetail('page')).toBe('page')
    expect(targetKindOfDetail('url')).toBe('url')
    expect(targetKindOfDetail('not-ready')).toBe('none')
    expect(targetKindOfDetail(undefined)).toBe('none')
  })
})
