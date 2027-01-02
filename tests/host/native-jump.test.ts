// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { EventEmitter } from 'node:events'
import type { ServerResponse } from 'node:http'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { NotificationItem } from '../../src/host/native/backend.ts'
import { Win32Jump } from '../../src/host/native/win32-jump.ts'
import { bindNativeJump, type NativeJump } from '../../src/host/native-jump.ts'
import { SseHub } from '../../src/host/sse-channel.ts'
import { NATIVE_JUMP_WINDOW_MS, type NativeJumpMessage } from '../../src/shared/contract.ts'
import { makePageId } from '../../src/shared/ids.ts'
import { intent, NOW, pageId, setup } from './notifier-fixture.ts'

const receiverId = 'r_0123456789abcdef0123456789abcdef'
function page(experimentalNativeJump = true) {
  const f = setup('web', { browser: false, experimentalNativeJump })
  const hub = new SseHub({ now: () => NOW })
  f.hub.jumpChannel = hub.jumpChannel.bind(hub)
  const open = (seq = 1, id = pageId, receiver = receiverId, sessionId: string | null = null) => {
    const stream = f.registry.prepareStream(id, true, {
      seq,
      reportAfter: seq - 1,
      bindReports: true,
    })
    if (!stream.ok) throw new Error('stream')
    const events: NativeJumpMessage[] = []
    const response = Object.assign(new EventEmitter(), {
      setHeader() {},
      end() {},
      destroy() {},
      write(chunk: string) {
        if (chunk.startsWith('event: native-jump'))
          events.push(JSON.parse(chunk.split('data: ')[1] ?? 'null'))
        return true
      },
    })
    expect(
      hub.open(id, response as unknown as ServerResponse, stream.detach, {
        attach: stream.attach,
        streamSeq: seq,
        jumpBrowser: 'chrome',
      }),
    ).toBe(true)
    const report = (n = seq, r = receiver) =>
      f.registry.report(
        id,
        {
          streamSeq: seq,
          seq: n,
          focused: false,
          visibility: 'hidden',
          sessionId,
          runtime: 'web',
          path: '/',
          receiverId: r,
          permission: 'denied',
        },
        true,
      )
    expect(report().accepted).toBe(true)
    return { events, report }
  }
  const notify = async () => {
    expect(await f.notifier.notify(intent)).toMatchObject({ delivered: true, lane: 'native' })
    return (f.backend.show.mock.calls[0]?.[0] as NotificationItem | undefined)?.nativeJump
  }
  const close = () => hub.closeAll('shutdown')
  return { f, hub, open, close, notify }
}

