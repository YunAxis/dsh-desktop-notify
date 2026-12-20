// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { afterEach, describe, expect, it, vi } from 'vitest'
import { IssuedDeliveries } from '../../src/host/issued-deliveries.ts'

describe('IssuedDeliveries', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('remembers issued delivery ids and forgets the oldest past its limit', () => {
    const issued = new IssuedDeliveries(2)
    issued.add('d_0000000000000001')
    issued.add('d_0000000000000002')
    expect(issued.has('d_0000000000000001')).toBe(true)
    expect(issued.size).toBe(2)
    issued.add('d_0000000000000003')
    expect(issued.has('d_0000000000000001')).toBe(false)
    expect(issued.has('d_0000000000000002')).toBe(true)
    expect(issued.has('d_0000000000000003')).toBe(true)
    expect(issued.size).toBe(2)
  })

  it('refreshes a re-added delivery id so it is not evicted first', () => {
    const issued = new IssuedDeliveries(2)
    issued.add('d_0000000000000001')
    issued.add('d_0000000000000002')
    issued.add('d_0000000000000001')
    issued.add('d_0000000000000003')
    expect(issued.has('d_0000000000000001')).toBe(true)
    expect(issued.has('d_0000000000000002')).toBe(false)
    expect(issued.size).toBe(2)
  })

  it('keeps issued ids until capacity eviction or restart, without time expiry', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
    const issued = new IssuedDeliveries(2)
    issued.add('d_0000000000000001')
    vi.setSystemTime(new Date('2030-01-01T00:00:00Z'))
    expect(issued.has('d_0000000000000001')).toBe(true)
    issued.add('d_0000000000000002')
    issued.add('d_0000000000000003')
    expect(issued.has('d_0000000000000001')).toBe(false)
    expect(new IssuedDeliveries(2).has('d_0000000000000003')).toBe(false)
  })
})
