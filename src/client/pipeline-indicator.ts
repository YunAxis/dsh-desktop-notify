// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import type { NativePipelineState } from '../shared/contract.ts'
import type { LocalizedText } from './dsh-ctx.ts'
import type { PagePipelineSnapshot } from './page-pipeline.ts'
import type { PermissionState } from './permission-state.ts'

type Tone = 'ok' | 'warn' | 'error'

export const PIPELINE_TONE_LABELS = {
  ok: { zh: '正常', en: 'Normal' },
  warn: { zh: '受限', en: 'Limited' },
  error: { zh: '阻塞', en: 'Blocked' },
} satisfies Record<Tone, LocalizedText>

const BROWSER_LIMITS = {
  'host-off': { zh: '浏览器通知管线关闭', en: 'The browser notification pipeline is off' },
  'page-off': { zh: '当前浏览器通知开关关闭', en: 'Notifications are off in this browser' },
  default: {
    zh: '未授权浏览器通知权限，此浏览器不可接收通知',
    en: 'Notification permission has not been granted in this browser',
  },
  denied: { zh: '浏览器通知权限已被拒绝', en: 'This browser has blocked notification permission' },
  insecure: {
    zh: '当前连接不安全，浏览器通知不可用',
    en: 'The connection is not secure enough for browser notifications',
  },
  unsupported: { zh: '当前浏览器不支持通知', en: 'This browser does not support notifications' },
  checking: { zh: '正在连接浏览器通知管线', en: 'Connecting the browser notification pipeline' },
  offline: { zh: '浏览器通知连接中断', en: 'The browser notification stream is disconnected' },
  'not-ready': {
    zh: '当前浏览器暂时无法显示通知',
    en: 'This browser temporarily cannot show notifications',
  },
} satisfies Record<string, LocalizedText>

type BrowserLimit = keyof typeof BROWSER_LIMITS

const COPY = {
  checking: {
    zh: '宿主通知配置尚未确认',
    en: 'Host notification settings have not been confirmed',
  },
  bothOff: { zh: '双线开关关闭，无法接收通知', en: 'Both notification pipelines are off' },
  dual: { zh: '通知管线双线运行正常', en: 'Both notification pipelines are ready' },
  dualCanDisplay: { zh: '浏览器和原生通知均可用', en: 'Both pipelines can display notifications' },
  browserOnly: { zh: '仅浏览器通知', en: 'Browser notifications only' },
  browserReady: { zh: '浏览器通知管线运行正常', en: 'The browser notification pipeline is ready' },
  nativeOnly: { zh: '仅原生通知', en: 'Native notifications only' },
  nativeOnlyUnchecked: {
    zh: '仅原生通知，尚未确认可用',
    en: 'Native notifications only, not yet checked',
  },
  nativeCheckHint: {
    zh: '原生后备在首次使用时才会检查系统通知能力。',
    en: 'The host checks system notification capability on the first use of native fallback.',
  },
  nativeOff: { zh: '原生通知管线关闭', en: 'The native notification pipeline is off' },
  nativeBlocked: { zh: '宿主原生后备受限', en: 'Host-native fallback is restricted' },
  nativeUnavailable: {
    zh: '原生通知后端不可用',
    en: 'The native notification backend is unavailable',
  },
  hostUnknown: {
    zh: '原生后备状态尚未确认',
    en: 'Native fallback has not been confirmed',
  },
  nativeBlockedHint: {
    zh: '宿主只有在确认仅本机访问时才允许原生后备。',
    en: 'Native fallback is allowed only when the host confirms local-only access.',
  },
  remote: { zh: '识别为远程访问', en: 'Remote access detected' },
  remoteNoPermission: {
    zh: '识别为远程访问但缺少浏览器通知权限，通知受限',
    en: 'Remote access detected, but browser notification permission is missing',
  },
  noNativeFallback: {
    zh: '不会回退到宿主原生通知。',
    en: 'No fallback to native notifications on the host.',
  },
  applyPermission: { zh: '可在下方申请通知权限。', en: 'Request notification permission below.' },
  unblockPermission: {
    zh: '通知权限已被拒绝，可在浏览器的站点权限中调整。',
    en: 'Permission was denied. It can be changed in your browser’s site settings.',
  },
  firefox: {
    zh: 'Windows Firefox 通知点击跳转尚未验证。',
    en: 'Notification click navigation in Firefox on Windows has not been verified.',
  },
} satisfies Record<string, LocalizedText>

