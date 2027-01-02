// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import type { NativePipelineState } from '../shared/contract.ts'
import { desktopClickHint } from '../shared/desktop-click.ts'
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
  'home-screen': { zh: '请从主屏幕打开 DSH', en: 'Open DSH from the Home Screen' },
  checking: { zh: '正在连接浏览器通知管线', en: 'Connecting the browser notification pipeline' },
  offline: { zh: '浏览器通知连接中断', en: 'The browser notification stream is disconnected' },
  unconfirmed: {
    zh: '浏览器通知就绪状态尚未确认',
    en: 'Browser notification readiness has not been confirmed',
  },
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
  browserFirst: {
    zh: '优先使用页面通知。页面通知点正文',
    en: 'Page notifications preferred. Click the body of a page notification',
  },
  nativeFirst: { zh: '优先使用原生通知', en: 'Native notifications preferred' },
  hostBrowserOff: {
    zh: '宿主浏览器通知总开关已关闭',
    en: 'Browser notifications are off for all clients on this host',
  },
  browserOnly: { zh: '仅浏览器通知', en: 'Browser notifications only' },
  browserReady: { zh: '浏览器通知管线运行正常', en: 'The browser notification pipeline is ready' },
  nativeOnly: { zh: '仅原生通知', en: 'Native notifications only' },
  nativeOnlyUnchecked: {
    zh: '仅原生通知，尚未确认可用',
    en: 'Native notifications only, not yet checked',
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
  remote: { zh: '识别为远程访问', en: 'Remote access detected' },
  remoteNoPermission: {
    zh: '识别为远程访问但缺少浏览器通知权限，通知受限',
    en: 'Remote access detected, but browser notification permission is missing',
  },
  firefox: {
    zh: 'Firefox 点击跳转尚未验证',
    en: 'Firefox click navigation unverified',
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
}

function join(first: LocalizedText, second: LocalizedText): LocalizedText {
  return { zh: `${first.zh}，${second.zh}`, en: `${first.en}, ${second.en}` }
}

function browserLimit(state: PipelineIndicatorInput, browserOn: boolean): BrowserLimit | null {
  if (!browserOn) return 'host-off'
  if (!state.browserEnabled) return 'page-off'
  if (state.permission !== 'granted') return state.permission
  if (!state.page.browserReady) return 'not-ready'
  return state.page.connection === 'online' ? null : state.page.connection
}

function isPending(limit: BrowserLimit | null): boolean {
  return limit === 'checking' || limit === 'unconfirmed'
}

function remoteIndicator(limit: BrowserLimit | null): Indicator {
  if (limit === null) return { tone: 'ok', label: join(COPY.remote, COPY.browserReady) }
  if (limit === 'default' || limit === 'denied') {
    return {
      tone: 'error',
      label: COPY.remoteNoPermission,
    }
  }
  return {
    tone: isPending(limit) ? 'warn' : 'error',
    label: join(COPY.remote, BROWSER_LIMITS[limit]),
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
      }
    }
    return native === 'ready'
      ? { tone: 'ok', label: COPY.dual }
      : { tone: 'ok', label: COPY.browserReady }
  }
  const reason = NATIVE_LIMITS[native]
  const headline =
    limit === null
      ? native === 'unknown'
        ? COPY.browserReady
        : COPY.browserOnly
      : BROWSER_LIMITS[limit]
  return {
    tone: limit === null || isPending(limit) || native === 'unknown' ? 'warn' : 'error',
    label: join(headline, reason),
  }
}

const DESKTOP = {
  action: {
    zh: '点击会话通知正文可请求打开对应会话',
    en: 'Click the notification body to request its session',
  },
  button: {
    zh: '原生通知如有「打开会话」按钮，请点按钮，正文不定位会话',
    en: 'On native notifications, use “打开会话” (Open session) if shown. The body does not select a session',
  },
  window: { zh: '原生通知仅唤起窗口，不能定位会话', en: 'Native clicks can only raise the window' },
  display: { zh: '原生通知仅显示，不支持点击跳转', en: 'Native notifications are display-only' },
} satisfies Record<string, LocalizedText>

function desktopIndicator(
  limit: BrowserLimit | null,
  gesture: keyof typeof DESKTOP,
  checked: boolean,
): Indicator {
  const mode =
    limit === null
      ? gesture === 'action'
        ? COPY.nativeFirst
        : COPY.browserFirst
      : join(
          limit === 'host-off' ? COPY.hostBrowserOff : BROWSER_LIMITS[limit],
          checked ? COPY.nativeOnly : COPY.nativeOnlyUnchecked,
        )
  const hint = DESKTOP[gesture]
  return {
    tone: limit === null ? 'ok' : 'warn',
    label: { zh: `${mode.zh}。${hint.zh}。`, en: `${mode.en}. ${hint.en}.` },
  }
}

/** Diagnose this page without treating another page's location or focus as its own. */
export function pipelineIndicator(state: PipelineIndicatorInput): Indicator {
  const status = deliveryIndicator(state)
  if (!state.page.navigationFailed) return status
  return {
    tone: status.tone === 'ok' ? 'warn' : status.tone,
    label: join(
      {
        zh: '上次通知未能打开目标，请在 DSH 内手动选择',
        en: 'The last notification could not open its target. Select it manually in DSH',
      },
      status.label,
    ),
  }
}

function deliveryIndicator(state: PipelineIndicatorInput): Indicator {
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
  const host = page.host
  if (switches.nativeOn && host?.access === 'local' && page.connection === 'online') {
    const hint = desktopClickHint(host.native, host.desktopClick)
    if (hint) return desktopIndicator(limit, hint, host.native === 'ready')
  }
  const indicator =
    page.host?.access === 'remote'
      ? remoteIndicator(limit)
      : localOrUnknownIndicator(limit, switches.nativeOn ? (page.host?.native ?? 'unknown') : 'off')
  if (limit !== null || !state.firefoxClickUnverified) return indicator
  return {
    tone: 'warn',
    label: join(
      indicator.label === COPY.dual ? COPY.dualCanDisplay : indicator.label,
      COPY.firefox,
    ),
  }
}
