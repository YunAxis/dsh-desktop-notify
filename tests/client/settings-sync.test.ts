// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { describe, expect, it, vi } from 'vitest'
import {
  type ConfigFormLike,
  type ConfigFormSnapshotLike,
  serviceOf,
} from '../../src/client/dsh-ctx.ts'
import {
  childText,
  collect,
  createMiniReact,
  renderRegistered,
  setting,
  setupPermissionSettings,
} from './settings-renderer.ts'

function press(tree: unknown, key: string): void {
  const click = setting(tree, key)?.props.onClick
  if (typeof click !== 'function') throw new Error(`missing control ${key}`)
  click()
}

const ready = { status: 'ready', revision: 3, writable: true } as const
const loading = { status: 'loading', writable: false } as const
const browser = { isSecureContext: true, permission: 'granted' } as const

function source(initial: ConfigFormSnapshotLike) {
  let current = initial
  const listeners = new Set<() => void>()
  const form = {
    getSnapshot: vi.fn(() => current),
    set: vi.fn(async () => true),
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  } satisfies ConfigFormLike
  return {
    form,
    listeners,
    update(next: ConfigFormSnapshotLike) {
      current = next
      for (const listener of listeners) listener()
    },
  }
}

describe('settings across host updates', () => {
  it('does not recover a retired service from a Cordis proxy during disposal', () => {
    const t = setupPermissionSettings(browser)
    const { configForms, ...ctx } = t.ctx
    const proxy = new Proxy(ctx, {
      get(target, name, receiver) {
        return name === 'configForms' ? configForms : Reflect.get(target, name, receiver)
      },
    })
    expect(serviceOf(proxy, 'configForms')).toBeUndefined()
    expect(serviceOf(t.ctx, 'configForms')).toBe(configForms)
  })

  it('waits for the service form revision before submitting another list write', async () => {
    const mutate = vi.fn<NonNullable<ConfigFormLike['mutate']>>().mockResolvedValue(true)
    const t = setupPermissionSettings({ ...browser, snapshot: ready, mutate })
    press(t.tree, 'types.ralph.enabled')
    await Promise.resolve()
    const waiting = t.rerender()
    expect(setting(waiting, 'types.ralph.enabled')?.props['aria-busy']).toBe(true)
    press(waiting, 'types.timeline.enabled')
    expect(mutate).toHaveBeenCalledOnce()
    t.update(loading)
    expect(setting(t.rerender(), 'types.ralph.enabled')?.props['aria-busy']).toBe(true)
    t.update({ ...ready, revision: 4, value: { types: [{ kind: 'ralph', enabled: false }] } })
    press(t.rerender(), 'types.timeline.enabled')
    expect(mutate).toHaveBeenNthCalledWith(
      2,
      [
        {
          op: 'set',
          path: ['types'],
          value: expect.arrayContaining([
            expect.objectContaining({ kind: 'ralph', enabled: false }),
            expect.objectContaining({ kind: 'timeline', enabled: false }),
          ]),
        },
      ],
      4,
    )
  })

  it('keeps the last values visible but disables host writes while reloading', () => {
    const t = setupPermissionSettings({
      ...browser,
      snapshot: { ...ready, value: { native: false } },
    })
    t.update(loading)
    const tree = t.rerender()
    expect(setting(tree, 'native')?.props).toMatchObject({
      disabled: true,
      'aria-checked': 'false',
    })
    expect(setting(tree, 'browserEnabled')?.props.disabled).toBe(false)
    t.update({ ...ready, revision: 4 })
    expect(setting(t.rerender(), 'native')?.props.disabled).toBe(false)
  })

  it('releases a stuck save without retrying it and ignores a late rejection', async () => {
    vi.useFakeTimers()
    const first = Promise.withResolvers<boolean>()
    const second = Promise.withResolvers<boolean>()
    const mutate = vi
      .fn<NonNullable<ConfigFormLike['mutate']>>()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
    const t = setupPermissionSettings({ ...browser, snapshot: ready, mutate })
    press(t.tree, 'native')
    await vi.advanceTimersByTimeAsync(15_000)
    const expired = t.rerender()
    expect(setting(expired, 'native')?.props['aria-busy']).toBeUndefined()
    expect(
      collect(expired, (node) => node.props.role === 'alert')
        .map(childText)
        .join(),
    ).toContain('超时')
    expect(mutate).toHaveBeenCalledOnce()
    press(expired, 'debug')
    first.resolve(false)
    await first.promise
    expect(setting(t.rerender(), 'debug')?.props['aria-busy']).toBe(true)
    second.resolve(true)
    await second.promise
    t.update({ ...ready, revision: 4, value: { debug: true } })
    expect(setting(t.rerender(), 'debug')?.props['aria-busy']).toBeUndefined()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('follows the available namespace and releases subscriptions in summary view', () => {
    const t = setupPermissionSettings(browser)
    const preferred = source(loading)
    const fallback = source({ ...ready, value: { native: false } })
    const get = vi.fn((id: string) =>
      id === 'include:desktop-notify' ? preferred.form : fallback.form,
    )
    const rendered = renderRegistered(
      { ...t.ctx, configForms: { get } },
      createMiniReact(),
      t.preferences.store,
    )
    expect(setting(rendered.tree, 'native')?.props['aria-checked']).toBe('false')
    preferred.update(ready)
    expect(setting(rendered.rerender(), 'native')?.props['aria-checked']).toBe('true')
    preferred.update(loading)
    expect(setting(rendered.rerender(), 'native')?.props).toMatchObject({
      disabled: true,
      'aria-checked': 'true',
    })
    preferred.update({ ...ready, revision: 4 })
    expect(setting(rendered.rerender(), 'native')?.props.disabled).toBe(false)
    const reads = get.mock.calls.length
    rendered.rerender()
    expect(get.mock.calls).toHaveLength(reads)
    rendered.rerender('summary')
    expect(preferred.listeners.size + fallback.listeners.size).toBe(0)
    rendered.rerender()
    expect(preferred.listeners.size).toBe(1)
  })

  it('stays usable when the form provider throws and keeps local settings independent', () => {
    const t = setupPermissionSettings(browser)
    const bad = source(ready)
    bad.form.getSnapshot.mockImplementation(() => {
      throw new Error('unmounted')
    })
    const rendered = renderRegistered(
      { ...t.ctx, configForms: { get: () => bad.form } },
      createMiniReact(),
      t.preferences.store,
    )
    expect(setting(rendered.tree, 'native')).toBeUndefined()
    press(rendered.tree, 'browserEnabled')
    expect(t.preferences.store.set).toHaveBeenCalledExactlyOnceWith('browserEnabled', false)
  })

  it('rebinds only the currently mounted provider and ignores queued callbacks in summary view', () => {
    const t = setupPermissionSettings(browser)
    const first = source(ready)
    const second = source({ ...ready, value: { native: false } })
    let active: typeof first | undefined = first
    let notify = (_name: string) => {}
    const { configForms: _configForms, ...ctx } = t.ctx
    const rendered = renderRegistered(
      {
        ...ctx,
        get: (name) => {
          if (name !== 'configForms') return ctx.get(name)
          if (!active) throw new Error('service withdrawn')
          const source = active
          return { get: () => source.form }
        },
        on: (_event, listener) => {
          notify = listener
          return () => undefined
        },
      },
      createMiniReact(),
      t.preferences.store,
    )
    expect(first.listeners.size).toBe(1)
    active = undefined
    notify('configForms')
    expect(first.listeners.size).toBe(0)
    const disconnected = rendered.rerender()
    expect(setting(disconnected, 'native')).toBeUndefined()
    expect(setting(disconnected, 'browserEnabled')?.props.disabled).toBe(false)
    active = second
    notify('configForms')
    expect(setting(rendered.rerender(), 'native')?.props['aria-checked']).toBe('false')
    rendered.rerender('summary')
    notify('configForms')
    expect(second.listeners.size).toBe(0)
    rendered.rerender()
    expect(second.listeners.size).toBe(1)
  })

  it('uses the page form when no separate configuration service exists', () => {
    const t = setupPermissionSettings(browser)
    const { configForms: _configForms, ...ctx } = t.ctx
    const mutate = vi.fn(async () => false)
    const rendered = renderRegistered(
      ctx,
      createMiniReact(),
      t.preferences.store,
      t.pipeline,
      () => ({
        state: ready,
        mutate,
      }),
    )
    press(rendered.tree, 'debug')
    expect(mutate).toHaveBeenCalledExactlyOnceWith([{ op: 'set', path: ['debug'], value: true }], 3)
  })
})
