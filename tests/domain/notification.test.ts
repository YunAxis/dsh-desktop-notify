// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import {
  buildMcpFailureNotice,
  buildNotification,
  locationPrefix,
  NOTIFICATION_KINDS,
  type NotificationEvent,
  normalizedPreview,
  normalizeText,
  truncateCodePoints,
} from '../../src/domain/notification.ts'
import { LIMITS } from '../../src/shared/contract.ts'

const base: NotificationEvent = {
  kind: 'turn-end',
  sessionId: 'session-a',
  sessionTitle: '重构通知链',
  detail: null,
}

describe('MCP failure copy', () => {
  it.each([
    ['failed', 'load', '加载失败'],
    ['failed', 'cleanup', '连接清理失败'],
    ['failed', 'unclosed-generation', '上次连接未关闭'],
    ['failed', 'gave-up', '已达重试上限'],
    ['failed', 'reconnect-disabled', '连接失败，未开启自动重连'],
    ['failed', 'https://secret.invalid', '连接失败'],
    ['waiting-credentials', '', '缺少凭据'],
    ['waiting-authorization', 'expired', '授权已过期'],
    ['waiting-authorization', 'binding', '授权与服务器不匹配'],
    ['waiting-authorization', 'scope', '授权范围不足'],
    ['waiting-authorization', 'rejected', '授权被拒绝'],
  ])('maps %s/%s to a fixed label', (state, reason, expected) => {
    expect(buildMcpFailureNotice('my_server-1', { state, reason })?.body).toBe(
      `my_server-1：${expected}`,
    )
  })
})

describe('buildNotification', () => {
  it('produces bounded text for every kind', () => {
    for (const kind of NOTIFICATION_KINDS) {
      const intent = buildNotification({ ...base, kind })
      expect(intent.kind).toBe(kind)
      expect(intent.title.length).toBeGreaterThan(0)
      expect(intent.body.length).toBeGreaterThan(0)
      expect(Array.from(intent.title).length).toBeLessThanOrEqual(LIMITS.titleCodePoints)
      expect(Array.from(intent.body).length).toBeLessThanOrEqual(LIMITS.bodyCodePoints)
    }
  })

  it('targets the session when the event belongs to one', () => {
    expect(buildNotification(base).target).toEqual({ kind: 'session', sessionId: 'session-a' })
    expect(buildNotification({ ...base, sessionId: null }).target).toEqual({ kind: 'none' })
  })

  it('includes the host detail after the template sentence', () => {
    const intent = buildNotification({ ...base, detail: '耗时 12 秒' })
    expect(intent.body).toContain('耗时 12 秒')
    expect(intent.body).toContain('重构通知链')
  })

  it('keeps emoji in the fixed title and the session text', () => {
    const intent = buildNotification({ ...base, sessionTitle: '🔧 重构通知链' })
    expect(intent.title).toContain('✅')
    expect(intent.body).toContain('🔧')
  })

  it('uses the v2 workspace/session prefix and never invents 会话', () => {
    const named = buildNotification({
      ...base,
      workspace: 'demo-project',
      sessionTitle: '修复登录',
      detail: 'npm test已完成',
    })
    expect(named.body).toBe('demo-project/修复登录:npm test已完成')

    const anonymous = buildNotification({
      ...base,
      sessionTitle: null,
      workspace: null,
      kind: 'job-settled',
      detail: 'npm test已完成',
    })
    expect(anonymous.body).toBe('npm test已完成')
    expect(anonymous.body).not.toContain('会话')
    expect(locationPrefix(null, null)).toBe('')
    expect(locationPrefix('demo', null)).toBe('demo')
  })

  it.each([
    '「整理发布历史」任务树已完成',
    '「整理发布历史」中的「补齐提交说明」已完成',
    '「整理发布历史」中的「补齐提交说明」已阻塞',
  ])('keeps the workspace and session prefix on a Timeline update: %s', (detail) => {
    const intent = buildNotification({
      ...base,
      kind: 'timeline',
      workspace: ' demo-project ',
      sessionTitle: '整理记录',
      detail,
    })
    expect(intent.body).toBe(`demo-project/整理记录:${detail}`)
    expect(intent.title).toBe('📋 DSH 时间线')
    expect(intent.target).toEqual({ kind: 'session', sessionId: 'session-a' })
  })

  it.each([
    [null, '整理记录', '整理记录:'],
    ['demo-project', null, 'demo-project:'],
    [null, ' \t\n ', ''],
  ])('omits unavailable Timeline location names (%s, %s)', (workspace, sessionTitle, prefix) => {
    const detail = '「整理发布历史」任务树已完成'
    expect(
      buildNotification({ ...base, kind: 'timeline', workspace, sessionTitle, detail }).body,
    ).toBe(`${prefix}${detail}`)
  })

  it('uses the kind fallback when the host has no detail', () => {
    expect(buildNotification(base).body).toBe('重构通知链:任务已完成')
    expect(buildNotification({ ...base, kind: 'job-settled' }).body).toBe(
      '重构通知链:后台任务已结束',
    )
  })

  it('matches the v2 body table', () => {
    const at = { ...base, workspace: 'demo', sessionTitle: '修复登录', detail: 'npm test失败' }
    expect(buildNotification({ ...at, kind: 'job-settled', variant: 'failure' }).body).toBe(
      'demo/修复登录:npm test失败',
    )
    expect(buildNotification({ ...at, kind: 'team-task', detail: '写文档' }).body).toBe(
      'demo/修复登录:写文档',
    )
    expect(buildNotification({ ...at, kind: 'subagent-end', detail: '调查日志:出错' }).body).toBe(
      'demo/修复登录:调查日志:出错',
    )
    expect(
      buildNotification({ ...at, kind: 'goal-changed', detail: '迁移（等待上游）' }).body,
    ).toBe('demo/修复登录:迁移（等待上游）')
  })

  it('matches the v2 title table for multi-state kinds', () => {
    expect(buildNotification({ ...base, kind: 'turn-end', variant: 'failure' }).title).toBe(
      '⛔ DSH 会话终止',
    )
    expect(buildNotification({ ...base, kind: 'team-task', variant: 'success' }).title).toBe(
      '✅ DSH 团队任务已完成',
    )
    expect(buildNotification({ ...base, kind: 'subagent-end', variant: 'failure' }).title).toBe(
      '⏹️ DSH 后台子代理终止',
    )
    expect(buildNotification({ ...base, kind: 'subagent-end', variant: 'success' }).title).toBe(
      '🤖 DSH 后台子代理已完成',
    )
    expect(buildNotification({ ...base, kind: 'compaction-end' }).title).toBe('🗜️ DSH 上下文已压缩')
    expect(buildNotification({ ...base, kind: 'goal-changed', variant: 'failure' }).title).toBe(
      '🎯 DSH 目标已阻塞',
    )
  })

  it('collapses control characters and whitespace to one line', () => {
    const intent = buildNotification({
      ...base,
      sessionTitle: ' a\u0000b\n\tc ',
      detail: 'x\u007fy',
    })
    const forbidden = (text: string): boolean =>
      Array.from(text).some((character) => {
        const code = character.codePointAt(0) ?? 0
        return code < 0x20 || code === 0x7f
      })
    expect(forbidden(intent.body)).toBe(false)
    expect(intent.body).toContain('a b c')
    expect(intent.body).toContain('x y')
  })

  it('keeps the status readable when the location alone exceeds the body limit', () => {
    const detail = '「计划」中的「评审」已阻塞'
    const intent = buildNotification({
      ...base,
      kind: 'timeline',
      workspace: '项目',
      sessionTitle: '😀'.repeat(600),
      detail,
    })
    expect(intent.body.startsWith('项目/😀')).toBe(true)
    expect(intent.body.endsWith(`…:${detail}`)).toBe(true)
    expect(Array.from(intent.body)).toHaveLength(LIMITS.bodyCodePoints)
  })

  it.each([0, 1])('caps the detail reserve with %i code points above half the budget', (excess) => {
    const half = Math.floor(LIMITS.bodyCodePoints / 2)
    const intent = buildNotification({
      ...base,
      sessionTitle: '🐋'.repeat(LIMITS.bodyCodePoints),
      detail: '🙂'.repeat(half + excess),
    })
    const prefix = `${'🐋'.repeat(LIMITS.bodyCodePoints - half - 2)}…:`
    const detail = excess === 0 ? '🙂'.repeat(half) : `${'🙂'.repeat(half - 1)}…`
    expect(intent.body).toBe(prefix + detail)
  })

  it('truncates by code point without splitting a surrogate pair', () => {
    const intent = buildNotification({ ...base, sessionTitle: '😀'.repeat(600) })
    expect(Array.from(intent.body).length).toBeLessThanOrEqual(LIMITS.bodyCodePoints)
    expect(intent.body.isWellFormed()).toBe(true)
  })
})

