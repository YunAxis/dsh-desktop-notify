// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/** User-facing copy and status text for the plugin settings form. */

import { FIREFOX_NOTIFICATION_PREF } from '../shared/contract.ts'
import type { NotificationKind, SilenceMode } from '../shared/kinds.ts'
import type { BROWSER_SOUNDS } from './browser-preferences.ts'
import type { LocalizedText } from './dsh-ctx.ts'
import type { PagePipelineSnapshot } from './page-pipeline.ts'
import type { PermissionState } from './permission-state.ts'
import { mobilePlatform } from './web-notifications.ts'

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
    zh: 'Windows 激活组件可用时，退出 DSH 后仍可在通知中心点击新发的会话提醒，最长保留 72 小时。',
    en: 'With Windows activation available, new session notifications can reopen DSH for up to 72 hours after delivery.',
  }
}

export const SETTINGS_COPY = {
  hostTitle: { zh: '宿主配置', en: 'Host settings' },
  hostBrowser: { zh: '浏览器通知管线总开关', en: 'Browser notification pipeline' },
  hostNative: { zh: '原生通知管线总开关', en: 'Native notification pipeline' },
  experimentalNativeJump: {
    zh: '实验性原生通知精确跳转',
    en: 'Experimental precise navigation from native notifications',
  },
  nativeJumpInfo: { zh: '跳转说明', en: 'Navigation details' },
  nativeJumpHelp: {
    zh: '仅限 Windows 本机网页和安装在 Program Files 中的 Chrome 或 Firefox。点击后通过 UI Automation 选择已有标签，标题会短暂显示随机标记。关闭页面、重连、切窗或通知过期会导致跳转失效。',
    en: 'For local Windows web sessions in Chrome or Firefox installed under Program Files. UI Automation selects an existing tab using a brief random title marker. Closing, reconnecting, switching windows or expiration can prevent navigation.',
  },
  defaultFocusGateEnabled: {
    zh: '聚焦门控默认开关',
    en: 'Default focus-based silencing',
  },
  followHost: { zh: '跟随宿主', en: 'Following host' },
  restoreHostDefault: { zh: '恢复宿主默认', en: 'Restore host default' },
  debug: { zh: '调试日志', en: 'Debug logging' },
  api: { zh: '对外 API', en: 'External API' },
  browserTitle: { zh: '当前浏览器配置', en: 'Current browser settings' },
  permission: { zh: '通知权限追踪', en: 'Notification permission' },
  permissionHelp: { zh: '处理方法', en: 'How to fix' },
  systemHelp: { zh: '系统权限说明', en: 'System permissions' },
  firefoxHelp: { zh: '手动设置方法', en: 'Manual setup help' },
  browserEnabled: { zh: '当前浏览器通知开关', en: 'Notifications in this browser' },
  kindTitle: { zh: '逐项通知配置', en: 'Per-notification settings' },
  focusGateEnabled: { zh: '当前浏览器总聚焦门控开关', en: 'Focus-based silencing in this browser' },
  sound: { zh: '浏览器通知声音', en: 'Browser notification sound' },
  soundHint: {
    zh: '收到通知时，浏览器确认系统提示音已静音后才播放所选声音。无法确认或自动播放受限时，可能只有系统音或无声。',
    en: 'Plays after the browser confirms the system chime is muted. Otherwise, or if autoplay is blocked, you may hear the system chime or no sound.',
  },
  chooseSound: { zh: '自定义', en: 'Import' },
  replaceSound: { zh: '更换', en: 'Replace' },
  importing: { zh: '读取中…', en: 'Importing…' },
  importHint: {
    zh: '选择不超过 1 MiB 的本地音频，保留前 3 秒。切换到其他声音会清除自定义铃声。',
    en: 'Choose local audio up to 1 MiB. Keeps the first 3 seconds. Choosing another sound removes this clip.',
  },
  importFailed: {
    zh: '无法读取，请选择不超过 1 MiB、浏览器支持的音频',
    en: 'Choose a supported audio file up to 1 MiB.',
  },
  preview: { zh: '试听', en: 'Preview' },
  previewFailed: {
    zh: '试听失败，请检查站点声音权限',
    en: 'Preview failed. Check site audio permissions.',
  },
  pageOnly: { zh: '未保存，仅本页生效', en: 'Not saved, applies to this page only' },
} satisfies Record<string, LocalizedText>

export const SOUND_LABELS: Record<(typeof BROWSER_SOUNDS)[number] | 'custom', LocalizedText> = {
  silent: { zh: '静音', en: 'Silent' },
  system: { zh: '跟随系统', en: 'System default' },
  bell: { zh: '叮咚', en: 'Ding Dong' },
  drop: { zh: '水珠', en: 'Droplets' },
  knock: { zh: '轻叩', en: 'Soft Tap' },
  halo: { zh: '星落', en: 'Stardust' },
  pulse: { zh: '雀跃', en: 'Skip' },
  air: { zh: '月光', en: 'Moonlight' },
  custom: { zh: '自定义铃声', en: 'Custom sound' },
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

export const MAC_DESKTOP_HELP =
  '请在 macOS「系统设置 → 通知」中允许 DeepSeek Harness 发送通知，并检查专注模式。DSH 内的授权状态无法反映系统是否允许横幅。'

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
    get hint() {
      return mobilePlatform() === 'ios'
        ? '请在「设置 → 通知」中选择主屏幕上的 DSH，开启「允许通知」，再返回 DSH。'
        : '请在浏览器的站点权限和系统通知设置中允许通知，再回到此页面。'
    },
  },
  'home-screen': {
    label: '需从主屏幕打开',
    tone: 'warn',
    hint: '在 iOS 或 iPadOS 16.4 及以上版本，用 Safari 打开 DSH，点「分享」→「添加到主屏幕」。从主屏幕打开 DSH，登录后点「申请授权」。',
  },
  default: {
    label: '未授权',
    tone: 'warn',
    hint: '通过按钮向当前浏览器申请站点通知权限。',
  },
  insecure: {
    label: '不安全上下文',
    tone: 'warn',
    get hint() {
      return mobilePlatform()
        ? '局域网 HTTP 不支持浏览器通知。请用受信任的 HTTPS 地址访问远程 DSH。'
        : '局域网 HTTP 不支持浏览器通知。使用受信任的 HTTPS（可经反向代理），或通过 SSH 隧道从本机 localhost 访问。修改站点权限不会生效。'
    },
  },
  unsupported: {
    label: '不支持',
    tone: 'error',
    hint: '此浏览器没有可用的通知接口。其他浏览器或宿主原生通知不受影响。',
  },
}

export const FIREFOX_MANUAL_HELP = [
  '建议保留默认值 true。若会话已切换但窗口仍在后台，请先恢复默认模式，保留 Windows 前台授权传递。',
  `仅当点击通知没有触发跳转时，才尝试在接收端 Firefox 的 about:config 中将 ${FIREFOX_NOTIFICATION_PREF} 设为 false。完全退出后重启，用新通知测试。无改善请恢复 true。`,
  '如果 user.js 中也设置了此项，请在对应配置中修改，否则重启会覆盖手动选择。',
].join('\n')
