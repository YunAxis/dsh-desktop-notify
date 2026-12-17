// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { describe, expect, it, vi } from 'vitest'
import type { HostContext } from '../../src/host/dsh.ts'
import { startRalphNotices } from '../../src/host/ralph-notices.ts'
import type { SessionNoticeSender } from '../../src/host/sessions.ts'

type Listener = (first: unknown, second: unknown) => unknown

function harness() {
  const listeners = new Map<string, Listener>()
  const effects: (() => void)[] = []
  const ctx = {
    on(name: string, listener: Listener) {
      listeners.set(name, listener)
      return () => listeners.delete(name)
    },
    effect(start: () => () => void) {
      const dispose = start()
      effects.push(dispose)
      return dispose
    },
  } as unknown as HostContext
  const send = vi.fn<SessionNoticeSender>()
  const isRalphChild = startRalphNotices(ctx, send)
  return {
    listeners,
    send,
    isRalphChild,
    fire: (name: string, first: unknown, second?: unknown) => listeners.get(name)?.(first, second),
    dispose: () => {
      for (const effect of effects) effect()
    },
  }
}

const run = (id: string) => ({ id, meta: { name: 'ralph-loop' } })
const child = (seq: number, childId: string) => ({ seq, childId, label: 'ignored' })
const exec = (id: string, name = 'ralph') => ({ name, token: Symbol(), agent: { session: { id } } })

function terminal(runId: string, status = 'complete', roundsStarted = 1) {
  return {
    isError: false,
    value: {
      runId,
      agentsStarted: roundsStarted,
      result: { status, roundsStarted, report: { summary: 'not notification copy' } },
    },
  }
}

function settle(h: ReturnType<typeof harness>, runId: string, reason = 'completed') {
  h.fire('workflow/end', run(runId), { stopReason: reason, agentsStarted: 1 })
}

async function begin(h: ReturnType<typeof harness>, call: ReturnType<typeof exec>, runId: string) {
  await h.fire('tools/execute', call, async () => h.fire('workflow/start', run(runId)))
}

function details(h: ReturnType<typeof harness>): string[] {
  return h.send.mock.calls.map(([, notice]) => notice.detail)
}

function statuses(h: ReturnType<typeof harness>): (string | undefined)[] {
  return h.send.mock.calls.map(([, notice]) => notice.variant)
}

