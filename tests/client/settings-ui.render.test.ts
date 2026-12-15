// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ClientContext, ConfigFormSnapshotLike } from '../../src/client/dsh-ctx.ts'
import { type ReactLike, registerSettingsUi } from '../../src/client/settings-ui.ts'
import { normalizeKindSettings } from '../../src/shared/kinds.ts'

interface HostElement {
  readonly type: unknown
  readonly props: Record<string, unknown>
  readonly children: unknown[]
}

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

/** 渲染一份空配置，只为查看权限行与浏览器通道提示。 */
function renderPermissionSettings(options: {
  readonly isSecureContext: boolean
  readonly permission: 'granted' | 'denied' | 'default' | null
}): unknown {
  vi.stubGlobal('window', {
    isSecureContext: options.isSecureContext,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  })
  vi.stubGlobal('document', {
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    getElementById: () => null,
  })
  if (options.permission === null) {
    vi.stubGlobal('Notification', undefined)
  } else {
    vi.stubGlobal('Notification', { permission: options.permission })
  }
  const test = fakeContext({ status: 'ready', revision: 1, writable: true, value: {} })
  const react = createMiniReact()
  registerSettingsUi(test.ctx, { react })
  return renderRegistered(test.ctx, react).tree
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
    const tree = renderPermissionSettings({ isSecureContext: false, permission: 'denied' })

    expect(buttonLabels(tree)).not.toContain('申请')
    expect(statusTexts(tree)).toContain('不安全上下文')
    expect(statusTexts(tree)).not.toContain('已被拒绝')
    expect(statusTexts(tree)).toContain('当前页面不是安全上下文，浏览器通知不可用')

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
    expect(hints.some((hint) => hint.includes('反向代理'))).toBe(true)
    expect(hints.some((hint) => hint.includes('站点权限'))).toBe(true)
  })

  it('keeps the site-permission instruction for a denied permission', () => {
    const tree = renderPermissionSettings({ isSecureContext: true, permission: 'denied' })

    expect(buttonLabels(tree)).not.toContain('申请')
    expect(statusTexts(tree)).toContain('已被拒绝')
    expect(statusTexts(tree)).not.toContain('不安全上下文')
    expect(statusTexts(tree)).toContain('通知权限已被拒绝，浏览器通知不可用')
    expect(permissionStatus(tree)?.props.title).toContain('站点权限')
    expect(hintTexts(tree)).toEqual([])
  })

  it('distinguishes an unsupported browser from an insecure context', () => {
    const tree = renderPermissionSettings({ isSecureContext: true, permission: null })

    expect(buttonLabels(tree)).not.toContain('申请')
    expect(statusTexts(tree)).toContain('不支持')
    expect(statusTexts(tree)).not.toContain('不安全上下文')
    expect(statusTexts(tree)).toContain('当前浏览器不支持通知')
    expect(permissionStatus(tree)?.props.title).toBe('当前浏览器不支持通知')
  })

  it('offers the request action while the permission is pending', () => {
    const tree = renderPermissionSettings({ isSecureContext: true, permission: 'default' })

    expect(buttonLabels(tree)).toContain('申请')
    expect(statusTexts(tree)).toContain('未授权')
    expect(statusTexts(tree)).toContain('通知权限尚未申请，浏览器通知不可用')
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
