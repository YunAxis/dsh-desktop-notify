// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { linkSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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

  it.each([true, false])(
    'does not read or append to a multi-linked journal (exists before startup: %s)',
    (early) => {
      const other = join(directory, 'other')
      const line = '{"j":"aaaaaaaaaaaaaaaa","e":9000}\n'
      writeFileSync(other, line)
      if (early) linkSync(other, path)
      const store = new ConsumedStore({ path, now: () => 1000 })
      if (!early) linkSync(other, path)
      expect(store.has('aaaaaaaaaaaaaaaa')).toBe(false)
      expect(store.reserve('0123456789abcdef', 5000, 1000)).toBe('unusable')
      expect(readFileSync(other, 'utf8')).toBe(line)
    },
  )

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

  it('compacts the journal instead of growing without bound', () => {
    const store = new ConsumedStore({ path, now: () => 1_000 })
    for (let index = 0; index < 300; index += 1) {
      expect(store.reserve(index.toString(16).padStart(16, '0'), 9_000, 1_000)).toBe('reserved')
    }
    expect(store.size).toBe(300)
    const lines = readFileSync(path, 'utf8').trimEnd().split('\n')
    expect(lines.length).toBe(300)
    const replayed = new ConsumedStore({ path, now: () => 1_100 })
    expect(replayed.size).toBe(300)
  })
})
