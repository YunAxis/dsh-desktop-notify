// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  BrowserPreferences,
  BrowserPreferencesStore,
  PageOnlyPreferences,
} from '../../src/client/browser-preferences.ts'
import type {
  ClientContext,
  ConfigFormSnapshotLike,
  LocalizedText,
} from '../../src/client/dsh-ctx.ts'
import { createPagePipeline, type PagePipelineSource } from '../../src/client/page-pipeline.ts'
import { type ReactLike, registerSettingsUi } from '../../src/client/settings-ui.ts'
import type { PageFormLike } from '../../src/client/settings-ui-types.ts'
import type { PagePipelineDiagnostics } from '../../src/shared/contract.ts'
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

function accepted(diagnostics: PagePipelineDiagnostics) {
  return { status: 'accepted', reconnect: false, diagnostics } as const
}

const failed = { status: 'failed', reconnect: false } as const

function setting(tree: unknown, field: string): HostElement | undefined {
  return collect(tree, (element) => element.props['data-ddn-setting'] === field)[0]
}

function switchFields(tree: unknown): unknown[] {
  return collect(tree, (element) => element.props.role === 'switch').map(
    (element) => element.props['data-ddn-setting'],
  )
}

function rowLabels(tree: unknown): string[] {
  return collect(tree, (element) => element.props.className === 'ddn-row__label').map(childText)
}

function browserPreferencesFixture() {
  let value: BrowserPreferences = { browserEnabled: true, focusGateEnabled: undefined }
  let pageOnly: PageOnlyPreferences = { browserEnabled: false, focusGateEnabled: false }
  let result: ReturnType<BrowserPreferencesStore['set']> = 'saved'
  const listeners = new Set<(next: BrowserPreferences) => void>()
  const update = (
    next: BrowserPreferences,
    unsaved: PageOnlyPreferences = { browserEnabled: false, focusGateEnabled: false },
  ): void => {
    value = next
    pageOnly = unsaved
    for (const listener of listeners) listener(value)
  }
  const store = {
    get: () => value,
    getPageOnly: () => pageOnly,
    set: vi.fn<BrowserPreferencesStore['set']>((field, next) => {
      update({ ...value, [field]: next }, { ...pageOnly, [field]: result === 'page-only' })
      return result
    }),
    resetFocusGate: vi.fn<BrowserPreferencesStore['resetFocusGate']>(() => {
      update(
        { ...value, focusGateEnabled: undefined },
        { ...pageOnly, focusGateEnabled: result === 'page-only' },
      )
      return result
    }),
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    dispose: vi.fn(),
  } satisfies BrowserPreferencesStore
  return {
    store,
    update,
    listeners,
    setSaveResult(next: typeof result) {
      result = next
    },
  }
}

