// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { SOUND_RATE } from './sound-presets.ts'

const PREFIX = 'pcm1:'
const MIN_FRAMES = SOUND_RATE / 50 // 20 ms
const MAX_FRAMES = 3 * SOUND_RATE
const MAX_BASE64 = Math.ceil((MAX_FRAMES * 2) / 3) * 4
export type CustomSound = `pcm1:${string}`

/** The same local preference holds either a preset name or bounded mono PCM.
 * No filenames, embedded metadata, URLs or source files survive import. */
export function isCustomSound(value: string | null): value is CustomSound {
  if (!value?.startsWith(PREFIX) || value.length > PREFIX.length + MAX_BASE64) return false
  const data = value.slice(PREFIX.length)
  if (data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return false
  const size = (data.length * 3) / 4 - (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0)
  return size >= MIN_FRAMES * 2 && size <= MAX_FRAMES * 2 && size % 2 === 0
}

export function customSamples(sound: CustomSound): Float32Array {
  const bytes = atob(sound.slice(PREFIX.length))
  const pcm = new Float32Array(bytes.length / 2)
  for (let i = 0; i < pcm.length; i++) {
    const v = bytes.charCodeAt(i * 2) | (bytes.charCodeAt(i * 2 + 1) << 8)
    pcm[i] = (v >= 32768 ? v - 65536 : v) / 32768
  }
  return pcm
}

export async function importSound(file: File): Promise<CustomSound> {
  if (file.size === 0 || file.size > 1024 * 1024) throw new Error('size')
  const data = await file.arrayBuffer()
  const offline = new OfflineAudioContext(1, 1, SOUND_RATE)
  const audio = await offline.decodeAudioData(data)
  const length = Math.min(MAX_FRAMES, audio.length)
  if (length < MIN_FRAMES || audio.numberOfChannels < 1 || audio.numberOfChannels > 8)
    throw new Error('duration')
  const channels = Array.from({ length: audio.numberOfChannels }, (_, i) => audio.getChannelData(i))
  const samples = new Float32Array(length)
  let peak = 0
  for (let i = 0; i < length; i++) {
    let v = 0
    for (const channel of channels) v += channel[i] ?? 0
    v = (v / channels.length) * Math.min(1, i / 96, (length - 1 - i) / 240)
    samples[i] = v
    peak = Math.max(peak, Math.abs(v))
  }
  if (!Number.isFinite(peak) || peak < 0.0001) throw new Error('empty')
  const gain = Math.min(1, 0.5 / peak)
  const bytes = new Uint8Array(length * 2)
  const view = new DataView(bytes.buffer)
  for (const [i, v] of samples.entries()) view.setInt16(i * 2, Math.round(v * gain * 32767), true)
  let encoded = ''
  for (let i = 0; i < bytes.length; i += 8192)
    encoded += String.fromCharCode(...bytes.subarray(i, i + 8192))
  return `pcm1:${btoa(encoded)}`
}
