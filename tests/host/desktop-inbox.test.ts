// SPDX-License-Identifier: GPL-3.0-or-later

import { createHash } from 'node:crypto'
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DesktopInbox } from '../../src/host/desktop-inbox.ts'
import { PageRegistry } from '../../src/host/page-registry.ts'
import type { NavigateCommand } from '../../src/shared/contract.ts'
import { makePageId } from '../../src/shared/ids.ts'

const rootPaths: string[] = []
const inboxes: DesktopInbox[] = []
const target = { kind: 'session', sessionId: 'session-a' } as const

afterEach(async () => {
  for (const inbox of inboxes.splice(0)) await inbox.dispose()
  for (const path of rootPaths.splice(0)) await rm(path, { recursive: true, force: true })
})

async function setup() {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'ddn-click-'))
  rootPaths.push(root)
  const directory = join(root, 'desktop-clicks')
  let time = Date.now()
  const now = () => time
  const registry = new PageRegistry({ now })
  const allowed = vi.fn<() => boolean | undefined>(() => true)
  const send = vi.fn((_pageId: string, _command: NavigateCommand) => true)
  const record = vi.fn()
  const onFirstDispatch = vi.fn()
  const open = async () => {
    const inbox = new DesktopInbox({
      directory,
      secret: Buffer.alloc(32, 7),
      now,
      registry,
      allowed,
      onFirstDispatch,
      send,
      deepLink: () => 'http://127.0.0.1:2843/#test',
      record,
      warn: vi.fn(),
    })
    inboxes.push(inbox)
    await inbox.start()
    return inbox
  }
  const attach = (runtime: 'web' | 'desktop', local = true) => {
    const page = makePageId()
    const stream = registry.prepareStream(page, local, {
      seq: 1,
      reportAfter: 0,
      bindReports: true,
    })
    if (!stream.ok || !stream.attach()) throw new Error('attach failed')
    registry.report(
      page,
      {
        runtime,
        streamSeq: 1,
        seq: 1,
        focused: false,
        visibility: 'hidden',
        path: '/',
        sessionId: null,
      },
      local,
    )
    return page
  }
  const click = async (id: string) => {
    const ticket = join(directory, `${id}.ticket`)
    const pending = join(directory, `${id}.pending`)
    await utimes(ticket, time / 1000, time / 1000)
    await rename(ticket, pending)
    return pending
  }
  return {
    directory,
    open,
    send,
    allowed,
    onFirstDispatch,
    registry,
    record,
    attach,
    click,
    advance: (ms: number) => {
      time += ms
    },
  }
}

