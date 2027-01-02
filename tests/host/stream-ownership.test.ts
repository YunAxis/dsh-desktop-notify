// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { describe, expect, it, vi } from 'vitest'
import { PageRegistry } from '../../src/host/page-registry.ts'
import { createEventsHandler } from '../../src/host/routes/events.ts'
import { SseHub } from '../../src/host/sse-channel.ts'
import { makePageId } from '../../src/shared/ids.ts'
import { FakeResponse, fakeRequest } from './fake-http.ts'

const pageId = makePageId(() => 0.25)

function fixture(bindReports = false) {
  const registry = new PageRegistry({ now: () => 100, maxPages: 1 })
  const hub = new SseHub()
  const onAttached = vi.fn()
  const events = createEventsHandler(registry, hub, { onAttached })
  const connect = (seq?: number, res = new FakeResponse(), floor = 0) => {
    const scope = new AbortController()
    const url = `/dnotify/events?pageId=${pageId}&reportAfter=${floor}${seq === undefined ? '' : `&seq=${String(seq)}`}`
    events(
      fakeRequest({
        url: bindReports ? `${url}&bindReports=1` : url,
        headers: { host: 'localhost' },
      }),
      res.asResponse(),
      {
        id: 'owner',
        principal: { kind: 'owner' },
        signal: scope.signal,
      },
    )
    return { res, scope }
  }
  const report = (seq: number, streamSeq?: number) =>
    registry.report(
      pageId,
      {
        seq,
        ...(streamSeq === undefined ? {} : { streamSeq }),
        path: '/',
        runtime: 'web',
        sessionId: null,
        focused: true,
        visibility: 'visible',
        permission: 'granted',
      },
      true,
    )
  return { hub, registry, connect, onAttached, report }
}

describe('SSE connection ownership', () => {
  it('reserves capacity only after a successful hello, without evicting any live stream', () => {
    const t = fixture(true)
    const other = makePageId(() => 0.5)
    try {
      t.registry.attach(other, true)
      expect(t.connect(1).res.statusCode).toBe(503)
      expect(t.registry.get(other)?.streams).toBe(1)
      t.registry.detach(other)
      const broken = new FakeResponse()
      broken.write = () => {
        throw new Error('failed greeting')
      }
      t.connect(1, broken)
      expect(t.registry.get(other)?.streams).toBe(0)
      expect(t.registry.get(pageId)).toBeUndefined()
      expect(t.onAttached).not.toHaveBeenCalled()
      const first = t.connect(1)
      expect(t.registry.get(other)).toBeUndefined()
      expect(t.report(1, 1).accepted).toBe(true)
      expect(t.connect(2).res.statusCode).toBe(200)
      expect(first.res.writableEnded).toBe(true)
      expect(t.registry.size).toBe(1)
      expect(t.hub.size).toBe(1)
      expect(t.registry.get(pageId)?.streams).toBe(1)
    } finally {
      t.hub.closeAll('shutdown')
    }
  })

  it('requires a report from the confirmed connection even when a pre-hello report beats the GET', () => {
    const t = fixture(true)
    try {
      expect(t.report(1).accepted).toBe(true)
      expect(t.connect().res.statusCode).toBe(400)
      const first = t.connect(1)
      expect(t.registry.bestPage()).toBeUndefined()
      expect(first.res.body).toContain('"streamSeq":1')
      expect(t.report(2).accepted).toBe(false)
      expect(t.report(3, 1).accepted).toBe(true)
      expect(t.registry.bestPage()?.pageId).toBe(pageId)
      const next = t.connect(2, undefined, 3)
      expect(next.res.body).toContain('"streamSeq":2')
      expect(t.report(10, 1).accepted).toBe(false)
      expect(t.report(11).accepted).toBe(false)
      expect(t.registry.bestPage()).toBeUndefined()
      expect(t.report(4, 2).accepted).toBe(true)
      expect(t.registry.bestPage()?.pageId).toBe(pageId)
      next.res.destroy()
      next.res.emit('close')
      expect(t.report(5, 2).accepted).toBe(false)
    } finally {
      t.hub.closeAll('shutdown')
    }
  })

  it('keeps older numbered clients on the original report schema', () => {
    const t = fixture()
    try {
      expect(t.connect(1).res.body).not.toContain('streamSeq')
      expect(t.report(8, 1).accepted).toBe(false)
      expect(t.report(1).accepted).toBe(true)
    } finally {
      t.hub.closeAll('shutdown')
    }
  })

  it('does not let older, duplicate or unsequenced connections replace a current stream', () => {
    const t = fixture()
    try {
      const current = t.connect(4)
      expect(t.report(1).accepted).toBe(true)
      for (const seq of [2, 4, undefined])
        expect(t.connect(seq, undefined, 50).res.statusCode).toBe(409)
      expect(t.connect(9007199254740992).res.statusCode).toBe(400)
      expect(t.onAttached).toHaveBeenCalledOnce()
      expect(t.report(2).accepted).toBe(true)
      expect(t.registry.bestPage()?.pageId).toBe(pageId)
      expect(current.res.writableEnded).toBe(false)
      current.res.destroy()
      current.res.emit('close')
      expect(t.connect(3).res.statusCode).toBe(409)
      expect(t.connect(5).res.statusCode).toBe(200)
    } finally {
      t.hub.closeAll('shutdown')
    }
  })

  it('keeps the current stream and presence when a replacement fails its greeting', () => {
    const t = fixture()
    try {
      const current = t.connect(1)
      t.report(1)
      const broken = new FakeResponse()
      broken.write = () => {
        throw new Error('lost socket')
      }
      t.connect(2, broken, 9)
      expect(current.res.writableEnded).toBe(false)
      expect(t.registry.get(pageId)?.streams).toBe(1)
      expect(t.registry.bestPage()?.pageId).toBe(pageId)
      expect(t.report(2).accepted).toBe(true)
      expect(t.onAttached).toHaveBeenCalledOnce()
      expect(t.connect(2).res.statusCode).toBe(200)
      expect(current.res.body).toContain('event: bye')
    } finally {
      t.hub.closeAll('shutdown')
    }
  })

  it('detaches on revocation even before the socket emits close, without affecting a successor', () => {
    const t = fixture()
    const blocked = new FakeResponse()
    blocked.destroy = vi.fn()
    try {
      const first = t.connect(1, blocked)
      t.report(1)
      first.scope.abort()
      expect(t.hub.size).toBe(0)
      expect(t.registry.bestPage()).toBeUndefined()
      expect(blocked.destroy).toHaveBeenCalledOnce()
      t.connect(2)
      blocked.emit('close')
      expect(t.registry.get(pageId)?.streams).toBe(1)
      expect(t.registry.bestPage()).toBeUndefined()
      expect(t.report(2).accepted).toBe(true)
      expect(t.registry.bestPage()?.pageId).toBe(pageId)
    } finally {
      t.hub.closeAll('shutdown')
    }
  })

  it('allows repeated legacy connections until a numbered connection takes over', () => {
    const t = fixture()
    try {
      const first = t.connect()
      const second = t.connect()
      expect(first.res.writableEnded).toBe(true)
      expect(second.res.statusCode).toBe(200)
      expect(t.connect(1).res.statusCode).toBe(200)
      expect(t.registry.get(pageId)?.streams).toBe(1)
    } finally {
      t.hub.closeAll('shutdown')
    }
  })
})
