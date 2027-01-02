// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { CHATGPT_RELOGIN_REPORT_PATH } from '../../shared/contract.ts'
import type { ChatGptRelogin } from '../chatgpt-relogin.ts'
import type { WebRouteLike } from '../dsh.ts'
import { parseChatGptReloginReport } from '../validation.ts'
import {
  headerValue,
  isJsonContentType,
  parseJson,
  readBoundedBody,
  sendEmpty,
  sendProblem,
} from './http.ts'

/** Accept a minimized verdict for a check already issued by this host. */
export function createChatGptReloginReportHandler(
  relogin: Pick<ChatGptRelogin, 'report'>,
): WebRouteLike['handler'] {
  return async (req, res, peer) => {
    const site = headerValue(req, 'sec-fetch-site')
    if (!headerValue(req, 'origin') || (site !== undefined && site !== 'same-origin')) {
      sendProblem(res, 'origin-mismatch', '回执须来自当前页面来源。', CHATGPT_RELOGIN_REPORT_PATH)
      return
    }
    if (!isJsonContentType(req)) {
      sendProblem(
        res,
        'body-invalid',
        '请求体必须是 application/json。',
        CHATGPT_RELOGIN_REPORT_PATH,
      )
      return
    }
    const body = await readBoundedBody(req, 512, peer?.signal)
    if (peer?.principal.kind !== 'owner' || peer.signal?.aborted === true) {
      sendProblem(res, 'forbidden', '需要已认证的 DSH 所有者会话。', CHATGPT_RELOGIN_REPORT_PATH)
      return
    }
    if (!body.ok) {
      sendProblem(
        res,
        body.reason === 'too-large' ? 'body-too-large' : 'body-invalid',
        '无法读取重登核验回执。',
        CHATGPT_RELOGIN_REPORT_PATH,
      )
      return
    }
    const json = parseJson(body.text)
    const report = json.ok ? parseChatGptReloginReport(json.value) : null
    if (report === null || !report.ok) {
      sendProblem(res, 'body-invalid', '重登核验回执不符合契约。', CHATGPT_RELOGIN_REPORT_PATH)
      return
    }
    relogin.report(report.value, peer.id)
    sendEmpty(res, 204)
  }
}
