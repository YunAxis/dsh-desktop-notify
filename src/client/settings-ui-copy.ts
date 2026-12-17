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

export const ACTIVE_INTEGRATIONS_HINT: LocalizedText = {
  zh: '控制桌面通知主动接入其他插件的可选联动。关闭后，不影响 DSH 自身事件的通知或对外 API。',
  en: 'Controls optional integrations that Desktop Notify initiates with other plugins. Turning this off does not affect built-in DSH notifications or the external API.',
}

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
  { readonly label: string; readonly tone: Tone; readonly hint: string; readonly summary: string }
> = {
  granted: {
    label: '已授权',
    tone: 'ok',
    hint: '此授权只适用于当前浏览器配置和当前站点。',
    summary: '当前浏览器已授权',
  },
  denied: {
    label: '已被拒绝',
    tone: 'error',
    hint: '如需接收通知，请在地址栏的站点权限中允许通知，再回到此页面。',
    summary: '当前浏览器拒绝了通知权限',
  },
  default: {
    label: '未授权',
    tone: 'warn',
    hint: '通过按钮向当前浏览器申请站点通知权限。',
    summary: '当前浏览器尚未授权',
  },
  insecure: {
    label: '不安全上下文',
    tone: 'warn',
    hint: '局域网 HTTP 不支持浏览器通知。使用受信任的 HTTPS（可经反向代理），或通过 SSH 隧道从本机 localhost 访问。修改站点权限不会生效。',
    summary: '此页面无法接收：当前连接不安全',
  },
  unsupported: {
    label: '不支持',
    tone: 'error',
    hint: '此浏览器没有可用的通知接口。其他浏览器或宿主原生通知不受影响。',
    summary: '当前浏览器不支持通知',
  },
}

export const FIREFOX_MANAGED_HELP =
  '修改宿主选定的 Firefox 配置（通常是默认配置，不一定是当前配置）。只请求关闭 Firefox 窗口并尝试重开一个 DSH 入口；其他网页由 Firefox 按自身设置恢复。'

export const FIREFOX_MANUAL_HELP = `宿主无法管理此 Firefox。若通知点击无法返回 DSH，可在当前 Firefox 配置的 about:config 中将 ${FIREFOX_NOTIFICATION_PREF} 设为 false 后重启。此设置用于修复跳转，不保证窗口置前。`

/** Report prerequisites without inferring that the OS displayed a notification. */
export function browserStatus(
  permission: PermissionState,
  hostBrowser: boolean | null,
  firefox: FirefoxCompatibility,
): { readonly label: string; readonly tone: Tone } {
  const status = PERMISSION_STATUS[permission]
  if (permission !== 'granted') return { label: status.summary, tone: status.tone }
  if (hostBrowser === null) return { label: '已授权；宿主配置尚未读取', tone: 'warn' }
  if (!hostBrowser) return { label: '已授权；宿主浏览器通知已关闭', tone: 'warn' }
  if (firefox !== 'not-applicable')
    return { label: '已授权；Firefox 通知点击尚未验证', tone: 'warn' }
  return { label: '宿主已开启浏览器通知，当前浏览器已授权', tone: 'ok' }
}
