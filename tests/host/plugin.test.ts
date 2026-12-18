// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { compose } from '../../src/host/composition.ts'
import { parseConfig } from '../../src/host/config.ts'
import { asHostContext, type HostContext, type WebRouteLike } from '../../src/host/dsh.ts'
import { apply } from '../../src/host/plugin.ts'
import { NOTIFY_API_VERSION } from '../../src/shared/api.ts'
import { NOTIFICATION_KINDS } from '../../src/shared/kinds.ts'
import { FakeResponse, fakeRequest } from './fake-http.ts'

interface Harness {
  readonly ctx: HostContext
  readonly routes: WebRouteLike[]
  readonly events: string[]
  readonly logs: string[]
  readonly provided: Map<string, unknown>
  readonly disposeAll: () => void
}

function harness(home: string, services: Record<string, unknown> = {}): Harness {
  const routes: WebRouteLike[] = []
  const events: string[] = []
  const logs: string[] = []
  const disposers: (() => void)[] = []
  const provided = new Map<string, unknown>()
  const ctx: HostContext = {
    webServer: {
      register(route) {
        routes.push(route)
        return () => {
          const index = routes.indexOf(route)
          if (index >= 0) routes.splice(index, 1)
        }
      },
      getOrigin: () => 'http://127.0.0.1:3080',
    },
    logger: {
      debug: () => undefined,
      info: (_fields, message) => {
        logs.push(message)
      },
      warn: () => undefined,
      error: () => undefined,
    },
    effect: (execute) => {
      const dispose = execute()
      if (typeof dispose === 'function') disposers.push(dispose as () => void)
      return () => {
        const index = disposers.indexOf(dispose as () => void)
        if (index >= 0) disposers.splice(index, 1)
        if (typeof dispose === 'function') dispose()
      }
    },
    on: (event) => {
      events.push(event)
      return () => {
        const index = events.indexOf(event)
        if (index >= 0) events.splice(index, 1)
      }
    },
    provide: (name, value) => {
      provided.set(name, value)
      return () => {
        provided.delete(name)
      }
    },
    get: (name) => (name === 'dshHomePath' ? () => home : services[name]),
  }
  return {
    ctx,
    routes,
    events,
    logs,
    provided,
    disposeAll: () => {
      for (const dispose of disposers.splice(0)) dispose()
    },
  }
}

const homes: string[] = []

