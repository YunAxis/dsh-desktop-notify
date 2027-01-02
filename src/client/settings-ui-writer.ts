// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import type { KindSetting, NotificationKind } from '../shared/kinds.ts'
import type { ConfigFormLike, ConfigFormSnapshotLike } from './dsh-ctx.ts'
import { applyKindPatch, hostValueOf, normalizedTypes, sameSetting } from './settings-ui-model.ts'
import type { PageFormLike, ReactLike } from './settings-ui-types.ts'

interface SettingsWriteError {
  readonly field: string
  readonly message: string
}

export interface SettingsWriter {
  readonly busy: string | null
  readonly error: SettingsWriteError | null
  readonly optimistic: Readonly<Record<string, unknown>>
  readonly setSwitch: (field: string, next: boolean) => void
  readonly setKind: (kind: NotificationKind, patch: Partial<Omit<KindSetting, 'kind'>>) => void
}

export interface SettingsWriterOptions {
  readonly form: PageFormLike | undefined
  readonly fullForm: ConfigFormLike | null
  readonly snapshot: ConfigFormSnapshotLike | null
  readonly incoming: ConfigFormSnapshotLike | null
  readonly visible: boolean
}

const SAVE_WAIT_MS = 15_000
const SNAPSHOT_WAIT_MS = 5_000

interface PendingWrite {
  readonly field: string
  readonly key: string
  readonly before: unknown
  readonly next: unknown
  readonly revision: number | undefined
  accepted: boolean
  timer?: ReturnType<typeof setTimeout>
}

function stillAtWriteRevision(write: PendingWrite, state: ConfigFormSnapshotLike | null): boolean {
  return (
    write.revision !== undefined &&
    (state?.status === 'loading' ||
      (state?.status === 'ready' && state.revision === write.revision))
  )
}

/** One pending host mutation, independent of the browser preference store. */
export function useSettingsWriter(
  React: ReactLike,
  options: SettingsWriterOptions,
): SettingsWriter {
  const [write, setWrite] = React.useState<PendingWrite | null>(null)
  const [error, setError] = React.useState<SettingsWriteError | null>(null)
  const inFlight = React.useRef<PendingWrite | null>(null)
  const current = React.useRef(options)
  current.current = options
  const mounted = React.useRef(true)
  const { fullForm, incoming, visible } = options
  const pageProvided = options.form !== undefined

  React.useEffect(() => {
    mounted.current = visible
    setWrite(null)
    setError(null)
    return () => {
      mounted.current = false
      clearTimeout(inFlight.current?.timer)
      inFlight.current = null
    }
  }, [fullForm, pageProvided, visible])

  React.useEffect(() => {
    const pending = inFlight.current
    if (pending?.accepted && !stillAtWriteRevision(pending, incoming)) {
      clearTimeout(pending.timer)
      inFlight.current = null
      setWrite(null)
    }
  }, [incoming])

  const submit = <T>(
    field: string,
    key: string,
    read: (value: Readonly<Record<string, unknown>>) => T,
    update: (before: T) => T,
  ): void => {
    // Guard synchronously: the UI may not yet have rendered the busy state.
    if (!mounted.current || inFlight.current !== null) return
    const { form, fullForm } = current.current
    try {
      const base = form?.state ?? fullForm?.getSnapshot()
      if (base?.status !== 'ready' || !base.writable) return
      const before = read(base.value ?? {})
      const next = update(before)
      if (sameSetting(before, next)) return
      const pending: PendingWrite = {
        field,
        key,
        before,
        next,
        revision: base.revision,
        accepted: false,
      }
      inFlight.current = pending
      setWrite(pending)
      setError(null)
      const finish = (message: string | null): void => {
        if (inFlight.current !== pending) return
        clearTimeout(pending.timer)
        inFlight.current = null
        setWrite(null)
        if (message !== null) setError({ field, message })
      }
      const ops = [{ op: 'set', path: [field], value: next }] as const
      const operation =
        form !== undefined
          ? form.mutate(ops, base.revision)
          : fullForm?.mutate !== undefined
            ? fullForm.mutate(ops, base.revision)
            : fullForm?.set(field, next)
      if (operation === undefined) {
        finish('配置服务尚未就绪。')
        return
      }
      // A remote mutation can outlive its transport. Never retry a write automatically.
      pending.timer = setTimeout(() => {
        finish('保存超时，未能确认结果。请刷新配置后再操作。')
      }, SAVE_WAIT_MS)
      void operation.then(
        (accepted) => {
          if (inFlight.current !== pending) return
          if (!accepted) {
            finish('保存被宿主拒绝，请重试。')
          } else if (stillAtWriteRevision(pending, current.current.incoming)) {
            // The Host accepted the edit; its new revision may not have rendered yet.
            pending.accepted = true
            clearTimeout(pending.timer)
            pending.timer = setTimeout(() => {
              finish('宿主已接受更改，但配置未刷新。请重新打开设置。')
            }, SNAPSHOT_WAIT_MS)
          } else {
            finish(null)
          }
        },
        () => finish('保存失败，请检查插件状态。'),
      )
    } catch {
      clearTimeout(inFlight.current?.timer)
      inFlight.current = null
      setWrite(null)
      setError({ field, message: '保存失败，请检查插件状态。' })
    }
  }

  const optimistic =
    write !== null &&
    sameSetting(hostValueOf(write.field, options.snapshot?.value ?? {}), write.before)
      ? { [write.field]: write.next }
      : {}
  return {
    busy: write?.key ?? null,
    error,
    optimistic,
    setSwitch: (field, next) =>
      submit(
        field,
        field,
        (value) => hostValueOf(field, value),
        () => next,
      ),
    setKind: (kind, patch) =>
      submit('types', `types:${kind}`, normalizedTypes, (before) =>
        applyKindPatch(before, kind, patch),
      ),
  }
}
