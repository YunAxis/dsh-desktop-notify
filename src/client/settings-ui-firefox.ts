// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * Firefox compatibility preference state for the settings form.
 *
 * The snapshot is cached across page remounts; the write asks the host to set
 * or revert the preference and restart Firefox when it can.
 */

import type { FirefoxPrefSnapshot } from '../shared/contract.ts'
import { changeFirefoxPref, isFirefoxOnWindows, readFirefoxPref } from './firefox-pref.ts'
import type { ReactLike } from './settings-ui-types.ts'

/** Last Firefox preference snapshot, reused when the page remounts. */
let cachedFirefoxPref: FirefoxPrefSnapshot | null = null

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
      return { label: '浏览器与 DSH 不在同一设备', tone: 'warn' }
    case 'no-profile':
      return { label: '未找到默认配置', tone: 'warn' }
    case 'default-profile-outside-root':
      return { label: '默认配置位于 Firefox 目录之外，已拒绝写入其他配置', tone: 'warn' }
    case 'user-js-symlink':
      return { label: '符号链接，无法自动写入', tone: 'warn' }
    case 'user-js-unreadable':
      return { label: '配置不可安全读取', tone: 'error' }
    case null:
      break
  }
  if (firefox.available && firefox.writable) {
    return firefox.configured ? { label: '已设置', tone: 'ok' } : { label: '未设置', tone: 'warn' }
  }
  return { label: '不可用', tone: 'error' }
}

function firefoxToggleAction(options: {
  readonly firefox: FirefoxPrefSnapshot
  readonly setFirefox: (next: FirefoxPrefSnapshot) => void
  readonly setBusy: (busy: boolean) => void
  readonly setError: (message: string | null) => void
}): () => void {
  return () => {
    const action = options.firefox.configured ? 'revert' : 'set'
    const verb = action === 'set' ? '设置' : '撤回设置'
    if (!window.confirm(`将${verb}并关闭所有 Firefox 窗口后重启，未保存的页面可能丢失。继续？`)) {
      return
    }
    const url = new URL(window.location.href)
    url.searchParams.delete('token')
    const reopenUrl = url.href
    options.setBusy(true)
    options.setError(null)
    void changeFirefoxPref(action, true, reopenUrl).then(
      (next) => {
        options.setBusy(false)
        if (next === null) {
          options.setError('请求中断；若 Firefox 已重启，请刷新页面确认状态。')
          return
        }
        options.setFirefox(next)
        cachedFirefoxPref = next
        if (next.restart === 'failed') {
          options.setError('已写入，但自动重启 Firefox 失败，请关闭所有 Firefox 窗口后手动重启。')
        } else if (next.restart === 'unsupported') {
          options.setError('已写入，当前平台需手动重启 Firefox。')
        } else if (next.restart === 'no-profile') {
          options.setError('未找到可用的 Firefox 配置，未重启。')
        }
      },
      () => {
        options.setBusy(false)
        options.setError('写入 Firefox 配置失败。')
      },
    )
  }
}

/** Load the cached preference once per mount and expose its set/revert action. */
export function useFirefoxPref(React: ReactLike): FirefoxPrefState {
  const [firefox, setFirefox] = React.useState<FirefoxPrefSnapshot | null>(cachedFirefoxPref)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)

  React.useEffect(() => {
    if (!isFirefoxOnWindows()) return undefined
    let active = true
    void readFirefoxPref().then((next) => {
      if (!active) return
      if (next === null) {
        const unavailable: FirefoxPrefSnapshot = {
          available: false,
          writable: false,
          local: true,
          profile: null,
          configured: false,
          managed: false,
          value: null,
          reason: null,
        }
        cachedFirefoxPref = unavailable
        setFirefox(unavailable)
        setError('无法读取 Firefox 配置。')
        return
      }
      cachedFirefoxPref = next
      setFirefox(next)
    })
    return () => {
      active = false
    }
  }, [])

  const toggle =
    firefox === null
      ? () => undefined
      : firefoxToggleAction({ firefox, setFirefox, setBusy, setError })
  return { firefox, busy, error, toggle }
}
