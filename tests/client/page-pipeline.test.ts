// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { describe, expect, it, vi } from 'vitest'
import { createPagePipeline } from '../../src/client/page-pipeline.ts'
import type { ReportResult } from '../../src/client/report.ts'

const local = {
  status: 'accepted',
  diagnostics: { access: 'local', native: 'ready', defaultFocusGateEnabled: true },
  reconnect: false,
} as const satisfies ReportResult
const remote = {
  status: 'accepted',
  diagnostics: { access: 'remote', native: 'blocked' },
  reconnect: false,
} as const satisfies ReportResult
const failed = { status: 'failed', reconnect: false } as const satisfies ReportResult
const stale = { status: 'stale', reconnect: false } as const satisfies ReportResult

describe('one page’s notification snapshot', () => {
  it('ignores late reconnect orders once another ordinary presence report is in flight', () => {
    const pipeline = createPagePipeline()
    pipeline.hello(0)
    pipeline.receive(1, local)
    pipeline.sent({ seq: 2, permission: 'granted' })
    pipeline.sent({ seq: 3, permission: 'granted' })
    expect(pipeline.receive(2, { ...stale, reconnect: true })).toBe(false)
    expect(pipeline.get().connection).toBe('online')
    expect(pipeline.receive(3, { ...local, reconnect: true })).toBe(true)
  })

  it('requires an accepted report sent after hello and emits only visible changes', () => {
    const pipeline = createPagePipeline()
    const onChange = vi.fn()
    const unsubscribe = pipeline.subscribe(onChange)
    expect(pipeline.get()).toEqual({ host: null, connection: 'checking', browserReady: true })
    pipeline.receive(1, remote)
    pipeline.hello(2)
    pipeline.receive(2, local)
    expect(pipeline.get()).toEqual({
      host: remote.diagnostics,
      connection: 'checking',
      browserReady: true,
    })
    pipeline.receive(3, remote)
    pipeline.receive(4, remote)
    pipeline.receive(5, stale)
    pipeline.receive(4, failed)
    expect(pipeline.get().connection).toBe('online')
    pipeline.setBrowserReady(false)
    expect(onChange).toHaveBeenCalledTimes(3)
    unsubscribe()
    pipeline.close(6)
    expect(onChange).toHaveBeenCalledTimes(3)
  })

  it('retains access and the latest host default but invalidates readiness on a failed report', () => {
    const pipeline = createPagePipeline()
    pipeline.hello(0)
    pipeline.receive(1, local)
    const changed = vi.fn()
    const stop = pipeline.subscribe(changed)
    const host = { ...local.diagnostics, defaultFocusGateEnabled: false }
    pipeline.receive(3, { ...local, diagnostics: host })
    pipeline.receive(2, local)
    expect(changed).toHaveBeenCalledOnce()
    pipeline.receive(4, failed)
    expect(pipeline.get()).toMatchObject({
      host: { ...host, native: null },
      connection: 'unconfirmed',
    })
    pipeline.receive(5, stale)
    expect(pipeline.get().connection).toBe('unconfirmed')
    pipeline.receive(6, { ...local, diagnostics: host })
    expect(pipeline.get()).toMatchObject({ host, connection: 'online' })
    stop()
  })

  it('waits for confirmation after regaining eligibility, but not on ordinary beats', () => {
    const pipeline = createPagePipeline()
    pipeline.hello(0)
    pipeline.sent({ seq: 1, browserEnabled: false, permission: 'granted' })
    pipeline.receive(1, remote)
    pipeline.sent({ seq: 2, browserEnabled: false, permission: 'granted' })
    expect(pipeline.get().connection).toBe('online')
    pipeline.sent({ seq: 3, permission: 'granted' })
    expect(pipeline.get().connection).toBe('checking')
    expect(pipeline.receive(2, { ...remote, reconnect: true })).toBe(false)
    expect(pipeline.get().connection).toBe('checking')
    pipeline.receive(3, failed)
    expect(pipeline.get().connection).toBe('unconfirmed')
    pipeline.sent({ seq: 4, permission: 'granted' })
    pipeline.receive(4, remote)
    expect(pipeline.get().connection).toBe('online')
    pipeline.sent({ seq: 5, permission: 'granted' })
    expect(pipeline.get().connection).toBe('online')
  })

  it('rejects reconnect hints and diagnostics from before a disconnect or new hello', () => {
    const pipeline = createPagePipeline()
    pipeline.hello(1)
    pipeline.receive(2, local)
    pipeline.close(4)
    expect(pipeline.receive(4, { ...local, reconnect: true })).toBe(false)
    expect(pipeline.receive(5, { ...stale, reconnect: true })).toBe(true)
    pipeline.hello(6)
    expect(pipeline.receive(5, { ...stale, reconnect: true })).toBe(false)
    expect(pipeline.receive(6, { ...local, reconnect: true })).toBe(false)
    expect(pipeline.get()).toMatchObject({ connection: 'checking', host: { native: null } })
    expect(pipeline.receive(7, { ...local, reconnect: true })).toBe(true)
    expect(pipeline.get().connection).toBe('unconfirmed')
    pipeline.receive(8, local)
    expect(pipeline.get()).toMatchObject({ connection: 'online', host: local.diagnostics })
  })

  it('does not need a stream or a new protocol to observe independent host facts', () => {
    const pipeline = createPagePipeline()
    pipeline.close(1)
    pipeline.receive(2, local)
    expect(pipeline.get()).toMatchObject({ host: local.diagnostics, connection: 'offline' })
    pipeline.hello(2)
    pipeline.receive(3, { status: 'accepted', reconnect: false })
    expect(pipeline.get()).toMatchObject({
      host: { ...local.diagnostics, native: null },
      connection: 'online',
    })
  })

  it('never shares a remote status with another instance', () => {
    const localPage = createPagePipeline()
    const remotePage = createPagePipeline()
    localPage.receive(1, local)
    remotePage.hello(0)
    remotePage.receive(1, remote)
    remotePage.close(2)
    expect(localPage.get()).toEqual({
      host: local.diagnostics,
      connection: 'checking',
      browserReady: true,
    })
  })
})
