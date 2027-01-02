// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createSpawnRunner, OUTPUT_CAP } from '../../src/host/native/process-runner.ts'

const spawn = vi.hoisted(() => vi.fn())
vi.mock('node:child_process', () => ({ spawn }))

class FakeChild extends EventEmitter {
  readonly pid = 42
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly kill = vi.fn(() => true)
  readonly unref = vi.fn()
}

const REQUEST = { file: 'fixture.exe', args: [], timeoutMs: 100 }

beforeEach(() => {
  spawn.mockReset()
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('native process runner', () => {
  it('does not start a pre-cancelled request', async () => {
    const controller = new AbortController()
    controller.abort()
    await expect(createSpawnRunner().run(REQUEST, controller.signal)).resolves.toMatchObject({
      kind: 'cancelled',
    })
    expect(spawn).not.toHaveBeenCalled()
  })

  it('preserves UTF-8 split across chunks and caps captured output', async () => {
    const child = new FakeChild()
    spawn.mockReturnValue(child)
    const result = createSpawnRunner().run(REQUEST, new AbortController().signal)
    const character = Buffer.from('通知')
    child.stdout.write(character.subarray(0, 1))
    child.stdout.write(character.subarray(1))
    child.stdout.write(Buffer.alloc(OUTPUT_CAP, 0x61))
    child.stdout.write(Buffer.from('discarded after the cap'))
    child.emit('exit', 0)
    child.emit('close', 0)
    await expect(result).resolves.toEqual({
      kind: 'ok',
      code: 0,
      stdout: `通知${'a'.repeat(OUTPUT_CAP - character.length)}`,
    })
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each(['throw', 'error'])(
    'reports stdin %s as a failed handoff even on exit zero',
    async (fault) => {
      const child = new FakeChild()
      spawn.mockReturnValue(child)
      if (fault === 'throw')
        vi.spyOn(child.stdin, 'end').mockImplementation(() => {
          throw new Error('closed')
        })
      const result = createSpawnRunner().run(
        { ...REQUEST, stdin: 'payload' },
        new AbortController().signal,
      )
      if (fault === 'error') child.stdin.emit('error', new Error('broken pipe'))
      child.emit('close', 0)
      await expect(result).resolves.toMatchObject({ kind: 'error' })
      expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL')
      expect(child.stdin.destroyed).toBe(true)
      expect(child.stdout.destroyed).toBe(true)
      expect(child.stderr.destroyed).toBe(true)
      expect(vi.getTimerCount()).toBe(0)
    },
  )

  it('bounds an unconfirmed termination without allowing replacement children', async () => {
    const child = new FakeChild()
    child.kill.mockReturnValue(false)
    spawn.mockReturnValue(child)
    const runner = createSpawnRunner()
    const signal = new AbortController().signal
    const result = runner.run(REQUEST, signal)
    await vi.advanceTimersByTimeAsync(1_000)
    await expect(result).resolves.toMatchObject({ kind: 'timeout' })
    expect(child.kill).toHaveBeenCalledOnce()
    expect(child.stdout.destroyed).toBe(true)
    expect(child.stderr.destroyed).toBe(true)
    expect(child.unref).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)

    await expect(runner.run(REQUEST, signal)).resolves.toMatchObject({ kind: 'overloaded' })
    expect(spawn).toHaveBeenCalledOnce()
    child.emit('exit', null)

    const replacement = new FakeChild()
    spawn.mockReturnValue(replacement)
    const allowed = runner.run(REQUEST, signal)
    replacement.emit('close', 0)
    await expect(allowed).resolves.toEqual({ kind: 'ok', code: 0, stdout: '' })
    expect(spawn).toHaveBeenCalledTimes(2)
  })

  it('finishes cancellation on confirmed process exit even if close is delayed', async () => {
    const child = new FakeChild()
    spawn.mockReturnValue(child)
    const controller = new AbortController()
    const result = createSpawnRunner().run(REQUEST, controller.signal)
    controller.abort()
    child.emit('exit', null)
    await expect(result).resolves.toMatchObject({ kind: 'cancelled' })
    expect(child.kill).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('does not claim success or signal an exited child when the stdio close event stalls', async () => {
    const child = new FakeChild()
    spawn.mockReturnValue(child)
    const result = createSpawnRunner().run(REQUEST, new AbortController().signal)
    child.emit('exit', 0)
    await vi.advanceTimersByTimeAsync(100)
    await expect(result).resolves.toMatchObject({ kind: 'timeout' })
    expect(child.kill).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })
})
