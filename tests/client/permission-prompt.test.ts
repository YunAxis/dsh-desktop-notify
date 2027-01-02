// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { afterEach, describe, expect, it, vi } from 'vitest'
import { createBrowserPreferences } from '../../src/client/browser-preferences.ts'
import type { ClientContext } from '../../src/client/dsh-ctx.ts'
import {
  installPermissionPrompt,
  type PermissionPromptOptions,
} from '../../src/client/permission-prompt.ts'

class FakeNode extends EventTarget {
  readonly attributes = new Map<string, string>()
  readonly children: FakeNode[] = []
  parent: FakeNode | null = null
  className = ''
  id = ''
  type = ''
  disabled = false
  private text = ''

  constructor(
    readonly tagName: string,
    private readonly document: FakeDocument,
  ) {
    super()
  }

  get textContent(): string {
    return this.text
  }

  set textContent(text: string) {
    this.text = text
  }

  get isConnected(): boolean {
    return this.parent?.isConnected ?? this.tagName === 'body'
  }

  get parentNode(): FakeNode | null {
    return this.parent
  }

  prepend(node: FakeNode): void {
    node.parent = this
    this.children.unshift(node)
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value)
  }

  append(...nodes: FakeNode[]): void {
    for (const node of nodes) {
      node.parent = this
      this.children.push(node)
    }
  }

  remove(): void {
    if (this.parent === null) return
    const index = this.parent.children.indexOf(this)
    if (index >= 0) this.parent.children.splice(index, 1)
    this.parent = null
  }

  contains(node: FakeNode | null): boolean {
    return node !== null && (node === this || this.children.some((child) => child.contains(node)))
  }

  focus(): void {
    this.document.activeElement = this
  }

  click(): void {
    if (!this.disabled) this.dispatchEvent(new Event('click'))
  }
}

class FakeDocument extends EventTarget {
  readonly body = new FakeNode('body', this)
  readonly head = new FakeNode('head', this)
  activeElement: FakeNode | null = null

  getElementById(id: string): FakeNode | null {
    return this.head.children.find((node) => node.id === id) ?? null
  }

  createElement(tagName: string): FakeNode {
    return new FakeNode(tagName, this)
  }
}

function fakeStorage() {
  const entries = new Map<string, string>()
  return {
    entries,
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => entries.set(key, value),
    removeItem: (key: string) => entries.delete(key),
  }
}

const cleanups: (() => void)[] = []

function page(options?: {
  readonly permission?: NotificationPermission
  readonly secure?: boolean
  readonly storage?: ReturnType<typeof fakeStorage> | null
}) {
  const document = new FakeDocument()
  const window = Object.assign(new EventTarget(), { isSecureContext: options?.secure ?? true })
  const storage = options?.storage === undefined ? fakeStorage() : options.storage
  Object.defineProperty(window, 'localStorage', {
    get: () => {
      if (storage === null) throw new Error('storage disabled')
      return storage
    },
  })
  const notification = { permission: options?.permission ?? 'default' }
  vi.stubGlobal('window', window)
  vi.stubGlobal('document', document)
  vi.stubGlobal('HTMLElement', FakeNode)
  vi.stubGlobal('navigator', {})
  vi.stubGlobal('Notification', notification)

  function install(promptOptions?: PermissionPromptOptions): () => void {
    let dispose = (): void => undefined
    const ctx: ClientContext = {
      effect: (execute) => {
        const result = execute()
        if (typeof result === 'function') dispose = () => result()
        return dispose
      },
      get: () => undefined,
      on: () => () => undefined,
    }
    installPermissionPrompt(ctx, promptOptions)
    cleanups.push(dispose)
    return dispose
  }

  const modals = () =>
    document.body.children.filter((node) => node.attributes.has('data-ddn-permission-prompt'))
  return { window, document, notification, install, modals }
}

function textOf(node: FakeNode | undefined): string {
  return node === undefined ? '' : [node.textContent, ...node.children.map(textOf)].join(' ')
}