function setupPermissionSettings(options: {
  readonly isSecureContext: boolean
  readonly permission: NotificationPermission | null
  readonly snapshot?: ConfigFormSnapshotLike
  readonly language?: keyof LocalizedText
  readonly mutate?: PageFormLike['mutate']
}) {
  const window = Object.assign(new EventTarget(), { isSecureContext: options.isSecureContext })
  vi.stubGlobal('window', window)
  vi.stubGlobal('document', Object.assign(new EventTarget(), { getElementById: () => null }))
  const notification = { permission: options.permission ?? 'default', requestPermission: vi.fn() }
  vi.stubGlobal('Notification', options.permission === null ? undefined : notification)
  const test = mutableContext(
    options.snapshot ?? { status: 'ready', revision: 1, writable: true },
    options.mutate,
  )
  const { language } = options
  const ctx: ClientContext = {
    ...test.ctx,
    get: (name) =>
      name === 'locale' && language !== undefined
        ? { resolveText: (text: LocalizedText) => text[language] }
        : test.ctx.get(name),
  }
  const preferences = browserPreferencesFixture()
  const pipeline = readyPipeline()
  return {
    ...test,
    ...renderRegistered(ctx, createMiniReact(), preferences.store, pipeline),
    reopen: () => renderRegistered(ctx, createMiniReact(), preferences.store, pipeline).tree,
    pipeline,
    preferences,
    window,
    notification,
  }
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
function mutableContext(
  initial: ConfigFormSnapshotLike,
  mutate?: PageFormLike['mutate'],
): {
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
    ...(mutate === undefined ? {} : { mutate }),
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
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('settings form rendering', () => {
  it('places the prerequisite indicator and each settings group in the requested order', () => {
    const { tree } = setupPermissionSettings({ isSecureContext: true, permission: 'granted' })
    if (!isElement(tree)) throw new Error('settings page did not render')
    const [summary, host, browser, kinds] = tree.children
    expect(tree.children).toHaveLength(4)
    expect(collect(summary, (element) => element.props.role === 'status')).toHaveLength(1)
    expect(
      collect(summary, (element) => element.props.className === 'ddn-status__dot')[0]?.props,
    ).toMatchObject({ 'data-tone': 'ok', 'aria-hidden': true })
    const headings = (section: unknown) =>
      collect(section, (element) => element.type === 'h3').map(childText)
    expect(headings(host)).toEqual(['宿主配置'])
    expect(headings(browser)).toEqual(['当前浏览器配置'])
    expect(headings(kinds)).toEqual(['逐项通知配置'])
    expect(
      collect(tree, (element) => element.type === 'p').map((element) => element.props.className),
    ).toEqual(['ddn-summary__heading'])
    expect(
      collect(tree, (element) => /ddn-(?:row__|card__)?hint/.test(String(element.props.className))),
    ).toEqual([])
    expect(switchFields(host)).toEqual([
      'browser',
      'native',
      'defaultFocusGateEnabled',
      'debug',
      'api',
      'activeIntegrations',
    ])
    expect(rowLabels(browser)).toEqual([
      '通知权限追踪',
      '当前浏览器通知开关',
      '当前浏览器总聚焦门控开关',
    ])
    expect(switchFields(browser)).toEqual(['browserEnabled', 'focusGateEnabled'])
    expect(switchFields(kinds)[0]).toBe('types.startup.enabled')
    expect(switchFields(kinds)).not.toContain('focusGateEnabled')
  })

  it('does not label a local page as remote when another page blocks native fallback', () => {
    const local = setupPermissionSettings({ isSecureContext: true, permission: 'default' })
    const remote = setupPermissionSettings({ isSecureContext: true, permission: 'default' })
    local.pipeline.receive(2, accepted({ access: 'local', native: 'blocked' }))
    remote.pipeline.receive(2, accepted({ access: 'remote', native: 'blocked' }))
    const summary = (tree: unknown) =>
      collect(tree, (element) => element.props.role === 'status')[0]
    const severity = (tree: unknown) =>
      collect(summary(tree), (element) => element.props.className === 'ddn-summary__severity').map(
        childText,
      )
    expect(severity(local.rerender())).toEqual(['阻塞 · '])
    expect(severity(remote.rerender())).toEqual(['阻塞 · '])
    expect(statusTexts(local.rerender())).toContain(
      '未授权浏览器通知权限，此浏览器不可接收通知，宿主原生后备受限',
    )
    expect(statusTexts(local.rerender()).join('\n')).not.toContain('识别为远程访问')
    expect(statusTexts(remote.rerender())).toContain('识别为远程访问但缺少浏览器通知权限，通知受限')
    remote.pipeline.receive(3, failed)
    expect(statusTexts(remote.rerender())).toContain('识别为远程访问但缺少浏览器通知权限，通知受限')
    expect(local.notification.requestPermission).not.toHaveBeenCalled()
    expect(remote.set).not.toHaveBeenCalled()
  })

  it('updates the total indicator on stream loss without rewriting a gate', () => {
    const test = setupPermissionSettings({ isSecureContext: true, permission: 'granted' })
    expect(statusTexts(test.tree)).toContain('通知管线双线运行正常')
    test.pipeline.close(1)
    expect(statusTexts(test.rerender())).toContain('浏览器通知连接中断，原生后备状态尚未确认')
    expect(setting(test.rerender(), 'browser')?.props['aria-checked']).toBe('true')
    test.pipeline.receive(2, accepted({ access: 'local', native: 'ready' }))
    expect(statusTexts(test.rerender())).toContain('浏览器通知连接中断，仅原生通知')
    test.pipeline.hello(2)
    expect(statusTexts(test.rerender())).toContain('正在连接浏览器通知管线，仅原生通知')
    test.pipeline.receive(3, accepted({ access: 'local', native: 'ready' }))
    expect(statusTexts(test.rerender())).toContain('通知管线双线运行正常')
    expect(test.set).not.toHaveBeenCalled()
  })

  it('does not show green for a remote stream without a current report acknowledgement', () => {
    const test = setupPermissionSettings({ isSecureContext: true, permission: 'granted' })
    const remote = accepted({ access: 'remote', native: 'blocked' })
    test.pipeline.receive(2, remote)
    expect(statusTexts(test.rerender())).toContain('识别为远程访问，浏览器通知管线运行正常')
    test.pipeline.close(3)
    test.pipeline.hello(4)
    test.pipeline.receive(4, remote)
    expect(statusTexts(test.rerender())).toContain('识别为远程访问，正在连接浏览器通知管线')
    test.pipeline.receive(5, failed)
    expect(statusTexts(test.rerender())).toContain('识别为远程访问，浏览器通知就绪状态尚未确认')
    expect(collect(test.rerender(), (node) => node.props.role === 'status').length).toBe(1)
    test.pipeline.receive(6, remote)
    expect(statusTexts(test.rerender())).toContain('识别为远程访问，浏览器通知管线运行正常')
  })

  it('does not show green on re-enabling a registered remote page until its new report', () => {
    const test = setupPermissionSettings({ isSecureContext: true, permission: 'granted' })
    const remote = accepted({ access: 'remote', native: 'blocked' })
    test.preferences.store.set('browserEnabled', false)
    test.pipeline.sent({ seq: 2, browserEnabled: false, permission: 'granted' })
    test.pipeline.receive(2, remote)
    test.pipeline.sent({ seq: 3, browserEnabled: false, permission: 'granted' })
    test.preferences.store.set('browserEnabled', true)
    test.pipeline.sent({ seq: 4, permission: 'granted' })
    test.pipeline.receive(3, remote)
    expect(statusTexts(test.rerender())).toContain('识别为远程访问，正在连接浏览器通知管线')
    test.pipeline.receive(4, remote)
    expect(statusTexts(test.rerender())).toContain('识别为远程访问，浏览器通知管线运行正常')
  })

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
    const rendered = renderRegistered(
      test.ctx,
      createMiniReact(),
      browserPreferencesFixture().store,
    )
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
    const rendered = renderRegistered(
      test.ctx,
      createMiniReact(),
      browserPreferencesFixture().store,
    )
    const rerender = rendered.rerender
    const browserSwitch = () =>
      collect(rerender(), (element) => element.props['data-ddn-setting'] === 'browser')[0]

    expect(browserSwitch()?.props['aria-checked']).toBe('true')

    // The switch turns the browser lane off; the host has not answered yet.
    const onClick = browserSwitch()?.props.onClick
    if (typeof onClick === 'function') onClick()
    expect(browserSwitch()?.props['aria-checked']).toBe('false')
    expect(statusTexts(rerender())).not.toContain('浏览器通知管线关闭，仅原生通知')
    await Promise.resolve()

    // The write lands: the indicator can now report the committed host value.
    test.update({
      status: 'ready',
      revision: 2,
      writable: true,
      value: { ...base, browser: false },
    })
    expect(browserSwitch()?.props['aria-checked']).toBe('false')
    expect(statusTexts(rerender())).toContain('浏览器通知管线关闭，仅原生通知')

    // Another tab turns it back on. The old override must not hide it.
    test.update({
      status: 'ready',
      revision: 3,
      writable: true,
      value: { ...base, browser: true },
    })
    expect(browserSwitch()?.props['aria-checked']).toBe('true')
  })

  it('serializes host writes until a fresh revision while browser writes remain available', async () => {
    const test = setupPermissionSettings({ isSecureContext: true, permission: 'granted' })
    const reply = Promise.withResolvers<boolean>()
    const mutate = vi.fn<PageFormLike['mutate']>().mockReturnValueOnce(reply.promise)
    mutate.mockResolvedValue(false)
    let state: ConfigFormSnapshotLike = { status: 'ready', revision: 1, writable: true }
    const rendered = renderRegistered(
      test.ctx,
      createMiniReact(),
      test.preferences.store,
      test.pipeline,
      () => ({
        state,
        mutate,
      }),
    )
    const press = (tree: unknown, field: string) => {
      const click = setting(tree, field)?.props.onClick
      expect(typeof click).toBe('function')
      if (typeof click === 'function') click()
    }
    press(rendered.tree, 'defaultFocusGateEnabled')
    // Initial event handlers still run before React paints the saving state.
    press(rendered.tree, 'types.ralph.enabled')
    expect(mutate).toHaveBeenCalledExactlyOnceWith(
      [{ op: 'set', path: ['defaultFocusGateEnabled'], value: false }],
      1,
    )
    const saving = rendered.rerender()
    expect(setting(saving, 'defaultFocusGateEnabled')?.props['aria-busy']).toBe(true)
    expect(setting(saving, 'native')?.props['aria-disabled']).toBe(true)
    expect(setting(saving, 'types.ralph.silence')?.props['aria-disabled']).toBe(true)
    press(saving, 'browserEnabled')
    expect(test.preferences.store.set).toHaveBeenCalledExactlyOnceWith('browserEnabled', false)
    expect(mutate).toHaveBeenCalledTimes(1)

    reply.resolve(true)
    await reply.promise
    press(rendered.rerender(), 'types.ralph.enabled')
    expect(mutate).toHaveBeenCalledTimes(1)
    state = {
      ...state,
      revision: 2,
      value: {
        defaultFocusGateEnabled: false,
        types: normalizeKindSettings([{ kind: 'timeline', enabled: false, silence: 'never' }]),
      },
    }
    press(rendered.rerender(), 'types.ralph.enabled')
    expect(mutate).toHaveBeenNthCalledWith(
      2,
      [
        {
          op: 'set',
          path: ['types'],
          value: expect.arrayContaining([
            { kind: 'timeline', enabled: false, silence: 'never' },
            expect.objectContaining({ kind: 'ralph', enabled: false }),
          ]),
        },
      ],
      2,
    )
  })

  it('uses the read revision for the actual bundle-slot form service', async () => {
    const mutate = vi.fn<PageFormLike['mutate']>().mockResolvedValue(false)
    const test = setupPermissionSettings({
      isSecureContext: true,
      permission: 'granted',
      snapshot: { status: 'ready', revision: 7, writable: true },
      mutate,
    })
    const click = setting(test.tree, 'types.ralph.enabled')?.props.onClick
    expect(typeof click).toBe('function')
    if (typeof click === 'function') click()
    expect(mutate).toHaveBeenCalledExactlyOnceWith(
      [
        {
          op: 'set',
          path: ['types'],
          value: expect.arrayContaining([
            expect.objectContaining({ kind: 'ralph', enabled: false }),
          ]),
        },
      ],
      7,
    )
    expect(test.set).not.toHaveBeenCalled()
    await Promise.resolve()
    expect(
      collect(test.rerender(), (node) => node.props.role === 'alert').map(childText),
    ).toContain('保存被宿主拒绝，请重试。')
  })

  it('releases the lock with feedback when an accepted revision never renders', async () => {
    vi.useFakeTimers()
    const test = setupPermissionSettings({ isSecureContext: true, permission: 'granted' })
    const state = { status: 'ready', revision: 1, writable: true } as const
    const rendered = renderRegistered(
      test.ctx,
      createMiniReact(),
      test.preferences.store,
      test.pipeline,
      () => ({ state, mutate: async () => true }),
    )
    const click = setting(rendered.tree, 'native')?.props.onClick
    expect(typeof click).toBe('function')
    if (typeof click === 'function') click()
    await Promise.resolve()
    expect(setting(rendered.rerender(), 'native')?.props['aria-busy']).toBe(true)
    await vi.advanceTimersByTimeAsync(5_000)
    const timedOut = rendered.rerender()
    expect(setting(timedOut, 'native')?.props['aria-busy']).toBeUndefined()
    expect(collect(timedOut, (node) => node.props.role === 'alert').map(childText)).toContain(
      '宿主已接受更改，但配置未刷新。请重新打开设置。',
    )
  })

  it('explains an insecure context instead of offering a permission request', () => {
    // 浏览器在该环境通常把权限报告为 denied；不能据此提示用户去改站点权限。
    const { tree } = setupPermissionSettings({ isSecureContext: false, permission: 'denied' })

    expect(buttonLabels(tree)).not.toContain('申请授权')
    expect(statusTexts(tree)).toContain('不安全上下文')
    expect(statusTexts(tree)).not.toContain('已被拒绝')
    expect(statusTexts(tree)).toContain('当前连接不安全，浏览器通知不可用，仅原生通知')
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

    expect(status?.props.title).toContain('站点权限')
  })

  it('opens permission recovery help without adding a description row or requesting access', () => {
    const { tree, window, notification } = setupPermissionSettings({
      isSecureContext: true,
      permission: 'denied',
    })
    const alert = vi.fn()
    Object.assign(window, { alert })
    const help = collect(
      tree,
      (element) => element.type === 'button' && childText(element) === '处理方法',
    )[0]
    const click = help?.props.onClick
    expect(click).toBeTypeOf('function')
    if (typeof click === 'function') click()
    expect(alert).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('站点权限'))
    expect(notification.requestPermission).not.toHaveBeenCalled()
    expect(collect(tree, (element) => element.type === 'p')).toHaveLength(1)

    expect(buttonLabels(tree)).not.toContain('申请授权')
    expect(statusTexts(tree)).toContain('已被拒绝')
    expect(statusTexts(tree)).not.toContain('不安全上下文')
    expect(statusTexts(tree)).toContain('浏览器通知权限已被拒绝，仅原生通知')
    expect(permissionStatus(tree)?.props.title).toContain('站点权限')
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
    expect(statusTexts(tree)).toContain('当前浏览器不支持通知，仅原生通知')
  })

  it('offers the request action while the permission is pending', () => {
    const { tree } = setupPermissionSettings({ isSecureContext: true, permission: 'default' })

    expect(buttonLabels(tree)).toContain('申请授权')
    expect(statusTexts(tree)).toContain('未授权')
    expect(statusTexts(tree)).toContain('未授权浏览器通知权限，此浏览器不可接收通知，仅原生通知')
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
    expect(statusTexts(tree)).toContain('仅浏览器通知，原生通知管线关闭')
    expect(
      collect(tree, (element) => element.props.role === 'status').flatMap(statusTexts),
    ).toEqual(['仅浏览器通知，原生通知管线关闭'])
  })

  it('allows an owner to change the host switch without requesting local permission', () => {
    const test = setupPermissionSettings({ isSecureContext: true, permission: 'denied' })
    const hostSwitch = (tree: unknown) =>
      collect(tree, (element) => element.props['data-ddn-setting'] === 'browser')[0]
    const click = hostSwitch(test.tree)?.props.onClick
    if (typeof click === 'function') click()
    expect(test.set).toHaveBeenCalledWith('browser', false)
    expect(test.preferences.store.set).not.toHaveBeenCalled()
    expect(test.notification.requestPermission).not.toHaveBeenCalled()
    const tree = test.rerender()
    expect(hostSwitch(tree)?.props['aria-checked']).toBe('false')
    expect(setting(tree, 'browserEnabled')?.props['aria-checked']).toBe('true')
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
    expect(integrationSwitch(test.tree)?.props['aria-describedby']).toBeUndefined()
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
    const descriptionId = setting(tree, 'types.ralph.enabled')?.props['aria-describedby']
    expect(descriptionId).toBe('ddn-kind-ralph-description')
    const select = setting(tree, 'types.ralph.silence')
    const selectedValue = collect(
      select,
      (element) => element.props.className === 'ddn-select__value',
    )[0]
    expect(typeof selectedValue?.props.id).toBe('string')
    expect(select?.props['aria-describedby']).toBe(
      `${String(selectedValue?.props.id)} ${String(descriptionId)}`,
    )
    const description = collect(tree, (element) => element.props.id === descriptionId)[0]
    expect(description?.props.className).toBe('ddn-sr-only')
    expect(description === undefined ? '' : childText(description)).toContain('Loop start')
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

  it('reports a rejected notification preference in the per-notification section', async () => {
    const test = setupPermissionSettings({ isSecureContext: true, permission: 'granted' })
    test.set.mockResolvedValueOnce(false)
    const click = setting(test.tree, 'types.ralph.enabled')?.props.onClick
    expect(typeof click).toBe('function')
    if (typeof click === 'function') click()
    await Promise.resolve()
    const tree = test.rerender()
    if (!isElement(tree)) throw new Error('settings page did not render')
    const [, host, , kinds] = tree.children
    expect(collect(host, (element) => element.props.role === 'alert')).toHaveLength(0)
    expect(collect(kinds, (element) => element.props.role === 'alert').map(childText)).toEqual([
      '保存被宿主拒绝，请重试。',
    ])
    expect(setting(tree, 'types.ralph.enabled')?.props['aria-checked']).toBe('true')
  })

  it('keeps browser controls independent of a read-only or unavailable host form', () => {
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
    expect(setting(locked.tree, 'types.startup.enabled')?.props.disabled).toBe(true)
    expect(setting(locked.tree, 'types.ralph.silence')?.props.disabled).toBe(true)
    expect(collect(locked.tree, (element) => element.type === 'p')).toHaveLength(1)
    for (const field of ['browserEnabled', 'focusGateEnabled']) {
      expect(setting(locked.tree, field)?.props.disabled).toBe(false)
      const click = setting(locked.tree, field)?.props.onClick
      if (typeof click === 'function') click()
      expect(setting(locked.rerender(), field)?.props['aria-checked']).toBe('false')
    }
    expect(locked.preferences.store.set.mock.calls).toEqual([
      ['browserEnabled', false],
      ['focusGateEnabled', false],
    ])
    expect(locked.set).not.toHaveBeenCalled()
    expect(locked.notification.requestPermission).not.toHaveBeenCalled()
    expect(statusTexts(locked.rerender())).toContain('当前浏览器通知开关关闭，仅原生通知')

    const unavailable = setupPermissionSettings({
      isSecureContext: true,
      permission: 'granted',
      snapshot: { status: 'unavailable', writable: false },
    })
    expect(statusTexts(unavailable.tree)).toContain('宿主通知配置尚未确认')
    expect(switchFields(unavailable.tree)).toEqual(['browserEnabled', 'focusGateEnabled'])
  })

  it('inherits only committed host defaults, overrides them locally and restores inheritance', async () => {
    const test = setupPermissionSettings({
      isSecureContext: true,
      permission: 'granted',
      snapshot: {
        status: 'ready',
        revision: 1,
        writable: true,
        value: { defaultFocusGateEnabled: false },
      },
    })
    const field = (name: string) => setting(test.rerender(), name)?.props
    const press = (action: unknown) => {
      expect(action).toBeTypeOf('function')
      if (typeof action === 'function') action()
    }
    const restore = () =>
      collect(
        test.rerender(),
        (element) => element.type === 'button' && childText(element) === '恢复宿主默认',
      )[0]
    expect(field('defaultFocusGateEnabled')?.['aria-checked']).toBe('false')
    expect(field('focusGateEnabled')?.['aria-checked']).toBe('false')
    expect(buttonLabels(test.rerender())).toContain('跟随宿主')
    press(field('focusGateEnabled')?.onClick)
    expect(field('focusGateEnabled')?.['aria-checked']).toBe('true')
    expect(test.preferences.store.set).toHaveBeenCalledExactlyOnceWith('focusGateEnabled', true)
    expect(test.set).not.toHaveBeenCalled()
    press(field('defaultFocusGateEnabled')?.onClick)
    expect(test.set).toHaveBeenCalledExactlyOnceWith('defaultFocusGateEnabled', true)
    expect(field('defaultFocusGateEnabled')?.['aria-checked']).toBe('true')
    expect(field('focusGateEnabled')?.['aria-checked']).toBe('true')
    press(restore()?.props.onClick)
    expect(test.preferences.store.resetFocusGate).toHaveBeenCalledOnce()
    expect(field('focusGateEnabled')?.['aria-checked']).toBe('false')
    await Promise.resolve()
    test.update({
      status: 'ready',
      revision: 2,
      writable: true,
      value: { defaultFocusGateEnabled: true },
    })
    expect(field('focusGateEnabled')?.['aria-checked']).toBe('true')
    expect(buttonLabels(test.rerender())).toContain('跟随宿主')
    expect(test.preferences.store.set).toHaveBeenCalledOnce()
  })

  it('uses the report default without a form and lets a failed reset be retried', () => {
    const test = setupPermissionSettings({
      isSecureContext: true,
      permission: 'granted',
      snapshot: { status: 'unavailable', writable: false },
    })
    const focus = () => setting(test.rerender(), 'focusGateEnabled')?.props
    const restore = () =>
      collect(
        test.rerender(),
        (element) => element.type === 'button' && childText(element) === '恢复宿主默认',
      )[0]
    const press = (action: unknown) => {
      expect(action).toBeTypeOf('function')
      if (typeof action === 'function') action()
    }
    test.pipeline.receive(
      2,
      accepted({ access: 'local', native: 'ready', defaultFocusGateEnabled: false }),
    )
    expect(focus()).toMatchObject({ 'aria-checked': 'false', disabled: false })
    test.pipeline.receive(3, failed)
    expect(focus()?.['aria-checked']).toBe('false')
    press(focus()?.onClick)
    expect(focus()?.['aria-checked']).toBe('true')
    test.preferences.setSaveResult('page-only')
    press(restore()?.props.onClick)
    expect(focus()?.['aria-checked']).toBe('false')
    expect(
      collect(test.rerender(), (element) => element.props.className === 'ddn-warning').map(
        childText,
      ),
    ).toEqual(['未保存，仅本页生效'])
    test.preferences.setSaveResult('saved')
    press(restore()?.props.onClick)
    expect(buttonLabels(test.rerender())).toContain('跟随宿主')
    expect(restore()).toBeUndefined()
    expect(test.set).not.toHaveBeenCalled()
  })

  it('shows page-only save warnings near failed switches without changing host configuration', () => {
    const test = setupPermissionSettings({ isSecureContext: true, permission: 'granted' })
    const warnings = (tree: unknown) =>
      collect(tree, (element) => element.props.className === 'ddn-warning').map(childText)
    const toggle = (field: string) => {
      const click = setting(test.rerender(), field)?.props.onClick
      if (typeof click === 'function') click()
    }
    const warningText = '未保存，仅本页生效'
    expect(warnings(test.tree)).toEqual([])
    test.preferences.setSaveResult('page-only')
    toggle('browserEnabled')
    expect(setting(test.rerender(), 'browserEnabled')?.props['aria-checked']).toBe('false')
    toggle('focusGateEnabled')
    expect(setting(test.rerender(), 'focusGateEnabled')?.props['aria-checked']).toBe('false')
    expect(warnings(test.rerender())).toEqual([warningText, warningText])
    const reopened = test.reopen()
    expect(setting(reopened, 'browserEnabled')?.props['aria-checked']).toBe('false')
    expect(warnings(reopened)).toEqual([warningText, warningText])

    test.preferences.setSaveResult('saved')
    toggle('focusGateEnabled')
    expect(warnings(test.rerender())).toEqual([warningText])
    test.preferences.update({ browserEnabled: true, focusGateEnabled: true })
    expect(warnings(test.rerender())).toEqual([])
    expect(setting(test.rerender(), 'browserEnabled')?.props['aria-checked']).toBe('true')
    expect(test.set).not.toHaveBeenCalled()
  })

  it('reads preference updates and releases only the settings view subscription', () => {
    const test = setupPermissionSettings({ isSecureContext: true, permission: 'granted' })
    expect(test.preferences.listeners.size).toBe(1)
    test.preferences.update({ browserEnabled: false, focusGateEnabled: false })
    const updated = test.rerender()
    expect(setting(updated, 'browserEnabled')?.props['aria-checked']).toBe('false')
    expect(setting(updated, 'focusGateEnabled')?.props['aria-checked']).toBe('false')
    expect(statusTexts(updated)).toContain('当前浏览器通知开关关闭，仅原生通知')
    expect(setting(updated, 'types.ralph.silence')?.props.disabled).toBe(false)

    test.rerender('summary')
    expect(test.preferences.listeners.size).toBe(0)
    test.preferences.update({ browserEnabled: true, focusGateEnabled: true })
    expect(setting(test.rerender(), 'browserEnabled')?.props['aria-checked']).toBe('true')
    expect(test.preferences.listeners.size).toBe(1)
    expect(test.preferences.store.dispose).not.toHaveBeenCalled()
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
      expect(statusTexts(test.rerender())).toContain('当前连接不能管理宿主 Firefox'),
    )
    const tree = test.rerender()
    expect(buttonLabels(tree)).not.toContain('设置并重启')
    expect(rowLabels(tree).slice(-4)).toEqual([
      '通知权限追踪',
      'Windows Firefox 兼容性',
      '当前浏览器通知开关',
      '当前浏览器总聚焦门控开关',
    ])
    expect(statusTexts(tree)).toContain('浏览器和原生通知均可用，Firefox 点击跳转尚未验证')
    expect(collect(tree, (element) => element.type === 'p')).toHaveLength(1)
    const alert = vi.fn()
    Object.assign(test.window, { alert })
    const help = collect(
      tree,
      (element) => element.type === 'button' && childText(element) === '手动设置方法',
    )[0]
    const click = help?.props.onClick
    expect(click).toBeTypeOf('function')
    if (typeof click === 'function') click()
    expect(alert).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('about:config'))
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it.each([
    'Mozilla/5.0 (X11; Linux x86_64) Firefox/128.0',
    'Mozilla/5.0 (Windows NT 10.0) Chrome/143.0',
  ])('does not render or read Firefox compatibility for %s', (userAgent) => {
    vi.stubGlobal('navigator', { userAgent })
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    const { tree } = setupPermissionSettings({ isSecureContext: true, permission: 'granted' })
    expect(rowLabels(tree)).not.toContain('Windows Firefox 兼容性')
    expect(fetch).not.toHaveBeenCalled()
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
function readyPipeline() {
  const pipeline = createPagePipeline()
  pipeline.hello(0)
  pipeline.receive(1, accepted({ access: 'local', native: 'ready' }))
  return pipeline
}

function renderRegistered(
  base: ClientContext,
  react: ReturnType<typeof createMiniReact>,
  browserPreferences: BrowserPreferencesStore,
  pipeline: PagePipelineSource = readyPipeline(),
  getForm?: () => PageFormLike,
): { tree: unknown; rerender: (view?: string) => unknown } {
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
  expect(registerSettingsUi(ctx, { react, browserPreferences, pipeline })).toBe(true)
  if (component === undefined) throw new Error('settings component not registered')
  const registered = component
  const render = (view = 'page'): unknown => react.render(registered, { view, form: getForm?.() })
  return { tree: render(), rerender: render }
}
