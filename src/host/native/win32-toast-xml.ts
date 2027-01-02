// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/** Pure XML encoding helpers for the Windows toast payload. */

import { DEFAULT_SOUND } from './win32-toast-config.ts'

/** Escape one XML text node or attribute value; order matters (`&` first). */
export function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

/**
 * True when the value cannot appear in XML 1.0 text.
 *
 * Tab, line feed and carriage return are legal XML and survive into a toast;
 * the remaining C0/C1 controls, lone surrogates, and U+FFFE/U+FFFF are not.
 * The domain layer already collapses user text to one line; this is the
 * backend's own boundary, so a caller cannot hand WinRT a document that fails
 * to parse (WinRT only reports an opaque HRESULT).
 */
export function hasInvalidXmlCharacter(value: string): boolean {
  for (const character of value) {
    const codePoint = character.codePointAt(0) ?? 0
    if (codePoint === 0x09 || codePoint === 0x0a || codePoint === 0x0d) continue
    if (codePoint < 0x20) return true
    if (codePoint >= 0x7f && codePoint <= 0x9f) return true
    if (codePoint >= 0xd800 && codePoint <= 0xdfff) return true
    if (codePoint === 0xfffe || codePoint === 0xffff) return true
  }
  return false
}

/** One toast's XML input; every field has already been validated. */
export interface ToastXmlInput {
  readonly title: string
  readonly body: string
  /**
   * Browser landing URL, `dsh://open`, or `null` for no body action.
   * Windows may ignore custom schemes on an unpackaged toast.
   */
  readonly launch: string | null
  readonly desktopTicket?: string
  readonly action?: { readonly label: string; readonly uri: string } | undefined
  /** Already-validated `file:` URI for the app logo, or `null`. */
  readonly iconSrc?: string | null
}

/** Build a `ToastGeneric` document, with or without an activation. */
export function buildToastXml(input: ToastXmlInput): string {
  const activation =
    input.desktopTicket !== undefined && /^[0-9a-f]{64}$/.test(input.desktopTicket)
      ? ` activationType="foreground" launch="${input.desktopTicket}"`
      : input.launch === null
        ? ''
        : ` activationType="protocol" launch="${escapeXml(input.launch)}"`
  const action =
    input.action === undefined
      ? ''
      : `<actions><action activationType="protocol" content="${escapeXml(input.action.label)}" arguments="${escapeXml(input.action.uri)}"/></actions>`
  const icon =
    input.iconSrc === undefined || input.iconSrc === null
      ? ''
      : `<image placement="appLogoOverride" src="${escapeXml(input.iconSrc)}"/>`
  return (
    '<?xml version="1.0" encoding="utf-8"?>' +
    `<toast${activation}>` +
    '<visual><binding template="ToastGeneric">' +
    `<text>${escapeXml(input.title)}</text>` +
    `<text>${escapeXml(input.body)}</text>` +
    `${icon}` +
    '</binding></visual>' +
    action +
    `<audio src="${DEFAULT_SOUND}"/>` +
    '</toast>'
  )
}
