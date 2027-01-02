// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { describe, expect, it, vi } from 'vitest'
import type { WebRouteLike } from '../../src/host/dsh.ts'
import { IssuedDeliveries } from '../../src/host/issued-deliveries.ts'
import { createAckHandler } from '../../src/host/routes/ack.ts'
import { createChatGptReloginReportHandler } from '../../src/host/routes/chatgpt-relogin-report.ts'
import { createStartupReportHandler } from '../../src/host/routes/startup-report.ts'
import { createUninstallWindowsHandler } from '../../src/host/routes/uninstall.ts'
import { CHATGPT_RELOGIN_REPORT_PATH } from '../../src/shared/contract.ts'
import { FakeResponse, fakeRequest } from './fake-http.ts'

const owner = { id: 'fixture-owner', principal: { kind: 'owner' } }

function post(url: string, body: unknown) {
  return fakeRequest({
    url,
    method: 'POST',
    headers: {
      host: 'localhost',
      origin: 'http://localhost',
      'content-type': 'application/json',
      'x-ddn-client': '1',
    },
    body: JSON.stringify(body),
  })
}

async function revokeDuringRead(handle: WebRouteLike['handler'], url: string, body: unknown) {
  const lifetime = new AbortController()
  const response = new FakeResponse()
  const pending = handle(post(url, body), response.asResponse(), {
    ...owner,
    signal: lifetime.signal,
  })
  lifetime.abort()
  await pending
  expect(response.statusCode).toBe(403)
  expect(JSON.parse(response.body)).toMatchObject({
    type: expect.stringMatching(/\/forbidden$/),
    instance: url,
  })
}

describe('owner scope revoked while reading a JSON request', () => {
  it('releases the POST before the client finishes sending its body', async () => {
    const lifetime = new AbortController()
    const unregister = vi.fn(async () => true)
    const handle = createUninstallWindowsHandler({ unregister })
    const req = post('/dnotify/uninstall-windows', { confirm: true })
    const res = new FakeResponse()
    const pending = handle(req, res.asResponse(), { ...owner, signal: lifetime.signal })
    expect(req.listenerCount('data')).toBe(1)
    lifetime.abort()
    await Promise.resolve()
    expect(req.listenerCount('data')).toBe(0)
    expect(res.statusCode).toBe(403)
    await pending
    expect(unregister).not.toHaveBeenCalled()
  })

  it('does not record an acknowledgement or consume its quota or click id', async () => {
    const onAck = vi.fn()
    const take = vi.fn(() => ({ allowed: true, retryAfterSec: 0 }))
    const issued = new IssuedDeliveries()
    issued.add('d_0123456789abcdef', { pageId: 'p_0123456789abcdef', targetKind: 'session' })
    const handle = createAckHandler({
      issued,
      limiter: { take, size: 0 },
      now: () => 100,
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      onAck,
    })
    const ack = {
      clickId: 'c_0123456789abcdef',
      deliveryId: 'd_0123456789abcdef',
      entry: 'browser-sw',
      result: 'navigated',
    }
    await revokeDuringRead(handle, '/dnotify/ack', ack)
    expect(take).not.toHaveBeenCalled()
    expect(onAck).not.toHaveBeenCalled()

    const response = new FakeResponse()
    await handle(post('/dnotify/ack', ack), response.asResponse(), owner)
    expect(response.statusCode).toBe(204)
    expect(onAck).toHaveBeenCalledExactlyOnceWith({
      clickId: ack.clickId,
      entry: ack.entry,
      result: ack.result,
      pageId: 'p_0123456789abcdef',
      targetKind: 'session',
      atMs: 100,
    })
  })

  it('does not unregister the Windows click protocol even when confirmed', async () => {
    const unregister = vi.fn(async () => true)
    const handle = createUninstallWindowsHandler({ unregister })
    await revokeDuringRead(handle, '/dnotify/uninstall-windows', { confirm: true })
    expect(unregister).not.toHaveBeenCalled()
  })

  it('does not supply the upgrade count for the startup brief', async () => {
    const reportUpdatable = vi.fn()
    const handle = createStartupReportHandler({
      start: vi.fn(),
      wantsMarketReport: () => true,
      reportUpdatable,
      pageAttached: vi.fn(),
      pageReported: vi.fn(),
      dispose: vi.fn(),
    })
    await revokeDuringRead(handle, '/dnotify/startup-report', { updatable: 2 })
    expect(reportUpdatable).not.toHaveBeenCalled()

    const response = new FakeResponse()
    await handle(post('/dnotify/startup-report', { updatable: 3 }), response.asResponse(), owner)
    expect(response.statusCode).toBe(200)
    expect(JSON.parse(response.body)).toEqual({ ok: true })
    expect(reportUpdatable).toHaveBeenCalledExactlyOnceWith(3)
  })

  it('does not accept a relogin verdict', async () => {
    const report = vi.fn()
    const handle = createChatGptReloginReportHandler({ report })
    await revokeDuringRead(handle, CHATGPT_RELOGIN_REPORT_PATH, {
      checkId: 'a'.repeat(32),
      pageId: 'p_0123456789abcdef',
      code: 'token.refresh-terminal',
      lastSyncAt: 1_767_225_600_000,
    })
    expect(report).not.toHaveBeenCalled()
  })
})
