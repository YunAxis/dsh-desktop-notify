// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import type { BrowserPreferences, BrowserSound } from './browser-preferences.ts'

export interface NotificationSound {
  readonly silent: boolean
  readonly onShown?: () => void
}

type Preset = Exclude<BrowserSound, 'system' | 'silent'>
const PLAY_TIMEOUT_MS = 1_500

// Short effects, defined by start and end frequency (Hz) and decay time (s).
const EFFECTS = {
  bell: [1230, 1210, 0.45],
  drop: [510, 1580, 0.19],
  knock: [360, 125, 0.11],
} as const satisfies Record<Preset, readonly [number, number, number]>

function startEffect(context: AudioContext, preset: Preset, finish: () => void): GainNode {
  const [from, to, duration] = EFFECTS[preset]
  const now = context.currentTime
  const oscillator = context.createOscillator()
  const output = context.createGain()
  oscillator.type = preset === 'knock' ? 'triangle' : 'sine'
  oscillator.frequency.setValueAtTime(from, now)
  oscillator.frequency.exponentialRampToValueAtTime(to, now + duration * 0.6)
  output.gain.setValueAtTime(0, now)
  output.gain.linearRampToValueAtTime(0.15, now + 0.005)
  output.gain.exponentialRampToValueAtTime(0.0001, now + duration)
  oscillator.connect(output)
  output.connect(context.destination)
  oscillator.onended = finish
  oscillator.start(now)
  oscillator.stop(now + duration)
  return output
}

/** One short-lived voice per page, shared by preview and both browser surfaces. */
export function createNotificationSounds(read: () => BrowserPreferences) {
  let cancel: (() => void) | undefined
  let generation = 0
  let disposed = false

  const reset = (): void => {
    generation += 1
    cancel?.()
  }

  const play = (sound: BrowserSound): Promise<boolean> => {
    if (disposed || sound === 'system' || sound === 'silent') return Promise.resolve(false)
    reset()
    return new Promise<boolean>((resolve) => {
      let context: AudioContext | undefined
      let output: GainNode | undefined
      const finish = (): void => {
        if (cancel !== finish) return
        cancel = undefined
        clearTimeout(timer)
        // close() is asynchronous; detach the voice before starting its replacement.
        output?.disconnect()
        resolve(false)
        void context?.close().catch(() => undefined)
      }
      // Under autoplay restrictions resume() may stay pending until a much later gesture.
      const deadline = Date.now() + PLAY_TIMEOUT_MS
      const timer = setTimeout(finish, PLAY_TIMEOUT_MS)
      cancel = finish
      const start = (): void => {
        if (cancel !== finish) return
        if (context?.state !== 'running' || Date.now() >= deadline) {
          finish()
          return
        }
        output = startEffect(context, sound, finish)
        resolve(true)
      }
      try {
        context = new AudioContext()
        if (context.state === 'running') start()
        else void context.resume().then(start).catch(finish)
      } catch {
        finish()
      }
    })
  }

  return {
    notification(): NotificationSound {
      // The browser may chime before it reports whether silent was honored.
      reset()
      const { sound } = read()
      if (sound === 'system' || sound === 'silent') return { silent: sound === 'silent' }
      const before = generation
      return {
        silent: true,
        onShown() {
          const current = read()
          if (before === generation && current.browserEnabled && current.sound === sound)
            void play(sound)
        },
      }
    },
    preview: play,
    reset,
    dispose() {
      disposed = true
      reset()
    },
  }
}