describe('text helpers', () => {
  it('normalizeText keeps ordinary text intact', () => {
    expect(normalizeText('  a  b  ')).toBe('a b')
  })

  it('collapses mixed control characters and Unicode whitespace in the same run', () => {
    expect(normalizeText('\u007f\u3000鲸🐋\r\u0000\u00a0\u2028\t鱼\u001f')).toBe('鲸🐋 鱼')
  })

  it('preserves split surrogate pairs, space runs and an exact fit after trimming', () => {
    const padding = '\u0000\r\u2028'.repeat(10_000)
    expect(normalizedPreview(`${' '.repeat(11)}🐋中${padding}😀鱼${padding}`, 5)).toBe('🐋中 😀鱼')
    expect(normalizedPreview(`${padding}🐋中${padding}😀鱼x`, 5)).toBe('🐋中 😀…')
    expect(normalizedPreview(padding, 5)).toBe('')
  })

  it('matches full normalization followed by code point truncation', () => {
    const atom = fc.constantFrom(
      '🐋',
      '🙂',
      '中',
      'a',
      ' ',
      '\u0000',
      '\u007f',
      '\r',
      '\u00a0',
      '\t'.repeat(23),
    )
    fc.assert(
      fc.property(
        fc.array(atom, { minLength: 20, maxLength: 128 }),
        fc.integer({ min: 0, max: 30 }),
        (parts, max) => {
          const value = parts.join('')
          expect(normalizedPreview(value, max)).toBe(truncateCodePoints(normalizeText(value), max))
        },
      ),
      { numRuns: 500 },
    )
  })

  it('truncateCodePoints appends one ellipsis when cutting', () => {
    expect(truncateCodePoints('abcdef', 3)).toBe('ab…')
    expect(truncateCodePoints('abc', 3)).toBe('abc')
    expect(truncateCodePoints('🐋🐋', 2)).toBe('🐋🐋')
    expect(truncateCodePoints('🐋🐋x', 2)).toBe('🐋…')
    expect(truncateCodePoints('abcdef', 0)).toBe('')
  })
})
