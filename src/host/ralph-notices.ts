// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { AsyncLocalStorage } from 'node:async_hooks'
import { SESSION_ID_PATTERN } from '../shared/target.ts'
import type { HostContext } from './dsh.ts'
import type { SessionNoticeSender } from './sessions.ts'

const MAX_RUNNING = 128
const MAX_PENDING_RESULTS = 256
const MAX_RECENT_CHILDREN = 1024

type RalphNotice = Parameters<SessionNoticeSender>[1]
type StopReason = 'completed' | 'cancelled' | 'error'

interface ToolCall {
  readonly token: symbol
  readonly session: object
  run: RalphRun | null
}

interface Round {
  readonly seq: number
  readonly childId: string
}

interface RalphRun {
  readonly id: string
  readonly session: object
  lastRound: number
  active: Round | null
  stopReason: StopReason | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function idOf(value: unknown): string | null {
  return typeof value === 'string' && SESSION_ID_PATTERN.test(value) ? value : null
}

function runId(info: unknown): string | null {
  return isRecord(info) ? idOf(info.id) : null
}

function roundNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null
}

function roundOf(value: unknown): Round | null {
  if (!isRecord(value)) return null
  const seq = roundNumber(value.seq)
  const childId = idOf(value.childId)
  return seq === null || childId === null ? null : { seq, childId }
}

function endedRound(outcome: unknown, seq: number): RalphNotice | null {
  switch (outcome) {
    case 'completed':
      return { kind: 'ralph', detail: `Ralph 第 ${seq} 轮已结束`, variant: 'success' }
    case 'failed':
      return { kind: 'ralph', detail: `Ralph 第 ${seq} 轮失败`, variant: 'failure' }
    case 'cancelled':
      return { kind: 'ralph', detail: `Ralph 第 ${seq} 轮已取消`, variant: 'failure' }
    default:
      return null
  }
}

function endedRun(result: unknown, run: RalphRun): RalphNotice | null {
  if (!isRecord(result)) return null
  if (result.isError === true && isRecord(result.error)) {
    const code = isRecord(result.error.info) ? result.error.info.code : null
    if (code === 'ABORTED' || run.stopReason === 'cancelled') {
      return { kind: 'ralph', detail: 'Ralph 循环已取消', variant: 'failure' }
    }
    return { kind: 'ralph', detail: 'Ralph 循环执行失败', variant: 'failure' }
  }
  if (result.isError !== false || !isRecord(result.value) || result.value.runId !== run.id)
    return null
  const terminal = result.value.result
  if (!isRecord(terminal)) return null
  const rounds = roundNumber(terminal.roundsStarted)
  if (rounds === null || result.value.agentsStarted !== rounds) return null
  switch (terminal.status) {
    case 'complete':
      return {
        kind: 'ralph',
        detail: `Ralph 工作代理报告完成（共 ${rounds} 轮）`,
        variant: 'success',
      }
    case 'blocked':
      return {
        kind: 'ralph',
        detail: `Ralph 工作代理报告阻塞（共 ${rounds} 轮）`,
        variant: 'failure',
      }
    case 'budget-limited':
      return {
        kind: 'ralph',
        detail: `Ralph 已达 ${rounds} 轮上限，仍有工作未完成`,
        variant: 'pending',
      }
    default:
      return null
  }
}