describe('native Web navigation authority', () => {
  it('keeps the desktop entrance even with an opted-in web receiver and enabled setting', async () => {
    const { f, open, notify, close } = page()
    try {
      const { events } = open()
      f.setRuntime('desktop')
      expect(await notify()).toBeUndefined()
      expect(f.backend.show.mock.calls[0]?.[0]).toMatchObject({ activationUrl: 'dsh://open' })
      expect(events).toEqual([])
    } finally {
      close()
    }
  })
  it('keeps the original action unless enabled and bound to a unique target', async () => {
    const { open, notify, close } = page(false)
    try {
      open()
      expect(await notify()).toBeUndefined()
    } finally {
      close()
    }
  })
  it('delivers only a random locator before the verified click, then issues one target', async () => {
    const { open, notify, close } = page()
    try {
      const { events } = open()
      const jump = await notify()
      expect(jump?.browser).toBe('chrome')
      expect(events).toEqual([])
      const job = jump?.begin()
      expect(job?.marker).toMatch(/^[a-f0-9]{32}$/)
      expect(jump?.begin()).toBeNull()
      const base = { marker: job?.marker, atMs: NOW }
      expect(events).toEqual([{ ...base, step: 'mark' }])
      job?.finish(true)
      job?.finish(true)
      expect(events).toEqual([
        { ...base, step: 'mark' },
        { ...base, step: 'open', target: intent.target },
      ])
    } finally {
      close()
    }
  })
  it.each(['disabled', 'native', 'disposed', 'receiver', 'stream', 'stale', 'runtime', 'remote'])(
    'drops navigation after %s',
    async (reason) => {
      const { f, open, notify, close } = page()
      try {
        const { events, report } = open()
        const job = (await notify())?.begin()
        expect(job?.current()).toBe(true)
        switch (reason) {
          case 'disabled':
            f.settings.experimentalNativeJump = false
            break
          case 'native':
            f.setNative(false)
            break
          case 'runtime':
            f.setRuntime('desktop')
            break
          case 'disposed':
            f.dispose()
            break
          case 'receiver':
            report(2, `r_${'b'.repeat(32)}`)
            break
          case 'stream':
            open(2)
            break
          case 'stale':
            f.advance(NATIVE_JUMP_WINDOW_MS)
            break
          case 'remote':
            f.fallbackBlocked.mockReturnValue(true)
            break
        }
        expect(job?.current()).toBe(false)
        job?.finish(true)
        expect(events.map((e) => e.step)).toEqual(
          reason === 'stream' ? ['mark'] : ['mark', 'cancel'],
        )
      } finally {
        close()
      }
    },
  )

  it('rejects arbitrary URLs and ambiguous receivers, preferring an exact session if unique', () => {
    const { f, hub, open, close } = page()
    try {
      const a = open()
      const b = open(1, makePageId(), `r_${'c'.repeat(32)}`, 'session-a')
      const bind = (target: Parameters<typeof bindNativeJump>[2]) =>
        bindNativeJump(
          f.registry,
          hub,
          target,
          () => true,
          () => NOW,
        )
      expect(bind({ kind: 'url', url: 'https://example.org/' })).toBeUndefined()
      expect(bind({ kind: 'page', page: 'settings-plugins' })).toBeUndefined()
      expect(bind({ kind: 'session', sessionId: 'session-b' })).toBeUndefined()
      bind(intent.target)?.begin()?.finish(true)
      expect(a.events).toHaveLength(0)
      expect(b.events.map((e) => e.step)).toEqual(['mark', 'open'])
    } finally {
      close()
    }
  })
})

function pipes() {
  vi.useFakeTimers()
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    kill: vi.fn(() => true),
  })
  const written = vi.spyOn(child.stdin, 'write')
  const open = vi.fn(() => child)
  const helper = new Win32Jump(open)
  const started = helper.prepare('firefox')
  const other = helper.prepare('chrome')
  const reply = (message: string) => child.stdout.emit('data', `${message}\r\n`)
  child.stdout.emit('data', 'rea')
  reply('dy')
  const ready = Promise.resolve().then(async () => {
    const [first, second] = written.mock.calls.map((args) => String(args[0]).split(' ')[1])
    reply(`missing ${second}`)
    reply(`available ${first}`)
    expect(await other).toBe(false)
    return started
  })
  const show = () => {
    const finish = vi.fn()
    const current = vi.fn(() => true)
    const job = { marker: 'a'.repeat(32), finish, current }
    const jump: NativeJump = { browser: 'firefox', current, begin: vi.fn(() => job) }
    const showing = helper.show(jump, '<toast/>', 'ddn-000000000000', 'tag')
    const id = String(written.mock.calls.at(-1)?.[0]).split(' ')[1]
    return { id, showing, jump, job }
  }
  return { helper, open, ready, child, reply, show, written }
}

afterEach(() => vi.useRealTimers())

