// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { describe, expect, it, vi } from 'vitest'
import type { HostContext } from '../../src/host/dsh.ts'
import type { SessionNoticeSender } from '../../src/host/sessions.ts'
import { startTimelineNotices } from '../../src/host/timeline-notices.ts'

type Status = 'pending' | 'active' | 'paused' | 'blocked' | 'done' | 'retired'

function task(id: string, status: Status, parent: string | null = null, title = id) {
  return { id, status, parent, title, note: 'private note', details: 'private details' }
}

function tree(tasks: ReturnType<typeof task>[], id = 'plan-1', title = '计划') {
  return { id, title, tasks }
}

type Tree = ReturnType<typeof tree>

interface FixtureSession {
  readonly id: string
  seq: number
  activeTreeId: string | null
  trees: Tree[]
}

function session(...trees: Tree[]): FixtureSession {
  return { id: 'session-1', seq: 40, activeTreeId: trees[0]?.id ?? null, trees }
}

function execution(target: FixtureSession, callId = 'call-1', name = 'timeline_tasks') {
  return { name, callId, token: Symbol(callId), agent: { session: target } }
}

const SUCCESS = {
  isError: false,
  value: { content: 'fake tool text: all tasks blocked', receipt: null },
  content: [{ type: 'text', text: 'private tool output' }],
}
const FAILED = { isError: true, error: { message: 'private flush error' } }
const TREE_EVENT = 'plugin:timeline/tree'

type Listener = (...args: unknown[]) => unknown

function fixture() {
  let stop = () => {}
  let editId = 0
  const listeners = new Map<string, Listener>()
  const snapshots = vi.fn((target: FixtureSession, _keys: readonly string[]): unknown => ({
    asOfSeq: target.seq - 1,
    values: { timeline: { activeTreeId: target.activeTreeId, trees: target.trees } },
  }))
  const getService = vi.fn((name: string): unknown =>
    name === 'sessionProjections' ? { snapshot: snapshots } : undefined,
  )
  const on = vi.fn((name: string, listener: Listener, _options: unknown) => {
    listeners.set(name, listener)
    return () => listeners.delete(name)
  })
  const ctx = {
    on,
    effect(activate: () => () => void) {
      stop = activate()
      return stop
    },
    get: getService,
  } as unknown as HostContext
  const send = vi.fn<SessionNoticeSender>()
  startTimelineNotices(ctx, send)

  function emit(name: string, ...args: unknown[]): unknown {
    return listeners.get(name)?.(...args)
  }

  function append(target: FixtureSession, type: string, data: object) {
    const frame = { type, ignorable: true, time: 1, seq: target.seq++, data }
    emit('session/event', target, frame)
    return frame
  }

  function appendTree(exec: ReturnType<typeof execution>, next: Tree) {
    const target = exec.agent.session
    target.activeTreeId = next.id
    target.trees = target.trees.some((item) => item.id === next.id)
      ? target.trees.map((item) => (item.id === next.id ? next : item))
      : [...target.trees, next]
    return append(target, TREE_EVENT, {
      version: 1,
      sessionId: target.id,
      callId: exec.callId,
      tree: next,
      receipt: null,
    })
  }

  function execute(exec: unknown, next = async (): Promise<unknown> => SUCCESS): Promise<unknown> {
    return listeners.has('tools/execute')
      ? Promise.resolve(emit('tools/execute', exec, next))
      : next()
  }

  function result(exec: unknown, outcome: unknown = SUCCESS): void {
    emit('tools/result', exec, outcome)
  }

  async function edit(
    target: FixtureSession,
    next: Tree,
    outcome: unknown = SUCCESS,
  ): Promise<void> {
    const exec = execution(target, `edit-${++editId}`)
    await execute(exec, async () => {
      appendTree(exec, next)
      return outcome
    })
    result(exec, outcome)
  }

  return {
    append,
    appendTree,
    dispose: () => stop(),
    edit,
    emit,
    execute,
    getService,
    on,
    result,
    send,
    snapshots,
  }
}