export interface PipelineIndicatorInput {
  readonly switches: { readonly browserOn: boolean; readonly nativeOn: boolean } | null
  readonly permission: PermissionState
  readonly browserEnabled: boolean
  readonly page: PagePipelineSnapshot
  readonly firefoxClickUnverified: boolean
}

interface Indicator {
  readonly tone: Tone
  readonly label: LocalizedText
  readonly detail?: LocalizedText
}

function join(first: LocalizedText, second: LocalizedText): LocalizedText {
  return { zh: `${first.zh}，${second.zh}`, en: `${first.en}, ${second.en}` }
}

function joinSentences(first: LocalizedText, second: LocalizedText): LocalizedText {
  return { zh: `${first.zh}${second.zh}`, en: `${first.en} ${second.en}` }
}

function browserLimit(state: PipelineIndicatorInput, browserOn: boolean): BrowserLimit | null {
  if (!browserOn) return 'host-off'
  if (!state.browserEnabled) return 'page-off'
  if (state.permission !== 'granted') return state.permission
  if (!state.page.browserReady) return 'not-ready'
  return state.page.connection === 'online' ? null : state.page.connection
}

function remoteIndicator(limit: BrowserLimit | null): Indicator {
  if (limit === null) return { tone: 'ok', label: join(COPY.remote, COPY.browserReady) }
  if (limit === 'default' || limit === 'denied') {
    return {
      tone: 'error',
      label: COPY.remoteNoPermission,
      detail: joinSentences(
        COPY.noNativeFallback,
        limit === 'default' ? COPY.applyPermission : COPY.unblockPermission,
      ),
    }
  }
  return {
    tone: limit === 'checking' ? 'warn' : 'error',
    label: join(COPY.remote, BROWSER_LIMITS[limit]),
    detail: COPY.noNativeFallback,
  }
}

type NativeLane = NativePipelineState | 'off' | 'unknown'

const NATIVE_LIMITS = {
  off: COPY.nativeOff,
  blocked: COPY.nativeBlocked,
  unavailable: COPY.nativeUnavailable,
  unknown: COPY.hostUnknown,
}

function localOrUnknownIndicator(limit: BrowserLimit | null, native: NativeLane): Indicator {
  if (native === 'ready' || native === 'unchecked') {
    if (limit !== null) {
      return {
        tone: 'warn',
        label: join(
          BROWSER_LIMITS[limit],
          native === 'ready' ? COPY.nativeOnly : COPY.nativeOnlyUnchecked,
        ),
        ...(native === 'unchecked' ? { detail: COPY.nativeCheckHint } : {}),
      }
    }
    return native === 'ready'
      ? { tone: 'ok', label: COPY.dual }
      : { tone: 'ok', label: COPY.browserReady, detail: COPY.nativeCheckHint }
  }
  const reason = NATIVE_LIMITS[native]
  const headline =
    limit === null
      ? native === 'unknown'
        ? COPY.browserReady
        : COPY.browserOnly
      : BROWSER_LIMITS[limit]
  return {
    tone: limit === null || limit === 'checking' || native === 'unknown' ? 'warn' : 'error',
    label: join(headline, reason),
    ...(native === 'blocked' ? { detail: COPY.nativeBlockedHint } : {}),
  }
}

/** Diagnose this page without treating another page's location or focus as its own. */
export function pipelineIndicator(state: PipelineIndicatorInput): Indicator {
  const { switches, page } = state
  if (switches === null) {
    // Configuration loading must not hide a confirmed, page-specific blocker.
    const knownLimit = browserLimit(state, true)
    return page.host?.access === 'remote' && knownLimit !== null && knownLimit !== 'checking'
      ? remoteIndicator(knownLimit)
      : { tone: 'warn', label: COPY.checking }
  }
  if (!switches.browserOn && !switches.nativeOn) return { tone: 'error', label: COPY.bothOff }

  const limit = browserLimit(state, switches.browserOn)
  const indicator =
    page.host?.access === 'remote'
      ? remoteIndicator(limit)
      : localOrUnknownIndicator(limit, switches.nativeOn ? (page.host?.native ?? 'unknown') : 'off')
  if (limit !== null || !state.firefoxClickUnverified) return indicator
  return {
    ...indicator,
    tone: 'warn',
    label: indicator.label === COPY.dual ? COPY.dualCanDisplay : indicator.label,
    detail:
      indicator.detail === undefined ? COPY.firefox : joinSentences(indicator.detail, COPY.firefox),
  }
}
