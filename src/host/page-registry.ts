// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * The single writer of page presence.
 *
 * The browser half reports focus, visibility, session, and runtime; the SSE
 * transport attaches and detaches. Nothing else mutates these facts. A report
 * with an old sequence number is refused, a full table evicts an unattached
 * page before it refuses a live one, and pruning never removes a page that
 * still holds a stream.
 *
 * Presence and attention are two facts: every report proves the page is alive,
 * while only a user-driven report proves someone is looking at it.
 */

import {
  ageMs,
  type DeliveryPage,
  type PageAccess,
  pickDeliveryPage,
} from '../domain/page-selection.ts'
import {
  LIMITS,
  type PagePermission,
  type PageReport,
  type PageVisibility,
  type Runtime,
} from '../shared/contract.ts'
import { isPageId, type PageId } from '../shared/ids.ts'

/** One page with its effective settings at the time of the read. */
export interface PageState {
  readonly pageId: PageId
  readonly seq: number
  readonly focused: boolean
  readonly visibility: PageVisibility
  readonly sessionId: string | null
  readonly runtime: Runtime
  readonly permission: PagePermission
  readonly browserReady: boolean
  readonly browserEnabled: boolean
  readonly focusGateEnabled: boolean
  readonly clickReady: boolean
  readonly receiverId: string | undefined
  readonly access: PageAccess
  readonly hostDesktop: boolean
  readonly lastSeenMs: number
  /** Last user-driven report; `null` until one arrives. A beat never moves it. */
  readonly attentionMs: number | null
  readonly streams: number
  /** Whether this page ever held a delivery stream. */
  readonly hasStreamed: boolean
}

interface MutablePage {
  pageId: PageId
  seq: number
  focused: boolean
  visibility: PageVisibility
  sessionId: string | null
  runtime: Runtime
  permission: PagePermission
  browserReady: boolean
  browserEnabled: boolean
  /** Undefined means the page inherits the live host default. */
  focusGateOverride: boolean | undefined
  clickReady: boolean
  receiverId: string | undefined
  access: PageAccess
  hostDesktop: boolean
  lastSeenMs: number
  attentionMs: number | null
  streams: number
  hasStreamed: boolean
  /** An attached transport must not revive the previous registration. */
  awaitingReport: boolean
  /** Report sequence already sent when the current stream started connecting. */
  reportAfter: number
  /** Last successful numbered handshake, retained across disconnection. */
  stream?: { readonly seq: number; readonly bindReports: boolean }
}

type StreamAdmission =
  | { readonly ok: false; readonly reason: 'stale' | 'capacity' }
  | {
      readonly ok: true
      readonly boundSeq: number | undefined
      readonly attach: () => boolean
      readonly detach: () => void
    }

/** Outcome of one page report. */
export type ReportResult =
  | { readonly accepted: true; readonly inconsistent: boolean }
  | { readonly accepted: false; readonly reason: 'stale' | 'capacity' }

/** Options for a registry; `now` is injected so tests need no clock. */
export interface PageRegistryOptions {
  readonly now: () => number
  readonly getDefaultFocusGateEnabled?: () => boolean
  readonly maxPages?: number
  readonly idleMs?: number
}

function pageState(
  {
    focusGateOverride,
    awaitingReport,
    reportAfter: _reportAfter,
    stream: _stream,
    ...page
  }: MutablePage,
  defaultFocusGateEnabled: boolean,
): PageState {
  return {
    ...page,
    hostDesktop: !awaitingReport && page.hostDesktop,
    focused: !awaitingReport && page.focused,
    browserReady: !awaitingReport && page.browserReady,
    focusGateEnabled: focusGateOverride ?? defaultFocusGateEnabled,
  }
}

/** Upper bound on remembered pages. */
export const PAGE_ID_LIMIT = LIMITS.pagesMax

/** In-memory page registry; one instance per plugin life. */
export class PageRegistry {
  private readonly pages = new Map<PageId, MutablePage>()
  private readonly now: () => number
  private readonly getDefaultFocusGateEnabled: () => boolean
  private readonly maxPages: number
  private readonly idleMs: number
  private sawRemote = false
  private deliveryCache?:
    | { readonly defaultFocusGateEnabled: boolean; readonly pages: readonly DeliveryPage[] }
    | undefined

