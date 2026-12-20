// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { z } from 'zod'
import {
  type NotificationVariant,
  normalizeText,
  truncateCodePoints,
} from '../domain/notification.ts'
import type { HostContext } from './dsh.ts'
import type { SessionNoticeSender } from './sessions.ts'

const TASKS_TOOL = 'timeline_tasks'
const TREE_EVENT = 'plugin:timeline/tree'
const TREE_EVENTS = new Set([
  TREE_EVENT,
  'plugin:timeline/import',
  'plugin:timeline/import-ready',
  'plugin:timeline/remove',
])
const MAX_SESSIONS = 8
const MAX_CALLS_PER_SESSION = 16
const MAX_TREES = 100
const MAX_LEAVES_PER_SESSION = 8_192
const MAX_SHOWN_CHANGES = 3

const idSchema = z.string().min(1).max(80)
const callIdSchema = z.string().min(1).max(512)
const taskSchema = z.object({
  id: idSchema,
  parent: idSchema.nullable(),
  title: z.string().min(1).max(120),
  status: z.enum(['pending', 'active', 'paused', 'blocked', 'done', 'retired']),
})
const treeSchema = z.object({
  id: idSchema,
  title: z.string().min(1).max(120),
  tasks: z.array(taskSchema).max(1_000),
})
const treeRecordSchema = z.object({ callId: callIdSchema, tree: treeSchema })
const snapshotSchema = z.object({
  asOfSeq: z.int().min(-1),
  values: z.object({
    timeline: z.object({
      activeTreeId: idSchema.nullable(),
      trees: z.array(z.unknown()).max(MAX_TREES),
    }),
  }),
})

type Tree = z.infer<typeof treeSchema>
type Task = z.infer<typeof taskSchema>
type LeafStatus = Exclude<Task['status'], 'retired'>
type Leaf = Task & { status: LeafStatus }
type Statuses = ReadonlyMap<string, LeafStatus>
type Notice = Parameters<SessionNoticeSender>[1]

interface Session {
  readonly id: string
  readonly seq: number
}

interface Execution {
  readonly session: Session
  readonly callId: string
  readonly token: symbol
}

interface PendingCall {
  readonly callId: string
  readonly afterSeq: number
  ambiguous: boolean
  sawRecord: boolean
  notice?: Notice
}

interface Baseline {
  watermark: number
  leafCount: number
  readonly trees: Map<string, Statuses>
}

interface Tracking {
  baseline: Baseline
  readonly calls: Map<symbol, PendingCall>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function isSession(value: unknown): value is Session {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    value.id.length > 0 &&
    typeof value.seq === 'number' &&
    Number.isSafeInteger(value.seq) &&
    value.seq >= 0
  )
}

function executionOf(value: unknown): Execution | undefined {
  if (!isRecord(value) || value.name !== TASKS_TOOL || typeof value.token !== 'symbol') return
  const session = isRecord(value.agent) ? value.agent.session : undefined
  if (!isSession(session)) return
  const callId = callIdSchema.safeParse(value.callId).data
  return callId === undefined ? undefined : { session, callId, token: value.token }
}

// Retired children do not make a group, matching Timeline's next-work query.
function leavesOf(tree: Tree): Leaf[] | undefined {
  const ids = new Set<string>()
  const parents = new Set<string>()
  for (const task of tree.tasks) {
    if (ids.has(task.id)) return
    ids.add(task.id)
    if (task.status !== 'retired' && task.parent !== null) parents.add(task.parent)
  }
  return tree.tasks.filter(
    (task): task is Leaf => task.status !== 'retired' && !parents.has(task.id),
  )
}

function statusesOf(leaves: readonly Leaf[]): Statuses {
  return new Map(leaves.map((leaf) => [leaf.id, leaf.status]))
}

function emptyBaseline(watermark: number): Baseline {
  return { watermark, leafCount: 0, trees: new Map() }
}

function rememberTree(baseline: Baseline, id: string, leaves: Statuses): void {
  const previous = baseline.trees.get(id)
  baseline.leafCount -= previous?.size ?? 0
  if (
    (previous === undefined && baseline.trees.size >= MAX_TREES) ||
    baseline.leafCount + leaves.size > MAX_LEAVES_PER_SESSION
  ) {
    baseline.trees.delete(id)
    return
  }
  baseline.trees.set(id, leaves)
  baseline.leafCount += leaves.size
}

