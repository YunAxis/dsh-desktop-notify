// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  ClientContext,
  ConfigFormSnapshotLike,
  LocalizedText,
} from '../../src/client/dsh-ctx.ts'
import { type ReactLike, registerSettingsUi } from '../../src/client/settings-ui.ts'
import { normalizeKindSettings } from '../../src/shared/kinds.ts'

interface HostElement {
  readonly type: unknown
  readonly props: Record<string, unknown>
  readonly children: unknown[]
}

const unmounts: (() => void)[] = []

function isElement(value: unknown): value is HostElement {
  return typeof value === 'object' && value !== null && 'type' in value && 'props' in value
}

/**
 * A tiny hook-aware renderer: enough to execute Settings, its nested row
 * components and their event handlers without pulling React into the package.
 * It deliberately implements only the hooks the form uses.
 */
function createMiniReact() {
  interface Store {
    readonly states: unknown[]
    readonly refs: unknown[]
    readonly effects: { deps?: readonly unknown[]; cleanup?: () => void }[]
  }
  const stores = new Map<string, Store>()
  let current: { store: Store; index: number } | null = null
  let dirty = false
  let pending: {
    store: Store
    slot: number
    effect: () => undefined | (() => void)
    deps?: readonly unknown[]
  }[] = []

  function storeOf(key: string): Store {
    let store = stores.get(key)
    if (store === undefined) {
      store = { states: [], refs: [], effects: [] }
      stores.set(key, store)
    }
    return store
  }

  function sameDeps(a: readonly unknown[] | undefined, b: readonly unknown[] | undefined): boolean {
    if (a === undefined || b === undefined) return a === b
    if (a.length !== b.length) return false
    return a.every((value, index) => Object.is(value, b[index]))
  }

  const react: ReactLike & {
    render(
      component: (props: Record<string, unknown>) => unknown,
      props: Record<string, unknown>,
    ): unknown
  } = {
    createElement(type, props, ...children) {
      return {
        type,
        props: { ...(props ?? {}), ...(children.length > 0 ? { children } : {}) },
        children,
      }
    },
    useState<T>(initial: T | (() => T)): [T, (value: T | ((previous: T) => T)) => void] {
      if (current === null) throw new Error('useState outside render')
      const slot = current.index++
      const store = current.store
      if (!(slot in store.states)) {
        store.states[slot] = typeof initial === 'function' ? (initial as () => T)() : initial
      }
      const set = (next: T | ((previous: T) => T)): void => {
        const value =
          typeof next === 'function' ? (next as (previous: T) => T)(store.states[slot] as T) : next
        if (!Object.is(value, store.states[slot])) {
          store.states[slot] = value
          dirty = true
        }
      }
      return [store.states[slot] as T, set]
    },
    useEffect(effect, dependencies) {
      if (current === null) throw new Error('useEffect outside render')
      const slot = current.index++
      const store = current.store
      const previous = store.effects[slot]
      if (previous !== undefined && sameDeps(previous.deps, dependencies)) return
      pending.push({
        store,
        slot,
        effect,
        ...(dependencies === undefined ? {} : { deps: dependencies }),
      })
    },
    useRef<T>(initial: T): { current: T } {
      if (current === null) throw new Error('useRef outside render')
      const slot = current.index++
      const store = current.store
      if (!(slot in store.refs)) store.refs[slot] = { current: initial }
      return store.refs[slot] as { current: T }
    },
    render(component, props) {
      for (let pass = 0; pass < 30; pass += 1) {
        dirty = false
        pending = []
        const tree = renderNode({ type: component, props, children: [] }, 'root')
        for (const item of pending) {
          const previous = item.store.effects[item.slot]
          previous?.cleanup?.()
          const cleanup = item.effect()
          item.store.effects[item.slot] = {
            ...(item.deps === undefined ? {} : { deps: item.deps }),
            ...(typeof cleanup === 'function' ? { cleanup } : {}),
          }
        }
        if (!dirty) return tree
      }
      throw new Error('settings form did not settle')
    },
  }

  function renderNode(node: unknown, path: string): unknown {
    if (node === null || node === undefined || typeof node === 'boolean') return null
    if (typeof node === 'string' || typeof node === 'number') return node
    if (Array.isArray(node))
      return node.map((child, index) => renderNode(child, `${path}.${index}`))
    if (!isElement(node)) return node
    if (typeof node.type === 'function') {
      const key = `${path}#${node.type.name}`
      const previous = current
      current = { store: storeOf(key), index: 0 }
      const output = (node.type as (props: Record<string, unknown>) => unknown)(node.props)
      current = previous
      return renderNode(output, `${key}!`)
    }
    return {
      type: node.type,
      props: node.props,
      children: node.children.map((child, index) => renderNode(child, `${path}.${index}`)),
    }
  }

  unmounts.push(() => {
    for (const store of stores.values()) {
      for (const effect of store.effects) effect?.cleanup?.()
    }
  })
  return react
}

