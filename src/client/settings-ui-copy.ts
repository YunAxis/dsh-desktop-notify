// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/** User-facing copy and status text for the plugin settings form. */

import { FIREFOX_NOTIFICATION_PREF } from '../shared/contract.ts'
import type { NotificationKind, SilenceMode } from '../shared/kinds.ts'
import type { LocalizedText } from './dsh-ctx.ts'
import type { PermissionState } from './permission-state.ts'
import type { FirefoxCompatibility } from './settings-ui-model.ts'

export const ACTIVE_INTEGRATIONS_LABEL: LocalizedText = {
  zh: '主动联动',
  en: 'Active integrations',
}

export const SETTINGS_COPY = {
  indicatorHint: {
    zh: '仅显示当前浏览器的通知前提，不检测实际弹窗、跳转或窗口置前。',
    en: 'Shows prerequisites for this browser, not whether a notification appeared, opened its target, or brought the window to the front.',
  },
  hostTitle: { zh: '宿主配置', en: 'Host settings' },
  hostHint: {
    zh: '管线开关对整个 DSH 宿主生效。原生后备仅用于本机访问；观察到远程访问后，即使本机也有页面，远程浏览器通知失败不会回退到宿主原生通知。',
    en: 'The pipeline switches apply to the entire DSH host. Native fallback is local only. After remote access is observed, a remote browser failure never falls back to the host, even if a local page is open.',
  },
  hostBrowser: { zh: '浏览器通知管线总开关', en: 'Browser notification pipeline' },
  hostNative: { zh: '原生通知管线总开关', en: 'Native notification pipeline' },
  debug: { zh: '调试日志', en: 'Debug logging' },
  api: { zh: '对外 API', en: 'External API' },
  browserTitle: { zh: '当前浏览器配置', en: 'Current browser settings' },
  browserHint: {
    zh: '浏览器开关仅作用于当前浏览器的此站点。浏览器接收新提醒时须保留 DSH 页面。',
    en: 'Browser switches apply only to this site in this browser. Keep a DSH page open to receive new notifications here.',
  },
  permission: { zh: '通知权限追踪', en: 'Notification permission' },
  browserEnabled: { zh: '当前浏览器通知开关', en: 'Notifications in this browser' },
  kindTitle: { zh: '逐项通知配置', en: 'Per-notification settings' },
  kindScope: {
    zh: '下方逐项设置保存在当前 DSH 配置档案，换用浏览器仍然生效。',
    en: 'The settings below are saved in this DSH profile and apply when you switch browsers.',
  },
  kindReadOnly: {
    zh: '当前无法编辑逐项设置。',
    en: 'Per-notification settings cannot be edited here right now.',
  },
  focusGateEnabled: { zh: '当前浏览器总聚焦门控开关', en: 'Focus-based silencing in this browser' },
  focusGateHint: {
    zh: '开启时按逐项静默档判断聚焦时是否静默；关闭后，此浏览器的聚焦状态不再触发静默。',
    en: 'When on, each notification type’s silence mode determines whether focus silences it. When off, focus in this browser no longer silences notifications.',
  },
  pageOnly: {
    zh: '浏览器未能保存；本次更改仅在当前页面生效。',
    en: 'Could not save in this browser. This change only applies to the current page.',
  },
} satisfies Record<string, LocalizedText>

type KindText = string | LocalizedText

export const KIND_LABELS: Record<NotificationKind, KindText> = {
  startup: '插件启动简报',
  'turn-end': '会话任务',
  terminal: '持久终端',
  'approval-asked': '审批请求',
  question: '等待回答',
  denied: '操作被拒绝',
  'job-settled': '后台任务',
  'team-task': '团队任务',
  'compaction-end': '上下文压缩',
  'subagent-end': '子代理',
  'goal-changed': '目标状态',
  schedule: '定时任务',
  ralph: { zh: 'Ralph 循环', en: 'Ralph loop' },
  timeline: { zh: '时间线', en: 'Timeline' },
}

export const KIND_HINTS: Record<NotificationKind, KindText> = {
  startup: '插件加载简报，打开侧边栏插件页',
  'turn-end': '一轮回复结束',
  terminal: '持久终端启动或终止',
  'approval-asked': '有工具操作等待你批准',
  question: '需要你回答提问时',
  denied: '操作未获批准，含自动拒绝',
  'job-settled': '后台命令或任务结算',
  'team-task': '共享任务状态变化',
  'compaction-end': '上下文压缩完成',
  'subagent-end': '子代理运行结束',
  'goal-changed': '目标完成或阻塞',
  schedule: '定时任务被触发',
  ralph: { zh: '循环开始、每轮结束、循环结束', en: 'Loop start, end of each round, and loop end' },
  timeline: {
    zh: '整条时间线完成或受阻，以及任务完成、阻塞、解除阻塞、暂停或继续',
    en: 'Plan completion or blocking, and task completion, blocking, unblocking, pausing, or resuming',
  },
}

