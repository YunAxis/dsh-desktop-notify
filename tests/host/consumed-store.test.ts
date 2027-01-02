// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import {
  linkSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ConsumedStore } from '../../src/host/consumed-store.ts'

let directory: string
let path: string

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'ddn-consumed-'))
  path = join(directory, 'consumed.jsonl')
})

afterEach(() => {
  rmSync(directory, { recursive: true, force: true })
})

describe('ConsumedStore', () => {
  it('remembers a reservation across instances', () => {
    const before = new ConsumedStore({ path, now: () => 1_000 })
    expect(before.reserve('0123456789abcdef', 5_000, 1_000)).toBe('reserved')
    expect(before.has('0123456789abcdef')).toBe(true)
    const after = new ConsumedStore({ path, now: () => 1_100 })
    expect(after.has('0123456789abcdef')).toBe(true)
  })

  it('keeps a released reservation released across instances', () => {
    const before = new ConsumedStore({ path, now: () => 1_000 })
    before.reserve('0123456789abcdef', 5_000, 1_000)
    before.release('0123456789abcdef')
    expect(before.has('0123456789abcdef')).toBe(false)
    const after = new ConsumedStore({ path, now: () => 1_100 })
    expect(after.has('0123456789abcdef')).toBe(false)
  })

  it('drops expired reservations when replaying', () => {
    const before = new ConsumedStore({ path, now: () => 1_000 })
    before.reserve('0123456789abcdef', 2_000, 1_000)
    before.reserve('fedcba9876543210', 9_000, 1_000)
    const after = new ConsumedStore({ path, now: () => 3_000 })
    expect(after.has('0123456789abcdef')).toBe(false)
    expect(after.has('fedcba9876543210')).toBe(true)
  })

  it('refuses a new reservation once the live set is full', () => {
    const store = new ConsumedStore({ path, maxEntries: 2, now: () => 1_000 })
    expect(store.reserve('0000000000000001', 9_000, 1_000)).toBe('reserved')
    expect(store.reserve('0000000000000002', 9_000, 1_000)).toBe('reserved')
    // Fail closed: evicting a still-valid reservation would let it replay.
    expect(store.reserve('0000000000000003', 9_000, 1_000)).toBe('full')
    expect(store.size).toBe(2)
  })

  it('reclaims expired entries before refusing at the bound', () => {
    const store = new ConsumedStore({ path, maxEntries: 1, now: () => 5_000 })
    expect(store.reserve('0000000000000001', 2_000, 1_000)).toBe('reserved')
    // The old entry expired, so the bound is free again.
    expect(store.reserve('0000000000000002', 9_000, 5_000)).toBe('reserved')
    expect(store.has('0000000000000001')).toBe(false)
  })

  it('refuses reservations when the journal cannot be read', () => {
    writeFileSync(path, 'not-json\n')
    const store = new ConsumedStore({ path, now: () => 1_000 })
    expect(store.reserve('0123456789abcdef', 5_000, 1_000)).toBe('unusable')
  })

  it('repairs a partial last line before accepting an append', () => {
    const original = new ConsumedStore({ path, now: () => 1_000 })
    expect(original.reserve('0123456789abcdef', 9_000, 1_000)).toBe('reserved')
    const complete = readFileSync(path, 'utf8')
    writeFileSync(path, `${complete}{"j":"0000`)

    const recovered = new ConsumedStore({ path, now: () => 1_100 })
    expect(readFileSync(path, 'utf8')).toBe(complete)
    expect(recovered.has('0123456789abcdef')).toBe(true)
    expect(recovered.reserve('fedcba9876543210', 9_000, 1_100)).toBe('reserved')

    const restarted = new ConsumedStore({ path, now: () => 1_200 })
    expect(restarted.has('0123456789abcdef')).toBe(true)
    expect(restarted.has('fedcba9876543210')).toBe(true)
    expect(restarted.reserve('0000000000000001', 9_000, 1_200)).toBe('reserved')
  })

  it('refuses and preserves a malformed complete line even with a partial tail', () => {
    const corrupted = '{"j":"bad"}\n{"j":"0000'
    writeFileSync(path, corrupted)
    const malformed = new ConsumedStore({ path, now: () => 1_100 })
    expect(malformed.reserve('fedcba9876543210', 9_000, 1_100)).toBe('unusable')
    expect(readFileSync(path, 'utf8')).toBe(corrupted)
  })

  it('starts empty when the journal is absent', () => {
    const store = new ConsumedStore({ path, now: () => 1_000 })
    expect(store.size).toBe(0)
    expect(store.reserve('0123456789abcdef', 5_000, 1_000)).toBe('reserved')
  })

  it('compacts only past the live-set threshold and preserves every unexpired reservation', () => {
    // Preload the ordinary append history. The next reservation crosses the
    // compaction boundary and exercises the real write, fsync and rename.
    const lines = Array.from({ length: 300 }, (_, i) =>
      JSON.stringify({ j: i.toString(16).padStart(16, '0'), e: i < 226 ? 1_050 : 100_000 }),
    )
    writeFileSync(path, `${lines.join('\n')}\n`)
    const store = new ConsumedStore({ path, now: () => 1_000 })
    expect(store.size).toBe(300)
    expect(readFileSync(path, 'utf8').trimEnd().split('\n')).toHaveLength(300)
    const last = 'ffffffffffffffff'
    expect(store.reserve(last, 100_000, 1_100)).toBe('reserved')
    expect(readFileSync(path, 'utf8').trimEnd().split('\n')).toEqual([
      ...lines.slice(226),
      JSON.stringify({ j: last, e: 100_000 }),
    ])
    const replayed = new ConsumedStore({ path, now: () => 1_100 })
    expect(replayed.size).toBe(75)
    expect(replayed.has(last)).toBe(true)
    expect(replayed.reserve('aaaaaaaaaaaaaaaa', 100_000, 1_100)).toBe('reserved')
  })

  it.each(['truncate', 'replace', 'missing', 'link', 'other writer'])(
    'refuses to append to a different journal after %s',
    (change) => {
      const store = new ConsumedStore({ path, now: () => 1_000 })
      expect(store.reserve('0123456789abcdef', 5_000, 1_000)).toBe('reserved')
      if (change === 'truncate') writeFileSync(path, '')
      if (change === 'missing') renameSync(path, `${path}.moved`)
      if (change === 'link') linkSync(path, `${path}.link`)
      if (change === 'replace') {
        renameSync(path, `${path}.moved`)
        writeFileSync(path, readFileSync(`${path}.moved`))
      }
      if (change === 'other writer') {
        const other = new ConsumedStore({ path, now: () => 1_000 })
        expect(other.reserve('0000000000000001', 5_000, 1_000)).toBe('reserved')
      }
      const original = change === 'missing' ? null : readFileSync(path, 'utf8')
      expect(store.reserve('0000000000000002', 5_000, 1_100)).toBe('unusable')
      expect(store.has('0000000000000002')).toBe(false)
      if (original === null) expect(() => readFileSync(path)).toThrow()
      else expect(readFileSync(path, 'utf8')).toBe(original)
    },
  )

  it('keeps a reservation when its release could not be recorded', () => {
    const store = new ConsumedStore({ path, now: () => 1_000 })
    const id = '0123456789abcdef'
    expect(store.reserve(id, 5_000, 1_000)).toBe('reserved')
    renameSync(path, `${path}.moved`)
    store.release(id)
    expect(store.has(id)).toBe(true)
    expect(store.reserve('0000000000000001', 5_000, 1_100)).toBe('unusable')
  })

  it.skipIf(process.platform === 'win32')(
    'never follows a journal symlink during replay or append',
    () => {
      const destination = join(directory, 'other')
      writeFileSync(destination, '')
      symlinkSync(destination, path)
      const store = new ConsumedStore({ path, now: () => 1_000 })
      expect(store.reserve('0123456789abcdef', 5_000, 1_000)).toBe('unusable')
      expect(readFileSync(destination, 'utf8')).toBe('')
    },
  )

  it('refuses oversized input before attempting recovery or replacement', () => {
    writeFileSync(path, ' '.repeat(2 * 1024 * 1024 + 1))
    const store = new ConsumedStore({ path, now: () => 1_000 })
    expect(store.reserve('0123456789abcdef', 5_000, 1_000)).toBe('unusable')
    expect(readFileSync(path)).toHaveLength(2 * 1024 * 1024 + 1)
  })

  it('rejects contradictory records instead of releasing a reservation', () => {
    const id = '0123456789abcdef'
    const row = JSON.stringify({ j: id, e: 5_000, r: 1 })
    writeFileSync(path, `${row}\n`)
    const store = new ConsumedStore({ path, now: () => 1_000 })
    expect(store.reserve(id, 5_000, 1_000)).toBe('unusable')
    expect(readFileSync(path, 'utf8')).toBe(`${row}\n`)
  })
})
