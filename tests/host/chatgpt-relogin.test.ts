// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createChatGptRelogin } from '../../src/host/chatgpt-relogin.ts'
import type { HostContext, LoggerLike } from '../../src/host/dsh.ts'
import type { Notifier } from '../../src/host/notifier.ts'
import type { ChatGptCheck, ChatGptReloginReport } from '../../src/shared/contract.ts'

const NOW = 1_767_225_600_000
const pageId = 'p_0123456789abcdef'
const peerId = 'owner-peer'
const RECORD = 'credentials/record-updated'
const REFERENCE = 'credentials/reference-updated'

function setup() {
  const events = new Map<string, (subject: unknown) => void>()
  const effects: (() => void)[] = []
  const log = vi.fn<LoggerLike['error']>()
  const logger: LoggerLike = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: log }
  const ctx = {
    effect(start: () => () => void) {
      effects.push(start())
    },
    on(name: string, fn: (subject: unknown) => void, options: unknown) {
      expect(options).toEqual(name.startsWith('credentials/') ? { global: true } : undefined)
      events.set(name, fn)
      return () => events.delete(name)
    },
  } as unknown as HostContext
  const notify = vi.fn<Notifier['notify']>(async () => ({ lane: 'browser', delivered: true }))
  let enabled = true
  let attached = true
  const request = vi.fn((_check: ChatGptCheck) =>
    attached ? { pageId, peerId, isCurrent: () => attached } : null,
  )
  const listener = createChatGptRelogin({
    enabled: () => enabled,
    request,
    notifier: { notify, enqueue: vi.fn() },
    now: Date.now,
    logger,
  })
  listener.start(ctx)
  return {
    events,
    request,
    notify,
    log,
    listener,
    setEnabled: (next: boolean) => {
      enabled = next
    },
    detach: () => {
      attached = false
    },
    emit: (name: string, subject: unknown) => events.get(name)?.(subject),
    change: () => events.get(RECORD)?.('chatgpt-sub/session'),
    check(): ChatGptReloginReport {
      const id = request.mock.lastCall?.[0].checkId
      if (id === undefined) throw new Error('no relogin check was issued')
      expect(id).toMatch(/^[0-9a-f]{32}$/)
      return { checkId: id, pageId, code: 'token.refresh-terminal', lastSyncAt: NOW - 1_000 }
    },
    dispose: () => {
      for (const effect of effects) effect()
    },
  }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
})
afterEach(() => vi.useRealTimers())

