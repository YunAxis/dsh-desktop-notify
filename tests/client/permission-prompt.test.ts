// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ClientContext } from '../../src/client/dsh-ctx.ts'
import {
  installPermissionPrompt,
  readPermissionState,
  requestNotificationPermission,
  watchPermission,
} from '../../src/client/permission-prompt.ts'

/** 只实现通知提示所触碰接口的最小 DOM 节点。 */
class FakeNode {
  readonly tagName: string
  readonly attributes = new Map<string, string>()
  readonly children: FakeNode[] = []
  parent: FakeNode | null = null
  className = ''
  id = ''
  textContent = ''
  isConnected = true
  focused = false

  constructor(tagName: string) {
    this.tagName = tagName
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value)
  }

  append(...nodes: FakeNode[]): void {
    for (const node of nodes) {
      node.parent = this
      node.isConnected = true
      this.children.push(node)
    }
  }

  remove(): void {
    if (this.parent === null) return
    const index = this.parent.children.indexOf(this)
    if (index >= 0) this.parent.children.splice(index, 1)
    this.parent = null
    this.isConnected = false
  }

  addEventListener(): void {}

  focus(): void {
    this.focused = true
  }
}

function fakePromptDocument(): { document: Record<string, unknown>; body: FakeNode } {
  const body = new FakeNode('body')
  const head = new FakeNode('head')
  return {
    body,
    document: {
      activeElement: null,
      body,
      head,
      getElementById: () => null,
      createElement: (tagName: string) => new FakeNode(tagName),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    },
  }
}

function textOf(node: FakeNode): string {
  const own = node.textContent.length > 0 ? [node.textContent] : []
  return [...own, ...node.children.map((child) => textOf(child))].join(' ')
}

function buttonsOf(node: FakeNode): FakeNode[] {
  const found: FakeNode[] = node.tagName === 'button' ? [node] : []
  for (const child of node.children) found.push(...buttonsOf(child))
  return found
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('notification permission', () => {
  it('maps the three Notification states and the missing API', () => {
    vi.stubGlobal('Notification', { permission: 'granted' })
    expect(readPermissionState()).toBe('granted')
    vi.stubGlobal('Notification', { permission: 'denied' })
    expect(readPermissionState()).toBe('denied')
    vi.stubGlobal('Notification', { permission: 'default' })
    expect(readPermissionState()).toBe('default')
    vi.unstubAllGlobals()
    expect(readPermissionState()).toBe('unsupported')
  })

  it('reports an insecure context instead of denied, default, or unsupported', () => {
    vi.stubGlobal('window', { isSecureContext: false })
    vi.stubGlobal('Notification', { permission: 'denied' })
    expect(readPermissionState()).toBe('insecure')
    vi.stubGlobal('Notification', { permission: 'default' })
    expect(readPermissionState()).toBe('insecure')
    vi.stubGlobal('Notification', { permission: 'granted' })
    expect(readPermissionState()).toBe('insecure')
    vi.unstubAllGlobals()
    vi.stubGlobal('window', { isSecureContext: false })
    expect(readPermissionState()).toBe('insecure')
  })

  it('still reports the real permission when the context is secure', () => {
    vi.stubGlobal('window', { isSecureContext: true })
    vi.stubGlobal('Notification', { permission: 'denied' })
    expect(readPermissionState()).toBe('denied')
    vi.stubGlobal('window', {})
    expect(readPermissionState()).toBe('denied')
  })

  it('normalizes a browser request result', async () => {
    vi.stubGlobal('Notification', {
      permission: 'default',
      requestPermission: async () => 'granted',
    })
    await expect(requestNotificationPermission()).resolves.toBe('granted')
    vi.stubGlobal('Notification', {
      permission: 'default',
      requestPermission: async () => 'denied',
    })
    await expect(requestNotificationPermission()).resolves.toBe('denied')
  })

  it('does not ask the browser in an insecure context', async () => {
    const requestPermission = vi.fn(async () => 'granted')
    vi.stubGlobal('window', { isSecureContext: false })
    vi.stubGlobal('Notification', { permission: 'denied', requestPermission })
    await expect(requestNotificationPermission()).resolves.toBe('insecure')
    expect(requestPermission).not.toHaveBeenCalled()
  })

  it('explains an insecure context without a settings action', () => {
    const { document, body } = fakePromptDocument()
    const request = vi.fn(async () => 'insecure' as const)
    vi.stubGlobal('window', {
      isSecureContext: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })
    vi.stubGlobal('document', document)
    vi.stubGlobal('navigator', {})
    // 浏览器在这个环境通常把权限报告为 denied，不能据此提示用户去改站点权限。
    vi.stubGlobal('Notification', { permission: 'denied' })

    let cleanup: (() => void) | undefined
    const ctx = {
      effect: (execute: () => unknown) => {
        const dispose = execute()
        if (typeof dispose === 'function') cleanup = dispose as () => void
        return () => undefined
      },
      get: () => undefined,
      on: () => () => undefined,
    } satisfies ClientContext
    installPermissionPrompt(ctx, { request })

    const root = body.children.find((node) => node.attributes.has('data-ddn-permission-prompt'))
    expect(root).toBeDefined()
    if (root === undefined) return
    const text = textOf(root)
    expect(text).toContain('当前页面不是安全上下文')
    expect(text).toContain('HTTPS')
    expect(text).toContain('localhost')
    expect(text).toContain('SSH')
    expect(text).toContain('反向代理')
    expect(text).toContain('站点权限中允许通知不会生效')
    expect(buttonsOf(root).map((button) => button.textContent)).toEqual(['关闭', '知道了'])
    expect(request).not.toHaveBeenCalled()
    cleanup?.()
  })

  it('does nothing outside a browser document', () => {
    const ctx = {
      effect: () => () => undefined,
      get: () => undefined,
      on: () => () => undefined,
    } satisfies ClientContext
    expect(() => installPermissionPrompt(ctx)).not.toThrow()
  })

  it('shares one PermissionStatus watcher with every consumer', async () => {
    const notification = { permission: 'default' }
    const status = { onchange: null as (() => void) | null }
    const query = vi.fn(async () => status)
    vi.stubGlobal('Notification', notification)
    vi.stubGlobal('navigator', { permissions: { query } })
    vi.stubGlobal('window', { addEventListener: vi.fn(), removeEventListener: vi.fn() })
    vi.stubGlobal('document', { addEventListener: vi.fn(), removeEventListener: vi.fn() })

    const first: string[] = []
    const second: string[] = []
    const offFirst = watchPermission((state) => first.push(state))
    const offSecond = watchPermission((state) => second.push(state))
    expect(first).toEqual(['default'])
    expect(second).toEqual(['default'])
    await vi.waitFor(() => expect(status.onchange).toBeTypeOf('function'))
    expect(query).toHaveBeenCalledTimes(1)

    notification.permission = 'granted'
    status.onchange?.()
    expect(first.at(-1)).toBe('granted')
    expect(second.at(-1)).toBe('granted')

    offFirst()
    offSecond()
    expect(status.onchange).toBeNull()
  })
})
