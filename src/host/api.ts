// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * The `desktopNotify` service implementation.
 *
 * It only normalizes the public payload and forwards one intent to the shared
 * notifier. Lane selection, silence, native availability, and the click target
 * remain owned by their existing modules; this file does not duplicate them.
 *
 * The adapter is a process boundary for another plugin: it must return a
 * structured result instead of throwing, keep every collection bounded, and
 * expose only stable reason codes rather than backend text.
 */

import { normalizedPreview } from '../domain/notification.ts'
import {
  NOTIFY_API_CAPABILITIES,
  NOTIFY_API_VERSION,
  type NotifyApi,
  type NotifyApiOutcome,
  type NotifyApiReason,
} from '../shared/api.ts'
import { EXTERNAL_KIND } from '../shared/kinds.ts'
import {
  type ClickTarget,
  isValidUrl,
  isValidUrlTarget,
  SESSION_ID_PATTERN,
} from '../shared/target.ts'
import type { PluginConfig } from './config.ts'
import type { Notifier, NotifyOutcome } from './notifier.ts'

/** v2 title limit, kept so an existing caller sees the same truncation. */
const TITLE_MAX = 160
/** v2 message limit. */
const MESSAGE_MAX = 400
/** v2 duplicate window; `pushAlways` bypasses it. */
const DEDUP_WINDOW_MS = 1500
/** Hard cap on remembered duplicate keys. */
const DEDUP_MAX = 64
/** Guards against a caller passing an unbounded session list. */
const MAX_SESSION_IDS = 16
/** Session ids are opaque DSH strings. */
const MAX_SESSION_ID_LENGTH = 200
/** Total values visited while normalizing `sessionId`. */
const MAX_SESSION_VISITS = 64
/** Nested arrays/objects accepted for one `sessionId` value. */
const MAX_SESSION_DEPTH = 4
/** Declared protocol versions are echoed; keep the echo bounded. */
const MAX_VERSION_LENGTH = 32

/** Dependencies of the public API. */
export interface NotifyApiDeps {
  readonly config: PluginConfig
  readonly notifier: Notifier
  readonly now: () => number
}

interface NormalizedItem {
  readonly title: string
  readonly message: string
  readonly sessionIds: readonly string[]
  readonly click: ClickTarget
}

interface DeclaredVersion {
  readonly version: string
  readonly unsupported: boolean
}

const PUBLIC_REASONS: ReadonlySet<string> = new Set<NotifyApiReason>([
  '',
  'invalid-payload',
  'api-disabled',
  'duplicate',
  'silenced',
  'kind-disabled',
  'page-gone',
  'native-disabled',
  'backend-missing',
  'origin-unavailable',
  'internal',
  'unloaded',
  'dropped',
])

/** Normalize v2's session id / session object / array input. */
function sessionIdsOf(input: unknown): string[] | null {
  const out: string[] = []
  let invalid = false
  // Once the budget is spent the whole traversal stops. Merely ignoring the
  // excess inside `visit` would still walk a million-element sparse array.
  let stopped = false
  let visits = 0

  const visit = (value: unknown, depth: number): void => {
    if (invalid || stopped) return
    visits += 1
    // Counted before the null check: a sparse array yields `undefined` for
    // every hole, and holes are exactly what a hostile payload is made of.
    if (visits === MAX_SESSION_VISITS) stopped = true
    if (value === undefined || value === null) return
    if (typeof value === 'object' && (stopped || depth >= MAX_SESSION_DEPTH)) return
    if (Array.isArray(value)) {
      const length = value.length
      for (let index = 0; index < length; index += 1) {
        if (invalid || stopped) return
        visit(value[index], depth + 1)
      }
      return
    }
    if (typeof value === 'object') {
      const id = (value as { id?: unknown }).id
      if (id !== undefined && id !== null) visit(id, depth + 1)
      return
    }
    const text = String(value)
    if (text.length > MAX_SESSION_ID_LENGTH) {
      invalid = true
      return
    }
    // The gate is an optimization, not the delivery itself: keep the first
    // sixteen ids and ignore the rest instead of dropping the notification.
    if (text !== '' && !out.includes(text)) out.push(text)
    if (out.length === MAX_SESSION_IDS) stopped = true
  }

  visit(input, 0)
  return invalid ? null : out
}

