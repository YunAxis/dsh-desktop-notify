// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * The form controls the settings page composes: a chevron icon, a switch row,
 * and keyboard-accessible menus. React is supplied through props;
 * no component closes over module state.
 */

import type { ReactLike } from './settings-ui-types.ts'

export interface SwitchProps {
  readonly react: ReactLike
  readonly field: string
  readonly label: string
  readonly descriptionId?: string
  readonly checked: boolean
  readonly busyKey?: string
  readonly writable: boolean
  readonly busy: string | null
  readonly onChange: (next: boolean) => void
}

export interface RowProps {
  readonly react: ReactLike
  readonly label: string
  readonly hint?: string
  readonly descriptionId?: string
  readonly control?: unknown
  readonly right?: unknown
  readonly disabled: boolean
}

interface Choice<T extends string> {
  readonly value: T
  readonly label: string
}

export interface SelectMenuProps<T extends string> {
  readonly react: ReactLike
  readonly field: string
  readonly label: string
  readonly descriptionId?: string
  readonly value: T
  readonly options: readonly Choice<T>[]
  readonly retry?: boolean
  readonly busyKey?: string
  readonly writable: boolean
  readonly busy: string | null
  readonly onChange: (next: T) => void
}

interface SelectMenuState<T extends string> {
  readonly open: boolean
  readonly active: number
  readonly setOpen: (value: boolean | ((previous: boolean) => boolean)) => void
  readonly setActive: (value: number) => void
  readonly wrap: { current: HTMLDivElement | null }
  readonly trigger: { current: HTMLButtonElement | null }
  readonly items: { current: (HTMLButtonElement | null)[] }
  readonly locked: boolean
  readonly pending: boolean
  readonly saving: boolean
  readonly choose: (next: T) => void
  readonly move: (delta: number) => void
  readonly menuId: string
}

function renderChevron(React: ReactLike): unknown {
  return React.createElement(
    'svg',
    {
      className: 'ddn-select__chevron',
      width: 10,
      height: 10,
      viewBox: '0 0 16 16',
      fill: 'none',
      'aria-hidden': 'true',
    },
    React.createElement('path', {
      d: 'M4 6l4 4 4-4',
      stroke: 'currentColor',
      strokeWidth: 1.3,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
    }),
  )
}

export function Switch(props: SwitchProps): unknown {
  const React = props.react
  const on = props.checked === true
  const key = props.busyKey ?? props.field
  const locked = !props.writable
  const pending = props.busy !== null
  const saving = props.busy === key
  return React.createElement(
    'button',
    {
      type: 'button',
      className: 'ddn-switch',
      role: 'switch',
      'aria-checked': on ? 'true' : 'false',
      'aria-label': props.label,
      'aria-describedby': props.descriptionId,
      'aria-busy': saving || undefined,
      'aria-disabled': pending || undefined,
      'data-ddn-setting': props.field,
      disabled: locked,
      onClick: () => {
        if (locked || pending) return
        props.onChange(!on)
      },
    },
    React.createElement('span', { className: 'ddn-switch__knob' }),
  )
}

export function Row(props: RowProps): unknown {
  const React = props.react
  return React.createElement(
    'div',
    {
      className: 'ddn-row',
      'data-ddn-disabled': props.disabled ? 'true' : 'false',
    },
    React.createElement(
      'span',
      { className: 'ddn-row__label' },
      props.label,
      props.hint
        ? React.createElement(
            'span',
            { className: 'ddn-row__hint', id: props.descriptionId },
            props.hint,
          )
        : null,
    ),
    React.createElement(
      'div',
      { className: 'ddn-row__control' },
      props.right ?? null,
      props.control ?? null,
    ),
  )
}

function useSelectMenuState<T extends string>(
  React: ReactLike,
  props: SelectMenuProps<T>,
): SelectMenuState<T> {
  const [open, setOpen] = React.useState(false)
  const selected = Math.max(
    0,
    props.options.findIndex((option) => option.value === props.value),
  )
  const [active, setActive] = React.useState(selected)
  const wrap = React.useRef<HTMLDivElement | null>(null)
  const trigger = React.useRef<HTMLButtonElement | null>(null)
  const items = React.useRef<(HTMLButtonElement | null)[]>([])
  const locked = !props.writable
  const pending = props.busy !== null
  const saving = props.busy === (props.busyKey ?? props.field)

  React.useEffect(() => {
    if (!open) return undefined
    const onPointer = (event: PointerEvent): void => {
      const root = wrap.current
      if (root === null || event.target === null) return
      if (root.contains(event.target as Node)) return
      setOpen(false)
    }
    document.addEventListener('pointerdown', onPointer)
    return () => document.removeEventListener('pointerdown', onPointer)
  }, [open])

  React.useEffect(() => {
    if (!open) return
    setActive(selected)
  }, [open, selected])

  React.useEffect(() => {
    if (!open) return
    const item = items.current[active]
    if (item !== null && item !== undefined) item.focus()
  }, [open, active])

  const choose = (next: T): void => {
    setOpen(false)
    trigger.current?.focus()
    if (!locked && !pending && (next !== props.value || props.retry)) props.onChange(next)
  }

  const move = (delta: number): void => {
    const next = Math.min(props.options.length - 1, Math.max(0, active + delta))
    setActive(next)
  }

  const menuId = `ddn-menu-${props.field.replace(/[^a-zA-Z0-9_-]/g, '-')}`

  return {
    open,
    active,
    setOpen,
    setActive,
    wrap,
    trigger,
    items,
    locked,
    pending,
    saving,
    choose,
    move,
    menuId,
  }
}

