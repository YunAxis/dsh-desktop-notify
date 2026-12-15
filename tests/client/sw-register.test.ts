// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createServiceWorkerRegistrar,
  type OnlineListenerTarget,
} from '../../src/client/sw-register.ts'

class FakeOnlineTarget implements OnlineListenerTarget {
  private readonly listeners = new Set<() => void>()

  addEventListener(_type: 'online', listener: () => void): void {
    this.listeners.add(listener)
  }

  removeEventListener(_type: 'online', listener: () => void): void {
    this.listeners.delete(listener)
  }

  emitOnline(): void {
    for (const listener of [...this.listeners]) listener()
  }

  count(): number {
    return this.listeners.size
  }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('createServiceWorkerRegistrar', () => {
  it('retries a failed registration with a capped ladder', async () => {
    vi.useFakeTimers()
    const register = vi.fn(async () => {
      throw new Error('502')
    })
    const registrar = createServiceWorkerRegistrar({
      register,
      onlineTarget: new FakeOnlineTarget(),
    })
    registrar.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(register).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(999)
    expect(register).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(register).toHaveBeenCalledTimes(2)

    await vi.advanceTimersByTimeAsync(1_999)
    expect(register).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(register).toHaveBeenCalledTimes(3)

    registrar.dispose()
  })

  it('resets the ladder and retries at once when the browser comes back online', async () => {
    vi.useFakeTimers()
    const target = new FakeOnlineTarget()
    const register = vi.fn(async () => {
      throw new Error('502')
    })
    const registrar = createServiceWorkerRegistrar({ register, onlineTarget: target })
    registrar.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(register).toHaveBeenCalledTimes(1)
    expect(target.count()).toBe(1)

    // The pending 1s timer is replaced by an immediate attempt; its failure
    // schedules the next attempt with the reset 1s delay (not the doubled 2s).
    target.emitOnline()
    await vi.advanceTimersByTimeAsync(0)
    expect(register).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(register).toHaveBeenCalledTimes(3)

    registrar.dispose()
  })

  it('dispose cancels a pending retry and stops listening for online', async () => {
    vi.useFakeTimers()
    const target = new FakeOnlineTarget()
    const register = vi.fn(async () => {
      throw new Error('502')
    })
    const registrar = createServiceWorkerRegistrar({ register, onlineTarget: target })
    registrar.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(register).toHaveBeenCalledTimes(1)

    registrar.dispose()
    expect(target.count()).toBe(0)
    target.emitOnline()
    await vi.advanceTimersByTimeAsync(120_000)
    expect(register).toHaveBeenCalledTimes(1)
  })

  it('does not schedule a retry when a registration settles after dispose', async () => {
    vi.useFakeTimers()
    const target = new FakeOnlineTarget()
    let rejectAttempt: (error: Error) => void = () => undefined
    const register = vi.fn(
      () =>
        new Promise<never>((_resolve, reject) => {
          rejectAttempt = reject
        }),
    )
    const registrar = createServiceWorkerRegistrar({ register, onlineTarget: target })
    registrar.start()
    expect(register).toHaveBeenCalledTimes(1)

    registrar.dispose()
    rejectAttempt(new Error('502'))
    await vi.advanceTimersByTimeAsync(120_000)
    expect(register).toHaveBeenCalledTimes(1)
    expect(target.count()).toBe(0)
  })

  it('treats a synchronous registration throw as a failed attempt', async () => {
    vi.useFakeTimers()
    const register = vi.fn(() => {
      throw new Error('insecure context')
    })
    const registrar = createServiceWorkerRegistrar({
      register: register as unknown as () => Promise<unknown>,
      onlineTarget: new FakeOnlineTarget(),
    })
    registrar.start()
    expect(register).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(register).toHaveBeenCalledTimes(2)
    registrar.dispose()
  })
})