/** Observe admitted native Ralph calls and their host-emitted workflow lifecycles. */
export function startRalphNotices(
  ctx: HostContext,
  send: SessionNoticeSender,
): (childId: unknown) => boolean {
  const dispatch = new AsyncLocalStorage<ToolCall | undefined>()
  const calls = new Map<symbol, RalphRun>()
  const running = new Map<string, RalphRun>()
  const recentChildren = new Set<string>()
  let live = true

  function rememberChild(id: string): void {
    recentChildren.delete(id)
    recentChildren.add(id)
    if (recentChildren.size <= MAX_RECENT_CHILDREN) return
    const oldest = recentChildren.keys().next()
    if (!oldest.done) recentChildren.delete(oldest.value)
  }

  function observeRun(info: unknown): RalphRun | undefined {
    const id = runId(info)
    return id === null ? undefined : running.get(id)
  }

  ctx.effect(() => {
    const off = [
      ctx.on(
        'tools/execute',
        (exec, next) => {
          const agent = isRecord(exec) && isRecord(exec.agent) ? exec.agent : null
          const session = agent?.session
          if (
            !live ||
            !isRecord(exec) ||
            exec.name !== 'ralph' ||
            typeof exec.token !== 'symbol' ||
            !isRecord(session) ||
            idOf(session.id) === null ||
            calls.has(exec.token)
          ) {
            // Descendants may dispatch unrelated tools on an inherited async chain.
            return dispatch.getStore() === undefined ? next() : dispatch.run(undefined, next)
          }
          const call: ToolCall = { token: exec.token, session, run: null }
          return dispatch.run(call, next)
        },
        { global: true, prepend: true },
      ),
      ctx.on('workflow/start', (info) => {
        const call = dispatch.getStore()
        if (!live || call === undefined || call.run !== null || running.size >= MAX_RUNNING) return
        if (calls.has(call.token) || calls.size >= MAX_PENDING_RESULTS) return
        // The native body calls the PTC engine's start synchronously under next().
        // A model-written workflow can copy this name, but not its dispatch context.
        if (!isRecord(info) || !isRecord(info.meta) || info.meta.name !== 'ralph-loop') return
        const id = runId(info)
        if (id === null || running.has(id)) return
        const run: RalphRun = {
          id,
          session: call.session,
          lastRound: 0,
          active: null,
          stopReason: null,
        }
        call.run = run
        calls.set(call.token, run)
        running.set(id, run)
        send(run.session, { kind: 'ralph', detail: 'Ralph 循环已启动', variant: 'pending' })
      }),
      ctx.on('workflow/agent-start', (info, agent) => {
        const run = observeRun(info)
        const round = roundOf(agent)
        if (
          run === undefined ||
          round === null ||
          run.active !== null ||
          round.seq !== run.lastRound + 1
        )
          return
        if (recentChildren.has(round.childId)) return
        run.active = round
        rememberChild(round.childId)
      }),
      ctx.on('workflow/agent-end', (info, agent) => {
        const run = observeRun(info)
        const round = roundOf(agent)
        if (
          run === undefined ||
          round === null ||
          !isRecord(agent) ||
          run.active?.seq !== round.seq ||
          run.active.childId !== round.childId
        )
          return
        const notice = endedRound(agent.outcome, round.seq)
        if (notice === null) return
        run.active = null
        run.lastRound = round.seq
        rememberChild(round.childId)
        send(run.session, notice)
      }),
      ctx.on('workflow/end', (info, result) => {
        const run = observeRun(info)
        if (run === undefined || !isRecord(result)) return
        const reason = result.stopReason
        if (reason !== 'completed' && reason !== 'cancelled' && reason !== 'error') return
        run.stopReason = reason
        running.delete(run.id)
        // Workflow completion only means the script returned, not that the Ralph goal succeeded.
      }),
      ctx.on(
        'tools/result',
        (exec, result) => {
          if (!live || !isRecord(exec) || typeof exec.token !== 'symbol') return
          const run = calls.get(exec.token)
          if (run === undefined) return
          // A matched token settles once even when the payload is unfamiliar.
          calls.delete(exec.token)
          if (running.get(run.id) === run) running.delete(run.id)
          const notice = endedRun(result, run)
          if (notice !== null) send(run.session, notice)
        },
        { global: true },
      ),
    ]
    return () => {
      live = false
      for (const dispose of off) dispose()
      dispatch.disable()
      calls.clear()
      running.clear()
      recentChildren.clear()
    }
  }, 'dsh-desktop-notify: Ralph events')

  return (value) => {
    const childId = idOf(value)
    // A subagent can settle before the workflow guest publishes its child id.
    // Leave unknown children alone; only positively identified rounds belong here.
    return live && childId !== null && recentChildren.has(childId)
  }
}
