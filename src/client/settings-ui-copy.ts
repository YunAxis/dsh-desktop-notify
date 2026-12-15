// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/** User-facing copy and status text for the plugin settings form. */

import type { NotificationKind, SilenceMode } from '../shared/kinds.ts'
import type { PermissionState } from './permission-prompt.ts'

export const KIND_LABELS: Record<NotificationKind, string> = {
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
}

export const KIND_HINTS: Record<NotificationKind, string> = {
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

export function permissionText(state: PermissionState): string {
  switch (state) {
    case 'granted':
      return '已开启'
    case 'denied':
      return '浏览器已拒绝通知权限；请在站点权限中允许'
    case 'default':
      return '尚未申请通知权限'
    case 'insecure':
      return '当前页面不是安全上下文；通知权限只在 HTTPS 或 localhost 下开放，修改站点权限不会生效'
    case 'unsupported':
      return '当前浏览器不支持通知'
  }
}

export function permissionLabel(state: PermissionState): string {
  switch (state) {
    case 'granted':
      return '已授权'
    case 'denied':
      return '已被拒绝'
    case 'default':
      return '未授权'
    case 'insecure':
      return '不安全上下文'
    case 'unsupported':
      return '不支持'
  }
}

export function permissionTone(state: PermissionState): 'ok' | 'warn' | 'error' {
  switch (state) {
    case 'granted':
      return 'ok'
    case 'default':
    case 'insecure':
      return 'warn'
    case 'denied':
    case 'unsupported':
      return 'error'
  }
}

/** 浏览器通知因权限不可用时给出的原因；区分用户/策略拒绝、非安全上下文与不支持的浏览器。 */
export function permissionBlockedText(state: Exclude<PermissionState, 'granted'>): string {
  switch (state) {
    case 'denied':
      return '通知权限已被拒绝，浏览器通知不可用'
    case 'default':
      return '通知权限尚未申请，浏览器通知不可用'
    case 'insecure':
      return '当前页面不是安全上下文，浏览器通知不可用'
    case 'unsupported':
      return '当前浏览器不支持通知'
  }
}

export interface ChannelStatusInput {
  readonly permission: PermissionState
  readonly firefoxGate: boolean
  readonly browserOn: boolean
  readonly nativeOn: boolean
}

export function channelTone(state: ChannelStatusInput): 'ok' | 'warn' | 'error' {
  const blocked = state.permission !== 'granted' || state.firefoxGate
  if (blocked) return 'warn'
  if (state.browserOn && state.nativeOn) return 'ok'
  if (state.browserOn || state.nativeOn) return 'warn'
  return 'error'
}

export function channelLabel(state: ChannelStatusInput): string {
  if (state.permission !== 'granted') return permissionBlockedText(state.permission)
  if (state.firefoxGate) return 'Firefox 兼容性未完成，禁用浏览器通知'
  if (state.browserOn && state.nativeOn) return '双通知管线运行正常'
  if (state.browserOn) return '仅浏览器通知，网页关闭后无通知'
  if (state.nativeOn) return '仅原生通知无精确跳转'
  return '通知通道已全部关闭'
}