export const SILENCE_LABELS: Record<SilenceMode, string> = {
  session: '聚焦对应会话时静默',
  tab: '聚焦DSH页面时静默',
  never: '从不静默',
}

export const SILENCE_OPTIONS: readonly { readonly value: SilenceMode; readonly label: string }[] = [
  { value: 'session', label: SILENCE_LABELS.session },
  { value: 'tab', label: SILENCE_LABELS.tab },
  { value: 'never', label: SILENCE_LABELS.never },
]

type Tone = 'ok' | 'warn' | 'error'

export const PERMISSION_STATUS: Record<
  PermissionState,
  {
    readonly label: string
    readonly tone: Tone
    readonly hint: string
    readonly summary: LocalizedText
  }
> = {
  granted: {
    label: '已授权',
    tone: 'ok',
    hint: '此授权只适用于当前浏览器配置和当前站点。',
    summary: { zh: '当前浏览器已授权', en: 'This browser has granted permission' },
  },
  denied: {
    label: '已被拒绝',
    tone: 'error',
    hint: '如需接收通知，请在地址栏的站点权限中允许通知，再回到此页面。',
    summary: { zh: '当前浏览器拒绝了通知权限', en: 'This browser blocked notifications' },
  },
  default: {
    label: '未授权',
    tone: 'warn',
    hint: '通过按钮向当前浏览器申请站点通知权限。',
    summary: { zh: '当前浏览器尚未授权', en: 'This browser has not granted permission' },
  },
  insecure: {
    label: '不安全上下文',
    tone: 'warn',
    hint: '局域网 HTTP 不支持浏览器通知。使用受信任的 HTTPS（可经反向代理），或通过 SSH 隧道从本机 localhost 访问。修改站点权限不会生效。',
    summary: {
      zh: '此页面无法接收：当前连接不安全',
      en: 'This page cannot receive notifications over an insecure connection',
    },
  },
  unsupported: {
    label: '不支持',
    tone: 'error',
    hint: '此浏览器没有可用的通知接口。其他浏览器或宿主原生通知不受影响。',
    summary: { zh: '当前浏览器不支持通知', en: 'This browser does not support notifications' },
  },
}

export const FIREFOX_MANAGED_HELP =
  '修改宿主选定的 Firefox 配置（通常是默认配置，不一定是当前配置）。只请求关闭 Firefox 窗口并尝试重开一个 DSH 入口；其他网页由 Firefox 按自身设置恢复。'

export const FIREFOX_MANUAL_HELP = `宿主无法管理此 Firefox。若通知点击无法返回 DSH，可在当前 Firefox 配置的 about:config 中将 ${FIREFOX_NOTIFICATION_PREF} 设为 false 后重启。此设置用于修复跳转，不保证窗口置前。`

/** Report known prerequisites without inferring that the OS displayed a notification. */
export function browserStatus(
  permission: PermissionState,
  hostBrowser: boolean | null,
  browserEnabled: boolean,
  firefox: FirefoxCompatibility,
): { readonly label: LocalizedText; readonly tone: Tone } {
  if (!browserEnabled) {
    return {
      label: { zh: '当前浏览器通知已关闭', en: 'Notifications are off in this browser' },
      tone: 'warn',
    }
  }
  const status = PERMISSION_STATUS[permission]
  if (permission !== 'granted') return { label: status.summary, tone: status.tone }
  if (hostBrowser === null) {
    return {
      label: {
        zh: '已授权；宿主配置尚未读取',
        en: 'Permission granted; host settings unavailable',
      },
      tone: 'warn',
    }
  }
  if (!hostBrowser) {
    return {
      label: {
        zh: '已授权；宿主浏览器通知已关闭',
        en: 'Permission granted; the host browser notification pipeline is off',
      },
      tone: 'warn',
    }
  }
  if (firefox !== 'not-applicable') {
    return {
      label: {
        zh: '已开启并授权；Firefox 通知点击尚未验证',
        en: 'Enabled and permitted; Firefox notification clicks are unverified',
      },
      tone: 'warn',
    }
  }
  return {
    label: {
      zh: '宿主与当前浏览器均已开启通知，当前浏览器已授权',
      en: 'Browser pipeline on; notifications enabled and permitted in this browser',
    },
    tone: 'ok',
  }
}