function readBaseline(ctx: HostContext, session: Session): Baseline | undefined {
  try {
    const projections = ctx.get('sessionProjections')
    if (!isRecord(projections) || typeof projections.snapshot !== 'function') return
    const value: unknown = projections.snapshot(session, ['timeline'])
    const snapshot = snapshotSchema.safeParse(value).data
    if (snapshot === undefined || snapshot.asOfSeq !== session.seq - 1) return
    const { activeTreeId, trees } = snapshot.values.timeline
    const baseline = emptyBaseline(snapshot.asOfSeq)
    const active = trees.find((tree) => isRecord(tree) && tree.id === activeTreeId)
    // The active tree keeps priority when the baseline budget is exhausted by other plans.
    for (const value of active === undefined
      ? trees
      : [active, ...trees.filter((tree) => tree !== active)]) {
      const tree = treeSchema.safeParse(value).data
      if (tree === undefined) continue
      const leaves = leavesOf(tree)
      if (leaves !== undefined) rememberTree(baseline, tree.id, statusesOf(leaves))
    }
    return baseline
  } catch {
    // Missing or incompatible projection services cannot prove any transition.
    return undefined
  }
}

function runnable(status: LeafStatus): boolean {
  return status === 'active' || status === 'pending'
}

function overall(leaves: Statuses): 'done' | 'blocked' | undefined {
  if (leaves.size === 0) return
  let allDone = true
  let someBlocked = false
  for (const status of leaves.values()) {
    if (runnable(status)) return
    if (status !== 'done') allDone = false
    if (status === 'blocked') someBlocked = true
  }
  return allDone ? 'done' : someBlocked ? 'blocked' : undefined
}

const LEAF_CHANGE = {
  done: { text: '已完成', variant: 'success' },
  blocked: { text: '已阻塞', variant: 'failure' },
  paused: { text: '已暂停', variant: 'pending' },
  unblocked: { text: '已解除阻塞', variant: 'neutral' },
  resumed: { text: '已恢复', variant: 'neutral' },
} as const

function leafChange(
  before: LeafStatus | undefined,
  after: LeafStatus,
): keyof typeof LEAF_CHANGE | undefined {
  if (before === undefined || before === after) return
  if (after === 'done' || after === 'blocked' || after === 'paused') return after
  if (before === 'blocked') return 'unblocked'
  return before === 'paused' ? 'resumed' : undefined
}

function quotedTitle(title: string, fallback: string): string {
  return `「${truncateCodePoints(normalizeText(title), 48) || fallback}」`
}

function noticeOf(
  tree: Tree,
  before: Statuses,
  leaves: readonly Leaf[],
  after: Statuses,
): Notice | undefined {
  const state = overall(after)
  const planChange = state !== undefined && state !== overall(before) ? state : undefined
  // Plan completion already covers the final leaf completions in this update.
  if (planChange === 'done') {
    return {
      kind: 'timeline',
      detail: `${quotedTitle(tree.title, '时间线')}任务树已完成`,
      variant: 'success',
    }
  }
  const shown: { title: string; change: keyof typeof LEAF_CHANGE }[] = []
  let variant: NotificationVariant | undefined = planChange === 'blocked' ? 'failure' : undefined
  let count = 0
  for (const leaf of leaves) {
    const change = leafChange(before.get(leaf.id), leaf.status)
    if (change === undefined) continue
    const wording = LEAF_CHANGE[change]
    if (variant === undefined || wording.variant === 'failure') variant = wording.variant
    count++
    if (shown.length === MAX_SHOWN_CHANGES) {
      if (change !== 'blocked') continue
      // Keep the first blockers without reordering the retained changes.
      const index = shown.findLastIndex((item) => item.change !== 'blocked')
      if (index < 0) continue
      shown.splice(index, 1)
    }
    shown.push({ title: leaf.title, change })
  }
  if (variant === undefined) return
  const parts = shown.map(
    ({ title, change }) => `${quotedTitle(title, '任务')}${LEAF_CHANGE[change].text}`,
  )
  if (count > MAX_SHOWN_CHANGES) parts.push(`另有 ${count - MAX_SHOWN_CHANGES} 项状态变化`)
  const plan = quotedTitle(tree.title, '时间线')
  if (planChange === 'blocked') parts.unshift(`${plan}任务树已阻塞，暂无可执行任务`)
  const changes = parts.join('；')
  return {
    kind: 'timeline',
    detail: planChange === 'blocked' ? changes : `${plan}中的${changes}`,
    variant,
  }
}

class TimelineMonitor {
  private readonly sessions = new Map<Session, Tracking>()
  private readonly ctx: HostContext
  private readonly send: SessionNoticeSender
  private disposed = false

  constructor(ctx: HostContext, send: SessionNoticeSender) {
    this.ctx = ctx
    this.send = send
  }