describe('Windows desktop activation inbox', () => {
  it('recovers a historical click after shutdown, waits for a local desktop and consumes only a matching ACK', async () => {
    const t = await setup()
    const first = await t.open()
    const id = await first.issue(target)
    const bytes = await readFile(join(t.directory, `${id}.ticket`))
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(id)
    expect(id).toMatch(/^[a-f0-9]{64}$/)
    await first.dispose()
    t.advance(2 * 24 * 60 * 60 * 1000)
    const pending = await t.click(id)
    t.attach('web')
    t.attach('desktop', false)
    const second = await t.open()
    expect(t.send).not.toHaveBeenCalled()
    const page = t.attach('desktop')
    await second.refresh()
    await second.refresh()
    expect(t.send).toHaveBeenCalledTimes(1)
    const command = t.send.mock.calls[0]?.[1]
    if (!command?.deliveryId) throw new Error('No desktop command')
    expect(t.send).toHaveBeenCalledWith(page, expect.objectContaining({ target }))
    const ack = {
      pageId: page,
      streamSeq: 1,
      clickId: command.clickId,
      deliveryId: command.deliveryId,
      entry: 'desktop',
      result: 'navigated',
      targetKind: 'session',
    } as const
    expect(second.ack({ ...ack, clickId: 'c_0000000000000000' })).toBe(false)
    expect(second.ack({ ...ack, pageId: makePageId() })).toBe(false)
    expect(second.ack({ ...ack, streamSeq: 2 })).toBe(false)
    expect(second.ack(ack)).toBe(true)
    expect(second.ack(ack)).toBe(false)
    await second.dispose()
    await expect(lstat(pending)).rejects.toMatchObject({ code: 'ENOENT' })
    await writeFile(pending, bytes)
    await utimes(pending, Date.now() / 1000 + 172800, Date.now() / 1000 + 172800)
    await t.open()
    expect(t.send).toHaveBeenCalledTimes(1)
  })

  it('rejects late receipts after stream replacement and drops pending work on revocation', async () => {
    const t = await setup()
    const inbox = await t.open()
    const page = t.attach('desktop')
    await t.click(await inbox.issue(target))
    await inbox.refresh()
    const command = t.send.mock.calls[0]?.[1]
    if (!command?.deliveryId) throw new Error('expected delivery')
    const ack = {
      pageId: page,
      streamSeq: 1,
      entry: 'desktop',
      targetKind: 'session',
      clickId: command.clickId,
      deliveryId: command.deliveryId,
      result: 'navigated',
    } as const
    t.registry.detach(page)
    expect(inbox.ack(ack)).toBe(false)
    const next = t.registry.prepareStream(page, true, { seq: 2, reportAfter: 1, bindReports: true })
    expect(next.ok && next.attach()).toBe(true)
    t.registry.report(
      page,
      {
        runtime: 'desktop',
        seq: 2,
        streamSeq: 2,
        focused: false,
        visibility: 'hidden',
        sessionId: null,
        path: '/',
      },
      true,
    )
    expect(inbox.ack(ack)).toBe(false)
    expect(inbox.ack({ ...ack, streamSeq: 2 })).toBe(false)
    t.allowed.mockReturnValue(false)
    await inbox.refresh()
    await expect(inbox.issue(target)).rejects.toThrow()
    t.allowed.mockReturnValue(true)
    t.advance(7000)
    await inbox.refresh()
    expect(t.send).toHaveBeenCalledTimes(1)
  })
  it('observes real file moves, retries a missing stream, but does not create a second notification', async () => {
    const t = await setup()
    const inbox = await t.open()
    t.attach('desktop')
    t.send.mockReturnValueOnce(false)
    await t.click(await inbox.issue(target))
    await vi.waitFor(() => expect(t.send).toHaveBeenCalledTimes(1))
    t.advance(2000)
    await inbox.refresh()
    expect(t.send).toHaveBeenCalledTimes(2)
    expect(t.send.mock.calls[1]?.[1].clickId).toBe(t.send.mock.calls[0]?.[1].clickId)
  })

  it('ignores forged or stale files and prioritizes the most recent valid click on cold startup', async () => {
    const t = await setup()
    const first = await t.open()
    const ids = await Promise.all(
      ['a', 'b', 'c', 'd'].map((sessionId) => first.issue({ kind: 'session', sessionId })),
    )
    await first.dispose()
    const [a, b, c, d] = ids
    if (!a || !b || !c || !d) throw new Error('Missing ticket')
    await t.click(a)
    t.advance(130000)
    await t.click(b)
    t.advance(500)
    await t.click(c)
    t.advance(500)
    await writeFile(await t.click(d), 'forged')
    await writeFile(join(t.directory, 'unrelated.txt'), 'not managed')
    t.attach('desktop')
    const next = await t.open()
    expect(t.send).toHaveBeenCalledTimes(1)
    expect(t.send.mock.calls[0]?.[1].target).toEqual({ kind: 'session', sessionId: 'c' })
    await next.clear()
    expect(await readdir(t.directory)).toEqual(['unrelated.txt'])
  })

  it('rejects an expired token even if the click timestamp has just been updated', async () => {
    const t = await setup()
    const inbox = await t.open()
    const id = await inbox.issue(target)
    await inbox.dispose()
    t.advance(73 * 3600000)
    await t.click(id)
    t.attach('desktop')
    await t.open()
    expect(t.send).not.toHaveBeenCalled()
    expect(await readdir(t.directory)).toEqual([])
  })

  it('retains a cold click while the host has no listener, without granting a new ticket', async () => {
    const t = await setup()
    const before = await t.open()
    const id = await before.issue(target)
    await before.dispose()
    const path = await t.click(id)
    t.allowed.mockReturnValue(undefined)
    const next = await t.open()
    await expect(next.issue(target)).rejects.toThrow()
    await expect(lstat(path)).resolves.toBeDefined()
    expect(t.send).not.toHaveBeenCalled()
    t.allowed.mockReturnValue(true)
    t.attach('desktop')
    await next.refresh()
    expect(t.send).toHaveBeenCalledTimes(1)
  })

  it('discards clicks when explicitly blocked, including during startup', async () => {
    const t = await setup()
    const first = await t.open()
    const id = await first.issue(target)
    await first.dispose()
    const path = await t.click(id)
    t.allowed.mockReturnValue(false)
    const next = await t.open()
    await expect(lstat(path)).rejects.toMatchObject({ code: 'ENOENT' })
    t.allowed.mockReturnValue(true)
    t.attach('desktop')
    await next.refresh()
    expect(t.send).not.toHaveBeenCalled()
  })

  it('does not consume a ticket for a renderer without a bound report stream', async () => {
    const t = await setup()
    const inbox = await t.open()
    const page = makePageId()
    t.registry.attach(page, true)
    t.registry.report(
      page,
      {
        runtime: 'desktop',
        seq: 1,
        focused: false,
        visibility: 'hidden',
        sessionId: null,
        path: '/',
      },
      true,
    )
    await t.click(await inbox.issue(target))
    await inbox.refresh()
    await expect(lstat(join(dirname(t.directory), 'desktop-consumed.jsonl'))).rejects.toMatchObject(
      { code: 'ENOENT' },
    )
    expect(t.send).not.toHaveBeenCalled()
    t.attach('desktop')
    await inbox.refresh()
    expect(t.send).toHaveBeenCalledTimes(1)
  })

  it('never redirects an already sent click to another renderer after a lost ACK', async () => {
    const t = await setup()
    const inbox = await t.open()
    const original = t.attach('desktop')
    await t.click(await inbox.issue(target))
    await inbox.refresh()
    t.registry.detach(original)
    t.attach('desktop')
    t.advance(6100)
    await inbox.refresh()
    expect(t.send).toHaveBeenCalledTimes(1)
  })

  it('drops an older cold click when a different entrance wins before the page reports', async () => {
    const t = await setup()
    const inbox = await t.open()
    const old = await t.click(await inbox.issue(target))
    t.advance(250)
    inbox.cancelPending()
    t.attach('desktop')
    await inbox.refresh()
    expect(t.send).not.toHaveBeenCalled()
    await expect(lstat(old)).rejects.toMatchObject({ code: 'ENOENT' })
    t.advance(250)
    const next = { kind: 'session', sessionId: 'new-session' } as const
    await t.click(await inbox.issue(next))
    await inbox.refresh()
    expect(t.send).toHaveBeenCalledExactlyOnceWith(
      expect.any(String),
      expect.objectContaining({ target: next }),
    )
    t.advance(500)
    inbox.cancelPending()
    t.advance(7000)
    await inbox.refresh()
    expect(t.send).toHaveBeenCalledTimes(1)
  })

  it('does not spend the click before a desktop renderer attaches', async () => {
    const t = await setup()
    const first = await t.open()
    const id = await first.issue(target)
    await first.dispose()
    await t.click(id)
    const waiting = await t.open()
    await expect(lstat(join(dirname(t.directory), 'desktop-consumed.jsonl'))).rejects.toMatchObject(
      { code: 'ENOENT' },
    )
    await waiting.dispose()
    t.attach('desktop')
    await t.open()
    expect(t.send).toHaveBeenCalledTimes(1)
  })

  it('stops after four unacknowledged deliveries and records one timeout', async () => {
    const t = await setup()
    const inbox = await t.open()
    t.attach('desktop')
    await t.click(await inbox.issue(target))
    for (let index = 0; index < 6; index++) {
      await inbox.refresh()
      t.advance(6100)
    }
    expect(t.send).toHaveBeenCalledTimes(4)
    expect(t.onFirstDispatch).toHaveBeenCalledTimes(1)
    expect(new Set(t.send.mock.calls.map(([, command]) => command.clickId)).size).toBe(1)
    expect(t.record).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ result: 'not-ready', entry: 'desktop' }),
    )
    expect(await readdir(t.directory)).toEqual([])
  })

  it('retains only the latest tickets, not unrelated files or interrupted stale claims', async () => {
    const t = await setup()
    const inbox = await t.open()
    const old = join(t.directory, `${'f'.repeat(64)}.ticket`)
    const claim = join(t.directory, `${'e'.repeat(64)}.claim`)
    await writeFile(old, 'old')
    await writeFile(claim, 'interrupted')
    await utimes(old, 0, Date.now() / 1000 - 7200)
    await utimes(claim, 0, Date.now() / 1000 - 360000)
    for (let i = 0; i < 127; i++)
      await writeFile(join(t.directory, `${i.toString(16).padStart(64, '0')}.ticket`), 'valid-size')
    await inbox.issue(target)
    await inbox.dispose()
    await t.open()
    expect(await readdir(t.directory)).toHaveLength(128)
    await expect(lstat(old)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(lstat(claim)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('clears interrupted claims on explicit uninstall but preserves unrelated files', async () => {
    const t = await setup()
    const inbox = await t.open()
    await writeFile(join(t.directory, `${'e'.repeat(64)}.claim`), 'work')
    await writeFile(join(t.directory, 'not-an-entry.claim'), 'keep')
    await inbox.clear()
    expect(await readdir(t.directory)).toEqual(['not-an-entry.claim'])
  })

  it('refuses a redirected inbox', async () => {
    const t = await setup()
    const other = `${t.directory}-other`
    await mkdir(other)
    await symlink(other, t.directory, 'junction')
    await expect(t.open()).rejects.toThrow()
    expect(await readdir(other)).toEqual([])
  })
})
