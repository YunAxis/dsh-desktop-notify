// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/** User-facing copy and status text for the plugin settings form. */

import { FIREFOX_NOTIFICATION_PREF } from '../shared/contract.ts'
import type { NotificationKind, SilenceMode } from '../shared/kinds.ts'
import type { LocalizedText } from './dsh-ctx.ts'
import type { PagePipelineSnapshot } from './page-pipeline.ts'
import type { PermissionState } from './permission-state.ts'

export const ACTIVE_INTEGRATIONS_LABEL: LocalizedText = {
  zh: '主动联动',
  en: 'Active integrations',
}

/** Only promise a return path where the local desktop lane can be used. */
export function desktopNativeHint(
  windowsDesktop: boolean,
  host: PagePipelineSnapshot['host'],
  enabled: boolean,
): LocalizedText | undefined {
  if (!windowsDesktop || host?.access !== 'local' || host.native === 'blocked') return
  if (enabled && host.native === 'unavailable')
    return {
      zh: '请检查「Windows 设置 → 系统 → 通知 → DeepSeek Harness」是否已开启。',
      en: 'Check Windows Settings → System → Notifications → DeepSeek Harness.',
    }
  return {
    zh: '开启后，即使已退出 DSH，也能从通知中心点击新发的提醒返回对应会话。',
    en: 'Enable this to reopen DSH at the right session from new notifications, even after quitting.',
  }
}

export const SETTINGS_COPY = {
  hostTitle: { zh: '宿主配置', en: 'Host settings' },
  hostBrowser: { zh: '浏览器通知管线总开关', en: 'Browser notification pipeline' },
  hostNative: { zh: '原生通知管线总开关', en: 'Native notification pipeline' },
  defaultFocusGateEnabled: {
    zh: '聚焦门控默认开启',
    en: 'Enable focus-based silencing by default',
  },
  followHost: { zh: '跟随宿主', en: 'Following host' },
  restoreHostDefault: { zh: '恢复宿主默认', en: 'Restore host default' },
  debug: { zh: '调试日志', en: 'Debug logging' },
  api: { zh: '对外 API', en: 'External API' },
  browserTitle: { zh: '当前浏览器配置', en: 'Current browser settings' },
  permission: { zh: '通知权限追踪', en: 'Notification permission' },
  permissionHelp: { zh: '处理方法', en: 'How to fix' },
  firefoxHelp: { zh: '手动设置方法', en: 'Manual setup help' },
  browserEnabled: { zh: '当前浏览器通知开关', en: 'Notifications in this browser' },
  kindTitle: { zh: '逐项通知配置', en: 'Per-notification settings' },
  focusGateEnabled: { zh: '当前浏览器总聚焦门控开关', en: 'Focus-based silencing in this browser' },
  pageOnly: { zh: '未保存，仅本页生效', en: 'Not saved, applies to this page only' },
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
  }
> = {
  granted: {
    label: '已授权',
    tone: 'ok',
    hint: '此授权只适用于当前浏览器配置和当前站点。',
  },
  denied: {
    label: '已被拒绝',
    tone: 'error',
    hint: '如需接收通知，请在地址栏的站点权限中允许通知，再回到此页面。',
  },
  default: {
    label: '未授权',
    tone: 'warn',
    hint: '通过按钮向当前浏览器申请站点通知权限。',
  },
  insecure: {
    label: '不安全上下文',
    tone: 'warn',
    hint: '局域网 HTTP 不支持浏览器通知。使用受信任的 HTTPS（可经反向代理），或通过 SSH 隧道从本机 localhost 访问。修改站点权限不会生效。',
  },
  unsupported: {
    label: '不支持',
    tone: 'error',
    hint: '此浏览器没有可用的通知接口。其他浏览器或宿主原生通知不受影响。',
  },
}

export const FIREFOX_MANUAL_HELP = `在当前 Firefox 的 about:config 中将 ${FIREFOX_NOTIFICATION_PREF} 设为 false 后重启。`
