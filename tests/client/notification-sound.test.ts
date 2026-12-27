// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BrowserSound } from '../../src/client/browser-preferences.ts'
import { createNotificationSounds } from '../../src/client/notification-sound.ts'

function fixture(sound: BrowserSound = 'bell', suspended = false) {
  vi.useFakeTimers()
  const preferences = { browserEnabled: true, focusGateEnabled: undefined, sound }
  const contexts: Context[] = []
  class Context {
    state = suspended ? 'suspended' : 'running'
    currentTime = 4
    destination = {}
    ready = Promise.withResolvers<void>()
    resume = vi.fn(() => this.ready.promise)
    close = vi.fn(async () => {
      this.state = 'closed'
    })
    source = {
      frequency: { setValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() },
      connect: vi.fn(),
      start: vi.fn(),
      stop: vi.fn(),
      onended: null as (() => void) | null,
    }
    gain = {
      connect: vi.fn(),
      disconnect: vi.fn(),
      gain: {
        setValueAtTime: vi.fn(),
        linearRampToValueAtTime: vi.fn(),
        exponentialRampToValueAtTime: vi.fn(),
      },
    }
    createOscillator = () => this.source
    createGain = () => this.gain
    constructor() {
      contexts.push(this)
    }
  }
  vi.stubGlobal('AudioContext', Context)
  return { contexts, preferences, sounds: createNotificationSounds(() => preferences) }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('page-local notification sound', () => {
  it('never touches audio for silent or system and skips stale display events', async () => {
    const { contexts, preferences, sounds } = fixture()
    const first = sounds.notification()
    expect(first.silent).toBe(true)
    expect(contexts).toHaveLength(0)
    preferences.sound = 'silent'
    first.onShown?.()
    expect(sounds.notification()).toEqual({ silent: true })
    preferences.sound = 'system'
    expect(sounds.notification()).toEqual({ silent: false })
    preferences.sound = 'bell'
    preferences.browserEnabled = false
    first.onShown?.()
    preferences.browserEnabled = true
    sounds.reset()
    first.onShown?.()
    sounds.dispose()
    expect(await sounds.preview('bell')).toBe(false)
    expect(contexts).toHaveLength(0)
  })

  it('cuts off an earlier sound before the browser may chime and ignores outdated checks', async () => {
    const { contexts, sounds } = fixture()
    await sounds.preview('bell')
    const earlier = sounds.notification()
    expect(contexts[0]?.gain.disconnect).toHaveBeenCalledOnce()
    const latest = sounds.notification()
    earlier.onShown?.()
    expect(contexts).toHaveLength(1)
    await sounds.preview('drop')
    latest.onShown?.()
    expect(contexts).toHaveLength(2)
    sounds.dispose()
  })

  it('plays three distinct short effects and releases them on end or replacement', async () => {
    const { contexts, sounds } = fixture()
    sounds.notification().onShown?.()
    await Promise.resolve()
    expect(contexts[0]?.source.start).toHaveBeenCalledOnce()
    contexts[0]?.source.onended?.()
    expect(contexts[0]?.close).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
    expect(await sounds.preview('drop')).toBe(true)
    expect(await sounds.preview('knock')).toBe(true)
    expect(contexts[1]?.close).toHaveBeenCalledOnce()
    const current = contexts[2]
    if (!current) throw new Error('missing audio context')
    expect(contexts[1]?.gain.disconnect).toHaveBeenCalledBefore(current.source.start)
    expect(
      new Set(contexts.map((ctx) => ctx.source.frequency.setValueAtTime.mock.calls[0]?.[0])).size,
    ).toBe(3)
    for (const ctx of contexts) {
      expect(ctx.source.stop.mock.calls[0]?.[0]).toBeLessThan(ctx.currentTime + 0.6)
      expect(ctx.gain.connect).toHaveBeenCalledWith(ctx.destination)
    }
    sounds.dispose()
    expect(contexts[2]?.gain.disconnect).toHaveBeenCalledOnce()
    expect(contexts[2]?.close).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('bounds autoplay waits and cannot replay a blocked sound on a later gesture', async () => {
    const { contexts, sounds } = fixture('drop', true)
    const pending = sounds.preview('drop')
    const context = contexts[0]
    expect(context?.resume).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(2_000)
    expect(await pending).toBe(false)
    expect(context?.close).toHaveBeenCalledOnce()
    context?.ready.resolve()
    await Promise.resolve()
    expect(context?.source.start).not.toHaveBeenCalled()
    const muted = sounds.preview('knock')
    sounds.reset()
    expect(await muted).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('discards a late resume even if the background tab timer was throttled', async () => {
    const { contexts, sounds } = fixture('bell', true)
    const pending = sounds.preview('bell')
    vi.setSystemTime(Date.now() + 30_000)
    const context = contexts[0]
    if (!context) throw new Error('missing context')
    context.state = 'running'
    context.ready.resolve()
    expect(await pending).toBe(false)
    expect(context.source.start).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('fails softly when audio is unavailable, denied or fails to initialize', async () => {
    const { contexts, sounds } = fixture('bell', true)
    const pending = sounds.preview('bell')
    contexts[0]?.ready.reject(new Error('denied'))
    expect(await pending).toBe(false)
    expect(contexts[0]?.close).toHaveBeenCalledOnce()
    vi.stubGlobal('AudioContext', undefined)
    expect(await sounds.preview('bell')).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  })
})
