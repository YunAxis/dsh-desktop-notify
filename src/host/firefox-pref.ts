// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * Optional Windows Firefox notification callback workaround. The default
 * notification server also brokers foreground permission.
 *
 * Firefox content pages cannot write `about:config`. The host therefore edits
 * the default profile's `user.js`, which Firefox applies at startup; the page
 * only asks for a status or a set/revert action. The file is never parsed as
 * anything but text, only the managed block is touched, and a client-provided
 * path is never accepted.
 *
 * The preference only exists on Windows. The manager also refuses a remote
 * request: writing the host's profile cannot affect the Firefox instance that
 * displays a page on another machine.
 */

import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, resolve, sep } from 'node:path'
import { FIREFOX_NOTIFICATION_PREF, type FirefoxPrefSnapshot } from '../shared/contract.ts'

export { FIREFOX_NOTIFICATION_PREF } from '../shared/contract.ts'

const BLOCK_START = '// >>> dsh-desktop-notify firefox pref >>>'
const BLOCK_END = '// <<< dsh-desktop-notify firefox pref <<<'
const MAX_USER_JS_BYTES = 1024 * 1024
const MAX_PREFS_JS_BYTES = 8 * 1024 * 1024
const MAX_INI_BYTES = 1024 * 1024

/** A safe write failure the route can report without exposing file contents. */
export type FirefoxPrefError =
  | 'user-js-conflict'
  | 'user-js-too-large'
  | 'user-js-unreadable'
  | 'user-js-symlink'
  | 'user-js-write-failed'

/** The host-side manager the route uses. */
export interface FirefoxPrefManager {
  status(options?: FirefoxPrefStatusOptions): FirefoxPrefSnapshot
  apply(action: 'set' | 'revert', options?: FirefoxPrefStatusOptions): FirefoxApplyResult
}

/** Whether the current request originates on the DSH host itself. */
export interface FirefoxPrefStatusOptions {
  readonly local?: boolean
}

/** One applied write plus the profile path the route may restart. */
export interface FirefoxApplyResult {
  readonly snapshot: FirefoxPrefSnapshot
  readonly profilePath: string | null
  /** Name from `profiles.ini`, for display and diagnostics. */
  readonly profileName: string | null
  /** Whether the selected profile is Firefox's default profile. */
  readonly defaultProfile: boolean
  /** Set when the existing user.js could not be read or replaced safely. */
  readonly error?: FirefoxPrefError
}

/** Construction seam for tests and non-default homes. */
export interface FirefoxPrefOptions {
  readonly platform?: NodeJS.Platform
  readonly home?: string
  readonly env?: NodeJS.ProcessEnv
  /** Explicit Firefox root, used by tests; production resolves it by platform. */
  readonly root?: string
}

interface Profile {
  readonly name: string
  readonly path: string
  readonly default: boolean
  readonly installDefault: boolean
  readonly prefsMtime: number
}

interface IniSection {
  readonly name: string
  readonly values: Readonly<Record<string, string>>
}

function rootFor(home: string, env: NodeJS.ProcessEnv): string {
  const appData = env.APPDATA
  const base =
    appData === undefined || appData.trim().length === 0
      ? join(home, 'AppData', 'Roaming')
      : appData
  return join(base, 'Mozilla', 'Firefox')
}

function parseIni(text: string): IniSection[] {
  const sections: { name: string; values: Record<string, string> }[] = []
  let current: { name: string; values: Record<string, string> } | null = null
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (line.length === 0 || line.startsWith('#') || line.startsWith(';')) continue
    if (line.startsWith('[') && line.endsWith(']')) {
      current = { name: line.slice(1, -1), values: {} }
      sections.push(current)
      continue
    }
    if (current === null) continue
    const separator = line.indexOf('=')
    if (separator < 0) continue
    current.values[line.slice(0, separator).trim()] = line.slice(separator + 1).trim()
  }
  return sections
}

function insideRoot(root: string, path: string): boolean {
  const absolute = resolve(path)
  const base = resolve(root)
  const comparableAbsolute = process.platform === 'win32' ? absolute.toLowerCase() : absolute
  const comparableBase = process.platform === 'win32' ? base.toLowerCase() : base
  return (
    comparableAbsolute === comparableBase ||
    comparableAbsolute.startsWith(`${comparableBase}${sep}`)
  )
}

