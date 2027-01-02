// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import type { EventEmitter } from 'node:events'
import { isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'
import { type JumpBrowser, NATIVE_JUMP_WINDOW_MS } from '../../shared/contract.ts'
import type { NativeJump, PendingJump } from '../native-jump.ts'
import { windowsPowerShellPath } from './system-paths.ts'
import {
  APP_ID,
  POWERSHELL_FLAGS,
  PROCESS_TIMEOUT_MS,
  REGISTRATION_RETRY_MS,
} from './win32-toast-config.ts'

const script = fileURLToPath(new URL('../../../assets/native-jump.ps1', import.meta.url))
const KEEP_MS = 15 * 60_000
const MAX_CLICKS = 64
// Keep providers warm across adjacent clicks without an always-on helper.
const IDLE_MS = 60_000
const openProcess = () => {
  const file = windowsPowerShellPath()
  if (!isAbsolute(file)) throw new Error('no system path')
  return spawn(file, [...POWERSHELL_FLAGS, '-Mta', '-File', script, '-AppId', APP_ID], {
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'ignore'],
    shell: false,
  })
}

type Helper = ReturnType<typeof openProcess>
type Open = () => Pick<Helper, 'stdin' | 'stdout' | 'kill'> & Pick<EventEmitter, 'once'>
function confirmation() {
  let resolve!: (success: boolean) => void
  const promise = new Promise<boolean>((done) => {
    resolve = done
  })
  return { promise, resolve }
}
interface Entry {
  jump: NativeJump
  expires: number
  clicked?: boolean
  shown?: (success: boolean) => void
}
interface Selection {
  id: string
  job: PendingJump
  timer: NodeJS.Timeout
  permitted: boolean
}

/**
 * One live WinRT event source for the opted-in Web profile. No new URL handler,
 * COM registration, listening socket, or serialized credentials. A notification
 * references its handler by object identity inside the helper.
 */
export class Win32Jump {
  private child: ReturnType<Open> | undefined
  private starting: Promise<boolean> | undefined
  private started: ((ok: boolean) => void) | undefined
  private retryAt = 0
  private idleAt = 0
  private disposed = false
  private readonly probes = new Map<string, (available: boolean) => void>()
  private readonly entries = new Map<string, Entry>()
  private latestClick: string | undefined
  private selection: Selection | undefined
  private idle: NodeJS.Timeout | undefined
  private readonly open: Open
  constructor(open: Open = openProcess) {
    this.open = open
  }

  /** Keep the original toast when the helper cannot see a supported local browser. */
  async prepare(browser: JumpBrowser): Promise<boolean> {
    if (!(await this.start()) || !this.child) return false
    const id = randomBytes(16).toString('hex')
    const { promise, resolve } = confirmation()
    const timer = setTimeout(() => this.stop(true), PROCESS_TIMEOUT_MS)
    this.probes.set(id, (ok) => {
      clearTimeout(timer)
      this.probes.delete(id)
      resolve(ok)
    })
    this.send(`probe ${id} ${browser}`)
    return promise
  }