describe('live Timeline notices', () => {
  it.each([
    ['active', 'done', '已完成', 'success'],
    ['pending', 'blocked', '已阻塞', 'failure'],
    ['blocked', 'pending', '已解除阻塞', 'neutral'],
    ['blocked', 'active', '已解除阻塞', 'neutral'],
    ['active', 'paused', '已暂停', 'pending'],
    ['paused', 'active', '已恢复', 'neutral'],
    ['paused', 'pending', '已恢复', 'neutral'],
  ] as const)(
    'reports a leaf changing from %s to %s once the tool succeeds',
    async (before, after, text, variant) => {
      const h = fixture()
      const other = task('another', 'pending')
      const target = session(tree([task('one', before), other]))
      const exec = execution(target)
      await expect(
        h.execute(exec, async () => {
          expect(h.snapshots.mock.calls).toEqual([[target, ['timeline']]])
          const frame = h.appendTree(exec, tree([task('one', after), other]))
          h.emit('session/event', target, frame)
          expect(h.send).not.toHaveBeenCalled()
          return SUCCESS
        }),
      ).resolves.toBe(SUCCESS)
      h.result(exec)
      h.result(exec)
      expect(h.send.mock.calls).toEqual([
        [target, { kind: 'timeline', detail: `「计划」中的「one」${text}`, variant }],
      ])
    },
  )

  it('coalesces mixed task updates under one plan name without calling the plan blocked', async () => {
    const h = fixture()
    const first = task('one', 'active', null, '核对清单')
    const second = task('two', 'pending', null, '等待评审')
    const other = task('remaining', 'pending')
    const plan = (tasks: Tree['tasks']) => tree(tasks, 'release', '发布准备')
    const target = session(plan([first, second, other]))
    await h.edit(
      target,
      plan([{ ...first, status: 'done' }, { ...second, status: 'blocked' }, other]),
    )
    expect(h.send).toHaveBeenCalledExactlyOnceWith(target, {
      kind: 'timeline',
      detail: '「发布准备」中的「核对清单」已完成；「等待评审」已阻塞',
      variant: 'failure',
    })
  })

  it('keeps late blockers visible in a bounded batch without reordering retained tasks', async () => {
    const h = fixture()
    const rows = ['甲', '乙', '丙', '丁', '戊', '己'].map((id) => task(id, 'active'))
    const target = session(tree(rows))
    await h.edit(
      target,
      tree(
        rows.map((row, i) => ({
          ...row,
          status: i < 3 ? 'done' : i < 5 ? 'blocked' : 'active',
        })),
      ),
    )
    expect(h.send).toHaveBeenCalledExactlyOnceWith(target, {
      kind: 'timeline',
      variant: 'failure',
      detail: '「计划」中的「甲」已完成；「丁」已阻塞；「戊」已阻塞；另有 2 项状态变化',
    })
  })

  it('reports whole-tree completion instead of repeating the last leaf completion', async () => {
    const h = fixture()
    const target = session(
      tree([task('group', 'active'), task('phase', 'active', 'group'), task('removed', 'retired')]),
    )
    await h.edit(
      target,
      tree([task('group', 'done'), task('phase', 'done', 'group'), task('removed', 'retired')]),
    )
    expect(h.send.mock.calls).toEqual([
      [
        target,
        {
          kind: 'timeline',
          variant: 'success',
          detail: '「计划」任务树已完成',
        },
      ],
    ])
  })

  it('reports overall blockage only when no pending or active leaf remains', async () => {
    const h = fixture()
    const blocked = task('one', 'blocked')
    const paused = task('two', 'paused')
    const target = session(tree([task('one', 'active'), task('two', 'pending')]))
    await h.edit(target, tree([blocked, task('two', 'pending')]))
    await h.edit(target, tree([blocked, paused]))
    await h.edit(target, tree([{ ...blocked, note: 'edited note' }, paused]))
    expect(h.send.mock.calls).toEqual([
      [target, { kind: 'timeline', variant: 'failure', detail: '「计划」中的「one」已阻塞' }],
      [
        target,
        {
          kind: 'timeline',
          variant: 'failure',
          detail: '「计划」任务树已阻塞，暂无可执行任务；「two」已暂停',
        },
      ],
    ])
  })

  it('does not treat empty, paused-only, or retired-only trees as blocked or completed', async () => {
    const h = fixture()
    const target = session(tree([]))
    await h.edit(target, tree([task('later', 'paused')]))
    await h.edit(target, tree([task('later', 'retired')]))
    expect(h.send).not.toHaveBeenCalled()
  })

  it('ignores progress and metadata edits, new leaf state, and structural changes alone', async () => {
    const h = fixture()
    const keep = task('keep', 'pending')
    const target = session(
      tree([
        keep,
        task('old-leaf', 'active'),
        task('old-group', 'active'),
        task('child', 'active', 'old-group'),
      ]),
    )
    await h.edit(
      target,
      tree([
        { ...keep, title: 'renamed', note: 'new note' },
        task('old-leaf', 'blocked'),
        task('new-child', 'blocked', 'old-leaf'),
        task('old-group', 'done'),
        task('child', 'retired', 'old-group'),
        task('new-leaf', 'done'),
      ]),
    )
    await h.edit(
      target,
      tree([
        ...target.trees.flatMap((row) => row.tasks).map((row) => ({ ...row, done: [1, 2] })),
        task('started', 'active'),
      ]),
    )
    expect(h.send).not.toHaveBeenCalled()
  })

  it('treats a task with only retired children as a leaf and keeps display order', async () => {
    const h = fixture()
    const child = task('old', 'retired', 'former-group')
    const keep = task('keep', 'pending')
    const target = session(
      tree([task('first', 'active'), child, task('former-group', 'active'), keep]),
    )

    await h.edit(
      target,
      tree([task('first', 'done'), child, task('former-group', 'blocked'), keep]),
    )

    expect(h.send).toHaveBeenCalledExactlyOnceWith(target, {
      kind: 'timeline',
      detail: '「计划」中的「first」已完成；「former-group」已阻塞',
      variant: 'failure',
    })
  })

  it('does not infer a transition across an invalid tree with a duplicate retired task id', async () => {
    const h = fixture()
    const target = session(tree([task('one', 'active')]))

    await h.edit(target, tree([task('one', 'done'), task('one', 'retired')]))
    await h.edit(target, tree([task('one', 'done')]))

    expect(h.send).not.toHaveBeenCalled()
  })

  it('keeps the active tree in the baseline even when earlier plans exhaust the leaf budget', async () => {
    const h = fixture()
    const tasks = Array.from({ length: 1_000 }, (_, index) => task(`task-${index}`, 'active'))
    const earlier = Array.from({ length: 9 }, (_, index) => tree(tasks, `other-${index}`))
    const active = tree([task('one', 'active')], 'selected')
    const target = session(...earlier, active)
    target.activeTreeId = active.id

    await h.edit(target, tree([task('one', 'done')], active.id))

    expect(h.send).toHaveBeenCalledExactlyOnceWith(target, {
      kind: 'timeline',
      detail: '「计划」任务树已完成',
      variant: 'success',
    })
  })

  it('keeps each call’s own event-order diff when final results arrive out of order', async () => {
    const h = fixture()
    const keep = task('keep', 'pending')
    const target = session(tree([task('one', 'active'), keep]))
    const a = execution(target, 'first')
    const b = execution(target, 'second')
    const first = Promise.withResolvers<unknown>()
    const aDispatch = h.execute(a, () => first.promise)
    const bDispatch = h.execute(b, async () => {
      h.appendTree(a, tree([task('one', 'blocked'), keep]))
      h.appendTree(b, tree([task('one', 'pending'), keep]))
      return SUCCESS
    })
    await bDispatch
    h.result(b)
    first.resolve(SUCCESS)
    await aDispatch
    h.result(a)
    expect(h.snapshots).toHaveBeenCalledTimes(1)
    expect(h.send.mock.calls.map(([, notice]) => notice.detail)).toEqual([
      '「计划」中的「one」已解除阻塞',
      '「计划」中的「one」已阻塞',
    ])
  })

  it('uses the advanced live baseline after a failed flush but does not report that failure as a transition', async () => {
    const h = fixture()
    const keep = task('keep', 'pending')
    const target = session(tree([task('one', 'active'), keep]))
    const a = execution(target, 'first')
    const b = execution(target, 'second')
    const first = Promise.withResolvers<unknown>()
    const aDispatch = h.execute(a, () => first.promise)
    await h.execute(b, async () => {
      h.appendTree(a, tree([task('one', 'blocked'), keep]))
      h.appendTree(b, tree([task('one', 'blocked'), { ...keep, note: 'a later edit' }]))
      return SUCCESS
    })
    first.resolve(FAILED)
    await aDispatch
    h.result(a, FAILED)
    h.result(b)
    h.result(a, SUCCESS)
    const retry = execution(target, a.callId)
    await h.execute(retry)
    h.result(retry)
    expect(h.send).not.toHaveBeenCalled()
  })

  it('correlates exact session and execution identity, failing closed for simultaneous duplicate call IDs', async () => {
    const h = fixture()
    const target = session(tree([task('one', 'active')]))
    const other = { ...session(tree([task('one', 'active')])), id: 'session-2' }
    const a = execution(target)
    const duplicate = execution(target)
    const isolated = execution(other)
    const wait = Promise.withResolvers<unknown>()
    const aDispatch = h.execute(a, () => wait.promise)
    const isolatedDispatch = h.execute(isolated, () => wait.promise)
    await h.execute(duplicate, async () => {
      h.appendTree(a, tree([task('one', 'done')]))
      h.appendTree(isolated, tree([task('one', 'blocked')]))
      return SUCCESS
    })
    h.result(duplicate)
    h.result({ ...isolated, token: Symbol('different execution') })
    h.result({ ...isolated, name: 'other_tool' })
    expect(h.send).not.toHaveBeenCalled()
    wait.resolve(SUCCESS)
    await Promise.all([aDispatch, isolatedDispatch])
    h.result(a)
    h.result(isolated)
    expect(h.send).toHaveBeenCalledExactlyOnceWith(
      other,
      expect.objectContaining({ variant: 'failure' }),
    )
  })

  it('does not notify from historical frames, annotations, reports, or a text-only tool result', async () => {
    const h = fixture()
    const target = session(tree([task('one', 'active')]))
    const exec = execution(target)
    const data = {
      version: 1,
      sessionId: target.id,
      callId: exec.callId,
      tree: tree([task('one', 'done')]),
    }
    h.emit('session/event', target, { type: TREE_EVENT, seq: 39, ignorable: true, data })
    await h.execute(exec, async () => {
      h.emit('session/event', target, { type: TREE_EVENT, seq: 39, ignorable: true, data })
      for (const suffix of ['report', 'annotation', 'reply', 'priority', 'select']) {
        h.append(target, `plugin:timeline/${suffix}`, data)
      }
      h.append(target, TREE_EVENT, { ...data, sessionId: 'another-session' })
      return SUCCESS
    })
    h.result(exec)
    const unrelated = execution(target, 'other', 'timeline_tree')
    await h.execute(unrelated, async () => h.appendTree(unrelated, data.tree))
    h.result(unrelated)
    expect(h.send).not.toHaveBeenCalled()
  })

  it('uses a published import only as the baseline of a future legitimate edit', async () => {
    const h = fixture()
    const target = session(tree([task('old', 'active')]))
    const exec = execution(target)
    await h.execute(exec, async () => {
      const imported = tree([task('restored', 'blocked')], 'imported')
      const data = { version: 1, sessionId: target.id, callId: exec.callId, tree: imported }
      h.append(target, 'plugin:timeline/import', { ...data, prepared: true })
      target.trees.push(imported)
      target.activeTreeId = imported.id
      h.append(target, 'plugin:timeline/import-ready', data)
      expect(h.send).not.toHaveBeenCalled()
      h.appendTree(exec, tree([task('restored', 'pending')], imported.id))
      return SUCCESS
    })
    h.result(exec)
    expect(h.send).toHaveBeenCalledExactlyOnceWith(
      target,
      expect.objectContaining({ detail: '「计划」中的「restored」已解除阻塞' }),
    )
  })

  it('does not trust an unsupported record or resume from a stale baseline after one', async () => {
    const h = fixture()
    const target = session(tree([task('one', 'active')]))
    const exec = execution(target)
    await h.execute(exec, async () => {
      h.append(target, TREE_EVENT, {
        version: 2,
        sessionId: target.id,
        callId: 'future',
        tree: tree([task('one', 'done')]),
      })
      h.appendTree(exec, tree([task('one', 'done')]))
      return SUCCESS
    })
    h.result(exec)
    expect(h.send).not.toHaveBeenCalled()
  })

  it.each(['missing-service', 'missing-projection', 'projection-throws', 'stale-cut'] as const)(
    'passes the real call through without false notices for %s',
    async (unsupported) => {
      const h = fixture()
      switch (unsupported) {
        case 'missing-service':
          h.getService.mockReturnValue(undefined)
          break
        case 'missing-projection':
          h.snapshots.mockReturnValue({ asOfSeq: 39, values: {} })
          break
        case 'projection-throws':
          h.snapshots.mockImplementation(() => {
            throw new Error('snapshot unavailable')
          })
          break
        case 'stale-cut':
          h.snapshots.mockReturnValue({
            asOfSeq: 1,
            values: { timeline: { activeTreeId: null, trees: [] } },
          })
          break
      }
      const target = session(tree([task('one', 'active')]))
      await h.edit(target, tree([task('one', 'done')]))
      expect(target.trees[0]?.tasks[0]?.status).toBe('done')
      expect(h.send).not.toHaveBeenCalled()
    },
  )

  it('summarizes large updates with bounded one-line titles and no raw notes or output', async () => {
    const h = fixture()
    const title = `任务\r\n${'😀'.repeat(50)}`
    const before = Array.from({ length: 7 }, (_, index) =>
      task(`id-${index}`, 'active', null, `${index} ${title}`),
    )
    const remaining = task('remaining', 'pending')
    const target = session(tree([...before, remaining], 'plans', title))
    await h.edit(
      target,
      tree(
        [...before.map((row) => ({ ...row, status: 'done' }) as const), remaining],
        'plans',
        title,
      ),
    )
    const detail = h.send.mock.calls[0]?.[1].detail ?? ''
    expect(h.send).toHaveBeenCalledTimes(1)
    expect(detail).toMatch(/^「任务 [^」]+」中的「0 任务 [^」]+」已完成；/u)
    expect(detail).toContain('另有 4 项状态变化')
    expect(detail).toContain('…')
    expect(detail).not.toMatch(/private|[\r\n]|\uFFFD/u)
    expect(Array.from(detail).length).toBeLessThan(250)
  })

  it('registers scoped observations globally and clears pending work on disposal', async () => {
    const h = fixture()
    expect(h.on.mock.calls.map(([name, , options]) => [name, options])).toEqual([
      ['tools/execute', { global: true, prepend: true }],
      ['session/event', { global: true }],
      ['tools/result', { global: true }],
    ])
    const target = session(tree([task('one', 'active')]))
    const exec = execution(target)
    await h.execute(exec, async () => h.appendTree(exec, tree([task('one', 'done')])))
    h.dispose()
    h.result(exec)
    const capturedResult = h.on.mock.calls.find(([name]) => name === 'tools/result')?.[1]
    capturedResult?.(exec, SUCCESS)
    const capturedExecute = h.on.mock.calls.find(([name]) => name === 'tools/execute')?.[1]
    const next = vi.fn(async () => SUCCESS)
    await expect(capturedExecute?.(exec, next)).resolves.toBe(SUCCESS)
    expect(next).toHaveBeenCalledTimes(1)
    expect(h.snapshots).toHaveBeenCalledTimes(1)
    expect(h.send).not.toHaveBeenCalled()
  })
})
