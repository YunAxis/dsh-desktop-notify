// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { afterEach, expect, vi } from 'vitest'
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

interface HostElement {
  readonly type: unknown
  readonly props: Record<string, unknown>
  readonly children: unknown[]
}

const unmounts: (() => void)[] = []

export function isElement(value: unknown): value is HostElement {
  return typeof value === 'object' && value !== null && 'type' in value && 'props' in value
}

/**
 * A tiny hook-aware renderer: enough to execute Settings, its nested row
 * components and their event handlers without pulling React into the package.
 * It deliberately implements only the hooks the form uses.
 */
export function createMiniReact() {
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

export function collect(
  root: unknown,
  predicate: (element: HostElement) => boolean,
): HostElement[] {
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

export function childText(element: HostElement): string {
  return element.children.filter((child): child is string => typeof child === 'string').join('')
}

export function buttonLabels(tree: unknown): string[] {
  return collect(tree, (element) => element.type === 'button').map(childText)
}

export function statusTexts(tree: unknown): string[] {
  return collect(tree, (element) => element.props.className === 'ddn-status__text').map(childText)
}

export function accepted(diagnostics: PagePipelineDiagnostics) {
  return { status: 'accepted', reconnect: false, diagnostics } as const
}

export const failed = { status: 'failed', reconnect: false } as const

export function setting(tree: unknown, field: string): HostElement | undefined {
  return collect(tree, (element) => element.props['data-ddn-setting'] === field)[0]
}

export function switchFields(tree: unknown): unknown[] {
  return collect(tree, (element) => element.props.role === 'switch').map(
    (element) => element.props['data-ddn-setting'],
  )
}

export function rowLabels(tree: unknown): string[] {
  return collect(tree, (element) => element.props.className === 'ddn-row__label').map(childText)
}

export function browserPreferencesFixture() {
  let value: BrowserPreferences = {
    browserEnabled: true,
    focusGateEnabled: undefined,
    sound: 'system',
  }
  let pageOnly: PageOnlyPreferences = {
    browserEnabled: false,
    focusGateEnabled: false,
    sound: false,
  }
  let result: ReturnType<BrowserPreferencesStore['set']> = 'saved'
  const listeners = new Set<(next: BrowserPreferences) => void>()
  const update = (
    next: Partial<BrowserPreferences>,
    unsaved: PageOnlyPreferences = { browserEnabled: false, focusGateEnabled: false, sound: false },
  ): void => {
    value = { ...value, ...next }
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

export function setupPermissionSettings(options: {
  readonly isSecureContext: boolean
  readonly permission: NotificationPermission | null
  readonly snapshot?: ConfigFormSnapshotLike
  readonly language?: keyof LocalizedText
  readonly mutate?: PageFormLike['mutate']
}) {
  const window = Object.assign(new EventTarget(), { isSecureContext: options.isSecureContext })
  Object.assign(window, { top: window })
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

export function permissionStatus(tree: unknown): HostElement | undefined {
  return collect(
    tree,
    (element) =>
      element.props.className === 'ddn-status' && typeof element.props.title === 'string',
  )[0]
}

/** A form service whose snapshot can be replaced, like another tab's write. */
export function mutableContext(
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

function readyPipeline() {
  const pipeline = createPagePipeline()
  pipeline.hello(0)
  pipeline.receive(1, accepted({ access: 'local', native: 'ready' }))
  return pipeline
}

export function renderRegistered(
  base: ClientContext,
  react: ReturnType<typeof createMiniReact>,
  browserPreferences: BrowserPreferencesStore,
  pipeline: PagePipelineSource = readyPipeline(),
  getForm?: () => PageFormLike,
) {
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
  const previewSound = vi.fn(async () => false)
  expect(registerSettingsUi(ctx, { react, browserPreferences, pipeline, previewSound })).toBe(true)
  if (component === undefined) throw new Error('settings component not registered')
  const registered = component
  const render = (view = 'page'): unknown => react.render(registered, { view, form: getForm?.() })
  return { tree: render(), rerender: render, previewSound }
}
