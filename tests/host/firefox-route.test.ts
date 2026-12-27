// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { realpathSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createFirefoxPrefManager, FIREFOX_NOTIFICATION_PREF } from '../../src/host/firefox-pref.ts'
import { restartFirefox } from '../../src/host/firefox-restart.ts'
import { createRateLimiter } from '../../src/host/rate-limit.ts'
import { createFirefoxPrefHandler } from '../../src/host/routes/firefox-pref.ts'
import { FakeResponse, fakeRequest } from './fake-http.ts'

vi.mock('../../src/host/firefox-restart.ts', () => ({ restartFirefox: vi.fn() }))

const origin = 'https://dsh.example.test'
const sessionRestoreLine = 'user_pref("browser.startup.page", 3);'
const roots: string[] = []

async function fixture(): Promise<{ root: string; user: string; profile: string }> {
  const root = await mkdtemp(join(tmpdir(), 'ddn-firefox-route-'))
  roots.push(root)
  const profile = join(root, 'Profiles', 'p1')
  await mkdir(profile, { recursive: true })
  await writeFile(
    join(root, 'profiles.ini'),
    '[Profile0]\nName=default\nIsRelative=1\nPath=Profiles/p1\nDefault=1\n',
  )
  const user = join(profile, 'user.js')
  await writeFile(user, `user_pref("browser.example", true);\n${sessionRestoreLine}\n`)
  // Match the manager's sync resolver; the async API can expand Windows short names.
  return { root, user, profile: realpathSync(profile) }
}

beforeEach(() => {
  vi.mocked(restartFirefox).mockReset().mockResolvedValue({ ok: true })
})

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

function owner(): { id: string; principal: { kind: string } } {
  return { id: 'peer-1', principal: { kind: 'owner' } }
}

