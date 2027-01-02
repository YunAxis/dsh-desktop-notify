// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import type { BrowserPreferences, BrowserSound } from './browser-preferences.ts'

import { customSamples, isCustomSound } from './custom-sound.ts'
import { renderPreset, SOUND_RATE, type SoundPreset, type StereoSamples } from './sound-presets.ts'

export interface NotificationSound {
  readonly silent: boolean
  readonly onShown?: () => void
}

type Playable = Exclude<BrowserSound, 'system' | 'silent'>
const START_TIMEOUT_MS = 1_500
// Only the six built-in waveforms are reusable across changes of preference.
const effects = new Map<SoundPreset, StereoSamples>()
function samplesFor(sound: Playable): StereoSamples | readonly [Float32Array] {
  if (isCustomSound(sound)) return [customSamples(sound)]
  let samples = effects.get(sound)
  if (!samples) {
    samples = renderPreset(sound)
    effects.set(sound, samples)
  }
  return samples
}

function startEffect(context: AudioContext, sound: Playable, finish: () => void) {
  const channels = samplesFor(sound)
  const buffer = context.createBuffer(channels.length, channels[0].length, SOUND_RATE)
  for (const [index, samples] of channels.entries()) buffer.getChannelData(index).set(samples)
  const source = context.createBufferSource()
  source.buffer = buffer
  source.connect(context.destination)
  source.onended = finish
  source.start()
  return source
}

/** One short-lived voice per page, shared by preview and both browser surfaces. */
export function createNotificationSounds(
  read: () => BrowserPreferences,
  local: () => boolean = () => true,
) {
  let cancel: (() => void) | undefined
  let generation = 0
  let disposed = false

  const reset = (): void => {
    generation += 1
    cancel?.()
  }

  const play = (sound: BrowserSound): Promise<boolean> => {
    if (disposed || !local() || sound === 'system' || sound === 'silent')
      return Promise.resolve(false)
    reset()
    return new Promise<boolean>((resolve) => {
      let context: AudioContext | undefined
      let output: AudioBufferSourceNode | undefined
      const finish = (): void => {
        if (cancel !== finish) return
        cancel = undefined
        clearTimeout(timer)
        // close() is asynchronous; detach the voice before starting its replacement.
        if (output) {
          output.onended = null
          output.disconnect()
        }
        resolve(false)
        void context?.close().catch(() => undefined)
      }
      // Under autoplay restrictions resume() may stay pending until a much later gesture.
      const deadline = Date.now() + START_TIMEOUT_MS
      let timer = setTimeout(finish, START_TIMEOUT_MS)
      cancel = finish
      const start = (): void => {
        if (cancel !== finish) return
        if (context?.state !== 'running' || Date.now() >= deadline || !local()) {
          finish()
          return
        }
        output = startEffect(context, sound, finish)
        clearTimeout(timer)
        timer = setTimeout(finish, (output.buffer?.duration ?? 3) * 1000 + 500)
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
      if (!local()) return { silent: false }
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