describe('ChatGPT relogin observation', () => {
  it('coalesces only the two specific credential signals; neither signal is a verdict', () => {
    const test = setup()
    test.emit(RECORD, 'other/session')
    test.emit(REFERENCE, 'OTHER_REFERENCE')
    test.emit(RECORD, 'CHATGPT_SIWC_TOKEN')
    test.emit(REFERENCE, { value: 'CHATGPT_SIWC_TOKEN' })
    vi.advanceTimersByTime(500)
    expect(test.request).not.toHaveBeenCalled()
    test.change()
    test.emit(REFERENCE, 'CHATGPT_SIWC_TOKEN')
    expect(test.request).not.toHaveBeenCalled()
    vi.advanceTimersByTime(500)
    test.change()
    vi.advanceTimersByTime(500)
    expect(test.request).toHaveBeenCalledOnce()
    expect(test.notify).not.toHaveBeenCalled()
    test.dispose()
  })

  it('requires the exact current peer, page and one-use challenge', () => {
    const test = setup()
    test.change()
    vi.advanceTimersByTime(500)
    const verdict = test.check()
    test.listener.report(verdict, 'other-peer')
    test.listener.report({ ...verdict, pageId: 'p_123456789abcdef0' }, peerId)
    test.listener.report({ ...verdict, checkId: '0'.repeat(32) }, peerId)
    expect(test.notify).not.toHaveBeenCalled()
    test.listener.report(verdict, peerId)
    test.listener.report(verdict, peerId)
    expect(test.notify).toHaveBeenCalledExactlyOnceWith({
      kind: 'chatgpt-relogin',
      target: { kind: 'page', page: 'dsh-chatgpt-sub' },
      title: '🔑 DSH ChatGPT账户 需要重新登录',
      body: '点击跳转dsh-chatgpt-sub重新绑定 ChatGPT 订阅',
    })
  })

  it('deduplicates the same upstream sync and allows a later loss', () => {
    const test = setup()
    test.change()
    vi.advanceTimersByTime(500)
    const first = test.check()
    test.listener.report(first, peerId)
    test.change()
    vi.advanceTimersByTime(500)
    const same = test.check()
    expect(same.checkId).not.toBe(first.checkId)
    test.listener.report(same, peerId)
    expect(test.notify).toHaveBeenCalledTimes(1)
    test.change()
    vi.advanceTimersByTime(500)
    test.listener.report({ ...test.check(), lastSyncAt: NOW, code: 'state.no-login' }, peerId)
    expect(test.notify).toHaveBeenCalledTimes(2)
  })

  it.each(['detached', 'expired', 'stale-status', 'future-status'] as const)(
    'does not use a %s confirmation',
    (condition) => {
      const test = setup()
      test.change()
      vi.advanceTimersByTime(500)
      const verdict = test.check()
      if (condition === 'detached') test.detach()
      if (condition === 'expired') vi.advanceTimersByTime(8_000)
      const lastSyncAt =
        condition === 'stale-status'
          ? NOW - 61_000
          : condition === 'future-status'
            ? NOW + 61_000
            : verdict.lastSyncAt
      test.listener.report({ ...verdict, lastSyncAt }, peerId)
      expect(test.notify).not.toHaveBeenCalled()
    },
  )

  it('rechecks the current setting before sending the check and accepting its response', () => {
    const test = setup()
    test.change()
    test.setEnabled(false)
    vi.advanceTimersByTime(500)
    test.change()
    vi.advanceTimersByTime(500)
    expect(test.request).not.toHaveBeenCalled()
    test.setEnabled(true)
    test.change()
    vi.advanceTimersByTime(500)
    const verdict = test.check()
    test.setEnabled(false)
    test.listener.report(verdict, peerId)
    test.setEnabled(true)
    test.listener.report(verdict, peerId)
    expect(test.notify).not.toHaveBeenCalled()
  })

  it('revokes an outstanding check even when integrations are reenabled before the reply', () => {
    const test = setup()
    test.change()
    vi.advanceTimersByTime(500)
    const old = test.check()
    test.setEnabled(false)
    test.emit('loader/volatile-update', [['activeIntegrations']])
    test.setEnabled(true)
    test.listener.report(old, peerId)
    expect(test.notify).not.toHaveBeenCalled()
    test.change()
    vi.advanceTimersByTime(500)
    expect(test.check().checkId).not.toBe(old.checkId)
    test.listener.report(test.check(), peerId)
    expect(test.notify).toHaveBeenCalledOnce()
  })

  it('does not notify or retry if no eligible page can verify the state', () => {
    const test = setup()
    test.detach()
    test.change()
    vi.advanceTimersByTime(10_000)
    expect(test.request).toHaveBeenCalledOnce()
    test.listener.report(test.check(), peerId)
    expect(test.notify).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('clears outstanding work at disposal and has no periodic repeat', () => {
    const test = setup()
    test.change()
    vi.advanceTimersByTime(8_500)
    const verdict = test.check()
    expect(test.request).toHaveBeenCalledOnce()
    test.change()
    test.dispose()
    vi.advanceTimersByTime(1_000)
    test.listener.report(verdict, peerId)
    expect(test.request).toHaveBeenCalledOnce()
    expect(test.notify).not.toHaveBeenCalled()
    expect(test.events.size).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })
})
