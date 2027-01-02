// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

export const SOUND_RATE = 24_000
// Persisted preference keys stay stable when the labels or sound design change.
export const PRESETS = ['bell', 'drop', 'knock', 'halo', 'pulse', 'air'] as const
export type SoundPreset = (typeof PRESETS)[number]
export type StereoSamples = readonly [Float32Array, Float32Array]

/** A separate strike at each pitch. Timing is in milliseconds. */
export interface Chime {
  readonly tones: readonly [number, number] | readonly [number, number, number]
  readonly gap: number
  readonly tail: number
  /** Higher values bring out the glassy overtones. */
  readonly brightness: number
  /** Fractional pitch offset at contact, settling during the first few milliseconds. */
  readonly bend: number
}

export const CHIMES: Record<SoundPreset, Chime> = {
  bell: { tones: [1176, 882], gap: 178, tail: 455, brightness: 0.79, bend: 0.016 },
  drop: { tones: [762, 1143], gap: 144, tail: 375, brightness: 0.42, bend: -0.15 },
  knock: { tones: [946, 631], gap: 109, tail: 238, brightness: 0.28, bend: 0.079 },
  halo: { tones: [1320, 1100, 880], gap: 115, tail: 416, brightness: 0.92, bend: -0.008 },
  pulse: { tones: [831, 1386], gap: 118, tail: 328, brightness: 0.69, bend: 0.042 },
  air: { tones: [844, 670], gap: 198, tail: 532, brightness: 0.19, bend: -0.02 },
}

const FRAMES_PER_MS = SOUND_RATE / 1000

function strike(
  pcm: Float32Array,
  offset: number,
  hz: number,
  ms: number,
  chime: Chime,
  last: boolean,
) {
  const { brightness, bend } = chime
  const shine = brightness * (last ? 0.74 : 1)
  const attack = 2.6 + (1 - shine) * 3.2
  const settle = bend < 0 ? 12 : 6
  const frames = ms * FRAMES_PER_MS
  const omega = (2 * Math.PI * hz) / 1000
  const level = last ? 0.94 : 1

  for (let i = 0; i < frames; i++) {
    const t = i / FRAMES_PER_MS
    // Integrate an exponential pitch bend so the start of the sound stays smooth.
    const phase = omega * (t + bend * settle * (1 - Math.exp(-t / settle)))
    const onset = t < attack ? 0.5 - 0.5 * Math.cos((Math.PI * t) / attack) : 1
    const fade = Math.min(1, (frames - i - 1) / (FRAMES_PER_MS * 28))
    const decay = Math.exp((-4.65 * t) / ms)

    // The core rings on after the bright contact and the lower body recede.
    const core = Math.sin(phase) + (0.08 + shine * 0.11) * Math.sin(phase * 1.004)
    const body = (0.54 - 0.24 * shine) * Math.sin(phase * 0.5)
    const rim = (0.1 + 0.29 * shine) * Math.sin(phase * 2.008)
    const glint = shine * (0.23 * Math.sin(phase * 2.73) + 0.14 * Math.sin(phase * 3.97))
    const tone = core + decay * (body + rim) + Math.exp(-t / 23) * glint
    const j = offset + i
    pcm[j] = (pcm[j] ?? 0) + tone * level * onset * decay * fade
  }
}

/** Render all strikes into one buffer so background timer throttling cannot change the spacing. */
export function renderChime(chime: Chime): StereoSamples {
  const { tones, gap, tail } = chime
  const frames = ((tones.length - 1) * gap + tail) * FRAMES_PER_MS
  const centre = new Float32Array(frames)
  for (const [i, hz] of tones.entries()) {
    const last = i === tones.length - 1
    // Leave a quiet trough before the next attack while the first tail is still audible.
    const length = last ? tail : Math.min(Math.round(1.85 * gap), gap + tail)
    strike(centre, i * gap * FRAMES_PER_MS, hz, length, chime, last)
  }
  // Quiet early reflections at 8.2, 17.3 and 23 ms. Their side component cancels in mono.
  const late = 23 * FRAMES_PER_MS
  const left = new Float32Array(frames + late)
  const right = new Float32Array(left.length)
  let peak = 0
  let energy = 0
  for (let i = 0; i < left.length; i++) {
    const mid = centre[i] ?? 0
    const side =
      0.135 * (centre[i - 197] ?? 0) -
      0.111 * (centre[i - 415] ?? 0) +
      0.065 * (centre[i - late] ?? 0)
    left[i] = mid + side
    right[i] = mid - side
    peak = Math.max(peak, Math.abs(mid) + Math.abs(side))
    energy += mid * mid + side * side
  }
  // Keep a consistent energy budget across pairs and triples.
  const gain = Math.min(0.35 / peak, 0.032 * Math.sqrt(SOUND_RATE / energy))
  for (const channel of [left, right]) {
    for (let i = 0; i < channel.length; i++) channel[i] = (channel[i] ?? 0) * gain
  }
  return [left, right]
}

export function renderPreset(name: SoundPreset): StereoSamples {
  return renderChime(CHIMES[name])
}
