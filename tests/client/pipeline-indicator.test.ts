// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { describe, expect, it } from 'vitest'
import {
  type PipelineIndicatorInput,
  pipelineIndicator,
} from '../../src/client/pipeline-indicator.ts'
import type { NativePipelineState } from '../../src/shared/contract.ts'

const bothOn = { browserOn: true, nativeOn: true }
const local: PipelineIndicatorInput['page'] = {
  host: { access: 'local', native: 'ready' },
  connection: 'online',
  browserReady: true,
}
const remote: PipelineIndicatorInput['page'] = {
  ...local,
  host: { access: 'remote', native: 'blocked' },
}
const base: PipelineIndicatorInput = {
  switches: bothOn,
  permission: 'granted',
  browserEnabled: true,
  page: local,
  firefoxClickUnverified: false,
}
const localNative = (native: NativePipelineState): PipelineIndicatorInput['page'] => ({
  ...local,
  host: { access: 'local', native },
})

function state(overrides: Partial<PipelineIndicatorInput>) {
  const { tone, label, detail } = pipelineIndicator({ ...base, ...overrides })
  return { tone, label: label.zh, detail: detail?.zh }
}

describe('overall notification pipeline indicator', () => {
  it('reports normal when both local pipelines are ready, or remote browser reception is ready', () => {
    expect(state({})).toMatchObject({ tone: 'ok', label: '通知管线双线运行正常' })
    expect(state({ switches: { ...bothOn, nativeOn: false }, page: remote })).toMatchObject({
      tone: 'ok',
      label: '识别为远程访问，浏览器通知管线运行正常',
    })
  })

  it('does not treat initial unknowns or an unchecked native backend as ready', () => {
    expect(state({ switches: null })).toMatchObject({ tone: 'warn', label: '宿主通知配置尚未确认' })
    expect(state({ page: { ...local, host: null } })).toMatchObject({
      tone: 'warn',
      label: '浏览器通知管线运行正常，原生后备状态尚未确认',
    })
    expect(state({ page: localNative('unchecked') })).toEqual({
      tone: 'ok',
      label: '浏览器通知管线运行正常',
      detail: '原生后备在首次使用时才会检查系统通知能力。',
    })
    expect(
      state({ page: localNative('unchecked'), switches: { ...bothOn, browserOn: false } }),
    ).toMatchObject({
      tone: 'warn',
      label: '浏览器通知管线关闭，仅原生通知，尚未确认可用',
    })
  })

  it.each([
    [{ switches: { ...bothOn, browserOn: false } }, '浏览器通知管线关闭'],
    [{ browserEnabled: false }, '当前浏览器通知开关关闭'],
    [{ permission: 'default' }, '未授权浏览器通知权限，此浏览器不可接收通知'],
    [{ permission: 'denied' }, '浏览器通知权限已被拒绝'],
    [{ permission: 'insecure' }, '当前连接不安全，浏览器通知不可用'],
    [{ permission: 'unsupported' }, '当前浏览器不支持通知'],
    [{ page: { ...local, connection: 'checking' } }, '正在连接浏览器通知管线'],
    [{ page: { ...local, connection: 'offline' } }, '浏览器通知连接中断'],
    [{ page: { ...local, browserReady: false } }, '当前浏览器暂时无法显示通知'],
  ] satisfies [Partial<PipelineIndicatorInput>, string][])(
    'reports the browser restriction without disabling its host switch: %j',
    (overrides, reason) => {
      expect(state(overrides)).toMatchObject({ tone: 'warn', label: `${reason}，仅原生通知` })
    },
  )

  it.each([
    ['blocked', '宿主原生后备受限'],
    ['unavailable', '原生通知后端不可用'],
  ] as const)(
    'distinguishes a known %s native fallback from a browser failure',
    (native, reason) => {
      const page = localNative(native)
      expect(state({ page })).toMatchObject({ tone: 'warn', label: `仅浏览器通知，${reason}` })
      const noPermission = state({ page, permission: 'default' })
      expect(noPermission).toMatchObject({
        tone: 'error',
        label: `未授权浏览器通知权限，此浏览器不可接收通知，${reason}`,
      })
      expect(noPermission.label).not.toContain('远程')
    },
  )

  it.each(['default', 'denied'] as const)(
    'blocks remote reception for %s permission',
    (permission) => {
      const result = state({ page: remote, permission })
      expect(result).toMatchObject({
        tone: 'error',
        label: '识别为远程访问但缺少浏览器通知权限，通知受限',
      })
      expect(result.detail).toContain('不会回退到宿主原生通知')
      expect(result.detail).toContain(permission === 'default' ? '申请通知权限' : '站点权限')
      expect(state({ page: remote, permission, switches: null })).toEqual(result)
    },
  )

  it('shows both off even without permission, but a known remote page cannot use just native', () => {
    expect(
      state({
        page: remote,
        permission: 'denied',
        switches: { browserOn: false, nativeOn: false },
      }),
    ).toMatchObject({
      tone: 'error',
      label: '双线开关关闭，无法接收通知',
    })
    expect(
      state({ page: remote, permission: 'denied', switches: { ...bothOn, browserOn: false } }),
    ).toMatchObject({
      tone: 'error',
      label: '识别为远程访问，浏览器通知管线关闭',
      detail: '不会回退到宿主原生通知。',
    })
  })

  it.each([
    [{ browserEnabled: false }, '当前浏览器通知开关关闭', 'error'],
    [{ permission: 'insecure' }, '当前连接不安全，浏览器通知不可用', 'error'],
    [{ permission: 'unsupported' }, '当前浏览器不支持通知', 'error'],
    [{ page: { ...remote, browserReady: false } }, '当前浏览器暂时无法显示通知', 'error'],
    [{ page: { ...remote, connection: 'offline' } }, '浏览器通知连接中断', 'error'],
    [{ page: { ...remote, connection: 'checking' } }, '正在连接浏览器通知管线', 'warn'],
  ] satisfies [Partial<PipelineIndicatorInput>, string, string][])(
    'reports a remote restriction: %j',
    (overrides, label, tone) => {
      expect(state({ page: remote, ...overrides })).toEqual({
        tone,
        label: `识别为远程访问，${label}`,
        detail: '不会回退到宿主原生通知。',
      })
    },
  )

  it('distinguishes a known lack of native fallback from a missing diagnostic', () => {
    const limit = { browserEnabled: false } as const
    expect(state({ ...limit, switches: { ...bothOn, nativeOn: false } })).toMatchObject({
      tone: 'error',
      label: '当前浏览器通知开关关闭，原生通知管线关闭',
    })
    expect(state({ ...limit, page: { ...local, host: null } })).toMatchObject({
      tone: 'warn',
      label: '当前浏览器通知开关关闭，原生后备状态尚未确认',
    })
  })

  it('keeps Firefox click compatibility separate from being able to display a notification', () => {
    const result = state({ firefoxClickUnverified: true })
    expect(result).toMatchObject({
      tone: 'warn',
      label: '浏览器和原生通知均可用',
      detail: 'Windows Firefox 通知点击跳转尚未验证。',
    })
    expect(state({ firefoxClickUnverified: true, permission: 'denied' }).detail).toBeUndefined()
  })
})
