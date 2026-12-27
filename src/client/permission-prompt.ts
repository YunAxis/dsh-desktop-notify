// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import type { BrowserPreferencesStore } from './browser-preferences.ts'
import type { ClientContext } from './dsh-ctx.ts'
import {
  type PermissionState,
  readPermissionState,
  requestNotificationPermission,
  watchPermission,
} from './permission-state.ts'
import { ensureStyles } from './styles.ts'

export {
  type PermissionState,
  readPermissionState,
  requestNotificationPermission,
  watchPermission,
} from './permission-state.ts'

export interface PermissionPromptOptions {
  readonly request?: () => Promise<PermissionState>
  readonly browserPreferences?: Pick<BrowserPreferencesStore, 'get' | 'subscribe'>
}

type PromptState = Exclude<PermissionState, 'granted' | 'unsupported'>

const DISMISSAL_KEY = 'dsh-desktop-notify:permission-prompt:v1'
const DISMISSAL_TTL_MS = 24 * 60 * 60 * 1_000

const PROMPT_COPY: Record<PromptState, { readonly title: string; readonly detail: string }> = {
  default: {
    title: '允许当前浏览器通知',
    detail: '授权只影响当前浏览器和此站点。你也可以稍后在桌面通知设置中申请。',
  },
  denied: {
    title: '当前浏览器已拒绝通知',
    detail: '如需接收通知，请在地址栏的站点权限中允许通知，再回到此页面。',
  },
  insecure: {
    title: '当前页面不是安全上下文',
    detail:
      '局域网 HTTP 页面无法申请通知。请改用受信任的 HTTPS，或通过 SSH 隧道从本机 localhost 访问。修改站点权限不会生效。',
  },
}

function isPromptState(state: PermissionState): state is PromptState {
  return state === 'default' || state === 'denied' || state === 'insecure'
}

function isCurrentDismissal(value: unknown, state: PermissionState, now: number): boolean {
  if (!isPromptState(state) || typeof value !== 'object' || value === null) return false
  const { state: saved, expiresAt } = value as { state?: unknown; expiresAt?: unknown }
  return (
    saved === state &&
    typeof expiresAt === 'number' &&
    Number.isSafeInteger(expiresAt) &&
    expiresAt > now &&
    expiresAt - now <= DISMISSAL_TTL_MS
  )
}

