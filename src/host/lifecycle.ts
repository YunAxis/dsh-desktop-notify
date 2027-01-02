// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import type { HostContext, LoggerLike } from './dsh.ts'

type Stop = () => void
type Drain = () => Promise<void>

/** One mount, including resources acquired before a failed registration returns. */
export class HostLifecycle {
  private readonly stops: Stop[] = []
  private readonly drains: Drain[] = []
  private closing: Promise<void> | undefined

  private readonly log: LoggerLike

  constructor(log: LoggerLike) {
    this.log = log
  }

  get stopped(): boolean {
    return this.closing !== undefined
  }

  /** Both Cordis and startup rollback may release a resource. Run it only once. */
  onStop(stop: Stop): Stop {
    let active = true
    const once = (): void => {
      if (!active) return
      active = false
      try {
        stop()
      } catch {
        this.log.warn({}, 'lifecycle.stop-failed')
      }
    }
    if (this.stopped) once()
    else this.stops.push(once)
    return once
  }

  /** Release asynchronous resources in reverse acquisition order after admission closes. */
  onDrain(drain: Drain): void {
    if (this.stopped) throw new Error('dsh-desktop-notify: mount stopped')
    this.drains.push(drain)
  }

  /** Track individual listeners as well as effects: an effect can fail halfway through. */
  bind(ctx: HostContext): HostContext {
    const on = (...args: Parameters<HostContext['on']>) => this.onStop(ctx.on(...args))
    return {
      ...ctx,
      on: on as HostContext['on'],
      effect: (execute, label) =>
        ctx.effect(() => {
          const release = execute()
          return typeof release === 'function' ? this.onStop(() => release()) : release
        }, label),
    }
  }

  dispose(): Promise<void> {
    if (this.closing !== undefined) return this.closing
    // Publish before invoking hooks: even a synchronous re-entry joins this drain.
    this.closing = Promise.resolve().then(() => this.drain())
    for (const stop of this.stops.splice(0).reverse()) stop()
    return this.closing
  }

  private async drain(): Promise<void> {
    for (const release of this.drains.splice(0).reverse()) {
      try {
        await release()
      } catch {
        this.log.warn({}, 'lifecycle.drain-failed')
      }
    }
  }
}
