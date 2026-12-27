// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/** Same-origin cookies do not restrict where a redirect can replay a request body. */
export const SAME_ORIGIN = {
  mode: 'same-origin',
  credentials: 'same-origin',
  redirect: 'error',
  cache: 'no-store',
  referrerPolicy: 'origin',
} as const satisfies RequestInit