interface ClickTargetResult {
  readonly target: ClickTarget
  /** The URL is syntactically valid but exceeds the shared encoded budget. */
  readonly oversized: boolean
}

function urlTargetOf(value: unknown): ClickTargetResult {
  if (typeof value !== 'string' || !isValidUrl(value)) {
    return { target: { kind: 'none' }, oversized: false }
  }
  if (!isValidUrlTarget(value)) {
    return { target: { kind: 'none' }, oversized: true }
  }
  return { target: { kind: 'url', url: value }, oversized: false }
}

/**
 * Parse the four-state click object. Anything malformed becomes `none`
 * instead of a guessed destination; a URL that exceeds the target wire budget
 * is reported separately so the public adapter can reject the whole payload
 * instead of silently dropping the click. The legacy `url` field is honored
 * only when `click` is absent or `null`; a primitive `click` is a malformed
 * click, not an absent one.
 */
function clickTargetOf(fields: Record<string, unknown>): ClickTargetResult {
  const raw = fields.click
  if (raw === undefined || raw === null) return urlTargetOf(fields.url)
  if (typeof raw === 'object') {
    const record = raw as Record<string, unknown>
    const explicitType = record.type
    const type = typeof explicitType === 'string' ? explicitType : record.kind
    switch (type) {
      case 'none':
        return { target: { kind: 'none' }, oversized: false }
      case 'session': {
        const sessionId = record.sessionId
        return {
          target:
            typeof sessionId === 'string' && SESSION_ID_PATTERN.test(sessionId)
              ? { kind: 'session', sessionId }
              : { kind: 'none' },
          oversized: false,
        }
      }
      case 'page':
        return {
          target: record.page === 'plugins' ? { kind: 'page', page: 'plugins' } : { kind: 'none' },
          oversized: false,
        }
      case 'url':
        return urlTargetOf(record.url)
      default:
        return { target: { kind: 'none' }, oversized: false }
    }
  }
  return { target: { kind: 'none' }, oversized: false }
}

/** Normalize one public payload, returning null on invalid input. */
function normalizeItem(item: unknown): NormalizedItem | null {
  if (item === null || typeof item !== 'object') return null
  const fields = item as Record<string, unknown>
  const title = normalizedPreview(String(fields.title ?? ''), TITLE_MAX)
  if (title === '') return null
  const message = normalizedPreview(String(fields.message ?? ''), MESSAGE_MAX)
  const sessionIds = sessionIdsOf(fields.sessionId)
  if (sessionIds === null) return null
  const click = clickTargetOf(fields)
  if (click.oversized) return null
  return {
    title,
    message,
    sessionIds,
    click: click.target,
  }
}

/** Compare only the major part, like v2 did. */
function declaredVersionOf(item: unknown): DeclaredVersion {
  const fields =
    item !== null && typeof item === 'object' ? (item as Record<string, unknown>) : undefined
  const version = fields?.v
  const raw = typeof version === 'string' ? version : fields?.apiVersion
  if (typeof raw !== 'string' || raw === '')
    return { version: NOTIFY_API_VERSION, unsupported: false }
  const text = raw.length > MAX_VERSION_LENGTH ? raw.slice(0, MAX_VERSION_LENGTH) : raw
  const major = Number(text.split('.')[0])
  const ownMajor = Number(NOTIFY_API_VERSION.split('.')[0])
  return { version: text, unsupported: Number.isFinite(major) && major > ownMajor }
}