/**
 * Resolve a directory to its real filesystem path.
 *
 * A lexical path inside the Firefox root can still point outside it through a
 * junction or symlink. The write target must be the resolved path, and it must
 * still be inside the resolved root.
 */
function realDirectory(path: string): string | null {
  try {
    const real = realpathSync(path)
    return statSync(real).isDirectory() ? real : null
  } catch {
    return null
  }
}

type DefaultProfileProblem = 'default-profile-outside-root' | 'default-profile-unavailable'

interface ProfileLookup {
  readonly profile: Profile | undefined
  /**
   * Set when the effective installation record, or a legacy default profile
   * when no installation record applies, cannot be used. Writing another
   * profile then would silently change a profile the user did not choose.
   */
  readonly problem: DefaultProfileProblem | null
}

const NO_PROFILE: ProfileLookup = { profile: undefined, problem: null }
const UNAVAILABLE_DEFAULT: ProfileLookup = {
  profile: undefined,
  problem: 'default-profile-unavailable',
}

function compareProfiles(left: Profile, right: Profile): number {
  if (left.installDefault !== right.installDefault) return left.installDefault ? -1 : 1
  if (left.default !== right.default) return left.default ? -1 : 1
  return right.prefsMtime - left.prefsMtime
}

type DefaultTarget =
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly problem: DefaultProfileProblem }

/**
 * Resolve one profile directory selected by an index without allowing an
 * absolute path, `..`, or a junction/symlink to escape the Firefox root.
 */
function defaultTarget(root: string, rootReal: string, rawPath: string | undefined): DefaultTarget {
  if (rawPath === undefined || rawPath.length === 0) {
    return { ok: false, problem: 'default-profile-unavailable' }
  }
  let path: string
  try {
    path = resolve(root, rawPath)
  } catch {
    return { ok: false, problem: 'default-profile-unavailable' }
  }
  if (!insideRoot(root, path)) return { ok: false, problem: 'default-profile-outside-root' }
  const realPath = realDirectory(path)
  if (realPath === null) return { ok: false, problem: 'default-profile-unavailable' }
  if (!insideRoot(rootReal, realPath)) {
    return { ok: false, problem: 'default-profile-outside-root' }
  }
  return { ok: true, path: realPath }
}

function findProfile(root: string): ProfileLookup {
  const rootReal = realDirectory(root)
  if (rootReal === null) return NO_PROFILE
  const profilesText = readTextFile(join(root, 'profiles.ini'), MAX_INI_BYTES)
  if (!profilesText.ok) return NO_PROFILE
  const sections = parseIni(profilesText.text)

  // installs.ini only restores records lost when an older Firefox rewrote
  // profiles.ini. A Version key or a primary Install section rules that out,
  // even if the primary index does not name an installation default.
  const versioned = sections.some(
    (section) => section.name === 'General' && section.values.Version !== undefined,
  )
  let installSections = sections.filter((section) => section.name.startsWith('Install'))
  if (!versioned && installSections.length === 0) {
    const installsText = readTextFile(join(root, 'installs.ini'), MAX_INI_BYTES)
    if (installsText.ok) {
      installSections = parseIni(installsText.text).filter((section) =>
        /^[0-9A-Fa-f]+$/.test(section.name),
      )
    } else if (installsText.error !== 'missing') {
      return UNAVAILABLE_DEFAULT
    }
  }

  const installDefaults = new Set<string>()
  for (const section of installSections) {
    const rawDefault = section.values.Default
    // An absent key declares no target. An empty key explicitly selects no
    // profile and must not cause a write to a fallback profile.
    if (rawDefault === undefined) continue
    const target = defaultTarget(root, rootReal, rawDefault)
    if (!target.ok) return { profile: undefined, problem: target.problem }
    installDefaults.add(target.path)
  }

  let profile: Profile | undefined
  let profileDefaultProblem: DefaultProfileProblem | null = null
  const matchedInstallDefaults = new Set<string>()
  for (const section of sections) {
    if (!section.name.startsWith('Profile')) continue
    const isDefault = section.values.Default === '1'
    const target = defaultTarget(root, rootReal, section.values.Path)
    if (!target.ok) {
      if (isDefault) profileDefaultProblem ??= target.problem
      continue
    }
    const installDefault = installDefaults.has(target.path)
    if (installDefault) matchedInstallDefaults.add(target.path)
    let prefsMtime = 0
    try {
      prefsMtime = statSync(join(target.path, 'prefs.js')).mtimeMs
    } catch {
      // A profile without prefs.js is still a valid write target.
    }
    const candidate: Profile = {
      name: section.values.Name ?? basename(target.path),
      path: target.path,
      default: isDefault,
      installDefault,
      prefsMtime,
    }
    if (profile === undefined || compareProfiles(candidate, profile) < 0) profile = candidate
  }

  // Every declared installation default must match a listed profile. A broken
  // legacy default matters only when there is no installation default.
  if (matchedInstallDefaults.size !== installDefaults.size) return UNAVAILABLE_DEFAULT
  if (installDefaults.size === 0 && profileDefaultProblem !== null) {
    return { profile: undefined, problem: profileDefaultProblem }
  }
  return { profile, problem: null }
}

