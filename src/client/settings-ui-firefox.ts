// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * Firefox compatibility preference state for the settings form.
 *
 * An operation is available only after a fresh status read in this view.
 * This snapshot describes the host-selected profile, not the running browser.
 */

import type { FirefoxPrefSnapshot } from '../shared/contract.ts'
import { changeFirefoxPref, isFirefoxOnWindows, readFirefoxPref } from './firefox-pref.ts'
import type { ReactLike } from './settings-ui-types.ts'

interface ViewLifetime {
  ready: boolean
  pending: boolean
}

export interface FirefoxPrefState {
  readonly firefox: FirefoxPrefSnapshot | null
  readonly busy: boolean
  readonly error: string | null
  readonly toggle: () => void
}

export function firefoxStatus(firefox: FirefoxPrefSnapshot | null): {
  readonly label: string
  readonly tone: 'ok' | 'warn' | 'error'
} {
  if (firefox === null) return { label: '读取中…', tone: 'warn' }
  switch (firefox.reason) {
    case 'not-windows':
      return { label: '当前主机不是 Windows', tone: 'warn' }
    case 'remote':
      return { label: '当前连接不能管理宿主 Firefox', tone: 'warn' }
    case 'no-profile':
      return { label: '未找到默认配置', tone: 'warn' }
    case 'default-profile-outside-root':
      return { label: '默认配置位于 Firefox 目录之外，已拒绝写入其他配置', tone: 'warn' }
    case 'default-profile-unavailable':
      return { label: '默认配置目录缺失或无法解析，已拒绝写入其他配置', tone: 'warn' }
    case 'user-js-symlink':
      return { label: '符号链接，无法自动写入', tone: 'warn' }
    case 'user-js-unreadable':
      return { label: '配置不可安全读取', tone: 'error' }
    case 'user-js-conflict':
      return { label: 'user.js 存在自定义设置，请手动检查', tone: 'warn' }
    case null:
      break
  }
  if (firefox.available && firefox.writable) {
    return firefox.configured
      ? { label: '宿主配置使用兼容模式，可能影响前台切换', tone: 'warn' }
      : { label: '宿主配置使用默认模式（推荐）', tone: 'ok' }
  }
  return { label: '不可用', tone: 'error' }
}

function firefoxToggleAction(options: {
  readonly firefox: FirefoxPrefSnapshot
  readonly setFirefox: (next: FirefoxPrefSnapshot) => void
  readonly setBusy: (busy: boolean) => void
  readonly setError: (message: string | null) => void
  readonly lifetime: { readonly current: ViewLifetime | null }
}): () => void {
  return () => {
    const active = options.lifetime.current
    if (!active?.ready || active.pending) return
    const action = options.firefox.configured ? 'revert' : 'set'
    const verb = action === 'set' ? '启用兼容模式（false）' : '恢复默认模式（true）'
    const confirmText = [
      action === 'set'
        ? '仅在点击没有触发会话跳转时尝试。兼容模式可能导致窗口只在任务栏闪烁。'
        : '恢复 Firefox 通知服务的前台授权传递。',
      `将在宿主选定的 Firefox 配置中通过 user.js ${verb}。该配置可能和当前页面使用的配置不同。`,
      '将关闭 DSH 宿主设备上的所有 Firefox 窗口并尝试重启，未保存的内容可能丢失。',
      '插件只尝试重新打开一个 DSH 入口。其他网页能否恢复由 Firefox 自身设置决定。继续？',
    ].join('\n')
    if (!window.confirm(confirmText) || options.lifetime.current !== active) return
    const reopenUrl = `${window.location.origin}/`
    active.pending = true
    options.setBusy(true)
    options.setError(null)
    const finish = (): boolean => {
      if (options.lifetime.current !== active) return false
      active.pending = false
      options.setBusy(false)
      return true
    }
    void changeFirefoxPref(action, true, reopenUrl).then(
      (next) => {
        if (!finish()) return
        if (next === null) {
          options.setError('请求中断；若 Firefox 已重启，请刷新页面确认状态。')
          return
        }
        options.setFirefox(next)
        active.ready = next.local && next.writable
        if (!next.local) {
          options.setError('当前连接不能管理宿主 Firefox；配置未改。')
        } else if (next.restart === 'no-profile') {
          options.setError('未找到可用的 Firefox 配置，未重启。')
        } else if (!next.writable) {
          options.setError('无法确认宿主 Firefox 的配置已写入，请检查并手动处理。')
        } else if (next.restart === 'failed') {
          options.setError('已写入，但自动重启 Firefox 失败，请关闭所有 Firefox 窗口后手动重启。')
        } else if (next.restart === 'unsupported') {
          options.setError('已写入，当前平台需手动重启 Firefox。')
        }
      },
      () => {
        if (finish()) options.setError('写入 Firefox 配置失败。')
      },
    )
  }
}

/** Obtain an actionable host status only for the open settings view. */
export function useFirefoxPref(React: ReactLike, visible: boolean): FirefoxPrefState {
  const [firefox, setFirefox] = React.useState<FirefoxPrefSnapshot | null>(null)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const lifetime = React.useRef<ViewLifetime | null>(null)

  React.useEffect(() => {
    if (!visible || !isFirefoxOnWindows()) return undefined
    const active: ViewLifetime = { ready: false, pending: false }
    lifetime.current = active
    setFirefox(null)
    setBusy(false)
    setError(null)
    void readFirefoxPref().then((next) => {
      if (lifetime.current !== active) return
      if (next === null) {
        setFirefox({
          available: false,
          writable: false,
          local: false,
          profile: null,
          configured: false,
          managed: false,
          value: null,
          reason: null,
        })
        setError('无法读取 Firefox 配置。')
        return
      }
      active.ready = next.local && next.writable
      setFirefox(next)
    })
    return () => {
      lifetime.current = null
    }
  }, [visible])

  const toggle =
    !visible || firefox === null
      ? () => undefined
      : firefoxToggleAction({ firefox, setFirefox, setBusy, setError, lifetime })
  return { firefox, busy, error, toggle }
}