  constructor(options: PageRegistryOptions) {
    this.now = options.now
    this.getDefaultFocusGateEnabled = options.getDefaultFocusGateEnabled ?? (() => true)
    this.maxPages = options.maxPages ?? LIMITS.pagesMax
    this.idleMs = options.idleMs ?? LIMITS.pageIdleMs
  }

  /** The current host default, regardless of any report's override. */
  get defaultFocusGateEnabled(): boolean {
    return this.getDefaultFocusGateEnabled()
  }

  /** Number of remembered pages, attached or not. */
  get size(): number {
    return this.pages.size
  }

  /** Reset only with the plugin instance, not by stream loss, expiry, or eviction. */
  get remoteObserved(): boolean {
    return this.sawRemote
  }

  /** Locality is supplied by the host route, not by the page's JSON. */
  report(pageId: PageId, update: Omit<PageReport, 'pageId'>, local = false): ReportResult {
    if (!local) this.sawRemote = true
    const timestamp = this.now()
    const existing = this.pages.get(pageId)
    // A request in flight during a handshake can exceed reportAfter. Check
    // transport ownership before it can advance the report sequence or liveness.
    const boundSeq =
      existing?.streams && existing.stream?.bindReports ? existing.stream.seq : undefined
    if (update.streamSeq !== boundSeq) return { accepted: false, reason: 'stale' }
    const access = local && existing?.access !== 'remote' ? 'local' : 'remote'
    const hostDesktop = access === 'local' && update.runtime === 'desktop'
    if (existing === undefined) {
      if (!this.makeRoom()) return { accepted: false, reason: 'capacity' }
      const inconsistent = update.focused && update.visibility !== 'visible'
      this.pages.set(pageId, {
        pageId,
        seq: update.seq,
        focused: update.focused && update.visibility === 'visible',
        visibility: update.visibility,
        sessionId: update.sessionId,
        runtime: update.runtime,
        permission: update.permission ?? 'granted',
        browserReady: update.browserReady ?? true,
        browserEnabled: update.browserEnabled ?? true,
        focusGateOverride: update.focusGateEnabled,
        clickReady: update.clickReady ?? true,
        receiverId: update.receiverId,
        access,
        hostDesktop,
        lastSeenMs: timestamp,
        // A first report that is only a liveness beat proves the page is
        // alive, not that someone looked at it.
        attentionMs: update.beat === true ? null : timestamp,
        streams: 0,
        hasStreamed: false,
        awaitingReport: false,
        reportAfter: -1,
      })
      this.deliveryCache = undefined
      return { accepted: true, inconsistent }
    }

    if (update.seq <= Math.max(existing.seq, existing.reportAfter)) {
      return { accepted: false, reason: 'stale' }
    }
    const inconsistent = update.focused && update.visibility !== 'visible'
    const changedReceiver = existing.access !== access || existing.receiverId !== update.receiverId
    const waitingForStream = existing.hasStreamed && existing.streams === 0
    existing.seq = update.seq
    existing.awaitingReport = waitingForStream
    existing.focused = update.focused && update.visibility === 'visible'
    existing.visibility = update.visibility
    existing.sessionId = update.sessionId
    existing.runtime = update.runtime
    existing.permission = update.permission ?? 'granted'
    existing.browserReady = update.browserReady ?? true
    existing.browserEnabled = update.browserEnabled ?? true
    existing.focusGateOverride = update.focusGateEnabled
    existing.clickReady = update.clickReady ?? true
    existing.receiverId = update.receiverId
    existing.access = access
    existing.hostDesktop = hostDesktop
    existing.lastSeenMs = timestamp
    // A beat cannot transfer attention into a new receiver group or revive
    // attention gathered before the previous transport ended.
    if (!waitingForStream && update.beat !== true) existing.attentionMs = timestamp
    else if (
      changedReceiver ||
      waitingForStream ||
      (existing.attentionMs !== null && existing.attentionMs > timestamp)
    )
      existing.attentionMs = null
    this.deliveryCache = undefined
    return { accepted: true, inconsistent }
  }