function collect(root: unknown, predicate: (element: HostElement) => boolean): HostElement[] {
  const found: HostElement[] = []
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const child of node) walk(child)
      return
    }
    if (!isElement(node)) return
    if (predicate(node)) found.push(node)
    for (const child of node.children) walk(child)
  }
  walk(root)
  return found
}

function childText(element: HostElement): string {
  return element.children.filter((child): child is string => typeof child === 'string').join('')
}

function buttonLabels(tree: unknown): string[] {
  return collect(tree, (element) => element.type === 'button').map(childText)
}

function statusTexts(tree: unknown): string[] {
  return collect(tree, (element) => element.props.className === 'ddn-status__text').map(childText)
}

function hintTexts(tree: unknown): string[] {
  return collect(tree, (element) => element.props.className === 'ddn-row__hint').map(childText)
}

function setupPermissionSettings(options: {
  readonly isSecureContext: boolean
  readonly permission: NotificationPermission | null
  readonly snapshot?: ConfigFormSnapshotLike
  readonly language?: keyof LocalizedText
}) {
  const window = Object.assign(new EventTarget(), { isSecureContext: options.isSecureContext })
  vi.stubGlobal('window', window)
  vi.stubGlobal('document', Object.assign(new EventTarget(), { getElementById: () => null }))
  const notification = { permission: options.permission ?? 'default', requestPermission: vi.fn() }
  vi.stubGlobal('Notification', options.permission === null ? undefined : notification)
  const test = mutableContext(options.snapshot ?? { status: 'ready', revision: 1, writable: true })
  const { language } = options
  const ctx: ClientContext = {
    ...test.ctx,
    get: (name) =>
      name === 'locale' && language !== undefined
        ? { resolveText: (text: LocalizedText) => text[language] }
        : test.ctx.get(name),
  }
  return { ...test, ...renderRegistered(ctx, createMiniReact()), window, notification }
}

function permissionStatus(tree: unknown): HostElement | undefined {
  return collect(
    tree,
    (element) =>
      element.props.className === 'ddn-status' && typeof element.props.title === 'string',
  )[0]
}

function fakeContext(snapshot: ConfigFormSnapshotLike): {
  readonly ctx: ClientContext
  readonly set: ReturnType<typeof vi.fn>
} {
  const set = vi.fn(async () => true)
  const form = {
    getSnapshot: () => snapshot,
    subscribe: () => () => undefined,
    set,
  }
  return {
    set,
    ctx: {
      effect: (execute) => {
        execute()
        return () => undefined
      },
      get: () => undefined,
      on: () => () => undefined,
      configForms: { get: () => form },
      slots: {
        inject: (_key, callback) => callback(),
        register: () => ({}),
      },
    },
  }
}

/** A form service whose snapshot can be replaced, like another tab's write. */
function mutableContext(initial: ConfigFormSnapshotLike): {
  readonly ctx: ClientContext
  readonly set: ReturnType<typeof vi.fn>
  update(next: ConfigFormSnapshotLike): void
} {
  let snapshot = initial
  const listeners = new Set<() => void>()
  const set = vi.fn(async () => true)
  const form = {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void): (() => void) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    set,
  }
  return {
    set,
    update(next) {
      snapshot = next
      for (const listener of [...listeners]) listener()
    },
    ctx: {
      effect: (execute) => {
        execute()
        return () => undefined
      },
      get: () => undefined,
      on: () => () => undefined,
      configForms: { get: () => form },
      slots: {
        inject: (_key, callback) => callback(),
        register: () => ({}),
      },
    },
  }
}

afterEach(() => {
  for (const unmount of unmounts.splice(0)) unmount()
  vi.unstubAllGlobals()
})

