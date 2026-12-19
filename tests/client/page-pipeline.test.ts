// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { describe, expect, it, vi } from 'vitest'
import { createPagePipeline } from '../../src/client/page-pipeline.ts'

describe('one page’s notification snapshot', () => {
  it('rejects out-of-order reports and emits only when visible facts change', () => {
    const pipeline = createPagePipeline()
    const onChange = vi.fn()
    const unsubscribe = pipeline.subscribe(onChange)
    expect(pipeline.get()).toEqual({ host: null, connection: 'checking', browserReady: true })
    pipeline.receive(2, { access: 'remote', native: 'blocked' })
    pipeline.receive(1, { access: 'local', native: 'ready' })
    pipeline.receive(3, { access: 'remote', native: 'blocked' })
    pipeline.receive(3, null)
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(pipeline.get().host).toEqual({ access: 'remote', native: 'blocked' })
    pipeline.setConnection('online')
    pipeline.setBrowserReady(false)
    pipeline.receive(4, null)
    expect(pipeline.get()).toEqual({
      host: { access: 'remote', native: null },
      connection: 'online',
      browserReady: false,
    })
    expect(onChange).toHaveBeenCalledTimes(4)
    unsubscribe()
    pipeline.setConnection('offline')
    expect(onChange).toHaveBeenCalledTimes(4)
  })

  it('publishes a changed host default and retains it when the next report fails or the stream closes', () => {
    const pipeline = createPagePipeline()
    const host = { access: 'local', native: 'ready', defaultFocusGateEnabled: true } as const
    pipeline.setConnection('online')
    pipeline.receive(1, host)
    const changed = vi.fn()
    const stop = pipeline.subscribe(changed)
    pipeline.receive(3, { ...host, defaultFocusGateEnabled: false })
    pipeline.receive(2, host)
    expect(changed).toHaveBeenCalledOnce()
    pipeline.receive(4, null)
    pipeline.setConnection('offline')
    expect(pipeline.get().host).toEqual({ ...host, defaultFocusGateEnabled: false, native: null })
    stop()
  })

  it('does not let a pre-disconnect reply certify native on a new connection', () => {
    const pipeline = createPagePipeline()
    const host = { access: 'local', native: 'ready' } as const
    pipeline.setConnection('online')
    pipeline.receive(3, host)
    pipeline.setConnection('offline', 5)
    pipeline.receive(5, host)
    pipeline.setConnection('online')
    expect(pipeline.get().host).toEqual({ access: 'local', native: null })
    pipeline.receive(6, host)
    expect(pipeline.get().host).toEqual(host)
  })

  it('never shares a remote status with another instance', () => {
    const local = createPagePipeline()
    const remote = createPagePipeline()
    local.receive(1, { access: 'local', native: 'blocked' })
    remote.receive(4, { access: 'remote', native: 'blocked' })
    remote.setConnection('offline')
    expect(local.get()).toEqual({
      host: { access: 'local', native: 'blocked' },
      connection: 'checking',
      browserReady: true,
    })
  })
})
