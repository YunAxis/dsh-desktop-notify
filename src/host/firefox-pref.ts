// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * The one Firefox preference this plugin can manage: turn off the Windows
 * Notification Server backend so a notification click reaches the page.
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
  'user-js-too-large' | 'user-js-unreadable' | 'user-js-symlink' | 'user-js-write-failed'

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
function defaultTarget(root: string, rootReal: string, rawPath: string): DefaultTarget {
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

/** Installation records declared in one index, ignoring sections without a default. */
function installationRecords(
  sections: readonly IniSection[],
  isInstallSection: (name: string) => boolean,
): string[] {
  return sections.flatMap((section) => {
    if (!isInstallSection(section.name)) return []
    const rawDefault = section.values.Default
    return rawDefault === undefined || rawDefault.length === 0 ? [] : [rawDefault]
  })
}

function findProfile(root: string): ProfileLookup {
  const rootReal = realDirectory(root)
  if (rootReal === null) return NO_PROFILE
  const profilesText = readTextFile(join(root, 'profiles.ini'), MAX_INI_BYTES)
  if (!profilesText.ok) return NO_PROFILE
  const sections = parseIni(profilesText.text)
  const candidates: Profile[] = []
  const profileDefaultProblems: DefaultProfileProblem[] = []

  for (const section of sections) {
    if (!section.name.startsWith('Profile')) continue
    const rawPath = section.values.Path
    if (rawPath === undefined || rawPath.length === 0) continue
    const isDefault = section.values.Default === '1'
    const target = defaultTarget(root, rootReal, rawPath)
    if (!target.ok) {
      if (isDefault) profileDefaultProblems.push(target.problem)
      continue
    }
    let prefsMtime = 0
    try {
      prefsMtime = statSync(join(target.path, 'prefs.js')).mtimeMs
    } catch {
      // A profile without prefs.js is still a valid write target.
    }
    candidates.push({
      name: section.values.Name ?? basename(target.path),
      path: target.path,
      default: isDefault,
      installDefault: false,
      prefsMtime,
    })
  }

  // Modern Firefox treats `[Install<HASH>]` records in profiles.ini as the
  // primary installation index. installs.ini is only Firefox's recovery copy
  // for older versions overwriting those records, so it is consulted only
  // when the primary index declares no installation default at all. Once an
  // index is selected, every default it declares must be usable: silently
  // trying a lower-priority source could edit a different profile.
  const primary = installationRecords(sections, (name) => name.startsWith('Install'))
  let records = primary
  if (records.length === 0) {
    const installsText = readTextFile(join(root, 'installs.ini'), MAX_INI_BYTES)
    if (installsText.ok) {
      records = installationRecords(parseIni(installsText.text), (name) =>
        /^[0-9A-Fa-f]+$/.test(name),
      )
    }
  }

  if (records.length > 0) {
    const installDefaults = new Set<string>()
    for (const rawDefault of records) {
      const target = defaultTarget(root, rootReal, rawDefault)
      if (!target.ok) return { profile: undefined, problem: target.problem }
      installDefaults.add(target.path)
    }
    // A valid-looking directory that is not a configured profile cannot be
    // matched to its display name and user.js; never select an unrelated row.
    if (![...installDefaults].every((path) => candidates.some((entry) => entry.path === path))) {
      return { profile: undefined, problem: 'default-profile-unavailable' }
    }
    const selected = candidates
      .filter((entry) => installDefaults.has(entry.path))
      .map((entry) => ({ ...entry, installDefault: true }))
    selected.sort(compareProfiles)
    return { profile: selected[0], problem: null }
  }

  if (profileDefaultProblems.length > 0) {
    return { profile: undefined, problem: profileDefaultProblems[0] ?? null }
  }
  candidates.sort(compareProfiles)
  return { profile: candidates[0], problem: null }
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
    return { ok: true, text: readFileSync(fd, 'utf8'), symlink }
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

function prefPattern(): RegExp {
  return new RegExp(
    `^user_pref\\("${FIREFOX_NOTIFICATION_PREF.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}",\\s*(true|false)\\);`,
    'gm',
  )
}

/**
 * Every assignment of the notification preference, including trailing
 * whitespace and the line break, so stripping leaves no blank residue.
 */
function prefLinePattern(): RegExp {
  return new RegExp(
    `^[\\t ]*user_pref\\("${FIREFOX_NOTIFICATION_PREF.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}",\\s*(?:true|false)\\);?[\\t ]*\\r?\\n?`,
    'gm',
  )
}

function readPref(text: string | null): boolean | null {
  if (text === null) return null
  const pattern = prefPattern()
  let value: boolean | null = null
  for (const match of text.matchAll(pattern)) {
    value = match[1] === 'true'
  }
  return value
}

function blockPattern(): RegExp {
  return new RegExp(
    `\\n?${BLOCK_START.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\s\\S]*?${BLOCK_END.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\n?`,
    'm',
  )
}

/**
 * Effective preference value in `user.js`.
 *
 * Firefox applies `user_pref` lines in file order, so a preference set after
 * our managed block wins. `managed` reports whether the block exists, not
 * whether its value is effective.
 */
function effectiveUserPref(text: string): { value: boolean | null; managed: boolean } {
  const block = blockPattern().exec(text)
  let lastValue: boolean | null = null
  let lastIndex = -1
  for (const match of text.matchAll(prefPattern())) {
    lastValue = match[1] === 'true'
    lastIndex = match.index ?? -1
  }
  if (block === null) return { value: lastValue, managed: false }
  const blockEnd = (block.index ?? 0) + block[0].length
  if (lastIndex > blockEnd) return { value: lastValue, managed: true }
  return { value: readPref(block[0]), managed: true }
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

function replaceAtomically(path: string, text: string): FirefoxPrefError | null {
  temporaryCounter += 1
  const temporary = `${path}.ddn-${String(process.pid)}-${String(temporaryCounter)}.tmp`
  try {
    writeFileSync(temporary, text, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
    renameSync(temporary, path)
    return null
  } catch {
    try {
      rmSync(temporary, { force: true })
    } catch {
      // The original user.js is untouched; a stale temp file is the only cost.
    }
    return 'user-js-write-failed'
  }
}

function writeBlock(path: string, value: boolean): FirefoxPrefError | null {
  const current = readUserJs(path)
  if (!current.ok) return current.error
  // Reading a symlinked user.js is safe; replacing the link is not. The
  // status still reports its value, but a write would silently break the link.
  if (current.symlink) return 'user-js-symlink'
  const pattern = blockPattern()
  const block = `${BLOCK_START}\nuser_pref("${FIREFOX_NOTIFICATION_PREF}", ${value ? 'true' : 'false'});\n${BLOCK_END}`
  // Firefox applies every `user_pref` line in file order, so a later line
  // would silently win over our block. Strip the managed block and every
  // other assignment before appending the single line that must be last.
  const withoutBlock = pattern.test(current.text)
    ? current.text.replace(pattern, '\n')
    : current.text
  const body = withoutBlock.replace(prefLinePattern(), '').replace(/\s*$/, '')
  const next = body === '' ? `${block}\n` : `${body}\n\n${block}\n`
  // A write counts as successful only when reading the result back shows the
  // requested value as effective; otherwise leave the file untouched.
  const written = effectiveUserPref(next)
  if (!written.managed || written.value !== value) return 'user-js-write-failed'
  return replaceAtomically(path, next)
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
  const effective = user.ok ? effectiveUserPref(user.text) : null
  const value =
    effective?.value ?? readPref(readSmall(join(profile.path, 'prefs.js'), MAX_PREFS_JS_BYTES))
  return {
    ...base,
    writable: user.ok && !user.symlink,
    configured: value === false,
    managed: effective?.managed ?? false,
    value,
    reason: !user.ok ? 'user-js-unreadable' : user.symlink ? 'user-js-symlink' : null,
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