/** Map a notifier outcome to the stable public reason vocabulary. */
function publicReasonOf(result: NotifyOutcome): NotifyApiReason {
  if (result.lane === 'silent') return 'silenced'
  if (result.reason !== undefined && PUBLIC_REASONS.has(result.reason)) {
    return result.reason as NotifyApiReason
  }
  return 'dropped'
}

function outcomeOf(
  declared: DeclaredVersion,
  ok: boolean,
  queued: boolean,
  silenced: boolean,
  reason: NotifyApiReason,
): NotifyApiOutcome {
  return {
    ok,
    queued,
    silenced,
    reason,
    apiVersion: declared.version,
    unsupportedVersion: declared.unsupported,
  }
}

/** The host-owned service object; `close()` is not part of the public API. */
export interface NotifyApiService extends NotifyApi {
  close(): void
}

/** Build the `desktopNotify` service. */
export function createNotifyApi(deps: NotifyApiDeps): NotifyApiService {
  let closed = false
  const seen = new Map<string, number>()

  let lastCheck = 0
  const isDuplicate = (key: string, now: number): boolean => {
    // Entries are inserted in time order. Only a clock rollback needs a full scan.
    const rolledBack = now < lastCheck
    lastCheck = now
    for (const [candidate, at] of seen) {
      if (now < at || now - at >= DEDUP_WINDOW_MS) seen.delete(candidate)
      else if (!rolledBack) break
    }
    return seen.has(key)
  }

  const remember = (key: string, now: number): void => {
    seen.delete(key)
    seen.set(key, now)
    if (seen.size > DEDUP_MAX) {
      const oldest = seen.keys().next().value
      if (oldest !== undefined) seen.delete(oldest)
    }
  }

  const deliver = (item: unknown, force: boolean): NotifyApiOutcome => {
    let declared: DeclaredVersion = { version: NOTIFY_API_VERSION, unsupported: false }
    let normalized: NormalizedItem | null = null
    try {
      declared = declaredVersionOf(item)
      normalized = normalizeItem(item)
    } catch {
      normalized = null
    }
    if (normalized === null) {
      return outcomeOf(declared, false, false, false, 'invalid-payload')
    }
    if (closed) {
      return outcomeOf(declared, false, false, false, 'unloaded')
    }

    try {
      if (!deps.config.api) {
        return outcomeOf(declared, false, false, false, 'api-disabled')
      }
      const now = deps.now()
      const key = force
        ? null
        : JSON.stringify([
            normalized.title,
            normalized.message,
            normalized.click,
            normalized.sessionIds,
          ])
      if (key !== null && isDuplicate(key, now)) {
        return outcomeOf(declared, true, false, false, 'duplicate')
      }
      const result = deps.notifier.enqueue(
        {
          kind: EXTERNAL_KIND,
          target: normalized.click,
          sessionIds: normalized.sessionIds,
          title: normalized.title,
          body: normalized.message,
        },
        { skipKindSetting: true, silence: force ? 'never' : 'session' },
      )
      const queued = result.queued === true || result.delivered
      // A failed attempt must not occupy the duplicate window: a caller that
      // retries after a page disappeared should get a new delivery attempt.
      if (queued && key !== null) remember(key, now)
      return outcomeOf(
        declared,
        true,
        queued,
        result.lane === 'silent',
        queued ? '' : publicReasonOf(result),
      )
    } catch {
      return outcomeOf(declared, false, false, false, 'internal')
    }
  }

  return {
    apiVersion: NOTIFY_API_VERSION,
    capabilities: NOTIFY_API_CAPABILITIES,
    push(item: unknown): boolean {
      return deliver(item, false).queued
    },
    pushAlways(item: unknown): boolean {
      return deliver(item, true).queued
    },
    notify(item: unknown): NotifyApiOutcome {
      return deliver(item, false)
    },
    led: null,
    close(): void {
      closed = true
      seen.clear()
    },
  }
}
