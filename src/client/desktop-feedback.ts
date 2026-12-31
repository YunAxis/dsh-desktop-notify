// SPDX-License-Identifier: GPL-3.0-or-later

import type { DesktopFailure } from './desktop-navigation.ts'
import { type ClientContext, type LocaleLike, type LocalizedText, serviceOf } from './dsh-ctx.ts'
import type { ReactLike } from './settings-ui-types.ts'
import { ensureStyles } from './styles.ts'

const copy: Record<DesktopFailure, LocalizedText> = {
  archived: {
    zh: '会话已归档，请在归档中查看。',
    en: 'This session is archived. Check your archive.',
  },
  'session-failed': {
    zh: '会话打开失败，请从会话列表重试。',
    en: 'Could not open this session. Try opening it from the session list.',
  },
  'not-ready': {
    zh: '会话尚未就绪，请稍后在会话列表中查找。',
    en: 'Session not ready. Check the session list in a moment.',
  },
}

/** An optional, click-through status on the desktop shell, never a second OS notification. */
export function registerDesktopFeedback(ctx: ClientContext, react: ReactLike) {
  const slots = ctx.slots
  if (!slots) return
  let current: DesktopFailure | null = null
  const listeners = new Set<(value: DesktopFailure | null) => void>()
  let timer: ReturnType<typeof setTimeout> | undefined
  const publish = (value: DesktopFailure | null) => {
    current = value
    for (const update of listeners) update(value)
  }
  function Status() {
    const [value, setValue] = react.useState(current)
    react.useEffect(() => {
      listeners.add(setValue)
      setValue(current)
      return () => {
        listeners.delete(setValue)
      }
    }, [])
    if (!value) return null
    const locale = serviceOf<LocaleLike>(ctx, 'locale')
    return react.createElement(
      'div',
      {
        'data-ddn-ui': '',
        className: 'ddn-navigation-status',
        role: 'status',
      },
      locale?.resolveText?.(copy[value]) ?? copy[value].zh,
    )
  }
  try {
    ctx.effect(() => {
      ensureStyles()
      const off = slots.inject('shell.overlay', () =>
        slots.register(
          { name: 'shell.overlay', id: 'dsh-desktop-notify.navigation-status' },
          Status,
        ),
      )
      return () => {
        clearTimeout(timer)
        listeners.clear()
        current = null
        if (typeof off === 'function') off()
      }
    }, 'dsh-desktop-notify: navigation status')
  } catch {
    // Older clients may not expose this slot; clicks and ACKs still work.
    return
  }
  return (value: DesktopFailure | null) => {
    clearTimeout(timer)
    publish(value)
    if (value) timer = setTimeout(() => publish(null), 5000)
  }
}