function parseDismissal(raw: string): unknown {
  if (raw.length > 128) return null
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

function createDismissalCache(win: Window) {
  let unsaved: { readonly state: PromptState; readonly expiresAt: number } | null = null
  return {
    // localStorage scopes this UI preference to the browser profile and origin.
    // A grant or other live transition invalidates the old dismissal.
    hides(state: PermissionState): boolean {
      const now = Date.now()
      if (isCurrentDismissal(unsaved, state, now)) return true
      unsaved = null
      try {
        const storage = win.localStorage
        const raw = storage.getItem(DISMISSAL_KEY)
        if (raw === null) return false
        if (isCurrentDismissal(parseDismissal(raw), state, now)) return true
        storage.removeItem(DISMISSAL_KEY)
      } catch {
        // Unavailable or read-only storage cannot affect the live permission.
      }
      return false
    },
    remember(state: PromptState): void {
      const entry = { state, expiresAt: Date.now() + DISMISSAL_TTL_MS }
      try {
        win.localStorage.setItem(DISMISSAL_KEY, JSON.stringify(entry))
      } catch {
        unsaved = entry
      }
    },
  }
}

function trapTab(doc: Document, event: KeyboardEvent, buttons: readonly HTMLButtonElement[]): void {
  if (event.key !== 'Tab') return
  const focusable = buttons.filter((button) => button.isConnected && !button.disabled)
  const first = focusable[0]
  const last = focusable[focusable.length - 1]
  if (first === undefined || last === undefined) return
  const boundary = event.shiftKey ? first : last
  if (doc.activeElement !== boundary && focusable.some((button) => button === doc.activeElement)) {
    return
  }
  event.preventDefault()
  const next = event.shiftKey ? last : first
  next.focus()
}

type PromptAction = 'accept' | 'dismiss'

function createDialog(doc: Document, onAction: (action: PromptAction) => void) {
  ensureStyles()
  const previousFocus = doc.activeElement
  const root = doc.createElement('div')
  root.setAttribute('data-ddn-permission-prompt', '1')
  root.setAttribute('data-ddn-ui', 'permission')
  root.className = 'ddn-overlay'

  const dialog = doc.createElement('div')
  dialog.className = 'ddn-modal'
  dialog.setAttribute('role', 'dialog')
  dialog.setAttribute('aria-modal', 'true')
  dialog.setAttribute('aria-labelledby', 'ddn-permission-title')
  dialog.setAttribute('aria-describedby', 'ddn-permission-detail')
  const title = doc.createElement('h2')
  title.id = 'ddn-permission-title'
  title.className = 'ddn-modal__title'
  const detail = doc.createElement('p')
  detail.id = 'ddn-permission-detail'
  detail.className = 'ddn-modal__body'
  detail.setAttribute('aria-live', 'polite')

  const actions = doc.createElement('div')
  actions.className = 'ddn-modal__actions'
  const cancel = doc.createElement('button')
  cancel.type = 'button'
  cancel.className = 'ddn-btn ddn-btn--ghost'
  cancel.textContent = '稍后设置'
  cancel.addEventListener('click', () => {
    if (cancel.isConnected) onAction('dismiss')
  })
  const accept = doc.createElement('button')
  accept.type = 'button'
  accept.className = 'ddn-btn ddn-btn--primary'
  accept.addEventListener('click', () => {
    if (root.isConnected) onAction('accept')
  })
  actions.append(accept)
  dialog.append(title, detail, actions)
  root.append(dialog)

  const buttons = [cancel, accept]
  const onKeyDown = (event: KeyboardEvent): void => {
    if (
      event.defaultPrevented ||
      event.isComposing ||
      event.ctrlKey ||
      event.metaKey ||
      event.altKey
    )
      return
    if (event.key === 'Escape') {
      event.stopPropagation()
      event.preventDefault()
      onAction('dismiss')
    } else if (event.key === 'Tab') {
      event.stopPropagation()
      trapTab(doc, event, buttons)
    }
  }

  let renderedState: PromptState | null = null
  let renderedAsking = false
  return {
    open(): void {
      doc.body.append(root)
      root.addEventListener('keydown', onKeyDown)
      if (cancel.isConnected) cancel.focus()
      else accept.focus()
    },
    update(state: PromptState, requesting: boolean): void {
      const asking = state === 'default' && requesting
      const stateChanged = state !== renderedState
      if (!stateChanged && asking === renderedAsking) return
      const focused = doc.activeElement
      if (stateChanged) {
        const copy = PROMPT_COPY[state]
        title.textContent = copy.title
        detail.textContent = copy.detail
      }
      accept.textContent = asking ? '等待浏览器授权…' : state === 'default' ? '申请授权' : '知道了'
      accept.disabled = asking
      if (stateChanged) {
        if (state !== 'default') cancel.remove()
        else if (cancel.parentNode !== actions) actions.prepend(cancel)
      }
      renderedState = state
      renderedAsking = asking
      if (focused === accept && asking) cancel.focus()
      if (focused === cancel && state !== 'default') accept.focus()
    },
    close(): void {
      const hadFocus = root.contains(doc.activeElement)
      root.removeEventListener('keydown', onKeyDown)
      root.remove()
      if (hadFocus && previousFocus instanceof HTMLElement && previousFocus.isConnected) {
        previousFocus.focus()
      }
    },
  }
}

function startPrompt(
  win: Window,
  doc: Document,
  request: () => Promise<PermissionState>,
  browserPreferences: PermissionPromptOptions['browserPreferences'],
): () => void {
  const cache = createDismissalCache(win)
  let mounted: ReturnType<typeof createDialog> | null = null
  let currentState: PromptState | null = null
  let disposed = false
  let requesting = false

  function close(): void {
    const prompt = mounted
    mounted = null
    currentState = null
    prompt?.close()
  }

  function reconcile(state: PermissionState): void {
    if (disposed) return
    if (
      browserPreferences?.get().browserEnabled === false ||
      cache.hides(state) ||
      !isPromptState(state)
    ) {
      close()
      return
    }
    if (mounted === null && doc.visibilityState === 'hidden') return
    currentState = state
    if (mounted === null) {
      mounted = createDialog(doc, act)
      mounted.update(state, requesting)
      mounted.open()
    } else {
      mounted.update(state, requesting)
    }
  }

  function act(action: PromptAction): void {
    const live = readPermissionState()
    if (browserPreferences?.get().browserEnabled === false || live !== currentState) {
      reconcile(live)
      return
    }
    if (action === 'dismiss' || live !== 'default') {
      cache.remember(live)
      close()
      return
    }
    if (requesting) return
    requesting = true
    mounted?.update(live, requesting)
    const settle = (): void => {
      requesting = false
      if (!disposed) reconcile(readPermissionState())
    }
    try {
      void request().then(settle, settle)
    } catch {
      settle()
    }
  }

  function onStorage(event: StorageEvent): void {
    if (event.key === DISMISSAL_KEY || event.key === null) reconcile(readPermissionState())
  }

  const onForeground = (): void => {
    if (doc.visibilityState !== 'hidden') reconcile(readPermissionState())
  }
  win.addEventListener('storage', onStorage)
  win.addEventListener('focus', onForeground)
  win.addEventListener('pageshow', onForeground)
  doc.addEventListener('visibilitychange', onForeground)
  const stopWatch = watchPermission(reconcile)
  let enabled = browserPreferences?.get().browserEnabled
  const stopPreferences = browserPreferences?.subscribe((next) => {
    if (enabled === next.browserEnabled) return
    enabled = next.browserEnabled
    reconcile(readPermissionState())
  })
  return () => {
    disposed = true
    stopWatch()
    stopPreferences?.()
    doc.removeEventListener('visibilitychange', onForeground)
    win.removeEventListener('pageshow', onForeground)
    win.removeEventListener('focus', onForeground)
    win.removeEventListener('storage', onStorage)
    close()
  }
}

const promptOwners = new WeakMap<Document, { users: number; readonly dispose: () => void }>()

function retainPrompt(win: Window, doc: Document, options: PermissionPromptOptions) {
  const owner = promptOwners.get(doc) ?? {
    users: 0,
    dispose: startPrompt(
      win,
      doc,
      options.request ?? requestNotificationPermission,
      options.browserPreferences,
    ),
  }
  promptOwners.set(doc, owner)
  owner.users += 1
  let released = false
  return () => {
    if (released) return
    released = true
    owner.users -= 1
    if (owner.users === 0) {
      promptOwners.delete(doc)
      owner.dispose()
    }
  }
}

/** Install one dismissible permission dialog owned by the plugin effect. */
export function installPermissionPrompt(
  ctx: ClientContext,
  options: PermissionPromptOptions = {},
): void {
  if (typeof document === 'undefined' || typeof window === 'undefined' || document.body === null)
    return
  const doc = document
  const win = window
  ctx.effect(() => retainPrompt(win, doc, options), 'dsh-desktop-notify: permission prompt')
}
