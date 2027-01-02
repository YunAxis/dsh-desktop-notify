// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * Execute an activation plan after a click entrance admitted a token.
 *
 * Desktop session selection uses the live page snapshot after window restore.
 * A vanished renderer never turns a local click into an external browser launch.
 */

import { planActivation } from '../domain/activation.ts'
import type { ClickEntry, NavigateCommand, Runtime } from '../shared/contract.ts'
import { type ClickId, makeClickId } from '../shared/ids.ts'
import type { ClickTarget } from '../shared/target.ts'
import { DESKTOP_OPEN_URL } from './desktop.ts'
import type { LoggerLike } from './dsh.ts'
import type { DeepLink } from './entry-url.ts'
import { type Launcher, launchMayHaveEffect } from './launcher.ts'
import type { PageRegistry } from './page-registry.ts'
import type { SseHub } from './sse-channel.ts'
import type { RaiseResult } from './window-raise.ts'

/** What the activation actually did. */
export type ActivationOutcome =
  | { readonly kind: 'ignored'; readonly clickId: ClickId }
  | {
      readonly kind: 'delivered'
      readonly clickId: ClickId
      readonly pageId: string
      /** Whether the desktop shell window was raised first. */
      readonly focused: boolean
    }
  | { readonly kind: 'opened'; readonly clickId: ClickId; readonly url: string }
  | { readonly kind: 'focused'; readonly clickId: ClickId }
  | {
      readonly kind: 'failed'
      readonly clickId: ClickId
      readonly reason: 'not-ready' | 'open-failed'
      /**
       * A launch may have taken effect before failing. Only a confirmed
       * no-effect failure permits a retry.
       */
      readonly effective: boolean
    }

/** Dependencies of the activator. */
export interface ActivatorDeps {
  readonly registry: PageRegistry
  readonly hub: SseHub
  readonly deepLink: DeepLink
  readonly launcher: Launcher
  readonly now: () => number
  readonly log: LoggerLike
  readonly runtime: () => Runtime
  readonly raiseWindow?: (eligible: () => boolean) => Promise<RaiseResult>
  readonly waitForDesktop?: () => Promise<void>
  readonly isInactive?: () => boolean
  readonly makeClickId?: () => ClickId
}

/** The activation port the routes call. */
export interface Activator {
  activate(target: ClickTarget, entry: ClickEntry): Promise<ActivationOutcome>
}

/** Build the activator. */
export function createActivator(deps: ActivatorDeps): Activator & { cancelPending(): void } {
  const makeId = deps.makeClickId ?? (() => makeClickId())

  const raise = deps.raiseWindow ?? (() => deps.launcher.open(DESKTOP_OPEN_URL))
  let latest = 0

  const activate = async (target: ClickTarget, entry: ClickEntry): Promise<ActivationOutcome> => {
    const clickId = makeId()
    if (target.kind === 'none' || deps.isInactive?.()) return { kind: 'ignored', clickId }
    const failed = { kind: 'failed', clickId, reason: 'open-failed', effective: false } as const
    let link: string
    try {
      link = target.kind === 'url' ? target.url : deps.deepLink(target)
    } catch {
      return failed
    }
    // Any newer launch takes priority over a still-pending Desktop selection.
    const generation = ++latest
    // A Web click never navigates an arbitrary attached page. External URLs
    // always open outside DSH, including when the host is Desktop.
    if (target.kind === 'url' || deps.runtime() !== 'desktop') {
      const launched = await deps.launcher.open(link)
      return launched.ok
        ? { kind: 'opened', clickId, url: link }
        : { ...failed, effective: launchMayHaveEffect(launched) }
    }

    const current = () =>
      generation === latest && !deps.isInactive?.() && deps.runtime() === 'desktop'
    const raised = await raise(current).catch(
      () => ({ ok: false, reason: 'launch-error' }) as const,
    )
    const focused = raised.ok
    const unconfirmed = !raised.ok && raised.reason === 'foreground-unconfirmed'
    const effective =
      raised.ok || raised.reason === 'foreground-unconfirmed' || launchMayHaveEffect(raised)
    if (
      (focused || unconfirmed) &&
      current() &&
      !deps.registry.hasAttachedDesktopPage() &&
      deps.waitForDesktop
    ) {
      await deps.waitForDesktop()
    }
    // The renderer may have reconnected, changed access or been replaced while
    // the OS was waking it. Nothing asynchronous may separate selection and send.
    const pages = current() ? deps.registry.nativeDesktopPages() : []
    const decision = planActivation(target, pages, deps.now())
    if (decision.kind !== 'deliver')
      return focused ? { kind: 'focused', clickId } : { ...failed, effective }
    const command: NavigateCommand = { clickId, target, deepLink: link, atMs: deps.now() }
    const missed = { kind: 'failed', clickId, reason: 'not-ready', effective } as const
    try {
      if (!deps.hub.sendNavigate(decision.pageId, command)) return missed
    } catch {
      return missed
    }
    deps.log.info({ entry, pageId: decision.pageId, targetKind: target.kind }, 'click.delivered')
    return { kind: 'delivered', clickId, pageId: decision.pageId, focused }
  }

  return {
    activate,
    cancelPending() {
      latest += 1
    },
  }
}
