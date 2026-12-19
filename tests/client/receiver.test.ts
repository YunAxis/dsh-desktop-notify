// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { describe, expect, it, vi } from 'vitest'
import { createReceiver } from '../../src/client/receiver.ts'

const key = 'dsh-desktop-notify:receiver:v1'

type ReceiverWindow = Parameters<typeof createReceiver>[0]

function makeTab(values: Map<string, string>, byte: number) {
  const storage = {
    getItem: (name: string) => values.get(name) ?? null,
    setItem: (name: string, value: string) => values.set(name, value),
  }
  const window = Object.assign(new EventTarget(), {
    localStorage: storage,
    crypto: { getRandomValues: (bytes: Uint8Array) => bytes.fill(byte) },
  })
  const notify = (name: string | null, oldValue?: string) => {
    const event = Object.assign(new Event('storage'), {
      storageArea: storage,
      key: name,
      newValue: oldValue,
    })
    window.dispatchEvent(event)
  }
  return { window: window as unknown as ReceiverWindow & EventTarget, notify }
}

describe('browser receiver scope', () => {
  it('shares tabs of one profile/origin and isolates independent storage', () => {
    const shared = new Map<string, string>()
    const other = new Map<string, string>()
    const first = createReceiver(makeTab(shared, 1).window, vi.fn())
    const sibling = createReceiver(makeTab(shared, 2).window, vi.fn())
    const different = createReceiver(makeTab(other, 3).window, vi.fn())
    expect(first.current()).toMatch(/^r_[0-9a-f]{32}$/)
    expect(sibling.current()).toBe(first.current())
    expect(different.current()).not.toBe(first.current())
    first.dispose()
    sibling.dispose()
    different.dispose()
  })

  it('converges on committed storage and clears the scope when site storage is cleared', () => {
    const values = new Map<string, string>([[key, 'not a receiver id']])
    const tab = makeTab(values, 1)
    const onChange = vi.fn()
    const receiver = createReceiver(tab.window, onChange)
    expect(receiver.current()).toBe(`r_${'01'.repeat(16)}`)
    const replacement = `r_${'fe'.repeat(16)}`
    values.set(key, replacement)
    tab.notify(key, receiver.current())
    expect(receiver.current()).toBe(replacement)
    expect(onChange).toHaveBeenCalledTimes(1)
    tab.notify(key)
    expect(onChange).toHaveBeenCalledTimes(1)
    values.clear()
    tab.notify(null)
    expect(receiver.current()).toBeUndefined()
    expect(onChange).toHaveBeenCalledTimes(2)
    receiver.dispose()
    values.set(key, replacement)
    tab.notify(key)
    expect(onChange).toHaveBeenCalledTimes(2)
  })

  it('recovers a committed group after an initial write fails and rereads it on cached page restore', () => {
    const values = new Map<string, string>()
    const tab = makeTab(values, 1)
    const set = vi.spyOn(tab.window.localStorage, 'setItem').mockImplementationOnce(() => {
      throw new Error('not writable yet')
    })
    const onChange = vi.fn()
    const receiver = createReceiver(tab.window, onChange)
    expect(receiver.current()).toBeUndefined()
    const id = `r_${'02'.repeat(16)}`
    values.set(key, id)
    tab.notify(key)
    expect(receiver.current()).toBe(id)
    expect(onChange).toHaveBeenCalledOnce()
    values.clear()
    const restore = () =>
      tab.window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }))
    restore()
    expect(receiver.current()).toBeUndefined()
    expect(set).toHaveBeenCalledOnce()
    receiver.dispose()
    values.set(key, id)
    restore()
    expect(onChange).toHaveBeenCalledTimes(2)
    set.mockRestore()
  })

  it('falls back to page-local grouping if site storage is denied', () => {
    const blocked = Object.defineProperty(new EventTarget(), 'localStorage', {
      get() {
        throw new Error('storage is blocked')
      },
    })
    const receiver = createReceiver(blocked as unknown as ReceiverWindow, vi.fn())
    expect(receiver.current()).toBeUndefined()
    expect(receiver.dispose).not.toThrow()
  })
})