describe('settings form rendering', () => {
  it('renders one switch per kind and writes the whole types list', async () => {
    vi.stubGlobal('Notification', { permission: 'granted' })
    vi.stubGlobal('window', { addEventListener: vi.fn(), removeEventListener: vi.fn() })
    vi.stubGlobal('document', {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      getElementById: () => null,
    })

    const snapshot: ConfigFormSnapshotLike = {
      status: 'ready',
      revision: 1,
      writable: true,
      value: {
        enabled: true,
        native: true,
        debug: false,
        silence: 'session',
        types: normalizeKindSettings([{ kind: 'job-settled', enabled: false, silence: 'tab' }]),
      },
    }
    const test = fakeContext(snapshot)
    const react = createMiniReact()
    expect(registerSettingsUi(test.ctx, { react })).toBe(true)

    const rendered = renderRegistered(test.ctx, react)
    const tree = rendered.tree
    const rerender = rendered.rerender
    const browserSwitch = collect(
      tree,
      (element) => element.props['data-ddn-setting'] === 'browser',
    )
    const apiSwitch = collect(tree, (element) => element.props['data-ddn-setting'] === 'api')
    const masterSwitch = collect(tree, (element) => element.props['data-ddn-setting'] === 'enabled')
    expect(browserSwitch).toHaveLength(1)
    expect(apiSwitch).toHaveLength(1)
    expect(apiSwitch[0]?.props['aria-checked']).toBe('true')
    expect(masterSwitch).toHaveLength(0)

    const startupSilence = collect(
      tree,
      (element) => element.props['data-ddn-setting'] === 'types.startup.silence',
    )
    expect(startupSilence).toHaveLength(1)
    expect(startupSilence[0]?.props.disabled).toBe(true)
    const kindLabels = collect(tree, (element) => element.props.className === 'ddn-kind__label')
    expect(kindLabels[0]?.children).toEqual(['插件启动简报'])

    const switches = collect(
      tree,
      (element) => element.props['data-ddn-setting'] === 'types.job-settled.enabled',
    )
    expect(switches).toHaveLength(1)
    expect(switches[0]?.props['aria-checked']).toBe('false')

    const onClick = switches[0]?.props.onClick
    expect(typeof onClick).toBe('function')
    if (typeof onClick === 'function') onClick()
    const after = rerender()
    const optimistic = collect(
      after,
      (element) => element.props['data-ddn-setting'] === 'types.job-settled.enabled',
    )
    expect(optimistic[0]?.props['aria-checked']).toBe('true')
    expect(optimistic[0]?.props.disabled).toBe(false)
    const set = test.set
    expect(set).toHaveBeenCalledTimes(1)
    const [field, value] = set.mock.calls[0] as [string, { kind: string; enabled: boolean }[]]
    expect(field).toBe('types')
    expect(value.find((row) => row.kind === 'job-settled')?.enabled).toBe(true)
  })

  it('stops masking the host value after a successful switch write', async () => {
    vi.stubGlobal('Notification', { permission: 'granted' })
    vi.stubGlobal('window', { addEventListener: vi.fn(), removeEventListener: vi.fn() })
    vi.stubGlobal('document', {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      getElementById: () => null,
    })

    const base = {
      enabled: true,
      native: true,
      debug: false,
      silence: 'session' as const,
      types: normalizeKindSettings(undefined),
    }
    const test = mutableContext({
      status: 'ready',
      revision: 1,
      writable: true,
      value: base,
    })
    const react = createMiniReact()
    expect(registerSettingsUi(test.ctx, { react })).toBe(true)
    const rendered = renderRegistered(test.ctx, react)
    const rerender = rendered.rerender
    const browserSwitch = () =>
      collect(rerender(), (element) => element.props['data-ddn-setting'] === 'browser')[0]

    expect(browserSwitch()?.props['aria-checked']).toBe('true')

    // The switch turns the browser lane off; the host has not answered yet.
    const onClick = browserSwitch()?.props.onClick
    if (typeof onClick === 'function') onClick()
    expect(browserSwitch()?.props['aria-checked']).toBe('false')
    await Promise.resolve()

    // The write lands: the host now says false.
    test.update({
      status: 'ready',
      revision: 2,
      writable: true,
      value: { ...base, browser: false },
    })
    expect(browserSwitch()?.props['aria-checked']).toBe('false')

    // Another tab turns it back on. The old override must not hide it.
    test.update({
      status: 'ready',
      revision: 3,
      writable: true,
      value: { ...base, browser: true },
    })
    expect(browserSwitch()?.props['aria-checked']).toBe('true')
  })

  it('explains an insecure context instead of offering a permission request', () => {
    // 浏览器在该环境通常把权限报告为 denied；不能据此提示用户去改站点权限。
    const { tree } = setupPermissionSettings({ isSecureContext: false, permission: 'denied' })

    expect(buttonLabels(tree)).not.toContain('申请授权')
    expect(statusTexts(tree)).toContain('不安全上下文')
    expect(statusTexts(tree)).not.toContain('已被拒绝')
    expect(statusTexts(tree)).toContain('此页面无法接收：当前连接不安全')
    const browserSwitch = collect(
      tree,
      (element) => element.props['data-ddn-setting'] === 'browser',
    )[0]
    expect(browserSwitch?.props).toMatchObject({ 'aria-checked': 'true', disabled: false })

    const status = permissionStatus(tree)
    expect(status).toBeDefined()
    expect(status?.props.title).toContain('HTTPS')
    expect(status?.props.title).toContain('localhost')
    const dot =
      status === undefined
        ? undefined
        : collect(status, (element) => element.props.className === 'ddn-status__dot')[0]
    expect(dot?.props['data-tone']).toBe('warn')

    const hints = hintTexts(tree)
    expect(hints.some((hint) => hint.includes('SSH'))).toBe(true)
    expect(hints.some((hint) => hint.includes('受信任的 HTTPS'))).toBe(true)
    expect(hints.some((hint) => hint.includes('站点权限'))).toBe(true)
  })

  it('keeps the site-permission instruction for a denied permission', () => {
    const { tree } = setupPermissionSettings({ isSecureContext: true, permission: 'denied' })

    expect(buttonLabels(tree)).not.toContain('申请授权')
    expect(statusTexts(tree)).toContain('已被拒绝')
    expect(statusTexts(tree)).not.toContain('不安全上下文')
    expect(statusTexts(tree)).toContain('当前浏览器拒绝了通知权限')
    expect(hintTexts(tree).some((hint) => hint.includes('站点权限'))).toBe(true)
    const browserSwitch = collect(
      tree,
      (element) => element.props['data-ddn-setting'] === 'browser',
    )[0]
    expect(browserSwitch?.props).toMatchObject({ 'aria-checked': 'true', disabled: false })
  })

  it('distinguishes an unsupported browser from an insecure context', () => {
    const { tree } = setupPermissionSettings({ isSecureContext: true, permission: null })

    expect(buttonLabels(tree)).not.toContain('申请授权')
    expect(statusTexts(tree)).toContain('不支持')
    expect(statusTexts(tree)).not.toContain('不安全上下文')
    expect(statusTexts(tree)).toContain('当前浏览器不支持通知')
  })

  it('offers the request action while the permission is pending', () => {
    const { tree } = setupPermissionSettings({ isSecureContext: true, permission: 'default' })

    expect(buttonLabels(tree)).toContain('申请授权')
    expect(statusTexts(tree)).toContain('未授权')
    expect(statusTexts(tree)).toContain('当前浏览器尚未授权')
  })

  it('does not equate authorized with delivered, or browser enabled with native enabled', () => {
    const { tree } = setupPermissionSettings({
      isSecureContext: true,
      permission: 'granted',
      snapshot: { status: 'ready', writable: true, value: { browser: true, native: false } },
    })
    const native = collect(tree, (element) => element.props['data-ddn-setting'] === 'native')[0]
    expect(native?.props['aria-checked']).toBe('false')
    expect(statusTexts(tree)).toContain('已授权')
    expect(statusTexts(tree)).toContain('宿主已开启浏览器通知，当前浏览器已授权')
    const words = collect(tree, () => true).map(childText)
    expect(words).toContain('当前浏览器')
    expect(words).toContain('宿主通知配置')
    expect(words.some((text) => text.includes('须保留 DSH 页面'))).toBe(true)
    expect(words.some((text) => text.includes('不检测实际弹窗、跳转或窗口置前'))).toBe(true)
  })

  it('allows an owner to change the host switch without requesting local permission', () => {
    const test = setupPermissionSettings({ isSecureContext: true, permission: 'denied' })
    const hostSwitch = (tree: unknown) =>
      collect(tree, (element) => element.props['data-ddn-setting'] === 'browser')[0]
    const click = hostSwitch(test.tree)?.props.onClick
    if (typeof click === 'function') click()
    expect(test.set).toHaveBeenCalledWith('browser', false)
    expect(test.notification.requestPermission).not.toHaveBeenCalled()
    expect(hostSwitch(test.rerender())?.props['aria-checked']).toBe('false')
  })

  it('places active integrations below the API and saves them independently', async () => {
    const test = setupPermissionSettings({
      isSecureContext: true,
      permission: 'denied',
      snapshot: { status: 'ready', writable: true, value: { api: false } },
    })
    const integrationSwitch = (tree: unknown) =>
      collect(tree, (element) => element.props['data-ddn-setting'] === 'activeIntegrations')[0]
    const settings = collect(test.tree, (element) => element.props.role === 'switch').map(
      (element) => element.props['data-ddn-setting'],
    )
    expect(settings[settings.indexOf('api') + 1]).toBe('activeIntegrations')
    expect(integrationSwitch(test.tree)?.props).toMatchObject({
      'aria-label': '主动联动',
      'aria-checked': 'true',
      disabled: false,
    })
    const hintId = integrationSwitch(test.tree)?.props['aria-describedby']
    expect(typeof hintId).toBe('string')
    const hint = collect(test.tree, (element) => element.props.id === hintId)[0]
    expect(hint?.children.join('')).toContain('其他插件的可选联动')
    const click = integrationSwitch(test.tree)?.props.onClick
    if (typeof click === 'function') click()
    expect(test.set).toHaveBeenCalledExactlyOnceWith('activeIntegrations', false)
    expect(integrationSwitch(test.rerender())?.props).toMatchObject({
      'aria-checked': 'false',
      'aria-busy': true,
    })
    await Promise.resolve()
    test.update({
      status: 'ready',
      writable: false,
      value: { api: true, activeIntegrations: false },
    })
    expect(integrationSwitch(test.rerender())?.props).toMatchObject({
      'aria-checked': 'false',
      disabled: true,
    })
    expect(test.notification.requestPermission).not.toHaveBeenCalled()
  })

  it('lists Ralph and Timeline in per-kind settings independently of active integrations', () => {
    const test = setupPermissionSettings({
      isSecureContext: true,
      permission: 'granted',
      snapshot: { status: 'ready', writable: true, value: { activeIntegrations: false } },
    })
    const setting = (field: string) =>
      collect(test.tree, (element) => element.props['data-ddn-setting'] === field)[0]
    expect(setting('types.ralph.enabled')?.props).toMatchObject({
      'aria-label': 'Ralph 循环通知',
      'aria-checked': 'true',
      disabled: false,
    })
    expect(setting('types.timeline.enabled')?.props).toMatchObject({
      'aria-label': '时间线通知',
      'aria-checked': 'true',
      disabled: false,
    })
    expect(setting('types.ralph.silence')?.props).toMatchObject({
      'aria-label': 'Ralph 循环的静默档',
      disabled: false,
    })
    expect(setting('types.timeline.silence')?.props).toMatchObject({
      'aria-label': '时间线的静默档',
      disabled: false,
    })
    const toggle = setting('types.timeline.enabled')?.props.onClick
    if (typeof toggle === 'function') toggle()
    expect(test.set).toHaveBeenCalledWith(
      'types',
      expect.arrayContaining([
        { kind: 'ralph', enabled: true, silence: 'session' },
        { kind: 'timeline', enabled: false, silence: 'session' },
      ]),
    )
  })

  it('resolves accessible Ralph and Timeline control names in English', () => {
    const { tree } = setupPermissionSettings({
      isSecureContext: true,
      permission: 'granted',
      language: 'en',
    })
    const labels = collect(
      tree,
      (element) => typeof element.props['data-ddn-setting'] === 'string',
    ).map((element) => element.props['aria-label'])
    expect(labels).toEqual(
      expect.arrayContaining([
        'Ralph loop notifications',
        'Ralph loop silence mode',
        'Timeline notifications',
        'Timeline silence mode',
      ]),
    )
  })

  it('rolls back the active integrations switch and reports a rejected save', async () => {
    const test = setupPermissionSettings({ isSecureContext: true, permission: 'granted' })
    test.set.mockResolvedValueOnce(false)
    const activeSwitch = (tree: unknown) =>
      collect(tree, (element) => element.props['data-ddn-setting'] === 'activeIntegrations')[0]
    const click = activeSwitch(test.tree)?.props.onClick
    if (typeof click === 'function') click()
    expect(activeSwitch(test.rerender())?.props['aria-checked']).toBe('false')
    await Promise.resolve()
    const tree = test.rerender()
    expect(activeSwitch(tree)?.props['aria-checked']).toBe('true')
    expect(collect(tree, (element) => element.props.role === 'alert').map(childText)).toContain(
      '保存被宿主拒绝，请重试。',
    )
  })

  it('still shows browser help with a read-only or unavailable host form', () => {
    const locked = setupPermissionSettings({
      isSecureContext: true,
      permission: 'default',
      snapshot: { status: 'ready', writable: false, value: { browser: true } },
    })
    const browserSwitch = collect(
      locked.tree,
      (element) => element.props['data-ddn-setting'] === 'browser',
    )[0]
    expect(browserSwitch?.props).toMatchObject({ 'aria-checked': 'true', disabled: true })
    expect(buttonLabels(locked.tree)).toContain('申请授权')

    const unavailable = setupPermissionSettings({
      isSecureContext: true,
      permission: 'granted',
      snapshot: { status: 'unavailable', writable: false },
    })
    expect(statusTexts(unavailable.tree)).toContain('已授权；宿主配置尚未读取')
    expect(collect(unavailable.tree, (element) => element.props.role === 'switch')).toHaveLength(0)
  })

  it('offers manual Windows Firefox guidance when this connection cannot write the preference', async () => {
    vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (Windows NT 10.0) Firefox/128.0' })
    const fetch = vi.fn(async () =>
      Response.json({
        available: true,
        writable: false,
        local: false,
        profile: null,
        configured: false,
        managed: false,
        value: null,
        reason: 'remote',
      }),
    )
    vi.stubGlobal('fetch', fetch)
    const test = setupPermissionSettings({ isSecureContext: true, permission: 'granted' })
    await vi.waitFor(() =>
      expect(hintTexts(test.rerender()).some((hint) => hint.includes('about:config'))).toBe(true),
    )
    expect(buttonLabels(test.rerender())).not.toContain('设置并重启')
    expect(statusTexts(test.rerender())).toContain('已授权；Firefox 通知点击尚未验证')
    expect(hintTexts(test.rerender()).join('\n')).toContain(
      'alerts.useSystemBackend.windows.notificationserver.enabled',
    )
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('never replaces the live browser permission with a late request result', async () => {
    const test = setupPermissionSettings({ isSecureContext: true, permission: 'default' })
    const result = Promise.withResolvers<NotificationPermission>()
    test.notification.requestPermission.mockReturnValue(result.promise)
    const click = collect(test.tree, (element) => childText(element) === '申请授权')[0]?.props
      .onClick
    expect(test.notification.requestPermission).not.toHaveBeenCalled()
    if (typeof click === 'function') {
      click()
      click()
    }
    expect(test.notification.requestPermission).toHaveBeenCalledTimes(1)
    expect(buttonLabels(test.rerender())).toContain('等待浏览器授权…')
    test.notification.permission = 'denied'
    test.window.dispatchEvent(new Event('focus'))
    result.resolve('granted')
    await result.promise
    await Promise.resolve()
    expect(statusTexts(test.rerender())).toContain('已被拒绝')
    expect(buttonLabels(test.rerender())).not.toContain('申请授权')
  })
})

/** Re-run the registration with a capturing slot that returns the component. */
function renderRegistered(
  base: ClientContext,
  react: ReturnType<typeof createMiniReact>,
): { tree: unknown; rerender: () => unknown } {
  let component: ((props: Record<string, unknown>) => unknown) | undefined
  const ctx: ClientContext = {
    ...base,
    slots: {
      inject: (_key, callback) => callback(),
      register: (_options, entry) => {
        component = entry as (props: Record<string, unknown>) => unknown
        return {}
      },
    },
  }
  registerSettingsUi(ctx, { react })
  if (component === undefined) throw new Error('settings component not registered')
  const registered = component
  const render = (): unknown => react.render(registered, { view: 'page' })
  return { tree: render(), rerender: render }
}