function button(node: FakeNode | undefined, label: string): FakeNode | undefined {
  if (node === undefined) return undefined
  if (node.tagName === 'button' && node.textContent === label) return node
  for (const child of node.children) {
    const found = button(child, label)
    if (found !== undefined) return found
  }
  return undefined
}

function dismiss(test: ReturnType<typeof page>, label = '稍后设置'): void {
  const action = button(test.modals()[0], label)
  expect(action).toBeDefined()
  action?.click()
  expect(test.modals()).toHaveLength(0)
}

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('notification permission prompt', () => {
  it.each(['Android', 'iPhone'])('directs insecure %s pages to remote HTTPS only', (userAgent) => {
    const test = page({ secure: false })
    vi.stubGlobal('navigator', { userAgent })
    test.install()
    const modal = test.modals()[0]
    expect(textOf(modal)).toContain('HTTPS')
    expect(textOf(modal)).not.toContain('localhost')
    expect(button(modal, '申请授权')).toBeUndefined()
  })

  it('directs a denied Home Screen app to the iOS notification settings', () => {
    const test = page({ permission: 'denied' })
    vi.stubGlobal('navigator', {
      userAgent: 'iPhone',
      standalone: true,
      serviceWorker: { register: vi.fn(), getRegistration: vi.fn() },
    })
    test.install()
    const modal = test.modals()[0]
    expect(textOf(modal)).toContain('设置 → 通知')
    expect(textOf(modal)).not.toContain('站点权限')
    expect(button(modal, '申请授权')).toBeUndefined()
  })

  it('shows iOS installation steps without asking a regular tab for permission', () => {
    const test = page()
    vi.stubGlobal('navigator', { userAgent: 'iPhone' })
    vi.stubGlobal('Notification', undefined)
    const request = vi.fn(async () => 'default' as const)
    test.install({ request })
    const modal = test.modals()[0]
    expect(textOf(modal)).toContain('添加到主屏幕')
    expect(button(modal, '申请授权')).toBeUndefined()
    dismiss(test, '知道了')
    expect(request).not.toHaveBeenCalled()
  })

  it('does not recheck permission or show a prompt when only the sound changes', () => {
    const test = page({ permission: 'granted' })
    const browserPreferences = createBrowserPreferences(
      test.window as unknown as Parameters<typeof createBrowserPreferences>[0],
    )
    test.install({ browserPreferences })
    test.notification.permission = 'default'
    browserPreferences.set('sound', 'drop')
    expect(test.modals()).toHaveLength(0)
    browserPreferences.dispose()
  })

  it('does not prompt when the current browser lane is off', () => {
    const test = page()
    const browserPreferences = createBrowserPreferences(
      test.window as unknown as Parameters<typeof createBrowserPreferences>[0],
    )
    browserPreferences.set('browserEnabled', false)
    test.install({ browserPreferences })
    expect(test.modals()).toHaveLength(0)
    browserPreferences.set('browserEnabled', true)
    expect(test.modals()).toHaveLength(1)
    browserPreferences.set('browserEnabled', false)
    expect(test.modals()).toHaveLength(0)
    browserPreferences.dispose()
  })

  it('explains insecure LAN access without a permission action', () => {
    const test = page({ secure: false, permission: 'denied' })
    const request = vi.fn(async () => 'insecure' as const)
    test.install({ request })

    const modal = test.modals()[0]
    expect(textOf(modal)).toContain('当前页面不是安全上下文')
    expect(textOf(modal)).toContain('HTTPS')
    expect(textOf(modal)).toContain('localhost')
    expect(textOf(modal)).toContain('SSH')
    expect(textOf(modal)).toContain('站点权限')
    expect(button(modal, '申请授权')).toBeUndefined()
    dismiss(test, '知道了')
    expect(request).not.toHaveBeenCalled()
  })

  it('updates one modal when permission changes ahead of an older request result', async () => {
    const test = page()
    const previousFocus = test.document.createElement('button')
    test.document.body.append(previousFocus)
    previousFocus.focus()
    const result = Promise.withResolvers<'default'>()
    const request = vi.fn(() => result.promise)
    test.install({ request })
    const modal = test.modals()[0]
    const detail = modal?.children[0]?.children[1]
    if (detail === undefined) throw new Error('expected a permission description')
    const writeDetail = vi.spyOn(detail, 'textContent', 'set')
    test.window.dispatchEvent(new Event('focus'))
    test.window.dispatchEvent(new Event('pageshow'))
    test.document.dispatchEvent(new Event('visibilitychange'))
    expect(writeDetail).not.toHaveBeenCalled()

    const accept = button(modal, '申请授权')
    expect(accept).toBeDefined()
    expect(request).not.toHaveBeenCalled()
    accept?.focus()
    accept?.click()
    accept?.click()
    expect(request).toHaveBeenCalledTimes(1)
    expect(textOf(modal)).toContain('等待浏览器授权')
    expect(test.document.activeElement).toBe(button(modal, '稍后设置'))
    expect(writeDetail).not.toHaveBeenCalled()

    test.notification.permission = 'denied'
    test.window.dispatchEvent(new Event('focus'))
    expect(test.modals()).toEqual([modal])
    expect(textOf(modal)).toContain('当前浏览器已拒绝通知')
    expect(button(modal, '申请授权')).toBeUndefined()
    expect(test.document.activeElement).toBe(accept)
    result.resolve('default')
    await result.promise
    expect(test.modals()).toEqual([modal])
    expect(textOf(modal)).toContain('当前浏览器已拒绝通知')
    expect(writeDetail).toHaveBeenCalledOnce()

    test.notification.permission = 'granted'
    test.document.dispatchEvent(new Event('visibilitychange'))
    expect(test.modals()).toHaveLength(0)
    expect(test.document.activeElement).toBe(previousFocus)
  })

  it('does not remount from a permission request after dismissal or disposal', async () => {
    const test = page()
    const result = Promise.withResolvers<'default'>()
    const request = vi.fn(() => result.promise)
    const off = test.install({ request })
    const modal = test.modals()[0]
    if (modal === undefined) throw new Error('expected permission dialog')
    const removeKey = vi.spyOn(modal, 'removeEventListener')
    button(modal, '申请授权')?.click()
    const escapeKey = Object.assign(new Event('keydown', { cancelable: true }), { key: 'Escape' })
    const consumed = vi.spyOn(escapeKey, 'stopPropagation')
    test.document.dispatchEvent(escapeKey)
    expect(escapeKey.defaultPrevented).toBe(false)
    modal.dispatchEvent(escapeKey)
    expect(consumed).toHaveBeenCalledOnce()
    expect(escapeKey.defaultPrevented).toBe(true)
    expect(test.modals()).toHaveLength(0)
    result.resolve('default')
    await result.promise
    expect(test.modals()).toHaveLength(0)

    test.notification.permission = 'denied'
    test.window.dispatchEvent(new Event('focus'))
    expect(test.modals()).toHaveLength(1)
    off()
    expect(test.modals()).toHaveLength(0)
    expect(removeKey).toHaveBeenCalledWith('keydown', expect.any(Function))
  })

  it('shares one dialog owner across overlapping installations and releases on last disposal', async () => {
    const test = page()
    const result = Promise.withResolvers<'default'>()
    const request = vi.fn(() => result.promise)
    const offFirst = test.install({ request })
    const offSecond = test.install({ request })
    expect(test.modals()).toHaveLength(1)
    const accept = button(test.modals()[0], '申请授权')
    accept?.click()
    offFirst()
    expect(test.modals()).toHaveLength(1)
    offSecond()
    expect(test.modals()).toHaveLength(0)
    test.notification.permission = 'denied'
    result.resolve('default')
    await result.promise
    test.window.dispatchEvent(new Event('focus'))
    expect(test.modals()).toHaveLength(0)
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('remembers a dismissal only in the same browser storage and only for its live state', () => {
    const storage = fakeStorage()
    const first = page({ storage })
    first.install()
    dismiss(first)
    expect(storage.entries.size).toBe(1)

    const sameOriginAndProfile = page({ storage })
    sameOriginAndProfile.install()
    expect(sameOriginAndProfile.modals()).toHaveLength(0)

    const otherOriginOrProfile = page()
    otherOriginOrProfile.install()
    expect(otherOriginOrProfile.modals()).toHaveLength(1)

    const granted = page({ storage, permission: 'granted' })
    granted.install()
    expect(granted.modals()).toHaveLength(0)
    expect(storage.entries.size).toBe(0)
    granted.notification.permission = 'default'
    granted.window.dispatchEvent(new Event('pageshow'))
    expect(granted.modals()).toHaveLength(1)
  })

  it('expires the cached dismissal and does not accept a corrupt or forged grant', () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000)
    const storage = fakeStorage()
    const first = page({ storage })
    first.install()
    dismiss(first)
    const key = [...storage.entries.keys()][0]
    if (key === undefined) throw new Error('dismissal cache key missing')

    now.mockReturnValue(1_000_000 + 24 * 60 * 60 * 1_000 - 1)
    const beforeExpiry = page({ storage })
    beforeExpiry.install()
    expect(beforeExpiry.modals()).toHaveLength(0)
    now.mockReturnValue(Date.now() + 1)
    beforeExpiry.window.dispatchEvent(new Event('focus'))
    expect(beforeExpiry.modals()).toHaveLength(1)

    for (const value of [
      '{',
      JSON.stringify({ state: 'granted', expiresAt: Date.now() + 1_000 }),
      JSON.stringify({ state: 'default', expiresAt: Number.MAX_SAFE_INTEGER }),
    ]) {
      storage.entries.set(key, value)
      const invalid = page({ storage })
      invalid.install()
      expect(invalid.modals()).toHaveLength(1)
    }
  })

  it('honors a same-origin tab dismissal without persisting permission', () => {
    const storage = fakeStorage()
    const first = page({ storage })
    const second = page({ storage })
    // Both tabs start with the same live permission but independent DOMs.
    vi.stubGlobal('document', first.document)
    vi.stubGlobal('window', first.window)
    first.install()
    vi.stubGlobal('document', second.document)
    vi.stubGlobal('window', second.window)
    second.install()
    expect(second.modals()).toHaveLength(1)

    dismiss(first)
    const key = [...storage.entries.keys()][0]
    expect(key).toBeDefined()
    second.window.dispatchEvent(Object.assign(new Event('storage'), { key }))
    expect(second.modals()).toHaveLength(0)
    expect(second.notification.permission).toBe('default')
  })

  it('focuses the safe action and keeps keyboard focus within the mounted dialog', () => {
    const test = page()
    const previousFocus = test.document.createElement('button')
    test.document.body.append(previousFocus)
    previousFocus.focus()
    test.install()
    const modal = test.modals()[0]
    const cancel = button(modal, '稍后设置')
    const accept = button(modal, '申请授权')
    expect(test.document.activeElement).toBe(cancel)
    const pressTab = (shiftKey: boolean) =>
      modal?.dispatchEvent(
        Object.assign(new Event('keydown', { cancelable: true }), { key: 'Tab', shiftKey }),
      )
    expect(pressTab(true)).toBe(false)
    expect(test.document.activeElement).toBe(accept)
    expect(pressTab(false)).toBe(false)
    expect(test.document.activeElement).toBe(cancel)
    dismiss(test)
    expect(test.document.activeElement).toBe(previousFocus)
    expect(pressTab(true)).toBe(true)
  })

  it('can dismiss for the current page when storage access throws', () => {
    const test = page({ storage: null })
    test.install()
    dismiss(test)
    test.window.dispatchEvent(new Event('focus'))
    expect(test.modals()).toHaveLength(0)
    test.notification.permission = 'denied'
    test.window.dispatchEvent(new Event('focus'))
    expect(textOf(test.modals()[0])).toContain('当前浏览器已拒绝通知')
  })
})