describe('live WinRT event bridge', () => {
  it('coalesces startup and handles an immediate single click even if Show has not returned yet', async () => {
    const { helper, open, ready, child, reply, show, written } = pipes()
    expect(await ready).toBe(true)
    expect(open).toHaveBeenCalledTimes(1)
    const { id, showing, jump, job } = show()
    reply(`click ${id}`)
    expect(jump.begin).not.toHaveBeenCalled()
    reply(`shown ${id}`)
    expect(await showing).toBe(true)
    reply(`click ${id}`)
    expect(jump.begin).toHaveBeenCalledTimes(1)
    expect(written).not.toHaveBeenCalledWith(`forget ${id}\n`)
    expect(written).toHaveBeenLastCalledWith(`find ${id} ${job.marker}\n`)
    reply(`found ${id}`)
    expect(written).toHaveBeenLastCalledWith(`select ${id}\n`)
    reply(`focused ${id}`)
    reply(`focused ${id}`)
    expect(job.finish).toHaveBeenCalledExactlyOnceWith(true)
    vi.advanceTimersByTime(5000)
    expect(child.kill).not.toHaveBeenCalled()
    vi.advanceTimersByTime(60000)
    expect(child.kill).toHaveBeenCalledOnce()
    helper.dispose()
  })
  it('does not let a late Show confirmation cancel a newer click', async () => {
    const { helper, ready, reply, show, written } = pipes()
    await ready
    const earlier = show()
    const later = show()
    reply(`click ${earlier.id}`)
    reply(`shown ${later.id}`)
    reply(`click ${later.id}`)
    reply(`click ${earlier.id}`)
    reply(`shown ${earlier.id}`)
    reply(`found ${later.id}`)
    reply(`focused ${later.id}`)
    expect(earlier.jump.begin).not.toHaveBeenCalled()
    expect(written).toHaveBeenCalledWith(`forget ${earlier.id}\n`)
    expect(later.job.finish).toHaveBeenCalledExactlyOnceWith(true)
    helper.dispose()
  })

  it('releases pending markers if the pipe fails and the OS refuses termination', async () => {
    const { helper, ready, child, reply, show } = pipes()
    await ready
    const { id, job } = show()
    reply(`shown ${id}`)
    reply(`click ${id}`)
    child.kill.mockImplementation(() => {
      throw new Error('already exited')
    })
    child.stdout.emit('error', new Error('closed'))
    expect(child.stdin.destroyed).toBe(true)
    expect(job.finish).toHaveBeenCalledExactlyOnceWith(false)
    helper.dispose()
  })

  it.each([
    'reject',
    'out-of-order',
    'timeout',
    'helper-exit',
    'dispose',
    'superseded',
    'revoked',
    'revoked-after-select',
  ])('cancels stale work on %s', async (reason) => {
    const { helper, ready, child, reply, show } = pipes()
    await ready
    const { id, job } = show()
    reply(`shown ${id}`)
    reply(`click ${id}`)
    switch (reason) {
      case 'reject':
        reply(`reject ${id}`)
        break
      case 'out-of-order':
        reply(`focused ${id}`)
        break
      case 'timeout':
        vi.advanceTimersByTime(NATIVE_JUMP_WINDOW_MS)
        expect(child.kill).toHaveBeenCalledOnce()
        break
      case 'helper-exit':
        child.emit('exit', 1)
        break
      case 'dispose':
        helper.dispose()
        break
      case 'superseded': {
        const other = show()
        reply(`shown ${other.id}`)
        reply(`click ${other.id}`)
        break
      }
      case 'revoked':
        job.current.mockReturnValue(false)
        reply(`found ${id}`)
        break
      case 'revoked-after-select':
        reply(`found ${id}`)
        job.current.mockReturnValue(false)
        break
    }
    reply(`focused ${id}`)
    expect(job.finish).toHaveBeenCalledExactlyOnceWith(false)
    helper.dispose()
  })
  it('discards clicks on failed shows and on entries older than fifteen minutes', async () => {
    const { helper, reply, show, ready } = pipes()
    await ready
    const first = show()
    reply(`click ${first.id}`)
    reply(`failed ${first.id}`)
    expect(await first.showing).toBe(false)
    expect(first.jump.begin).not.toHaveBeenCalled()
    const next = show()
    reply(`shown ${next.id}`)
    vi.advanceTimersByTime(900000)
    reply(`click ${next.id}`)
    expect(next.jump.begin).not.toHaveBeenCalled()
    helper.dispose()
  })
})
