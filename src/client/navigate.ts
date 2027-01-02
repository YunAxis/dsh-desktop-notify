// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * Executing a click target inside the page.
 *
 * The page is the only place a session can be selected, so the worker hands
 * the target here after focusing a window. Failures are values: the caller
 * turns them into a `POST /dnotify/ack` result, never an exception.
 */

import { type BuiltinPage, CHATGPT_SUB_PAGE, type ClickTarget } from '../shared/target.ts'
import { type ClientContext, serviceOf, type UiWorkspaceLike } from './dsh-ctx.ts'

/** `ctx.pluginNavigation` face of DSH 0.2.2's plugin manager. */
export interface PluginNavigationLike {
  openList(): void
  openBundle?(packageName: string): void
}

/** Why a target could not be executed. */
export type NavigateFailure =
  /** The workspace service is not mounted yet (page still booting). */
  | 'not-ready'
  /** `openSession` threw: the session is unknown or archived on this client. */
  | 'session-failed'
  /** DSH exposes no public client API for this page. */
  | 'no-page-api'
  /** The page service exists but refused the navigation. */
  | 'page-failed'
  /** There is no browser window to open an external URL in. */
  | 'no-window'

/** Whether the target was handed to the UI. */
export type NavigateOutcome =
  { readonly ok: true } | { readonly ok: false; readonly reason: NavigateFailure }

const WORKSPACE_SERVICE = 'uiWorkspace'
const PLUGIN_NAVIGATION_SERVICE = 'pluginNavigation'

/**
 * The service a target must wait for when its immediate execution reports
 * `not-ready`. A missing optional service is a load-order race, not proof that
 * the page can never open.
 */
export function navigationServiceFor(
  target: ClickTarget,
): typeof WORKSPACE_SERVICE | typeof PLUGIN_NAVIGATION_SERVICE | null {
  if (target.kind === 'session') return WORKSPACE_SERVICE
  if (target.kind === 'page' && (target.page === 'plugins' || target.page === CHATGPT_SUB_PAGE)) {
    return PLUGIN_NAVIGATION_SERVICE
  }
  return null
}

/** Execute one target; `none` is a no-op success. */
export function openTarget(ctx: ClientContext, target: ClickTarget): NavigateOutcome {
  switch (target.kind) {
    case 'none':
      return { ok: true }
    case 'session':
      return openSession(ctx, target.sessionId)
    case 'page':
      return openPage(ctx, target.page)
    case 'url':
      return openExternal(target.url)
  }
}

function openSession(ctx: ClientContext, sessionId: string): NavigateOutcome {
  const workspace = serviceOf<UiWorkspaceLike>(ctx, WORKSPACE_SERVICE)
  if (workspace === undefined) return { ok: false, reason: 'not-ready' }
  try {
    // DSH's `openSession` is synchronous `void`; not throwing is the strongest
    // success signal the client API offers, so no retry or reload follows.
    workspace.openSession(sessionId)
    return { ok: true }
  } catch {
    return { ok: false, reason: 'session-failed' }
  }
}

/**
 * Open one built-in page.
 *
 * Plugin navigation selects the list or its fixed account detail destination.
 * It does not open the Settings dialog on a section: the dialog's
 * open state and active section live in ui-settings-general's private shell
 * store, the only entry is the `settings.open` keyboard command, and
 * `ctx.shortcuts` has no run-by-id. There is no `ctx.uiSettings` service, so
 * `settings-plugins` reports `no-page-api` rather than guessing at DOM.
 */
function openPage(ctx: ClientContext, page: BuiltinPage): NavigateOutcome {
  if (page === 'settings-plugins') return { ok: false, reason: 'no-page-api' }
  const navigation = serviceOf<PluginNavigationLike>(ctx, PLUGIN_NAVIGATION_SERVICE)
  // The plugin manager provides this service from a slot generator, so a
  // startup deep link can precede it. Wait for the service event instead of
  // treating a not-yet-mounted service as a permanently unavailable API.
  if (navigation === undefined) return { ok: false, reason: 'not-ready' }
  if (page === CHATGPT_SUB_PAGE && typeof navigation.openBundle === 'function') {
    try {
      navigation.openBundle(CHATGPT_SUB_PAGE)
      return { ok: true }
    } catch {
      // The list remains a useful destination when the detail cannot open.
    }
  }
  try {
    navigation.openList()
    return { ok: true }
  } catch {
    return { ok: false, reason: 'page-failed' }
  }
}

function openExternal(url: string): NavigateOutcome {
  if (typeof window === 'undefined') return { ok: false, reason: 'no-window' }
  // `noopener` keeps the authenticated loopback page out of the opened site's
  // reach through `window.opener`. It also makes `window.open` return null
  // even on success, so a browser-blocked popup cannot be observed here; the
  // ack reports the attempt.
  try {
    window.open(url, '_blank', 'noopener')
    return { ok: true }
  } catch {
    return { ok: false, reason: 'no-window' }
  }
}
