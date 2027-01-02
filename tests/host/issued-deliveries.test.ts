// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { afterEach, describe, expect, it, vi } from 'vitest'
import { IssuedDeliveries } from '../../src/host/issued-deliveries.ts'

const recipient = { pageId: 'p_0123456789abcdef', targetKind: 'session' } as const

describe('IssuedDeliveries', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('remembers issued delivery ids and forgets the oldest past its limit', () => {
    const issued = new IssuedDeliveries(2)
    issued.add('d_0000000000000001', recipient)
    issued.add('d_0000000000000002', recipient)
    expect(issued.has('d_0000000000000001')).toBe(true)
    expect(issued.size).toBe(2)
    issued.add('d_0000000000000003', recipient)
    expect(issued.has('d_0000000000000001')).toBe(false)
    expect(issued.has('d_0000000000000002')).toBe(true)
    expect(issued.has('d_0000000000000003')).toBe(true)
    expect(issued.size).toBe(2)
  })

  it('refreshes a re-added delivery id so it is not evicted first', () => {
    const issued = new IssuedDeliveries(2)
    issued.add('d_0000000000000001', recipient)
    issued.add('d_0000000000000002', recipient)
    issued.add('d_0000000000000001', recipient)
    issued.add('d_0000000000000003', recipient)
    expect(issued.has('d_0000000000000001')).toBe(true)
    expect(issued.has('d_0000000000000002')).toBe(false)
    expect(issued.size).toBe(2)
  })

  it('keeps issued ids until capacity eviction or restart, without time expiry', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
    const issued = new IssuedDeliveries(2)
    issued.add('d_0000000000000001', recipient)
    vi.setSystemTime(new Date('2030-01-01T00:00:00Z'))
    expect(issued.has('d_0000000000000001')).toBe(true)
    issued.add('d_0000000000000002', recipient)
    issued.add('d_0000000000000003', recipient)
    expect(issued.has('d_0000000000000001')).toBe(false)
    expect(new IssuedDeliveries(2).has('d_0000000000000003')).toBe(false)
  })

  it('consumes a delivery once and refuses duplicate clicks without consuming the next one', () => {
    const issued = new IssuedDeliveries()
    const report = {
      deliveryId: 'd_0000000000000001',
      clickId: 'c_0000000000000001',
      entry: 'browser-page',
      result: 'not-ready',
      targetKind: 'url',
      detail: 'private',
    } as const
    const next = { ...report, deliveryId: 'd_0000000000000002' }
    issued.add(report.deliveryId, recipient)
    issued.add(next.deliveryId, recipient)
    expect(issued.acknowledge({ ...report, deliveryId: 'missing' }, 0)).toBeNull()
    expect(issued.acknowledge(report, 1)).toEqual({
      ...recipient,
      clickId: report.clickId,
      entry: report.entry,
      result: report.result,
      atMs: 1,
    })
    expect(issued.acknowledge(next, 2)).toBeNull()
    const clickId = 'c_0000000000000002'
    expect(issued.acknowledge({ ...report, clickId }, 3)).toBeNull()
    expect(issued.acknowledge({ ...next, clickId }, 4)).toMatchObject({ ...recipient, clickId })
    expect(issued.size).toBe(0)
  })
})