describe('Firefox preference route', () => {
  it('reopens a single DSH root with no query or hash, without changing session restore', async () => {
    const { root, profile, user } = await fixture()
    const handler = createFirefoxPrefHandler({
      manager: createFirefoxPrefManager({ root, platform: 'win32' }),
      origin: () => origin,
    })
    const res = new FakeResponse()
    await handler(
      fakeRequest({
        url: '/dnotify/firefox-pref',
        method: 'POST',
        headers: { host: 'localhost', 'content-type': 'application/json' },
        body: JSON.stringify({
          action: 'set',
          restart: true,
          reopenUrl: `${origin}/?token=placeholder&other=state#/session/old`,
        }),
      }),
      res.asResponse(),
      owner(),
    )
    expect(JSON.parse(res.body)).toMatchObject({ configured: true, value: false, restart: 'ok' })
    expect(restartFirefox).toHaveBeenCalledExactlyOnceWith({ path: profile }, `${origin}/`)
    const after = await readFile(user, 'utf8')
    expect(after).toContain(`user_pref("${FIREFOX_NOTIFICATION_PREF}", false);`)
    expect(after).toContain(sessionRestoreLine)
  })

  it.each([
    `${origin}/not-the-dsh-entry`,
    'https://unrelated.example.test/',
    'https://dummy:placeholder@dsh.example.test/',
    `blob:${origin}/00000000-0000-0000-0000-000000000000`,
  ])('does not ask Firefox to open an ineligible URL: %s', async (reopenUrl) => {
    const { root, profile } = await fixture()
    const handler = createFirefoxPrefHandler({
      manager: createFirefoxPrefManager({ root, platform: 'win32' }),
      origin: () => origin,
    })
    const res = new FakeResponse()
    await handler(
      fakeRequest({
        url: '/dnotify/firefox-pref',
        method: 'POST',
        headers: { host: 'localhost', 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'set', restart: true, reopenUrl }),
      }),
      res.asResponse(),
      owner(),
    )
    expect(JSON.parse(res.body)).toMatchObject({ configured: true, restart: 'ok' })
    expect(restartFirefox).toHaveBeenCalledExactlyOnceWith({ path: profile }, undefined)
  })

  it('returns a local snapshot with writable state', async () => {
    const { root } = await fixture()
    const handler = createFirefoxPrefHandler({
      manager: createFirefoxPrefManager({ root, platform: 'win32' }),
      origin: () => 'http://127.0.0.1:3080',
    })
    const res = new FakeResponse()
    await handler(
      fakeRequest({
        url: '/dnotify/firefox-pref',
        method: 'POST',
        headers: { host: 'localhost', 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'status', restart: false }),
      }),
      res.asResponse(),
      owner(),
    )
    expect(res.statusCode).toBe(200)
    expect(JSON.parse(res.body)).toMatchObject({
      available: true,
      writable: true,
      local: true,
      reason: null,
    })
  })

  it('refuses to write for a non-loopback browser', async () => {
    const { root, user } = await fixture()
    const before = await readFile(user, 'utf8')
    const handler = createFirefoxPrefHandler({
      manager: createFirefoxPrefManager({ root, platform: 'win32' }),
      origin: () => 'http://127.0.0.1:3080',
    })
    const res = new FakeResponse()
    await handler(
      fakeRequest({
        url: '/dnotify/firefox-pref',
        method: 'POST',
        remoteAddress: '203.0.113.7',
        headers: { host: 'localhost', 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'set', restart: true, reopenUrl: `${origin}/` }),
      }),
      res.asResponse(),
      owner(),
    )
    expect(res.statusCode).toBe(200)
    expect(JSON.parse(res.body)).toMatchObject({
      writable: false,
      local: false,
      reason: 'remote',
    })
    expect(await readFile(user, 'utf8')).toBe(before)
    expect(restartFirefox).not.toHaveBeenCalled()
  })

  it.each([{ 'x-forwarded-for': '203.0.113.7' }, { origin }])(
    'does not access a local Firefox profile for a proxied browser: %j',
    async (headers) => {
      const { root, user } = await fixture()
      const before = await readFile(user, 'utf8')
      const handler = createFirefoxPrefHandler({
        manager: createFirefoxPrefManager({ root, platform: 'win32' }),
        origin: () => 'http://127.0.0.1:3080',
      })
      const res = new FakeResponse()
      await handler(
        fakeRequest({
          url: '/dnotify/firefox-pref',
          method: 'POST',
          headers: {
            host: 'localhost',
            'content-type': 'application/json',
            ...headers,
          },
          body: JSON.stringify({ action: 'set', restart: true, reopenUrl: `${origin}/` }),
        }),
        res.asResponse(),
        owner(),
      )
      expect(JSON.parse(res.body)).toMatchObject({
        local: false,
        reason: 'remote',
        profile: null,
        available: false,
      })
      expect(await readFile(user, 'utf8')).toBe(before)
      expect(restartFirefox).not.toHaveBeenCalled()
    },
  )

  it('requires an owner peer and a bounded JSON body', async () => {
    const { root, user } = await fixture()
    const before = await readFile(user, 'utf8')
    const handler = createFirefoxPrefHandler({
      manager: createFirefoxPrefManager({ root, platform: 'win32' }),
      origin: () => origin,
    })
    const denied = new FakeResponse()
    await handler(
      fakeRequest({
        url: '/dnotify/firefox-pref',
        method: 'POST',
        headers: { host: 'localhost', 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'set', restart: true, reopenUrl: `${origin}/` }),
      }),
      denied.asResponse(),
      { id: 'peer-2', principal: { kind: 'user' } },
    )
    expect(denied.statusCode).toBe(403)
    expect(await readFile(user, 'utf8')).toBe(before)
    expect(restartFirefox).not.toHaveBeenCalled()

    const oversized = new FakeResponse()
    await handler(
      fakeRequest({
        url: '/dnotify/firefox-pref',
        method: 'POST',
        headers: { host: 'localhost', 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'status', padding: 'x'.repeat(5000) }),
      }),
      oversized.asResponse(),
      owner(),
    )
    expect(oversized.statusCode).toBe(400)
  })

  it.each(['status', 'set', 'revert'])(
    'does not access Firefox after the owner is revoked during a %s request',
    async (action) => {
      const { root } = await fixture()
      const manager = createFirefoxPrefManager({ root, platform: 'win32' })
      const status = vi.spyOn(manager, 'status')
      const apply = vi.spyOn(manager, 'apply')
      const handle = createFirefoxPrefHandler({ manager, origin: () => origin })
      const lifetime = new AbortController()
      const response = new FakeResponse()
      const pending = handle(
        fakeRequest({
          url: '/dnotify/firefox-pref',
          method: 'POST',
          headers: { host: 'localhost', 'content-type': 'application/json' },
          body: JSON.stringify({ action, restart: true }),
        }),
        response.asResponse(),
        { ...owner(), signal: lifetime.signal },
      )
      lifetime.abort()
      await pending
      expect(response.statusCode).toBe(403)
      expect(status).not.toHaveBeenCalled()
      expect(apply).not.toHaveBeenCalled()
      expect(restartFirefox).not.toHaveBeenCalled()
    },
  )

  it('rate-limits repeated requests', async () => {
    const { root } = await fixture()
    const handler = createFirefoxPrefHandler({
      manager: createFirefoxPrefManager({ root, platform: 'win32' }),
      origin: () => 'http://127.0.0.1:3080',
      limiter: createRateLimiter({ windowMs: 60_000, limit: 1 }),
      now: () => 1_767_225_600_000,
    })
    const first = new FakeResponse()
    await handler(
      fakeRequest({
        url: '/dnotify/firefox-pref',
        method: 'POST',
        headers: { host: 'localhost', 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'status' }),
      }),
      first.asResponse(),
      owner(),
    )
    expect(first.statusCode).toBe(200)
    const second = new FakeResponse()
    await handler(
      fakeRequest({
        url: '/dnotify/firefox-pref',
        method: 'POST',
        headers: { host: 'localhost', 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'status' }),
      }),
      second.asResponse(),
      owner(),
    )
    expect(second.statusCode).toBe(429)
  })
})