  /** Check before sending headers, but change presence only after the greeting succeeds. */
  prepareStream(
    pageId: PageId,
    local: boolean,
    request: {
      readonly seq: number | undefined
      readonly reportAfter: number | undefined
      readonly bindReports: boolean
    },
  ): StreamAdmission {
    if (!local) this.sawRemote = true
    const { seq, reportAfter, bindReports } = request
    const stale = (): boolean => {
      const latest = this.pages.get(pageId)?.stream?.seq
      return latest !== undefined && (seq === undefined || seq <= latest)
    }
    if (stale()) return { ok: false, reason: 'stale' }
    if (
      !this.pages.has(pageId) &&
      this.pages.size >= this.maxPages &&
      Array.from(this.pages.values()).every((page) => page.streams > 0)
    )
      return { ok: false, reason: 'capacity' }
    let attached = false
    return {
      ok: true,
      boundSeq: bindReports ? seq : undefined,
      attach: () => {
        if (attached || stale() || !this.attach(pageId, local, reportAfter)) return false
        const page = this.pages.get(pageId)
        if (page && seq !== undefined) {
          page.stream = { seq, bindReports }
          if (bindReports) {
            page.awaitingReport = true
            page.attentionMs = null
          }
        }
        attached = true
        return true
      },
      detach: () => {
        if (!attached) return
        attached = false
        this.detach(pageId)
      },
    }
  }

  /** Add a stream; creates a placeholder page when the report raced the stream. */
  attach(pageId: PageId, local = false, reportAfter = -1): boolean {
    if (!local) this.sawRemote = true
    const existing = this.pages.get(pageId)
    if (existing !== undefined) {
      const changedAccess = !local && existing.access === 'local'
      if (changedAccess) {
        existing.access = 'remote'
        existing.hostDesktop = false
      }
      existing.reportAfter = Math.max(existing.reportAfter, reportAfter)
      if (changedAccess || existing.hasStreamed || existing.seq <= existing.reportAfter) {
        existing.attentionMs = null
        existing.awaitingReport = true
      }
      existing.streams += 1
      existing.hasStreamed = true
      this.deliveryCache = undefined
      return true
    }
    if (!this.makeRoom()) return false
    const timestamp = this.now()
    this.pages.set(pageId, {
      pageId,
      seq: 0,
      focused: false,
      visibility: 'hidden',
      sessionId: null,
      runtime: 'web',
      permission: 'unsupported',
      browserReady: false,
      browserEnabled: true,
      focusGateOverride: undefined,
      clickReady: false,
      receiverId: undefined,
      access: local ? 'local' : 'remote',
      hostDesktop: false,
      lastSeenMs: timestamp,
      // A stream alone says nothing about user attention; the first real
      // report fills this in.
      attentionMs: null,
      streams: 1,
      hasStreamed: true,
      awaitingReport: true,
      reportAfter,
    })
    this.deliveryCache = undefined
    return true
  }

  /** Remove one stream, never going below zero. */
  detach(pageId: PageId): void {
    const existing = this.pages.get(pageId)
    if (existing === undefined || existing.streams === 0) return
    existing.streams -= 1
    if (existing.streams === 0) {
      existing.attentionMs = null
      existing.awaitingReport = true
    }
    this.deliveryCache = undefined
  }

  /** Read one page. */
  get(pageId: PageId): PageState | undefined {
    const page = this.pages.get(pageId)
    return page === undefined ? undefined : pageState(page, this.defaultFocusGateEnabled)
  }

  /** Only a local, reported renderer may receive or acknowledge a durable click. */
  desktopStream(pageId: string): number | undefined {
    if (!isPageId(pageId)) return undefined
    const page = this.pages.get(pageId)
    if (
      !page?.hostDesktop ||
      page.awaitingReport ||
      page.streams !== 1 ||
      !page.stream?.bindReports
    )
      return undefined
    return page.stream.seq
  }

  /** A stream replacement must report its own receiver before it can accept a native click. */
  jumpReceiver(pageId: PageId): string | undefined {
    const page = this.pages.get(pageId)
    if (
      !page ||
      page.awaitingReport ||
      !page.stream?.bindReports ||
      page.streams !== 1 ||
      page.access !== 'local' ||
      page.runtime !== 'web'
    )
      return undefined
    return page.receiverId
  }