type TextRead =
  | { readonly ok: true; readonly text: string; readonly symlink: boolean }
  | { readonly ok: false; readonly error: 'missing' | 'too-large' | 'unreadable' }

/**
 * Read a UTF-8 text file without a path race.
 *
 * A final symlink is resolved once and reported to the caller; the bytes come
 * from the descriptor checked by `fstat`, not from a path that can change
 * between the check and the read. `O_NOFOLLOW` covers POSIX; comparing the
 * pre-open and descriptor identity covers the same race where the flag is
 * unavailable (Windows).
 */
function readTextFile(path: string, maxBytes: number): TextRead {
  let before: ReturnType<typeof lstatSync>
  try {
    before = lstatSync(path)
  } catch (error) {
    return {
      ok: false,
      error: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unreadable',
    }
  }
  const symlink = before.isSymbolicLink()
  let target: string
  try {
    target = symlink ? realpathSync(path) : path
  } catch {
    return { ok: false, error: 'unreadable' }
  }
  let fd: number
  try {
    fd = openSync(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  } catch {
    return { ok: false, error: 'unreadable' }
  }
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile()) return { ok: false, error: 'unreadable' }
    if (!symlink && (stat.dev !== before.dev || stat.ino !== before.ino)) {
      return { ok: false, error: 'unreadable' }
    }
    if (stat.size > maxBytes) return { ok: false, error: 'too-large' }
    // Reject malformed UTF-8 rather than rewriting replacement characters.
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(fd))
    return { ok: true, text, symlink }
  } catch {
    return { ok: false, error: 'unreadable' }
  } finally {
    closeSync(fd)
  }
}

function readSmall(path: string, maxBytes: number): string | null {
  const result = readTextFile(path, maxBytes)
  return result.ok ? result.text : null
}

function readPref(text: string | null): boolean | null {
  if (text === null) return null
  const pattern = /^[\t \uFEFF]*user_pref\s*\(\s*"([^"\r\n]+)"\s*,\s*(true|false)\s*\)\s*;/gm
  let value: boolean | null = null
  for (const match of text.matchAll(pattern)) {
    if (match[1] === FIREFOX_NOTIFICATION_PREF) value = match[2] === 'true'
  }
  return value
}

function managedBlock(value: boolean, eol: string): string {
  return [
    BLOCK_START,
    `user_pref("${FIREFOX_NOTIFICATION_PREF}", ${value ? 'true' : 'false'});`,
    BLOCK_END,
  ].join(eol)
}

// Only a complete, unmodified block belongs to the plugin. Do not consume
// arbitrary text between markers or delete a separate user assignment.
function inspectUserJs(text: string) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const start = text.indexOf(BLOCK_START)
  const block =
    start === -1
      ? undefined
      : [managedBlock(false, eol), managedBlock(true, eol)].find((candidate) => {
          const end = start + candidate.length
          return (
            (start === 0 || text[start - 1] === '\n') &&
            text.startsWith(candidate, start) &&
            (end === text.length || text.startsWith(eol, end))
          )
        })
  const outside = block ? text.slice(0, start) + text.slice(start + block.length) : text
  const conflict =
    outside.includes(BLOCK_START) ||
    outside.includes(BLOCK_END) ||
    outside.includes(FIREFOX_NOTIFICATION_PREF)
  return { block, eol, conflict, value: readPref(text) }
}

type UserJsRead =
  | { readonly ok: true; readonly text: string; readonly symlink: boolean }
  | { readonly ok: false; readonly error: FirefoxPrefError }

function readUserJs(path: string): UserJsRead {
  const result = readTextFile(path, MAX_USER_JS_BYTES)
  if (result.ok) return result
  if (result.error === 'missing') return { ok: true, text: '', symlink: false }
  return {
    ok: false,
    error: result.error === 'too-large' ? 'user-js-too-large' : 'user-js-unreadable',
  }
}

