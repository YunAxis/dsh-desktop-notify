// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * Notification text: a normalized DSH event becomes one bounded intent.
 *
 * The host maps its own event shapes onto {@link NotificationEvent}; this
 * module owns the user-visible wording and the code-point limits. Text is
 * collapsed to one line so a notification cannot smuggle control characters
 * into a toast or an HTML response.
 *
 * Body layout and titles follow v2's notification table:
 * `workspace/session:detail`, with the per-event title carrying the emoji and
 * the `DSH` brand. The location prefix is built only from real names. When
 * neither is available the body is the detail alone — never a placeholder
 * such as "会话".
 */

import { LIMITS } from '../shared/contract.ts'
import {
  CHATGPT_RELOGIN_KIND,
  type IntentKind,
  MCP_FAILURE_KIND,
  type NotificationKind,
} from '../shared/kinds.ts'
import { CHATGPT_SUB_PAGE, type ClickTarget } from '../shared/target.ts'

export { NOTIFICATION_KINDS, type NotificationKind } from '../shared/kinds.ts'

/** Title/body tone used by the v2 table for multi-state notifications. */
export type NotificationVariant = 'success' | 'failure' | 'pending' | 'neutral'

/** A host event normalized to the facts the wording needs. */
export interface NotificationEvent {
  readonly kind: NotificationKind
  readonly sessionId: string | null
  readonly sessionTitle: string | null
  /** Basename of the session's working directory, when it has one. */
  readonly workspace?: string | null
  /** Kind-specific text; the body uses it verbatim when present. */
  readonly detail: string | null
  /** Selects a title row when one kind has several outcomes. */
  readonly variant?: NotificationVariant
  /** Overrides the session target, e.g. the startup brief opens the Plugins page. */
  readonly target?: ClickTarget
}

/** The bounded notification a channel receives. */
export interface NotificationIntent {
  readonly kind: IntentKind
  readonly target: ClickTarget
  /**
   * Sessions that may silence this intent. Defaults to the target session;
   * the external API may gate on a session that is not the click target.
   */
  readonly sessionIds?: readonly string[]
  readonly title: string
  readonly body: string
  /** Host-only fallback when integrations are disabled before actual display. */
  readonly unlinkedBody?: string
}

interface Template {
  readonly defaultTitle: string
  readonly titles?: Partial<Record<NotificationVariant, string>>
  /** Body when the host supplied no kind-specific detail. */
  readonly fallback: string
}