  /** Transport facts used by the report acknowledgment, without copying the page. */
  reportTransport(
    pageId: PageId,
  ):
    | { readonly access: PageAccess; readonly attached: boolean; readonly hasStreamed: boolean }
    | undefined {
    const page = this.pages.get(pageId)
    if (page === undefined) return undefined
    return { access: page.access, attached: page.streams > 0, hasStreamed: page.hasStreamed }
  }

  /** All pages, ordered by id so status output is stable. */
  snapshot(): readonly PageState[] {
    const defaultFocusGateEnabled = this.defaultFocusGateEnabled
    return [...this.pages.values()]
      .map((page) => pageState(page, defaultFocusGateEnabled))
      .sort((left, right) => (left.pageId < right.pageId ? -1 : left.pageId > right.pageId ? 1 : 0))
  }

  /** Reuse a read-only page projection; liveness is recalculated at decision time. */
  deliveryPages(): readonly DeliveryPage[] {
    const defaultFocusGateEnabled = this.defaultFocusGateEnabled
    const cached = this.deliveryCache
    if (cached?.defaultFocusGateEnabled === defaultFocusGateEnabled) return cached.pages
    const pages = Object.freeze(
      Array.from(this.pages.values(), (page) =>
        Object.freeze({
          pageId: page.pageId,
          receiverId: page.receiverId,
          access: page.access,
          hostDesktop: !page.awaitingReport && page.hostDesktop,
          focused: !page.awaitingReport && page.focused,
          sessionId: page.sessionId,
          lastSeenMs: page.lastSeenMs,
          attentionMs: page.attentionMs,
          streams: page.streams,
          permission: page.permission,
          browserReady: !page.awaitingReport && page.browserReady,
          browserEnabled: page.browserEnabled,
          focusGateEnabled: page.focusGateOverride ?? defaultFocusGateEnabled,
          clickReady: page.clickReady,
        }),
      ),
    )
    this.deliveryCache = { defaultFocusGateEnabled, pages }
    return pages
  }

  hasAttachedDesktopPage(): boolean {
    for (const page of this.pages.values()) {
      if (!page.awaitingReport && page.hostDesktop && page.streams > 0) return true
    }
    return false
  }

  /** Only the local Desktop renderer is available to a native click. */
  nativeDesktopPages(): readonly DeliveryPage[] {
    return this.deliveryPages().filter((page) => page.hostDesktop === true && page.streams > 0)
  }

  /** Delivery candidate without applying silence. */
  bestPage(): DeliveryPage | undefined {
    return pickDeliveryPage(this.deliveryPages(), this.now())
  }

  /** Drop disconnected pages whose last report is older than the idle window. */
  prune(): number {
    return this.sweepUnattached('expired')
  }

  private makeRoom(): boolean {
    if (this.pages.size >= this.maxPages) this.sweepUnattached('reserve-slot')
    return this.pages.size < this.maxPages
  }

  private sweepUnattached(mode: 'expired' | 'reserve-slot'): number {
    const timestamp = this.now()
    const reserveSlot = mode === 'reserve-slot'
    let removed = 0
    let oldest: MutablePage | undefined
    for (const page of this.pages.values()) {
      if (page.streams !== 0) continue
      if (ageMs(page.lastSeenMs, timestamp) > this.idleMs) {
        this.pages.delete(page.pageId)
        removed += 1
      } else if (reserveSlot && (oldest === undefined || page.lastSeenMs < oldest.lastSeenMs)) {
        oldest = page
      }
    }
    // Expiration gets first claim on the slot; attached pages are never evicted.
    if (reserveSlot && this.pages.size >= this.maxPages && oldest !== undefined) {
      this.pages.delete(oldest.pageId)
      removed += 1
    }
    if (removed > 0) this.deliveryCache = undefined
    return removed
  }
}

/** Narrow a wire page id before it reaches the registry. */
export function parsePageId(value: string): PageId | null {
  return isPageId(value) ? value : null
}