let temporaryCounter = 0

function replaceAtomically(path: string, original: string, text: string): FirefoxPrefError | null {
  temporaryCounter += 1
  const temporary = `${path}.ddn-${String(process.pid)}-${String(temporaryCounter)}.tmp`
  let created = false
  try {
    const fd = openSync(temporary, 'wx', 0o600)
    created = true
    try {
      writeFileSync(fd, text, 'utf8')
    } finally {
      closeSync(fd)
    }
    const live = readUserJs(path)
    if (!live.ok || live.symlink || live.text !== original) return 'user-js-conflict'
    renameSync(temporary, path)
    created = false
    return null
  } catch {
    return 'user-js-write-failed'
  } finally {
    if (created) {
      try {
        rmSync(temporary, { force: true })
      } catch {
        // A cleanup failure must not change the result of the write.
      }
    }
  }
}

function writeBlock(path: string, value: boolean): FirefoxPrefError | null {
  const current = readUserJs(path)
  if (!current.ok) return current.error
  if (current.symlink) return 'user-js-symlink'
  const { text } = current
  const { block, eol, conflict } = inspectUserJs(text)
  if (conflict) return 'user-js-conflict'
  const replacement = managedBlock(value, eol)
  const separator = !text || text.endsWith('\n') ? '' : eol
  const next = block ? text.replace(block, replacement) : text + separator + replacement + eol
  if (Buffer.byteLength(next) > MAX_USER_JS_BYTES) return 'user-js-too-large'
  if (next === text) return null
  return replaceAtomically(path, text, next)
}

function snapshotOf(
  profile: Profile | undefined,
  supported: boolean,
  local: boolean,
  problem: DefaultProfileProblem | null,
): FirefoxPrefSnapshot {
  const base: FirefoxPrefSnapshot = {
    available: profile !== undefined,
    writable: false,
    local,
    profile: profile?.name ?? null,
    configured: false,
    managed: false,
    value: null,
    reason: null,
  }
  if (!supported) return { ...base, available: false, reason: 'not-windows' }
  if (!local) return { ...base, reason: 'remote' }
  if (problem !== null) {
    return {
      ...base,
      available: false,
      profile: null,
      reason: problem,
    }
  }
  if (profile === undefined) return { ...base, available: false, reason: 'no-profile' }

  const user = readUserJs(join(profile.path, 'user.js'))
  const effective = user.ok ? inspectUserJs(user.text) : null
  const value =
    effective?.value ?? readPref(readSmall(join(profile.path, 'prefs.js'), MAX_PREFS_JS_BYTES))
  return {
    ...base,
    writable: user.ok && !user.symlink && !effective?.conflict,
    configured: value === false,
    managed: effective?.block !== undefined,
    value,
    reason: !user.ok
      ? 'user-js-unreadable'
      : user.symlink
        ? 'user-js-symlink'
        : effective?.conflict
          ? 'user-js-conflict'
          : null,
  }
}

/** Build the Firefox preference manager. */
export function createFirefoxPrefManager(options: FirefoxPrefOptions = {}): FirefoxPrefManager {
  const platform = options.platform ?? process.platform
  const home = options.home ?? homedir()
  const env = options.env ?? process.env
  const supported = platform === 'win32'
  const root = options.root ?? (supported ? rootFor(home, env) : null)
  const lookup = (local: boolean): ProfileLookup =>
    local && supported && root !== null ? findProfile(root) : NO_PROFILE

  return {
    status(statusOptions = {}) {
      const local = statusOptions.local ?? true
      const { profile, problem } = lookup(local)
      return snapshotOf(profile, supported, local, problem)
    },
    apply(action, statusOptions = {}) {
      const local = statusOptions.local ?? true
      const { profile, problem } = lookup(local)
      if (profile === undefined || problem !== null) {
        return {
          snapshot: snapshotOf(profile, supported, local, problem),
          profilePath: null,
          profileName: null,
          defaultProfile: problem !== null,
        }
      }
      const error = writeBlock(join(profile.path, 'user.js'), action !== 'set')
      return {
        snapshot: snapshotOf(profile, supported, local, problem),
        profilePath: error === null ? profile.path : null,
        profileName: profile.name,
        defaultProfile: profile.default || profile.installDefault,
        ...(error === null ? {} : { error }),
      }
    },
  }
}
