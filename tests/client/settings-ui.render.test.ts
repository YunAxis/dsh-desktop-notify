// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { describe, expect, it, vi } from 'vitest'
import * as soundFile from '../../src/client/custom-sound.ts'
import type { ConfigFormSnapshotLike } from '../../src/client/dsh-ctx.ts'
import type { PageFormLike } from '../../src/client/settings-ui-types.ts'
import { NOTIFICATION_KINDS, normalizeKindSettings } from '../../src/shared/kinds.ts'
import {
  accepted,
  browserPreferencesFixture,
  buttonLabels,
  childText,
  collect,
  createMiniReact,
  failed,
  isElement,
  mutableContext,
  permissionStatus,
  renderRegistered,
  rowLabels,
  setting,
  setupPermissionSettings,
  statusTexts,
  switchFields,
} from './settings-renderer.ts'

describe('settings form rendering', () => {
  it('places the prerequisite indicator and each settings group in the requested order', () => {
    const { tree } = setupPermissionSettings({ isSecureContext: true, permission: 'granted' })
    if (!isElement(tree)) throw new Error('settings page did not render')
    const [summary, host, browser, kinds] = tree.children
    expect(tree.children).toHaveLength(4)
    expect(collect(summary, (element) => element.props.role === 'status')).toHaveLength(1)
    expect(
      collect(summary, (element) => element.props.className === 'ddn-status__dot')[0]?.props,
    ).toMatchObject({ 'data-tone': 'ok', 'aria-hidden': true })
    const headings = (section: unknown) =>
      collect(section, (element) => element.type === 'h3').map(childText)
    expect(headings(host)).toEqual(['宿主配置'])
    expect(headings(browser)).toEqual(['当前浏览器配置'])
    expect(headings(kinds)).toEqual(['逐项通知配置'])
    expect(
      collect(tree, (element) => element.type === 'p').map((element) => element.props.className),
    ).toEqual(['ddn-summary__heading'])
    expect(
      collect(tree, (element) => /ddn-(?:row__|card__)?hint/.test(String(element.props.className))),
    ).toEqual([])
    expect(rowLabels(host).slice(1, 4)).toEqual([
      '原生通知管线总开关',
      '实验性原生通知精确跳转',
      '聚焦门控默认开关',
    ])
    expect(setting(host, 'experimentalNativeJump')?.props['aria-checked']).toBe('false')
    expect(switchFields(host)).toEqual([
      'browser',
      'native',
      'experimentalNativeJump',
      'defaultFocusGateEnabled',
      'debug',
      'api',
      'activeIntegrations',
    ])
    expect(rowLabels(browser)).toEqual([
      '通知权限追踪',
      '当前浏览器通知开关',
      '当前浏览器总聚焦门控开关',
      '浏览器通知声音',
    ])
    expect(switchFields(browser)).toEqual(['browserEnabled', 'focusGateEnabled'])
    expect(switchFields(kinds)[0]).toBe('types.startup.enabled')
    expect(switchFields(kinds)).not.toContain('focusGateEnabled')
  })

  it.each([
    ['dsh-app:', 'localhost', 'Windows Chrome/158.0'],
    ['http:', 'localhost', 'Windows Chrome/158.0 Electron/41.0'],
    ['https:', 'remote.example', 'Windows Firefox/156.0'],
    ['http:', '127.0.0.1', 'Macintosh Chrome/158.0'],
  ])('always displays the saved host toggle on %s//%s in %s', (protocol, hostname, userAgent) => {
    vi.stubGlobal('location', { protocol, hostname })
    vi.stubGlobal('navigator', { userAgent })
    const view = setupPermissionSettings({
      isSecureContext: true,
      permission: 'granted',
      snapshot: {
        status: 'ready',
        writable: true,
        revision: 1,
        value: { experimentalNativeJump: true },
      },
    })
    view.pipeline.receive(2, accepted({ access: 'remote', native: 'blocked' }))
    const tree = view.rerender()
    expect(setting(tree, 'sound')).toBeUndefined()
    expect(switchFields(tree).slice(0, 4)).toEqual([
      'browser',
      'native',
      'experimentalNativeJump',
      'defaultFocusGateEnabled',
    ])
    view.pipeline.close(2)
    const toggle = setting(view.rerender(), 'experimentalNativeJump')?.props
    expect(toggle?.['aria-checked']).toBe('true')
    if (typeof toggle?.onClick !== 'function') throw new Error('missing toggle')
    toggle.onClick()
    expect(view.set).toHaveBeenCalledExactlyOnceWith('experimentalNativeJump', false)
  })

  it('selects and previews a local sound without requiring host writes or permission', async () => {
    const test = setupPermissionSettings({
      isSecureContext: true,
      permission: 'default',
      snapshot: { status: 'unavailable', writable: false },
    })
    const press = (action: unknown) => {
      expect(action).toBeTypeOf('function')
      if (typeof action === 'function') action()
    }
    const trigger = () => setting(test.rerender(), 'sound')
    const options = () => collect(test.rerender(), (node) => node.props.role === 'option')
    const preview = () => collect(test.rerender(), (node) => childText(node) === '试听')[0]
    expect(trigger()?.props['aria-label']).toBe('浏览器通知声音')
    expect(preview()).toBeUndefined()
    press(trigger()?.props.onClick)
    expect(
      collect(test.rerender(), (node) => node.props.className === 'ddn-menu__label').map(childText),
    ).toEqual(['静音', '跟随系统', '叮咚', '水珠', '轻叩', '星落', '雀跃', '月光'])
    expect(options()[1]?.props['aria-selected']).toBe('true')
    const keyDown = collect(test.rerender(), (node) => node.props.role === 'listbox')[0]?.props
      .onKeyDown
    if (typeof keyDown === 'function') keyDown({ key: 'End', preventDefault: vi.fn() })
    expect(options().at(-1)?.props.tabIndex).toBe(0)
    test.preferences.setSaveResult('page-only')
    press(options()[2]?.props.onClick)
    expect(test.preferences.store.get().sound).toBe('bell')
    expect(
      collect(test.rerender(), (node) => node.props.role === 'alert').map(childText),
    ).toContain('未保存，仅本页生效')
    test.preferences.setSaveResult('saved')
    press(trigger()?.props.onClick)
    press(options()[2]?.props.onClick)
    expect(test.preferences.store.getPageOnly().sound).toBe(false)
    expect(test.previewSound).not.toHaveBeenCalled()
    press(preview()?.props.onClick)
    await Promise.resolve()
    expect(test.previewSound).toHaveBeenCalledExactlyOnceWith('bell')
    expect(
      collect(test.rerender(), (node) => node.props.role === 'alert').map(childText),
    ).toContain('试听失败，请检查站点声音权限')
    press(trigger()?.props.onClick)
    press(options()[0]?.props.onClick)
    expect(test.preferences.store.get().sound).toBe('silent')
    expect(preview()).toBeUndefined()
    expect(collect(test.rerender(), (node) => node.props.role === 'alert')).toHaveLength(0)
    expect(test.set).not.toHaveBeenCalled()
    expect(test.notification.requestPermission).not.toHaveBeenCalled()
  })

  it.each(['finish', 'failure', 'preset', 'remote', 'summary'])(
    'handles a pending local file import followed by %s',
    async (next) => {
      const view = setupPermissionSettings({ isSecureContext: true, permission: 'granted' })
      const pending = Promise.withResolvers<soundFile.CustomSound>()
      const read = vi.spyOn(soundFile, 'importSound').mockReturnValue(pending.promise)
      try {
        const input = collect(view.tree, (el) => el.type === 'input' && el.props.type === 'file')[0]
          ?.props
        if (typeof input?.onChange !== 'function') throw new Error('missing local file picker')
        const currentTarget = { files: [new File(['x'], 'private.wav')], value: 'private.wav' }
        input.onChange({ currentTarget })
        expect(currentTarget.value).toBe('')
        expect(read).toHaveBeenCalledOnce()
        view.rerender()
        if (next === 'preset') view.preferences.store.set('sound', 'drop')
        if (next === 'remote')
          view.pipeline.receive(2, accepted({ access: 'remote', native: 'blocked' }))
        const tree = view.rerender(next === 'summary' ? 'summary' : 'page')
        if (next === 'remote')
          expect(collect(tree, (node) => node.props.type === 'file')).toHaveLength(0)
        const clip = `pcm1:${'A'.repeat(1280)}` as const
        if (next === 'failure') pending.reject(new Error('decode'))
        else pending.resolve(clip)
        await Promise.resolve()
        expect(view.preferences.store.get().sound).toBe(
          next === 'finish' ? clip : next === 'preset' ? 'drop' : 'system',
        )
        expect(view.set).not.toHaveBeenCalled()
        if (next === 'failure')
          expect(
            collect(view.rerender(), (node) => node.props.role === 'alert')
              .map(childText)
              .join(''),
          ).toContain('无法读取')
        if (next === 'finish') {
          const text = collect(view.rerender(), () => true)
            .map(childText)
            .join('')
          expect(text).toContain('自定义铃声')
          expect(text).not.toContain('pcm1:')
        }
      } finally {
        read.mockRestore()
      }
    },
  )

  it('resolves sound choices through the current locale', () => {
    const test = setupPermissionSettings({
      isSecureContext: true,
      permission: 'granted',
      language: 'en',
    })
    const trigger = setting(test.tree, 'sound')
    expect(trigger?.props['aria-label']).toBe('Browser notification sound')
    const description = collect(test.tree, (node) => node.props.id === 'ddn-sound-description')
    expect(description.map(childText).join('')).toContain('Plays after the browser confirms')
    const click = trigger?.props.onClick
    if (typeof click === 'function') click()
    expect(
      collect(test.rerender(), (node) => node.props.className === 'ddn-menu__label').map(childText),
    ).toEqual([
      'Silent',
      'System default',
      'Ding Dong',
      'Droplets',
      'Soft Tap',
      'Stardust',
      'Skip',
      'Moonlight',
    ])
  })

  it('places preview next in keyboard order and describes browser sound limitations', () => {
    const test = setupPermissionSettings({ isSecureContext: true, permission: 'granted' })
    test.preferences.store.set('sound', 'drop')
    const tree = test.rerender()
    const buttons = collect(tree, (node) => node.type === 'button')
    const index = buttons.findIndex((node) => node.props['data-ddn-setting'] === 'sound')
    expect(buttons[index + 1]?.props['aria-label']).toBe('试听 水珠')
    expect(buttons[index + 1]?.props['aria-describedby']).toBe('ddn-sound-description')
    expect(buttons[index + 1]?.props.title).toContain('播放所选声音')
    const description = collect(tree, (node) => node.props.id === 'ddn-sound-description')
    expect(description.map(childText).join('')).toContain('自动播放')
    expect(description.map(childText).join('')).toContain('确认系统提示音已静音')
    expect(buttons[index]?.props['aria-describedby']).toContain('ddn-sound-description')
  })

  it('only shows a local navigation warning for the latest completed click', () => {
    const test = setupPermissionSettings({ isSecureContext: true, permission: 'granted' })
    const summary = () => statusTexts(test.rerender()).join(' ')
    const first = test.pipeline.beginNavigation()
    const second = test.pipeline.beginNavigation()
    first(false)
    expect(summary()).not.toContain('上次通知')
    second(false)
    expect(summary()).toContain('上次通知未能打开目标，请在 DSH 内手动选择')
    test.pipeline.beginNavigation()(true)
    expect(summary()).not.toContain('上次通知')
  })

  it('distinguishes a native default action from a button and display-only fallback', () => {
    const test = setupPermissionSettings({ isSecureContext: true, permission: 'granted' })
    const summary = () => statusTexts(test.rerender()).join(' ')
    test.pipeline.receive(2, accepted({ access: 'local', native: 'ready', desktopClick: 'action' }))
    expect(summary()).toContain('优先使用原生通知')
    test.pipeline.receive(3, accepted({ access: 'local', native: 'ready', desktopClick: 'button' }))
    expect(summary()).toContain('打开会话')
    test.pipeline.receive(4, accepted({ access: 'local', native: 'ready', desktopClick: 'window' }))
    expect(summary()).toContain('仅唤起窗口')
    test.pipeline.receive(
      5,
      accepted({ access: 'local', native: 'ready', desktopClick: 'display' }),
    )
    expect(summary()).toContain('仅显示')
    test.pipeline.close(5)
    expect(summary()).not.toContain('仅显示')
  })

  it('does not label a local page as remote when another page blocks native fallback', () => {
    const local = setupPermissionSettings({ isSecureContext: true, permission: 'default' })
    const remote = setupPermissionSettings({ isSecureContext: true, permission: 'default' })
    local.pipeline.receive(2, accepted({ access: 'local', native: 'blocked' }))
    remote.pipeline.receive(2, accepted({ access: 'remote', native: 'blocked' }))
    const summary = (tree: unknown) =>
      collect(tree, (element) => element.props.role === 'status')[0]
    const severity = (tree: unknown) =>
      collect(summary(tree), (element) => element.props.className === 'ddn-summary__severity').map(
        childText,
      )
    expect(severity(local.rerender())).toEqual(['阻塞 · '])
    expect(severity(remote.rerender())).toEqual(['阻塞 · '])
    expect(statusTexts(local.rerender())).toContain(
      '未授权浏览器通知权限，此浏览器不可接收通知，宿主原生后备受限',
    )
    expect(statusTexts(local.rerender()).join('\n')).not.toContain('识别为远程访问')
    expect(statusTexts(remote.rerender())).toContain('识别为远程访问但缺少浏览器通知权限，通知受限')
    remote.pipeline.receive(3, failed)
    expect(statusTexts(remote.rerender())).toContain('识别为远程访问但缺少浏览器通知权限，通知受限')
    expect(local.notification.requestPermission).not.toHaveBeenCalled()
    expect(remote.set).not.toHaveBeenCalled()
  })

  it('updates the total indicator on stream loss without rewriting a gate', () => {
    const test = setupPermissionSettings({ isSecureContext: true, permission: 'granted' })
    expect(statusTexts(test.tree)).toContain('通知管线双线运行正常')
    test.pipeline.close(1)
    expect(statusTexts(test.rerender())).toContain('浏览器通知连接中断，原生后备状态尚未确认')
    expect(setting(test.rerender(), 'browser')?.props['aria-checked']).toBe('true')
    test.pipeline.receive(2, accepted({ access: 'local', native: 'ready' }))
    expect(statusTexts(test.rerender())).toContain('浏览器通知连接中断，仅原生通知')
    test.pipeline.hello(2)
    expect(statusTexts(test.rerender())).toContain('正在连接浏览器通知管线，仅原生通知')
    test.pipeline.receive(3, accepted({ access: 'local', native: 'ready' }))
    expect(statusTexts(test.rerender())).toContain('通知管线双线运行正常')
    expect(test.set).not.toHaveBeenCalled()
  })

  it('does not show green for a remote stream without a current report acknowledgement', () => {
    const test = setupPermissionSettings({ isSecureContext: true, permission: 'granted' })
    const remote = accepted({ access: 'remote', native: 'blocked' })
    test.pipeline.receive(2, remote)
    expect(statusTexts(test.rerender())).toContain('识别为远程访问，浏览器通知管线运行正常')
    test.pipeline.close(3)
    test.pipeline.hello(4)
    test.pipeline.receive(4, remote)
    expect(statusTexts(test.rerender())).toContain('识别为远程访问，正在连接浏览器通知管线')
    test.pipeline.receive(5, failed)
    expect(statusTexts(test.rerender())).toContain('识别为远程访问，浏览器通知就绪状态尚未确认')
    expect(collect(test.rerender(), (node) => node.props.role === 'status').length).toBe(1)
    test.pipeline.receive(6, remote)
    expect(statusTexts(test.rerender())).toContain('识别为远程访问，浏览器通知管线运行正常')
  })

  it('does not show green on re-enabling a registered remote page until its new report', () => {
    const test = setupPermissionSettings({ isSecureContext: true, permission: 'granted' })
    const remote = accepted({ access: 'remote', native: 'blocked' })
    test.preferences.store.set('browserEnabled', false)
    test.pipeline.sent({ seq: 2, browserEnabled: false, permission: 'granted' })
    test.pipeline.receive(2, remote)
    test.pipeline.sent({ seq: 3, browserEnabled: false, permission: 'granted' })
    test.preferences.store.set('browserEnabled', true)
    test.pipeline.sent({ seq: 4, permission: 'granted' })
    test.pipeline.receive(3, remote)
    expect(statusTexts(test.rerender())).toContain('识别为远程访问，正在连接浏览器通知管线')
    test.pipeline.receive(4, remote)
    expect(statusTexts(test.rerender())).toContain('识别为远程访问，浏览器通知管线运行正常')
  })

  it('renders canonical kind rows and writes the whole list from one read', () => {
    const rawTypes = [
      { kind: 'timeline', enabled: false, silence: 'never' },
      { kind: 'startup', silence: 'tab' },
      { kind: 'job-settled', enabled: false, silence: 'tab' },
      { kind: 'jobs', enabled: true, silence: 'session' },
      { kind: 'unknown-kind', enabled: true },
    ]
    const readTypes = vi.fn(() => rawTypes)
    const test = setupPermissionSettings({
      isSecureContext: true,
      permission: 'granted',
      snapshot: {
        status: 'ready',
        revision: 1,
        writable: true,
        value: {
          silence: 'session',
          get types() {
            return readTypes()
          },
        },
      },
    })
    const { tree } = test
    const kindFields = switchFields(tree).filter((field) => String(field).startsWith('types.'))
    expect(kindFields).toEqual(NOTIFICATION_KINDS.map((kind) => `types.${kind}.enabled`))
    expect(setting(tree, 'browser')).toBeDefined()
    expect(setting(tree, 'api')?.props['aria-checked']).toBe('true')
    expect(setting(tree, 'enabled')).toBeUndefined()
    expect(setting(tree, 'types.startup.silence')?.props.disabled).toBe(true)
    const kindLabels = collect(tree, (element) => element.props.className === 'ddn-kind__label')
    expect(kindLabels[0]?.children).toEqual(['插件启动简报'])

    const field = 'types.job-settled.enabled'
    const toggle = setting(tree, field)
    expect(toggle?.props['aria-checked']).toBe('false')
    const onClick = toggle?.props.onClick
    expect(typeof onClick).toBe('function')
    readTypes.mockClear()
    if (typeof onClick === 'function') onClick()
    expect(readTypes).toHaveBeenCalledOnce()
    expect(test.set).toHaveBeenCalledExactlyOnceWith(
      'types',
      normalizeKindSettings(rawTypes, 'session').map((row) =>
        row.kind === 'job-settled' ? { ...row, enabled: true } : row,
      ),
    )
    expect(setting(test.rerender(), field)?.props).toMatchObject({
      'aria-checked': 'true',
      disabled: false,
    })
  })

  it('stops masking the host value after a successful switch write', async () => {
    vi.stubGlobal('Notification', { permission: 'granted' })
    vi.stubGlobal('window', { addEventListener: vi.fn(), removeEventListener: vi.fn() })
    vi.stubGlobal('document', {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      getElementById: () => null,
    })

    const base = {
      enabled: true,
      native: true,
      debug: false,
      silence: 'session' as const,
      types: normalizeKindSettings(undefined),
    }
    const test = mutableContext({
      status: 'ready',
      revision: 1,
      writable: true,
      value: base,
    })
    const rendered = renderRegistered(
      test.ctx,
      createMiniReact(),
      browserPreferencesFixture().store,
    )
    const rerender = rendered.rerender
    const browserSwitch = () =>
      collect(rerender(), (element) => element.props['data-ddn-setting'] === 'browser')[0]

    expect(browserSwitch()?.props['aria-checked']).toBe('true')

    // The switch turns the browser lane off; the host has not answered yet.
    const onClick = browserSwitch()?.props.onClick
    if (typeof onClick === 'function') onClick()
    expect(browserSwitch()?.props['aria-checked']).toBe('false')
    expect(statusTexts(rerender())).not.toContain('浏览器通知管线关闭，仅原生通知')
    await Promise.resolve()

    // The write lands: the indicator can now report the committed host value.
    test.update({
      status: 'ready',
      revision: 2,
      writable: true,
      value: { ...base, browser: false },
    })
    expect(browserSwitch()?.props['aria-checked']).toBe('false')
    expect(statusTexts(rerender())).toContain('浏览器通知管线关闭，仅原生通知')

    // Another tab turns it back on. The old override must not hide it.
    test.update({
      status: 'ready',
      revision: 3,
      writable: true,
      value: { ...base, browser: true },
    })
    expect(browserSwitch()?.props['aria-checked']).toBe('true')
  })

  it('serializes host writes until a fresh revision while browser writes remain available', async () => {
    const test = setupPermissionSettings({ isSecureContext: true, permission: 'granted' })
    const reply = Promise.withResolvers<boolean>()
    const mutate = vi.fn<PageFormLike['mutate']>().mockReturnValueOnce(reply.promise)
    mutate.mockResolvedValue(false)
    let state: ConfigFormSnapshotLike = { status: 'ready', revision: 1, writable: true }
    const rendered = renderRegistered(
      test.ctx,
      createMiniReact(),
      test.preferences.store,
      test.pipeline,
      () => ({
        state,
        mutate,
      }),
    )
    const press = (tree: unknown, field: string) => {
      const click = setting(tree, field)?.props.onClick
      expect(typeof click).toBe('function')
      if (typeof click === 'function') click()
    }
    press(rendered.tree, 'defaultFocusGateEnabled')
    // Initial event handlers still run before React paints the saving state.
    press(rendered.tree, 'types.ralph.enabled')
    expect(mutate).toHaveBeenCalledExactlyOnceWith(
      [{ op: 'set', path: ['defaultFocusGateEnabled'], value: false }],
      1,
    )
    const saving = rendered.rerender()
    expect(setting(saving, 'defaultFocusGateEnabled')?.props['aria-busy']).toBe(true)
    expect(setting(saving, 'native')?.props['aria-disabled']).toBe(true)
    expect(setting(saving, 'types.ralph.silence')?.props['aria-disabled']).toBe(true)
    press(saving, 'browserEnabled')
    expect(test.preferences.store.set).toHaveBeenCalledExactlyOnceWith('browserEnabled', false)
    expect(mutate).toHaveBeenCalledTimes(1)

    reply.resolve(true)
    await reply.promise
    press(rendered.rerender(), 'types.ralph.enabled')
    expect(mutate).toHaveBeenCalledTimes(1)
    state = {
      ...state,
      revision: 2,
      value: {
        defaultFocusGateEnabled: false,
        types: normalizeKindSettings([{ kind: 'timeline', enabled: false, silence: 'never' }]),
      },
    }
    press(rendered.rerender(), 'types.ralph.enabled')
    expect(mutate).toHaveBeenNthCalledWith(
      2,
      [
        {
          op: 'set',
          path: ['types'],
          value: expect.arrayContaining([
            { kind: 'timeline', enabled: false, silence: 'never' },
            expect.objectContaining({ kind: 'ralph', enabled: false }),
          ]),
        },
      ],
      2,
    )
  })

  it('uses the read revision for the actual bundle-slot form service', async () => {
    const mutate = vi.fn<PageFormLike['mutate']>().mockResolvedValue(false)
    const test = setupPermissionSettings({
      isSecureContext: true,
      permission: 'granted',
      snapshot: { status: 'ready', revision: 7, writable: true },
      mutate,
    })
    const click = setting(test.tree, 'types.ralph.enabled')?.props.onClick
    expect(typeof click).toBe('function')
    if (typeof click === 'function') click()
    expect(mutate).toHaveBeenCalledExactlyOnceWith(
      [
        {
          op: 'set',
          path: ['types'],
          value: expect.arrayContaining([
            expect.objectContaining({ kind: 'ralph', enabled: false }),
          ]),
        },
      ],
      7,
    )
    expect(test.set).not.toHaveBeenCalled()
    await Promise.resolve()
    expect(
      collect(test.rerender(), (node) => node.props.role === 'alert').map(childText),
    ).toContain('保存被宿主拒绝，请重试。')
  })

  it('releases the lock with feedback when an accepted revision never renders', async () => {
    vi.useFakeTimers()
    const test = setupPermissionSettings({ isSecureContext: true, permission: 'granted' })
    const state = { status: 'ready', revision: 1, writable: true } as const
    const rendered = renderRegistered(
      test.ctx,
      createMiniReact(),
      test.preferences.store,
      test.pipeline,
      () => ({ state, mutate: async () => true }),
    )
    const click = setting(rendered.tree, 'native')?.props.onClick
    expect(typeof click).toBe('function')
    if (typeof click === 'function') click()
    await Promise.resolve()
    expect(setting(rendered.rerender(), 'native')?.props['aria-busy']).toBe(true)
    await vi.advanceTimersByTimeAsync(5_000)
    const timedOut = rendered.rerender()
    expect(setting(timedOut, 'native')?.props['aria-busy']).toBeUndefined()
    expect(collect(timedOut, (node) => node.props.role === 'alert').map(childText)).toContain(
      '宿主已接受更改，但配置未刷新。请重新打开设置。',
    )
  })

  it('explains an insecure context instead of offering a permission request', () => {
    // 浏览器在该环境通常把权限报告为 denied；不能据此提示用户去改站点权限。
    const { tree } = setupPermissionSettings({ isSecureContext: false, permission: 'denied' })

    expect(buttonLabels(tree)).not.toContain('申请授权')
    expect(statusTexts(tree)).toContain('不安全上下文')
    expect(statusTexts(tree)).not.toContain('已被拒绝')
    expect(statusTexts(tree)).toContain('当前连接不安全，浏览器通知不可用，仅原生通知')
    const browserSwitch = collect(
      tree,
      (element) => element.props['data-ddn-setting'] === 'browser',
    )[0]
    expect(browserSwitch?.props).toMatchObject({ 'aria-checked': 'true', disabled: false })

    const status = permissionStatus(tree)
    expect(status).toBeDefined()
    expect(status?.props.title).toContain('HTTPS')
    expect(status?.props.title).toContain('localhost')
    const dot =
      status === undefined
        ? undefined
        : collect(status, (element) => element.props.className === 'ddn-status__dot')[0]
    expect(dot?.props['data-tone']).toBe('warn')

    expect(status?.props.title).toContain('站点权限')
  })

  it('opens permission recovery help without adding a description row or requesting access', () => {
    const { tree, window, notification } = setupPermissionSettings({
      isSecureContext: true,
      permission: 'denied',
    })
    const alert = vi.fn()
    Object.assign(window, { alert })
    const help = collect(
      tree,
      (element) => element.type === 'button' && childText(element) === '处理方法',
    )[0]
    const click = help?.props.onClick
    expect(click).toBeTypeOf('function')
    if (typeof click === 'function') click()
    expect(alert).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('站点权限'))
    expect(notification.requestPermission).not.toHaveBeenCalled()
    expect(collect(tree, (element) => element.type === 'p')).toHaveLength(1)

    expect(buttonLabels(tree)).not.toContain('申请授权')
    expect(statusTexts(tree)).toContain('已被拒绝')
    expect(statusTexts(tree)).not.toContain('不安全上下文')
    expect(statusTexts(tree)).toContain('浏览器通知权限已被拒绝，仅原生通知')
    expect(permissionStatus(tree)?.props.title).toContain('站点权限')
    const browserSwitch = collect(
      tree,
      (element) => element.props['data-ddn-setting'] === 'browser',
    )[0]
    expect(browserSwitch?.props).toMatchObject({ 'aria-checked': 'true', disabled: false })
  })

  it('separates Electron permission from macOS system settings on the DSH Desktop origin', () => {
    vi.stubGlobal('location', { protocol: 'dsh-app:' })
    const test = setupPermissionSettings({ isSecureContext: true, permission: 'granted' })
    Object.assign(document, { documentElement: { dataset: { platform: 'darwin' } } })
    const tree = test.reopen()
    expect(permissionStatus(tree)?.props.title).toContain('系统设置 → 通知')
    expect(buttonLabels(tree)).toContain('系统权限说明')
    vi.stubGlobal('location', { protocol: 'https:' })
    expect(buttonLabels(test.reopen())).not.toContain('系统权限说明')
  })

  it('offers Home Screen instructions for a remote iOS tab without a notification API', () => {
    vi.stubGlobal('navigator', { userAgent: 'iPad' })
    const test = setupPermissionSettings({ isSecureContext: true, permission: null })
    test.pipeline.receive(2, accepted({ access: 'remote', native: 'blocked' }))
    const tree = test.reopen()
    expect(buttonLabels(tree)).not.toContain('申请授权')
    expect(buttonLabels(tree)).toContain('处理方法')
    expect(permissionStatus(tree)?.props.title).toContain('添加到主屏幕')
    expect(statusTexts(tree)).toContain('识别为远程访问，请从主屏幕打开 DSH')
  })

  it('distinguishes an unsupported browser from an insecure context', () => {
    const { tree } = setupPermissionSettings({ isSecureContext: true, permission: null })

    expect(buttonLabels(tree)).not.toContain('申请授权')
    expect(statusTexts(tree)).toContain('不支持')
    expect(statusTexts(tree)).not.toContain('不安全上下文')
    expect(statusTexts(tree)).toContain('当前浏览器不支持通知，仅原生通知')
  })

  it('offers the request action while the permission is pending', () => {
    const { tree } = setupPermissionSettings({ isSecureContext: true, permission: 'default' })

    expect(buttonLabels(tree)).toContain('申请授权')
    expect(statusTexts(tree)).toContain('未授权')
    expect(statusTexts(tree)).toContain('未授权浏览器通知权限，此浏览器不可接收通知，仅原生通知')
  })

  it('does not equate authorized with delivered, or browser enabled with native enabled', () => {
    const { tree } = setupPermissionSettings({
      isSecureContext: true,
      permission: 'granted',
      snapshot: { status: 'ready', writable: true, value: { browser: true, native: false } },
    })
    const native = collect(tree, (element) => element.props['data-ddn-setting'] === 'native')[0]
    expect(native?.props['aria-checked']).toBe('false')
    expect(statusTexts(tree)).toContain('已授权')
    expect(statusTexts(tree)).toContain('仅浏览器通知，原生通知管线关闭')
    expect(
      collect(tree, (element) => element.props.role === 'status').flatMap(statusTexts),
    ).toEqual(['仅浏览器通知，原生通知管线关闭'])
  })

  it('allows an owner to change the host switch without requesting local permission', () => {
    const test = setupPermissionSettings({ isSecureContext: true, permission: 'denied' })
    const hostSwitch = (tree: unknown) =>
      collect(tree, (element) => element.props['data-ddn-setting'] === 'browser')[0]
    const click = hostSwitch(test.tree)?.props.onClick
    if (typeof click === 'function') click()
    expect(test.set).toHaveBeenCalledWith('browser', false)
    expect(test.preferences.store.set).not.toHaveBeenCalled()
    expect(test.notification.requestPermission).not.toHaveBeenCalled()
    const tree = test.rerender()
    expect(hostSwitch(tree)?.props['aria-checked']).toBe('false')
    expect(setting(tree, 'browserEnabled')?.props['aria-checked']).toBe('true')
  })

  it('places active integrations below the API and saves them independently', async () => {
    const test = setupPermissionSettings({
      isSecureContext: true,
      permission: 'denied',
      snapshot: { status: 'ready', writable: true, value: { api: false } },
    })
    const integrationSwitch = (tree: unknown) =>
      collect(tree, (element) => element.props['data-ddn-setting'] === 'activeIntegrations')[0]
    const settings = collect(test.tree, (element) => element.props.role === 'switch').map(
      (element) => element.props['data-ddn-setting'],
    )
    expect(settings[settings.indexOf('api') + 1]).toBe('activeIntegrations')
    expect(integrationSwitch(test.tree)?.props).toMatchObject({
      'aria-label': '主动联动',
      'aria-checked': 'true',
      disabled: false,
    })
    expect(integrationSwitch(test.tree)?.props['aria-describedby']).toBeUndefined()
    const click = integrationSwitch(test.tree)?.props.onClick
    if (typeof click === 'function') click()
    expect(test.set).toHaveBeenCalledExactlyOnceWith('activeIntegrations', false)
    expect(integrationSwitch(test.rerender())?.props).toMatchObject({
      'aria-checked': 'false',
      'aria-busy': true,
    })
    await Promise.resolve()
    test.update({
      status: 'ready',
      writable: false,
      value: { api: true, activeIntegrations: false },
    })
    expect(integrationSwitch(test.rerender())?.props).toMatchObject({
      'aria-checked': 'false',
      disabled: true,
    })
    expect(test.notification.requestPermission).not.toHaveBeenCalled()
  })

  it('lists Ralph and Timeline in per-kind settings independently of active integrations', () => {
    const test = setupPermissionSettings({
      isSecureContext: true,
      permission: 'granted',
      snapshot: { status: 'ready', writable: true, value: { activeIntegrations: false } },
    })
    const setting = (field: string) =>
      collect(test.tree, (element) => element.props['data-ddn-setting'] === field)[0]
    expect(setting('types.ralph.enabled')?.props).toMatchObject({
      'aria-label': 'Ralph 循环通知',
      'aria-checked': 'true',
      disabled: false,
    })
    expect(setting('types.timeline.enabled')?.props).toMatchObject({
      'aria-label': '时间线通知',
      'aria-checked': 'true',
      disabled: false,
    })
    expect(setting('types.ralph.silence')?.props).toMatchObject({
      'aria-label': 'Ralph 循环的静默档',
      disabled: false,
    })
    expect(setting('types.timeline.silence')?.props).toMatchObject({
      'aria-label': '时间线的静默档',
      disabled: false,
    })
    const toggle = setting('types.timeline.enabled')?.props.onClick
    if (typeof toggle === 'function') toggle()
    expect(test.set).toHaveBeenCalledWith(
      'types',
      expect.arrayContaining([
        { kind: 'ralph', enabled: true, silence: 'session' },
        { kind: 'timeline', enabled: false, silence: 'session' },
      ]),
    )
  })

  it('resolves accessible Ralph and Timeline control names in English', () => {
    const { tree } = setupPermissionSettings({
      isSecureContext: true,
      permission: 'granted',
      language: 'en',
    })
    const labels = collect(
      tree,
      (element) => typeof element.props['data-ddn-setting'] === 'string',
    ).map((element) => element.props['aria-label'])
    expect(labels).toEqual(
      expect.arrayContaining([
        'Ralph loop notifications',
        'Ralph loop silence mode',
        'Timeline notifications',
        'Timeline silence mode',
      ]),
    )
    const descriptionId = setting(tree, 'types.ralph.enabled')?.props['aria-describedby']
    expect(descriptionId).toBe('ddn-kind-ralph-description')
    const select = setting(tree, 'types.ralph.silence')
    const selectedValue = collect(
      select,
      (element) => element.props.className === 'ddn-select__value',
    )[0]
    expect(typeof selectedValue?.props.id).toBe('string')
    expect(select?.props['aria-describedby']).toBe(
      `${String(selectedValue?.props.id)} ${String(descriptionId)}`,
    )
    const description = collect(tree, (element) => element.props.id === descriptionId)[0]
    expect(description?.props.className).toBe('ddn-sr-only')
    expect(description === undefined ? '' : childText(description)).toContain('Loop start')
  })

  it('rolls back the active integrations switch and reports a rejected save', async () => {
    const test = setupPermissionSettings({ isSecureContext: true, permission: 'granted' })
    test.set.mockResolvedValueOnce(false)
    const activeSwitch = (tree: unknown) =>
      collect(tree, (element) => element.props['data-ddn-setting'] === 'activeIntegrations')[0]
    const click = activeSwitch(test.tree)?.props.onClick
    if (typeof click === 'function') click()
    expect(activeSwitch(test.rerender())?.props['aria-checked']).toBe('false')
    await Promise.resolve()
    const tree = test.rerender()
    expect(activeSwitch(tree)?.props['aria-checked']).toBe('true')
    expect(collect(tree, (element) => element.props.role === 'alert').map(childText)).toContain(
      '保存被宿主拒绝，请重试。',
    )
  })

  it('reports a rejected notification preference in the per-notification section', async () => {
    const test = setupPermissionSettings({ isSecureContext: true, permission: 'granted' })
    test.set.mockResolvedValueOnce(false)
    const click = setting(test.tree, 'types.ralph.enabled')?.props.onClick
    expect(typeof click).toBe('function')
    if (typeof click === 'function') click()
    await Promise.resolve()
    const tree = test.rerender()
    if (!isElement(tree)) throw new Error('settings page did not render')
    const [, host, , kinds] = tree.children
    expect(collect(host, (element) => element.props.role === 'alert')).toHaveLength(0)
    expect(collect(kinds, (element) => element.props.role === 'alert').map(childText)).toEqual([
      '保存被宿主拒绝，请重试。',
    ])
    expect(setting(tree, 'types.ralph.enabled')?.props['aria-checked']).toBe('true')
  })

  it('keeps browser controls independent of a read-only or unavailable host form', () => {
    const locked = setupPermissionSettings({
      isSecureContext: true,
      permission: 'default',
      snapshot: { status: 'ready', writable: false, value: { browser: true } },
    })
    const browserSwitch = collect(
      locked.tree,
      (element) => element.props['data-ddn-setting'] === 'browser',
    )[0]
    expect(browserSwitch?.props).toMatchObject({ 'aria-checked': 'true', disabled: true })
    expect(buttonLabels(locked.tree)).toContain('申请授权')
    expect(setting(locked.tree, 'types.startup.enabled')?.props.disabled).toBe(true)
    expect(setting(locked.tree, 'types.ralph.silence')?.props.disabled).toBe(true)
    expect(collect(locked.tree, (element) => element.type === 'p')).toHaveLength(1)
    for (const field of ['browserEnabled', 'focusGateEnabled']) {
      expect(setting(locked.tree, field)?.props.disabled).toBe(false)
      const click = setting(locked.tree, field)?.props.onClick
      if (typeof click === 'function') click()
      expect(setting(locked.rerender(), field)?.props['aria-checked']).toBe('false')
    }
    expect(locked.preferences.store.set.mock.calls).toEqual([
      ['browserEnabled', false],
      ['focusGateEnabled', false],
    ])
    expect(locked.set).not.toHaveBeenCalled()
    expect(locked.notification.requestPermission).not.toHaveBeenCalled()
    expect(statusTexts(locked.rerender())).toContain('当前浏览器通知开关关闭，仅原生通知')

    const unavailable = setupPermissionSettings({
      isSecureContext: true,
      permission: 'granted',
      snapshot: { status: 'unavailable', writable: false },
    })
    expect(statusTexts(unavailable.tree)).toContain('宿主通知配置尚未确认')
    expect(switchFields(unavailable.tree)).toEqual(['browserEnabled', 'focusGateEnabled'])
  })

  it('inherits only committed host defaults, overrides them locally and restores inheritance', async () => {
    const test = setupPermissionSettings({
      isSecureContext: true,
      permission: 'granted',
      snapshot: {
        status: 'ready',
        revision: 1,
        writable: true,
        value: { defaultFocusGateEnabled: false },
      },
    })
    const field = (name: string) => setting(test.rerender(), name)?.props
    const press = (action: unknown) => {
      expect(action).toBeTypeOf('function')
      if (typeof action === 'function') action()
    }
    const restore = () =>
      collect(
        test.rerender(),
        (element) => element.type === 'button' && childText(element) === '恢复宿主默认',
      )[0]
    expect(field('defaultFocusGateEnabled')?.['aria-checked']).toBe('false')
    expect(field('focusGateEnabled')?.['aria-checked']).toBe('false')
    expect(buttonLabels(test.rerender())).toContain('跟随宿主')
    press(field('focusGateEnabled')?.onClick)
    expect(field('focusGateEnabled')?.['aria-checked']).toBe('true')
    expect(test.preferences.store.set).toHaveBeenCalledExactlyOnceWith('focusGateEnabled', true)
    expect(test.set).not.toHaveBeenCalled()
    press(field('defaultFocusGateEnabled')?.onClick)
    expect(test.set).toHaveBeenCalledExactlyOnceWith('defaultFocusGateEnabled', true)
    expect(field('defaultFocusGateEnabled')?.['aria-checked']).toBe('true')
    expect(field('focusGateEnabled')?.['aria-checked']).toBe('true')
    press(restore()?.props.onClick)
    expect(test.preferences.store.resetFocusGate).toHaveBeenCalledOnce()
    expect(field('focusGateEnabled')?.['aria-checked']).toBe('false')
    await Promise.resolve()
    test.update({
      status: 'ready',
      revision: 2,
      writable: true,
      value: { defaultFocusGateEnabled: true },
    })
    expect(field('focusGateEnabled')?.['aria-checked']).toBe('true')
    expect(buttonLabels(test.rerender())).toContain('跟随宿主')
    expect(test.preferences.store.set).toHaveBeenCalledOnce()
  })

  it('uses the report default without a form and lets a failed reset be retried', () => {
    const test = setupPermissionSettings({
      isSecureContext: true,
      permission: 'granted',
      snapshot: { status: 'unavailable', writable: false },
    })
    const focus = () => setting(test.rerender(), 'focusGateEnabled')?.props
    const restore = () =>
      collect(
        test.rerender(),
        (element) => element.type === 'button' && childText(element) === '恢复宿主默认',
      )[0]
    const press = (action: unknown) => {
      expect(action).toBeTypeOf('function')
      if (typeof action === 'function') action()
    }
    test.pipeline.receive(
      2,
      accepted({ access: 'local', native: 'ready', defaultFocusGateEnabled: false }),
    )
    expect(focus()).toMatchObject({ 'aria-checked': 'false', disabled: false })
    test.pipeline.receive(3, failed)
    expect(focus()?.['aria-checked']).toBe('false')
    press(focus()?.onClick)
    expect(focus()?.['aria-checked']).toBe('true')
    test.preferences.setSaveResult('page-only')
    press(restore()?.props.onClick)
    expect(focus()?.['aria-checked']).toBe('false')
    expect(
      collect(test.rerender(), (element) => element.props.className === 'ddn-warning').map(
        childText,
      ),
    ).toEqual(['未保存，仅本页生效'])
    test.preferences.setSaveResult('saved')
    press(restore()?.props.onClick)
    expect(buttonLabels(test.rerender())).toContain('跟随宿主')
    expect(restore()).toBeUndefined()
    expect(test.set).not.toHaveBeenCalled()
  })

  it('shows page-only save warnings near failed switches without changing host configuration', () => {
    const test = setupPermissionSettings({ isSecureContext: true, permission: 'granted' })
    const warnings = (tree: unknown) =>
      collect(tree, (element) => element.props.className === 'ddn-warning').map(childText)
    const toggle = (field: string) => {
      const click = setting(test.rerender(), field)?.props.onClick
      if (typeof click === 'function') click()
    }
    const warningText = '未保存，仅本页生效'
    expect(warnings(test.tree)).toEqual([])
    test.preferences.setSaveResult('page-only')
    toggle('browserEnabled')
    expect(setting(test.rerender(), 'browserEnabled')?.props['aria-checked']).toBe('false')
    toggle('focusGateEnabled')
    expect(setting(test.rerender(), 'focusGateEnabled')?.props['aria-checked']).toBe('false')
    expect(warnings(test.rerender())).toEqual([warningText, warningText])
    const reopened = test.reopen()
    expect(setting(reopened, 'browserEnabled')?.props['aria-checked']).toBe('false')
    expect(warnings(reopened)).toEqual([warningText, warningText])

    test.preferences.setSaveResult('saved')
    toggle('focusGateEnabled')
    expect(warnings(test.rerender())).toEqual([warningText])
    test.preferences.update({ browserEnabled: true, focusGateEnabled: true })
    expect(warnings(test.rerender())).toEqual([])
    expect(setting(test.rerender(), 'browserEnabled')?.props['aria-checked']).toBe('true')
    expect(test.set).not.toHaveBeenCalled()
  })

  it('reads preference updates and releases only the settings view subscription', () => {
    const test = setupPermissionSettings({ isSecureContext: true, permission: 'granted' })
    expect(test.preferences.listeners.size).toBe(1)
    test.preferences.update({ browserEnabled: false, focusGateEnabled: false })
    const updated = test.rerender()
    expect(setting(updated, 'browserEnabled')?.props['aria-checked']).toBe('false')
    expect(setting(updated, 'focusGateEnabled')?.props['aria-checked']).toBe('false')
    expect(statusTexts(updated)).toContain('当前浏览器通知开关关闭，仅原生通知')
    expect(setting(updated, 'types.ralph.silence')?.props.disabled).toBe(false)

    test.rerender('summary')
    expect(test.preferences.listeners.size).toBe(0)
    test.preferences.update({ browserEnabled: true, focusGateEnabled: true })
    expect(setting(test.rerender(), 'browserEnabled')?.props['aria-checked']).toBe('true')
    expect(test.preferences.listeners.size).toBe(1)
    expect(test.preferences.store.dispose).not.toHaveBeenCalled()
  })

  it('offers manual Windows Firefox guidance when this connection cannot write the preference', async () => {
    vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (Windows NT 10.0) Firefox/128.0' })
    const fetch = vi.fn(async () =>
      Response.json({
        available: true,
        writable: false,
        local: false,
        profile: null,
        configured: false,
        managed: false,
        value: null,
        reason: 'remote',
      }),
    )
    vi.stubGlobal('fetch', fetch)
    const test = setupPermissionSettings({ isSecureContext: true, permission: 'granted' })
    await vi.waitFor(() =>
      expect(statusTexts(test.rerender())).toContain('当前连接不能管理宿主 Firefox'),
    )
    const tree = test.rerender()
    expect(buttonLabels(tree)).not.toContain('设置并重启')
    expect(rowLabels(tree).slice(-5)).toEqual([
      '通知权限追踪',
      'Windows Firefox 兼容性',
      '当前浏览器通知开关',
      '当前浏览器总聚焦门控开关',
      '浏览器通知声音',
    ])
    expect(statusTexts(tree)).toContain('浏览器和原生通知均可用，Firefox 点击跳转尚未验证')
    expect(collect(tree, (element) => element.type === 'p')).toHaveLength(1)
    const alert = vi.fn()
    Object.assign(test.window, { alert })
    const help = collect(
      tree,
      (element) => element.type === 'button' && childText(element) === '手动设置方法',
    )[0]
    const click = help?.props.onClick
    expect(click).toBeTypeOf('function')
    if (typeof click === 'function') click()
    expect(alert).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('about:config'))
    expect(alert).toHaveBeenCalledWith(expect.stringContaining('默认值 true'))
    expect(alert).toHaveBeenCalledWith(expect.stringContaining('前台'))
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it.each([
    'Mozilla/5.0 (X11; Linux x86_64) Firefox/128.0',
    'Mozilla/5.0 (Windows NT 10.0) Chrome/143.0',
  ])('does not render or read Firefox compatibility for %s', (userAgent) => {
    vi.stubGlobal('navigator', { userAgent })
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    const { tree } = setupPermissionSettings({ isSecureContext: true, permission: 'granted' })
    expect(rowLabels(tree)).not.toContain('Windows Firefox 兼容性')
    expect(fetch).not.toHaveBeenCalled()
  })

  it('never replaces the live browser permission with a late request result', async () => {
    const test = setupPermissionSettings({ isSecureContext: true, permission: 'default' })
    const result = Promise.withResolvers<NotificationPermission>()
    test.notification.requestPermission.mockReturnValue(result.promise)
    const click = collect(test.tree, (element) => childText(element) === '申请授权')[0]?.props
      .onClick
    expect(test.notification.requestPermission).not.toHaveBeenCalled()
    if (typeof click === 'function') {
      click()
      click()
    }
    expect(test.notification.requestPermission).toHaveBeenCalledTimes(1)
    expect(buttonLabels(test.rerender())).toContain('等待浏览器授权…')
    test.notification.permission = 'denied'
    test.window.dispatchEvent(new Event('focus'))
    result.resolve('granted')
    await result.promise
    await Promise.resolve()
    expect(statusTexts(test.rerender())).toContain('已被拒绝')
    expect(buttonLabels(test.rerender())).not.toContain('申请授权')
  })
})
