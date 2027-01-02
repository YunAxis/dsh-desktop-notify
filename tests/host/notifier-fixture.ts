// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { vi } from 'vitest'
import type { NotificationIntent } from '../../src/domain/notification.ts'
import type { PluginConfig } from '../../src/host/config.ts'
import type { LoggerLike } from '../../src/host/dsh.ts'
import { buildDeepLink, type DeepLink } from '../../src/host/entry-url.ts'
import { Metrics } from '../../src/host/metrics.ts'
import type { NotificationBackend } from '../../src/host/native/backend.ts'
import { createNotifier, type NativePort, type NotifierDeps } from '../../src/host/notifier.ts'
import { PageRegistry } from '../../src/host/page-registry.ts'
import type { DeliveryHooks, SseHub } from '../../src/host/sse-channel.ts'
import { createTokenService } from '../../src/host/token.ts'
import type { Delivery, Runtime } from '../../src/shared/contract.ts'
import { makeDeliveryId, makePageId } from '../../src/shared/ids.ts'
import { normalizeKindSettings } from '../../src/shared/kinds.ts'

export const NOW = 1_767_225_600_000
export const ORIGIN = 'http://127.0.0.1:3080'
export const deepLink: DeepLink = (target) => buildDeepLink(ORIGIN, target)
export const pageId = makePageId(() => 0x12 / 256)

export const logger: LoggerLike = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
}

export const config: PluginConfig = {
  browser: true,
  silence: 'session',
  defaultFocusGateEnabled: true,
  native: true,
  debug: false,
  api: true,
  activeIntegrations: true,
  kindSettings: normalizeKindSettings(undefined),
}
export const intent: NotificationIntent = {
  kind: 'turn-end',
  target: { kind: 'session', sessionId: 'session-a' },
  title: '回复已完成',
  body: '会话 的本轮回复已完成。',
}

export const linkedStartup = {
  kind: 'startup',
  target: { kind: 'page', page: 'plugins' },
  title: '启动简报',
  body: '共有2个插件成功加载，1个mcp服务器已连接，0个插件运行异常，0个插件未启用',
  unlinkedBody: '共有2个插件成功加载，0个插件运行异常，0个插件未启用',
} as const

export function setup(
  runtime: Runtime = 'web',
  overrides: Partial<PluginConfig> = {},
  iconPath: string | null = null,
  log: LoggerLike = logger,
  desktop?: NotifierDeps['desktop'],
) {
  let current = runtime
  let nowMs = NOW
  const settings = { ...config, ...overrides }
  const registry = new PageRegistry({
    now: () => nowMs,
    getDefaultFocusGateEnabled: () => settings.defaultFocusGateEnabled,
  })
  const send = vi.fn((_pageId: string, _delivery: Delivery) => true)
  const hub = {
    send,
    sendDelivery: vi.fn((pageId: string, delivery: Delivery, hooks?: DeliveryHooks) => {
      if (!send(pageId, delivery)) return 'missing'
      hooks?.onWritten?.()
      return 'sent'
    }),
  } as unknown as SseHub & {
    send: ReturnType<typeof vi.fn>
    sendDelivery: ReturnType<typeof vi.fn>
  }
  const backend = {
    kind: 'win32-toast',
    probe: vi.fn(async () => true),
    show: vi.fn(async () => ({ ok: true as const })),
    dispose: vi.fn(async () => undefined),
  } as unknown as NotificationBackend & { show: ReturnType<typeof vi.fn> }
  const ensureAvailable = vi.fn<NativePort['ensureAvailable']>().mockResolvedValue({ ok: true })
  const fallbackBlocked = vi.fn(() => registry.remoteObserved)
  const native: NativePort = { backend, fallbackBlocked, ensureAvailable, show: backend.show }
  const token = createTokenService({
    secret: new Uint8Array(32).fill(9),
    audience: ORIGIN,
    now: () => NOW,
    random: (bytes) => new Uint8Array(bytes).fill(2),
  })
  const metrics = new Metrics()
  let disposed = false
  const allocate = vi.fn(() => makeDeliveryId())
  const delivered = vi.fn()
  const notifier = createNotifier({
    ...(desktop ? { desktop } : {}),
    onBrowserDelivered: delivered,
    makeDeliveryId: allocate,
    isDisposed: () => disposed,
    registry,
    hub,
    token,
    deepLink,
    metrics,
    native,
    config: settings,
    now: () => nowMs,
    log,
    runtime: () => current,
    origin: () => ORIGIN,
    iconPath,
  })
  return {
    allocate,
    delivered,
    registry,
    hub,
    backend,
    token,
    metrics,
    native,
    fallbackBlocked,
    ensureAvailable,
    notifier,
    settings,
    dispose: () => {
      disposed = true
    },
    setNative: (enabled: boolean) => {
      settings.native = enabled
    },
    setRuntime: (next: Runtime) => {
      current = next
    },
    advance: (ms: number) => {
      nowMs += ms
    },
  }
}

export function attach(registry: PageRegistry, sessionId: string | null, focused = true): void {
  registry.attach(pageId, true)
  registry.report(
    pageId,
    { seq: 1, focused, visibility: 'visible', sessionId, path: '/', runtime: 'web' },
    true,
  )
}