function renderSelectTrigger<T extends string>(
  React: ReactLike,
  props: SelectMenuProps<T>,
  state: SelectMenuState<T>,
): unknown {
  const valueId = `${state.menuId}-value`
  return React.createElement(
    'button',
    {
      type: 'button',
      ref: state.trigger,
      className: 'ddn-select',
      'data-ddn-setting': props.field,
      'aria-label': props.label,
      'aria-describedby':
        props.descriptionId === undefined ? valueId : `${valueId} ${props.descriptionId}`,
      'aria-haspopup': 'listbox',
      'aria-expanded': state.open ? 'true' : 'false',
      'aria-controls': state.menuId,
      'aria-busy': state.saving || undefined,
      'aria-disabled': state.pending || undefined,
      disabled: state.locked,
      onClick: () => {
        if (state.locked || state.pending) return
        state.setOpen((current) => !current)
      },
      onKeyDown: (event: KeyboardEvent) => {
        if (
          !state.locked &&
          !state.pending &&
          (event.key === 'ArrowDown' || event.key === 'ArrowUp')
        ) {
          event.preventDefault()
          state.setOpen(true)
        } else if (event.key === 'Escape') {
          state.setOpen(false)
        }
      },
    },
    React.createElement(
      'span',
      { id: valueId, className: 'ddn-select__value' },
      props.options.find((option) => option.value === props.value)?.label,
    ),
    renderChevron(React),
  )
}

function renderSelectOption<T extends string>(
  React: ReactLike,
  props: SelectMenuProps<T>,
  state: SelectMenuState<T>,
  option: Choice<T>,
  index: number,
): unknown {
  return React.createElement(
    'button',
    {
      key: option.value,
      ref: (element: HTMLButtonElement | null) => {
        state.items.current[index] = element
      },
      type: 'button',
      className: 'ddn-menu__item',
      role: 'option',
      'aria-selected': option.value === props.value ? 'true' : 'false',
      'aria-disabled': state.locked || state.pending || undefined,
      tabIndex: index === state.active ? 0 : -1,
      onClick: () => state.choose(option.value),
      onKeyDown: (event: KeyboardEvent) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          state.choose(option.value)
        }
      },
    },
    React.createElement('span', { className: 'ddn-menu__label' }, option.label),
    option.value === props.value
      ? React.createElement(
          'span',
          { className: 'ddn-menu__check', 'aria-hidden': 'true' },
          React.createElement(
            'svg',
            { width: 12, height: 12, viewBox: '0 0 16 16', fill: 'none' },
            React.createElement('path', {
              d: 'M3.5 8.5l3 3 6-7',
              stroke: 'currentColor',
              strokeWidth: 1.6,
              strokeLinecap: 'round',
              strokeLinejoin: 'round',
            }),
          ),
        )
      : null,
  )
}

function renderSelectMenuList<T extends string>(
  React: ReactLike,
  props: SelectMenuProps<T>,
  state: SelectMenuState<T>,
): unknown {
  return React.createElement(
    'div',
    {
      className: 'ddn-menu',
      id: state.menuId,
      role: 'listbox',
      'aria-label': props.label,
      onKeyDown: (event: KeyboardEvent) => {
        if (event.key === 'ArrowDown') {
          event.preventDefault()
          state.move(1)
        } else if (event.key === 'ArrowUp') {
          event.preventDefault()
          state.move(-1)
        } else if (event.key === 'Home') {
          event.preventDefault()
          state.setActive(0)
        } else if (event.key === 'End') {
          event.preventDefault()
          state.setActive(props.options.length - 1)
        } else if (event.key === 'Escape') {
          event.preventDefault()
          state.setOpen(false)
          state.trigger.current?.focus()
        } else if (event.key === 'Tab') {
          state.setOpen(false)
        }
      },
    },
    props.options.map((option, index) => renderSelectOption(React, props, state, option, index)),
  )
}

export function SelectMenu<T extends string>(props: SelectMenuProps<T>): unknown {
  const React = props.react
  const state = useSelectMenuState(React, props)
  return React.createElement(
    'div',
    {
      className: state.open ? 'ddn-menu-wrap ddn-menu-wrap--open' : 'ddn-menu-wrap',
      ref: state.wrap,
    },
    renderSelectTrigger(React, props, state),
    state.open ? renderSelectMenuList(React, props, state) : null,
  )
}