describe('startRalphNotices', () => {
  it('uses the admitted tool token and emits one start, one notice per round, and one final', async () => {
    const h = harness()
    const call = exec('owner-1')
    await h.fire('tools/execute', call, async () => {
      h.fire('workflow/start', run('run-1'))
      h.fire('workflow/start', run('run-1'))
    })

    const first = child(1, 'child-1')
    expect(h.isRalphChild(first.childId)).toBe(false)
    h.fire('workflow/agent-start', run('run-1'), first)
    expect(h.isRalphChild(first.childId)).toBe(true)
    expect(h.isRalphChild('unrelated')).toBe(false)
    const firstEnd = { ...first, outcome: 'completed' }
    h.fire('workflow/agent-end', run('run-1'), firstEnd)
    h.fire('workflow/agent-end', run('run-1'), firstEnd)

    const second = child(2, 'child-2')
    h.fire('workflow/agent-start', run('run-1'), second)
    h.fire('workflow/agent-end', run('run-1'), { ...second, outcome: 'completed' })
    settle(h, 'run-1')
    expect(h.send).toHaveBeenCalledTimes(3)

    h.fire('tools/result', { ...call, token: Symbol() }, terminal('run-1', 'complete', 2))
    expect(h.send).toHaveBeenCalledTimes(3)
    h.fire('tools/result', { ...call }, terminal('run-1', 'complete', 2))
    h.fire('tools/result', call, terminal('run-1', 'complete', 2))
    expect(details(h)).toEqual([
      'Ralph 循环已启动',
      'Ralph 第 1 轮已结束',
      'Ralph 第 2 轮已结束',
      'Ralph 工作代理报告完成（共 2 轮）',
    ])
    expect(statuses(h)).toEqual(['pending', 'success', 'success', 'success'])
    expect(h.send.mock.calls.map(([session, notice]) => [session, notice.kind])).toEqual(
      Array.from({ length: 4 }, () => [call.agent.session, 'ralph']),
    )
    expect(h.isRalphChild(first.childId)).toBe(true)
    expect(h.isRalphChild(second.childId)).toBe(true)
    h.dispose()
  })

  it('isolates simultaneous calls and ignores a workflow that copies Ralph metadata', async () => {
    const h = harness()
    const a = exec('owner-a')
    const b = exec('owner-b')
    const ordinary = exec('other-owner', 'workflow')
    const gate = Promise.withResolvers<void>()
    const outer = h.fire('tools/execute', a, async () => {
      await h.fire('tools/execute', ordinary, async () => h.fire('workflow/start', run('spoof')))
      await gate.promise
      h.fire('workflow/start', run('run-a'))
    })
    await begin(h, b, 'run-b')
    gate.resolve()
    await outer
    h.fire('workflow/agent-start', run('spoof'), child(1, 'other-child'))
    h.fire('workflow/agent-end', run('spoof'), { ...child(1, 'other-child'), outcome: 'completed' })
    h.fire('tools/result', ordinary, terminal('spoof'))
    h.fire('tools/result', a, terminal('run-b'))
    expect(h.isRalphChild('other-child')).toBe(false)
    expect(h.send.mock.calls.map(([session]) => session)).toEqual([
      b.agent.session,
      a.agent.session,
    ])
    h.dispose()
  })

  it.each([
    ['blocked', 'Ralph 工作代理报告阻塞（共 1 轮）', 'failure'],
    ['budget-limited', 'Ralph 已达 1 轮上限，仍有工作未完成', 'pending'],
  ])(
    'maps a structured %s result instead of workflow completion alone',
    async (state, detail, variant) => {
      const h = harness()
      const call = exec('owner')
      await begin(h, call, 'run-1')
      settle(h, 'run-1')
      expect(h.send).toHaveBeenCalledTimes(1)
      h.fire('tools/result', call, terminal('run-1', state))
      expect(h.send).toHaveBeenLastCalledWith(call.agent.session, {
        kind: 'ralph',
        detail,
        variant,
      })
      h.dispose()
    },
  )

  it.each([
    ['failed', 'completed', 'RALPH_ROUND_FAILED', '第 1 轮失败', '执行失败'],
    ['cancelled', 'cancelled', 'ABORTED', '第 1 轮已取消', '循环已取消'],
  ])(
    'maps a %s round and final without reading the error message',
    async (outcome, stopReason, code, round, result) => {
      const h = harness()
      const call = exec('owner')
      await begin(h, call, 'run-1')
      const agent = child(1, 'child-1')
      h.fire('workflow/agent-start', run('run-1'), agent)
      h.fire('workflow/agent-end', run('run-1'), { ...agent, outcome })
      settle(h, 'run-1', stopReason)
      h.fire('tools/result', call, { isError: true, error: { info: { code }, message: 'private' } })
      expect(details(h)).toEqual([
        'Ralph 循环已启动',
        `Ralph ${round}`,
        `Ralph ${code === 'ABORTED' ? '' : '循环'}${result}`,
      ])
      expect(statuses(h)).toEqual(['pending', 'failure', 'failure'])
      h.dispose()
    },
  )

  it('ignores malformed and out-of-order events without losing a valid event', async () => {
    const h = harness()
    const call = exec('owner')
    const info = run('run-1')
    const next = vi.fn(async () => {
      h.fire('workflow/start', info)
      return { untouched: true }
    })
    const returned = h.fire('tools/execute', { ...call, token: 'fake' }, next)
    await expect(returned).resolves.toEqual({ untouched: true })
    expect(next).toHaveBeenCalledOnce()
    await h.fire('tools/execute', call, async () => undefined)
    h.fire('tools/result', call, {
      isError: true,
      error: { info: { code: 'RALPH_PROVIDER_UNAVAILABLE' } },
    })
    expect(h.send).not.toHaveBeenCalled()

    await begin(h, call, 'run-1')
    const first = child(1, 'child-1')
    const validEnd = { ...first, outcome: 'completed' }
    h.fire('workflow/agent-end', info, validEnd)
    h.fire('workflow/agent-start', info, child(0, 'round-0'))
    h.fire('workflow/agent-start', info, child(2, 'round-2'))
    h.fire('workflow/agent-start', info, child(1, 'x'.repeat(201)))
    expect(h.isRalphChild('round-2')).toBe(false)
    h.fire('workflow/agent-start', info, first)
    h.fire('workflow/agent-end', info, { ...validEnd, childId: 'wrong-child' })
    h.fire('workflow/agent-end', info, { ...validEnd, outcome: 'blocked' })
    expect(h.send).toHaveBeenCalledTimes(1)
    h.fire('workflow/agent-end', info, validEnd)
    settle(h, 'run-1')
    h.fire('workflow/agent-start', info, child(2, 'late-child'))
    expect(h.isRalphChild('late-child')).toBe(false)
    expect(h.send).toHaveBeenCalledTimes(2)
    h.fire('tools/result', call, terminal('run-1'))
    expect(h.send).toHaveBeenCalledTimes(3)
    h.dispose()
  })

  it('releases settled runs with unfamiliar results without exhausting either admission limit', async () => {
    const h = harness()
    // This is more than either pending-results or running-workflow capacity.
    const count = 300
    for (let i = 0; i < count; i += 1) {
      const call = exec('owner')
      const runId = `unfamiliar-${i}`
      await begin(h, call, runId)
      // Model a host with a different result shape and no observable workflow/end.
      h.fire('tools/result', call, terminal(runId, 'unknown'))
    }
    h.fire('workflow/agent-start', run('unfamiliar-0'), child(1, 'late-child'))
    expect(h.isRalphChild('late-child')).toBe(false)
    expect(h.send).toHaveBeenCalledTimes(count)

    const next = exec('owner')
    await begin(h, next, 'known-result')
    settle(h, 'known-result')
    h.fire('tools/result', next, terminal('known-result'))
    expect(h.send).toHaveBeenCalledTimes(count + 2)
    expect(h.send).toHaveBeenLastCalledWith(next.agent.session, {
      kind: 'ralph',
      detail: 'Ralph 工作代理报告完成（共 1 轮）',
      variant: 'success',
    })
    h.dispose()
  })

  it('withdraws every listener and clears the child claim when disposed mid-run', async () => {
    const h = harness()
    const call = exec('owner')
    await begin(h, call, 'run-1')
    h.fire('workflow/agent-start', run('run-1'), child(1, 'child-1'))
    expect(h.listeners.size).toBe(6)
    expect(h.isRalphChild('child-1')).toBe(true)
    h.dispose()
    expect(h.listeners.size).toBe(0)
    expect(h.isRalphChild('child-1')).toBe(false)
    h.fire('tools/result', call, terminal('run-1'))
    expect(h.send).toHaveBeenCalledTimes(1)
  })
})