  private start(): Promise<boolean> {
    if (this.disposed || Date.now() < this.retryAt) return Promise.resolve(false)
    this.idleAt = Date.now() + IDLE_MS
    if (this.starting) return this.starting
    if (this.child) return Promise.resolve(true)
    const start = confirmation()
    this.starting = start.promise
    const timeout = setTimeout(() => this.stop(true), PROCESS_TIMEOUT_MS)
    this.started = (ok) => {
      clearTimeout(timeout)
      this.started = undefined
      this.starting = undefined
      start.resolve(ok)
    }
    try {
      const child = this.open()
      this.child = child
      const fail = () => {
        if (this.child === child) this.stop(true)
      }
      child.once('exit', fail)
      child.once('error', fail)
      child.stdin.on('error', fail)
      child.stdout.on('error', fail)
      child.stdout.on('end', fail)
      let pending = ''
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', (data: string) => {
        if (this.child !== child) return
        try {
          const lines = (pending + data).split('\n')
          pending = lines.pop() ?? ''
          if (pending.length > 128) return fail()
          for (const line of lines) {
            if (this.child !== child) return
            this.message(line.trim())
          }
        } catch {
          fail()
        }
      })
      this.idle = setInterval(() => this.prune(), 5000)
      this.idle.unref()
    } catch {
      this.stop(true)
    }
    return start.promise
  }

  /** Once text crosses the pipe, an unknown outcome must never create a second toast. */
  show(jump: NativeJump, xml: string, group: string, tag: string): Promise<boolean> {
    if (!this.child || this.disposed || !jump.current()) return Promise.resolve(false)
    const id = randomBytes(16).toString('hex')
    const oldest = this.entries.keys().next().value
    if (this.entries.size >= MAX_CLICKS && oldest) {
      if (this.entries.get(oldest)?.shown) return Promise.resolve(false)
      this.forget(oldest)
    }
    const { promise, resolve } = confirmation()
    const timer = setTimeout(() => this.stop(true), PROCESS_TIMEOUT_MS)
    const entry: Entry = {
      jump,
      expires: Date.now() + KEEP_MS,
      shown: (ok) => {
        clearTimeout(timer)
        delete entry.shown
        resolve(ok)
      },
    }
    this.entries.set(id, entry)
    this.send(
      ['show', id, jump.browser, group, tag, Buffer.from(xml, 'utf8').toString('base64')].join(' '),
    )
    return promise
  }

  private send(line: string) {
    try {
      this.child?.stdin.write(`${line}\n`)
    } catch {
      this.stop(true)
    }
  }

  private message(line: string) {
    if (line === 'ready') {
      this.started?.(true)
      return
    }
    const match =
      /^(available|missing|shown|failed|click|found|focused|reject) ([0-9a-f]{32})$/.exec(line)
    if (!match) return
    const [, verb, id] = match
    if (!id) return
    if (verb === 'available' || verb === 'missing') {
      this.probes.get(id)?.(verb === 'available')
      return
    }
    const entry = this.entries.get(id)
    if (verb === 'shown' || verb === 'failed') {
      if (!entry?.shown) return
      entry.shown(verb === 'shown')
      if (verb === 'failed') this.entries.delete(id)
      else if (entry.clicked) this.activate(id, entry)
      return
    }
    if (verb === 'click') {
      if (!entry || entry.clicked) return
      // WinRT may report activation on its callback thread before Show returns.
      // Preserve click order, even if the matching confirmations arrive out of order.
      entry.clicked = true
      this.latestClick = id
      this.finish(false)
      if (!entry.shown) this.activate(id, entry)
      return
    }
    const selected = this.selection
    if (!selected || selected.id !== id) return
    if (verb === 'found' && !selected.permitted && selected.job.current()) {
      selected.permitted = true
      this.send(`select ${id}`)
      return
    }
    this.finish(verb === 'focused' && selected.permitted && selected.job.current())
  }

  private activate(id: string, entry: Entry) {
    if (!this.entries.delete(id) || !this.child) return
    const job = this.latestClick === id && Date.now() < entry.expires ? entry.jump.begin() : null
    if (!job) return this.send(`forget ${id}`)
    this.selection = {
      id,
      job,
      timer: setTimeout(() => this.stop(true), NATIVE_JUMP_WINDOW_MS),
      permitted: false,
    }
    // The helper starts the scan before detaching this one-shot listener.
    this.send(`find ${id} ${job.marker}`)
  }

  private finish(open: boolean) {
    const selection = this.selection
    if (!selection) return
    this.selection = undefined
    this.idleAt = Date.now() + IDLE_MS
    clearTimeout(selection.timer)
    if (!open) this.send(`cancel ${selection.id}`)
    selection.job.finish(open)
  }

  private forget(id: string) {
    this.entries.delete(id)
    this.send(`forget ${id}`)
  }

  private prune() {
    try {
      for (const [id, entry] of this.entries) {
        if (!entry.shown && (Date.now() >= entry.expires || !entry.jump.current())) this.forget(id)
      }
      if (
        !this.entries.size &&
        !this.probes.size &&
        !this.selection &&
        !this.starting &&
        Date.now() >= this.idleAt
      )
        this.stop(false)
    } catch {
      this.stop(true)
    }
  }

  private stop(failed: boolean) {
    if (failed) this.retryAt = Date.now() + REGISTRATION_RETRY_MS
    const child = this.child
    this.child = undefined
    this.latestClick = undefined
    clearInterval(this.idle)
    this.started?.(false)
    for (const settle of this.probes.values()) settle(false)
    for (const entry of this.entries.values()) entry.shown?.(false)
    this.entries.clear()
    try {
      child?.kill()
    } catch {
      // Even a failed termination must release the page's temporary marker.
      child?.stdin.destroy()
    }
    this.finish(false)
  }
  dispose() {
    this.disposed = true
    this.stop(false)
  }
}
