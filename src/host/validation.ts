// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * Runtime validation at the HTTP boundary.
 *
 * Every external body is `unknown` until a schema here accepts it. Keeping the
 * schemas out of the shared module prevents the browser bundle from importing
 * a validation library it does not need.
 */

import { z } from 'zod'
import {
  ACK_RESULTS,
  type AckReport,
  BROWSER_CLICK_ENTRIES,
  CHATGPT_CHECK_ID_PATTERN,
  CHATGPT_RELOGIN_CODES,
  type ChatGptReloginReport,
  CLICK_ID_PATTERN,
  DELIVERY_ID_PATTERN,
  type DesktopAck,
  PAGE_ID_PATTERN,
  PAGE_PERMISSIONS,
  type PageReport,
  RECEIVER_ID_PATTERN,
} from '../shared/contract.ts'
import { SESSION_ID_PATTERN, TARGET_KINDS } from '../shared/target.ts'

const PageReportSchema = z
  .object({
    pageId: z.string().regex(PAGE_ID_PATTERN),
    seq: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    streamSeq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
    focused: z.boolean(),
    visibility: z.enum(['visible', 'hidden']),
    sessionId: z.string().regex(SESSION_ID_PATTERN).nullable(),
    path: z.string().max(2048),
    runtime: z.enum(['web', 'desktop']).default('web'),
    receiverId: z.string().regex(RECEIVER_ID_PATTERN).optional(),
    permission: z.enum(PAGE_PERMISSIONS).default('granted'),
    browserReady: z.boolean().default(true),
    browserEnabled: z.boolean().optional(),
    focusGateEnabled: z.boolean().optional(),
    clickReady: z.boolean().optional(),
    resume: z.boolean().optional().default(false),
    beat: z.boolean().optional().default(false),
  })
  .strict()

const AckSchema = z
  .object({
    clickId: z.string().regex(CLICK_ID_PATTERN),
    deliveryId: z.string().regex(DELIVERY_ID_PATTERN),
    entry: z.enum(BROWSER_CLICK_ENTRIES),
    result: z.enum(ACK_RESULTS),
    detail: z.string().max(200).optional(),
    targetKind: z.enum(TARGET_KINDS).optional(),
  })
  .strict()

const DesktopAckSchema = AckSchema.extend({
  entry: z.literal('desktop'),
  targetKind: z.literal('session'),
  pageId: z.string().regex(PAGE_ID_PATTERN),
  streamSeq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
})

export function parseDesktopAck(value: unknown): ParseResult<DesktopAck> {
  const parsed = DesktopAckSchema.safeParse(value)
  if (!parsed.success) return { ok: false, message: firstIssue(parsed.error) }
  const { detail, ...rest } = parsed.data
  return { ok: true, value: detail === undefined ? rest : { ...rest, detail } }
}

const ChatGptReloginSchema = z
  .object({
    checkId: z.string().regex(CHATGPT_CHECK_ID_PATTERN),
    pageId: z.string().regex(PAGE_ID_PATTERN),
    code: z.enum(CHATGPT_RELOGIN_CODES),
    lastSyncAt: z.int().positive(),
  })
  .strict()

/** A validated value or a message safe to return as `body-invalid`. */
export type ParseResult<T> =
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly message: string }

function firstIssue(error: z.ZodError): string {
  const issue = error.issues[0]
  return issue === undefined
    ? 'invalid body'
    : `${issue.path.join('.') || '<root>'}: ${issue.message}`
}

/** Validate a page report. */
export function parsePageReport(value: unknown): ParseResult<PageReport> {
  const parsed = PageReportSchema.safeParse(value)
  return parsed.success
    ? { ok: true, value: parsed.data }
    : { ok: false, message: firstIssue(parsed.error) }
}

/** Validate a one-check relogin report without accepting extra account data. */
export function parseChatGptReloginReport(value: unknown): ParseResult<ChatGptReloginReport> {
  const parsed = ChatGptReloginSchema.safeParse(value)
  return parsed.success
    ? { ok: true, value: parsed.data }
    : { ok: false, message: firstIssue(parsed.error) }
}

/** Validate a click acknowledgement. */
export function parseAck(value: unknown): ParseResult<AckReport> {
  const parsed = AckSchema.safeParse(value)
  if (!parsed.success) return { ok: false, message: firstIssue(parsed.error) }
  const { detail, targetKind, ...rest } = parsed.data
  return {
    ok: true,
    value: {
      ...rest,
      ...(detail === undefined ? {} : { detail }),
      ...(targetKind === undefined ? {} : { targetKind }),
    },
  }
}