async function home(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'ddn-plugin-'))
  homes.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(homes.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('parseConfig', () => {
  it('applies defaults and accepts explicit values', () => {
    expect(parseConfig(undefined)).toMatchObject({
      browser: true,
      silence: 'session',
      native: true,
      debug: false,
    })
    expect(parseConfig({ silence: 'tab', native: false })).toMatchObject({
      browser: true,
      silence: 'tab',
      native: false,
      debug: false,
    })
  })

  it('rejects unknown keys and invalid values with the key name', () => {
    expect(() => parseConfig({ silense: 'tab' })).toThrow(/silense/)
    expect(() => parseConfig({ silence: 'sometimes' })).toThrow(/silence/)
    expect(() => parseConfig({ native: 'yes' })).toThrow(/native/)
  })

  it('accepts a v2 profile patch without enabling v2 behavior', () => {
    const config = parseConfig({
      enabled: true,
      debug: false,
      types: [{ kind: 'task', enabled: true, silence: 'session' }],
      ledEnabled: true,
      ledBuzzer: true,
      ledBrightness: 75,
      apiEnabled: false,
      ledPort: 'COM5',
      ledBaud: 115200,
      ledAttention: true,
    })
    expect(config).toMatchObject({ browser: true, silence: 'session', native: true, debug: false })
    expect(config.api).toBe(false)
    expect(config.kindSettings.map((item) => item.kind)).toEqual(NOTIFICATION_KINDS)
  })
})

describe('asHostContext', () => {
  it('requires webServer and effect', () => {
    expect(() => asHostContext({})).toThrow(/webServer/)
    expect(() =>
      asHostContext({ webServer: { register: () => () => undefined, getOrigin: () => '' } }),
    ).toThrow(/effect/)
  })

  it('falls back to a no-op logger instead of aborting the load', () => {
    const ctx = asHostContext({
      webServer: { register: () => () => undefined, getOrigin: () => 'http://127.0.0.1:1' },
      effect: () => () => undefined,
      on: () => () => undefined,
      get: () => undefined,
    })
    expect(() => ctx.logger.info({}, 'x')).not.toThrow()
  })
})

describe('plugin load', () => {
  it('registers every implemented exact route plus the deny fallback and logs plugin.started', async () => {
    const dir = await home()
    const test = harness(dir)
    await apply(test.ctx, { silence: 'tab' })
    const exact = test.routes.filter((route) => route.kind === 'exact')
    expect(exact.map((route) => route.path).sort()).toEqual([
      '/dnotify/ack',
      '/dnotify/activate',
      '/dnotify/chatgpt-relogin-report',
      '/dnotify/click',
      '/dnotify/events',
      '/dnotify/firefox-pref',
      '/dnotify/pages/report',
      '/dnotify/raise',
      '/dnotify/startup-report',
      '/dnotify/status',
      '/dnotify/sw.js',
      '/dnotify/uninstall-windows',
    ])
    expect(test.routes.some((route) => route.kind === 'prefix' && route.auth === 'deny')).toBe(true)
    expect(test.logs).toContain('plugin.started')
    test.disposeAll()
  })

  it('registers ordinary notification observers independently of active integrations', async () => {
    const test = harness(await home())
    await apply(test.ctx, { activeIntegrations: false })
    expect(test.events).toEqual(
      expect.arrayContaining([
        'workflow/start',
        'workflow/agent-end',
        'workflow/end',
        'session/event',
        'tools/result',
        'credentials/record-updated',
        'credentials/reference-updated',
      ]),
    )
    expect(test.events.filter((event) => event === 'tools/execute')).toHaveLength(2)
    test.disposeAll()
    expect(test.events).toEqual([])
  })

  it('registers the desktopNotify service and withdraws it on dispose', async () => {
    const dir = await home()
    const test = harness(dir)
    await apply(test.ctx, {})
    const api = test.provided.get('desktopNotify') as
      | { readonly apiVersion: string; readonly push: unknown }
      | undefined
    expect(api?.apiVersion).toBe(NOTIFY_API_VERSION)
    expect(typeof api?.push).toBe('function')
    test.disposeAll()
    expect(test.provided.has('desktopNotify')).toBe(false)
    await apply(test.ctx, {})
    expect(test.provided.has('desktopNotify')).toBe(true)
    test.disposeAll()
    expect(test.provided.has('desktopNotify')).toBe(false)
  })

  it('fails the load on invalid configuration before registering anything', async () => {
    const dir = await home()
    const test = harness(dir)
    await expect(apply(test.ctx, { silence: 'nope' })).rejects.toThrow(/silence/)
    expect(test.routes).toHaveLength(0)
  })

  it('refuses to stay loaded when the host version is known incompatible', async () => {
    const dir = await home()
    const test = harness(dir, { dshVersion: '0.2.2-rc.1' })
    await expect(apply(test.ctx, {})).rejects.toThrow(/self-check failed: dsh-version/)
    expect(test.provided.has('desktopNotify')).toBe(false)
    expect(test.routes).toHaveLength(0)
    test.disposeAll()
  })

  it('wires a verifiable token service and disposes the composition', async () => {
    const dir = await home()
    const test = harness(dir)
    const composition = await compose(test.ctx, parseConfig({}))
    const raw = composition.token.issue({ kind: 'session', sessionId: 'session-a' })
    const verified = composition.token.verify(raw)
    expect(verified.ok).toBe(true)
    if (verified.ok) expect(verified.target).toEqual({ kind: 'session', sessionId: 'session-a' })
    expect(composition.hub.size).toBe(0)
    await composition.dispose()
    test.disposeAll()
  })
})

describe('composition', () => {
  it('blocks host-native fallback for an advertised remote entry before any page opens', async () => {
    const dir = await home()
    const test = harness(dir, { webStartup: { publicUrl: 'https://dsh.example.test/' } })
    const composition = await compose(test.ctx, parseConfig({ browser: false }))
    try {
      const route = test.routes.find(({ path }) => path === '/dnotify/status')
      if (route === undefined) throw new Error('status route not registered')
      const response = new FakeResponse()
      await route.handler(
        fakeRequest({ url: route.path, headers: { host: 'localhost' } }),
        response.asResponse(),
        {
          id: 'owner-peer',
          principal: { kind: 'owner' },
        },
      )
      expect(response.statusCode).toBe(200)
      expect(JSON.parse(response.body)).toMatchObject({ pages: [], nativeFallbackBlocked: true })
      expect(composition.api.notify({ title: 'No local destination' })).toMatchObject({
        queued: false,
        reason: 'dropped',
      })
    } finally {
      await composition.dispose()
      test.disposeAll()
    }
  })

  it('writes the token key under the harness home', async () => {
    const dir = await home()
    const test = harness(dir)
    const composition = await compose(test.ctx, parseConfig({}))
    const { readdir } = await import('node:fs/promises')
    expect(await readdir(join(dir, 'state', 'dsh-desktop-notify'))).toEqual(['token.key'])
    await composition.dispose()
    test.disposeAll()
  })
})