  begin(value: unknown): void {
    if (this.disposed) return
    const execution = executionOf(value)
    if (execution === undefined) return
    const { session, callId, token } = execution
    let tracked = this.sessions.get(session)
    if (tracked === undefined) {
      if (this.sessions.size >= MAX_SESSIONS) return
      const baseline = readBaseline(this.ctx, session)
      if (baseline === undefined) return
      tracked = { baseline, calls: new Map() }
      this.sessions.set(session, tracked)
    }
    if (tracked.calls.has(token)) return
    let ambiguous = false
    for (const call of tracked.calls.values()) {
      if (call.callId !== callId) continue
      call.ambiguous = true
      ambiguous = true
    }
    if (tracked.calls.size >= MAX_CALLS_PER_SESSION) return
    tracked.calls.set(token, { callId, afterSeq: session.seq - 1, ambiguous, sawRecord: false })
  }

  observe(session: unknown, event: unknown): void {
    if (!isRecord(event) || typeof event.type !== 'string' || !TREE_EVENTS.has(event.type)) return
    if (!isSession(session)) return
    const tracked = this.sessions.get(session)
    if (tracked === undefined) return
    const { baseline } = tracked
    if (
      event.ignorable !== true ||
      typeof event.seq !== 'number' ||
      event.seq !== session.seq - 1 ||
      event.seq <= baseline.watermark ||
      !isRecord(event.data) ||
      event.data.sessionId !== session.id
    )
      return

    // Plugin records append singly and publish in log order, before tool finalization.
    baseline.watermark = event.seq
    if (event.data.version !== 1) {
      tracked.baseline = emptyBaseline(event.seq)
    } else if (event.type === TREE_EVENT) {
      this.observeTree(tracked, event.data, event.seq)
    } else {
      // Imports and removals may alter the next call's baseline; neither may notify.
      tracked.baseline = readBaseline(this.ctx, session) ?? emptyBaseline(event.seq)
    }
  }

  private observeTree(tracked: Tracking, data: unknown, seq: number): void {
    const record = treeRecordSchema.safeParse(data).data
    const leaves = record === undefined ? undefined : leavesOf(record.tree)
    if (record === undefined || leaves === undefined) {
      tracked.baseline = emptyBaseline(seq)
      return
    }
    const { baseline, calls } = tracked
    const { callId, tree } = record
    const before = baseline.trees.get(tree.id)
    const after = statusesOf(leaves)
    // A flush failure may still leave this record in the live log. Later
    // edits use that log state, while only this call's success may notify.
    rememberTree(baseline, tree.id, after)
    const call = [...calls.values()].find((pending) => pending.callId === callId)
    if (call === undefined || call.ambiguous || seq <= call.afterSeq) return
    if (call.sawRecord) {
      call.ambiguous = true
      return
    }
    call.sawRecord = true
    const notice = before === undefined ? undefined : noticeOf(tree, before, leaves, after)
    if (notice !== undefined) call.notice = notice
  }

  result(value: unknown, outcome: unknown): void {
    const execution = executionOf(value)
    if (execution === undefined) return
    const { session, callId, token } = execution
    const tracked = this.sessions.get(session)
    const call = tracked?.calls.get(token)
    if (tracked === undefined || call === undefined || call.callId !== callId) return
    tracked.calls.delete(token)
    if (tracked.calls.size === 0) this.sessions.delete(session)
    if (
      !call.ambiguous &&
      call.notice !== undefined &&
      isRecord(outcome) &&
      outcome.isError === false
    ) {
      this.send(session, call.notice)
    }
  }

  dispose(): void {
    this.disposed = true
    this.sessions.clear()
  }
}

/** Observe one supported live Timeline task update, only after a successful final tool outcome. */
export function startTimelineNotices(ctx: HostContext, send: SessionNoticeSender): void {
  ctx.effect(() => {
    const monitor = new TimelineMonitor(ctx, send)
    const offExecute = ctx.on(
      'tools/execute',
      (exec, next) => {
        try {
          monitor.begin(exec)
        } catch {
          // Observation must never prevent the real tool dispatch.
        }
        return next()
      },
      { global: true, prepend: true },
    )
    const offEvent = ctx.on('session/event', (session, event) => monitor.observe(session, event), {
      global: true,
    })
    const offResult = ctx.on('tools/result', (exec, result) => monitor.result(exec, result), {
      global: true,
    })
    return () => {
      monitor.dispose()
      offResult()
      offEvent()
      offExecute()
    }
  }, 'dsh-desktop-notify: Timeline notices')
}