const TEMPLATES: Record<NotificationKind, Template> = {
  startup: {
    defaultTitle: '🚀 DSH 插件启动简报',
    fallback: '插件启动简报',
  },
  'turn-end': {
    defaultTitle: '✅ DSH 任务完成',
    titles: { success: '✅ DSH 任务完成', failure: '⛔ DSH 会话终止' },
    fallback: '任务已完成',
  },
  terminal: {
    defaultTitle: '🖥️ DSH 持久终端已终止',
    titles: {
      success: '🖥️ DSH 持久终端已启动',
      failure: '🖥️ DSH 持久终端关闭失败',
      pending: '🖥️ DSH 持久终端正在关闭',
    },
    fallback: '持久终端状态已变化',
  },
  'approval-asked': {
    defaultTitle: '⏳ DSH 等待你的确认',
    fallback: '[工具]（等待你的确认）',
  },
  question: {
    defaultTitle: '❓ DSH 等待你的回答',
    fallback: '等待你的回答',
  },
  denied: {
    defaultTitle: '🚫 DSH 操作被自动拒绝',
    fallback: '操作未获批准',
  },
  'job-settled': {
    defaultTitle: '🧰 DSH 后台任务结束',
    fallback: '后台任务已结束',
  },
  'team-task': {
    defaultTitle: '🕒 DSH 团队任务待处理',
    titles: { success: '✅ DSH 团队任务已完成', pending: '🕒 DSH 团队任务待处理' },
    fallback: '团队任务状态已变化',
  },
  'compaction-end': {
    defaultTitle: '🗜️ DSH 上下文已压缩',
    fallback: '上下文已智能压缩',
  },
  'subagent-end': {
    defaultTitle: '🤖 DSH 后台子代理已完成',
    titles: {
      success: '🤖 DSH 后台子代理已完成',
      failure: '⏹️ DSH 后台子代理终止',
    },
    fallback: '子代理已完成',
  },
  'goal-changed': {
    defaultTitle: '🎯 DSH 目标状态已更新',
    titles: { success: '🎯 DSH 目标已完成', failure: '🎯 DSH 目标已阻塞' },
    fallback: '目标状态已变化',
  },
  schedule: {
    defaultTitle: '⏰ DSH 定时任务已启动',
    fallback: '定时任务已触发',
  },
  ralph: {
    defaultTitle: '🔁 DSH Ralph 循环',
    fallback: 'Ralph 循环状态已变化',
  },
  timeline: {
    defaultTitle: '📋 DSH 时间线',
    fallback: '时间线任务状态已变化',
  },
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are part of the run to collapse
const SPACE_RUN = /[\s\u0000-\u001f\u007f]+/g

/** Collapse every whitespace/control run to one space and trim the ends. */
export function normalizeText(value: string): string {
  return value.replace(SPACE_RUN, ' ').trim()
}

/** Keep enough normalized text to distinguish a full preview from a truncated one. */
function normalizedHead(value: string, max: number): string {
  // Two UTF-16 units per point, including one lookahead. Trimming can
  // remove at most one final space, leaving more than max code points.
  const width = (max + 1) * 2
  if (value.length <= width) return normalizeText(value)
  let head = ''
  for (let start = 0; start < value.length && head.length < width; start += width) {
    const chunk = value.slice(start, start + width).replace(SPACE_RUN, ' ')
    head += head === '' || head.endsWith(' ') ? chunk.trimStart() : chunk
  }
  return head.trimEnd()
}

/** Normalize a preview without transforming an entire long log first. */
export function normalizedPreview(value: string, max: number): string {
  if (max < 1) return ''
  return truncateCodePoints(normalizedHead(value, max), max)
}

function countCodePointsUpTo(value: string, limit: number): number {
  let count = 0
  for (const _point of value) {
    count += 1
    if (count === limit) break
  }
  return count
}

/**
 * Truncate to `max` Unicode code points, appending an ellipsis when cut.
 * Counting code points keeps a surrogate pair intact.
 */
export function truncateCodePoints(value: string, max: number): string {
  if (max < 1) return ''
  if (value.length <= max) return value
  const points: string[] = []
  for (const point of value) {
    if (points.length >= max) {
      points[max - 1] = '…'
      return points.join('')
    }
    points.push(point)
  }
  return value
}

/**
 * Build the v2 location prefix from real names only.
 *
 * The workspace is the short name of the directory the session runs in; the
 * session title comes from DSH's own title service. Either may be absent.
 */
export function locationPrefix(
  workspace: string | null,
  sessionTitle: string | null,
  max = Infinity,
): string {
  const root = workspace === null ? '' : normalizedHead(workspace, max)
  const title = sessionTitle === null ? '' : normalizedHead(sessionTitle, max)
  if (root.length > 0 && title.length > 0) return `${root}/${title}`
  return root.length > 0 ? root : title
}

/** A fixed, account-free notice; the source status never becomes notification copy. */
export function buildChatGptReloginNotice(): NotificationIntent {
  return {
    kind: CHATGPT_RELOGIN_KIND,
    title: '🔑 DSH ChatGPT账户 需要重新登录',
    body: '点击跳转dsh-chatgpt-sub重新绑定 ChatGPT 订阅',
    target: { kind: 'page', page: CHATGPT_SUB_PAGE },
  }
}

interface ConnectionStatus {
  readonly state: string
  readonly reason?: string | undefined
}

// Missing authorization also describes a new connector or a deliberate sign-out.
export function mcpFailureLabel({ state, reason }: ConnectionStatus): string | null {
  if (state === 'waiting-credentials') return '缺少凭据'
  if (state === 'waiting-authorization') {
    switch (reason) {
      case 'expired':
        return '授权已过期'
      case 'binding':
        return '授权与服务器不匹配'
      case 'scope':
        return '授权范围不足'
      case 'rejected':
        return '授权被拒绝'
      default:
        return null
    }
  }
  if (state !== 'failed') return null
  switch (reason) {
    case 'load':
      return '加载失败'
    case 'cleanup':
      return '连接清理失败'
    case 'unclosed-generation':
      return '上次连接未关闭'
    case 'gave-up':
      return '已达重试上限'
    case 'reconnect-disabled':
      return '连接失败，未开启自动重连'
    default:
      return '连接失败'
  }
}

/** A validated MCP key and fixed error category, never the upstream error text. */
export function buildMcpFailureNotice(
  name: string,
  status: ConnectionStatus,
): NotificationIntent | null {
  const label = mcpFailureLabel(status)
  if (label === null) return null
  return {
    kind: MCP_FAILURE_KIND,
    title: '⚠️ DSH MCP服务器无法连接',
    body: `${name}：${label}`,
    target: { kind: 'page', page: 'plugins' },
  }
}

/** Build the bounded intent for one event. */
export function buildNotification(event: NotificationEvent): NotificationIntent {
  const template = TEMPLATES[event.kind]
  const variant = event.variant ?? 'neutral'
  const limit = LIMITS.bodyCodePoints
  const detail = normalizedHead(event.detail ?? '', limit)
  const message = detail.length === 0 ? template.fallback : detail
  let prefix = locationPrefix(event.workspace ?? null, event.sessionTitle, limit)
  // Reserve up to half the body for the message, even with a very long location.
  if (prefix.length + 1 + message.length > limit && prefix.length >= limit / 2) {
    const reserve = countCodePointsUpTo(message, Math.floor(limit / 2))
    prefix = truncateCodePoints(prefix, limit - 1 - reserve)
  }
  const body = prefix.length === 0 ? message : `${prefix}:${message}`
  const target: ClickTarget =
    event.target ??
    (event.sessionId === null ? { kind: 'none' } : { kind: 'session', sessionId: event.sessionId })
  return {
    kind: event.kind,
    target,
    title: truncateCodePoints(
      template.titles?.[variant] ?? template.defaultTitle,
      LIMITS.titleCodePoints,
    ),
    body: truncateCodePoints(body, LIMITS.bodyCodePoints),
  }
}
