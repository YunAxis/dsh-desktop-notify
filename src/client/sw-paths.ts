// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { ROUTE_PREFIX } from '../shared/contract.ts'

/** The notification worker neither controls nor intercepts the DSH shell. */
export const WORKER_SCOPE_PATH = `${ROUTE_PREFIX}/`
export const WORKER_SCRIPT_PATH = `${WORKER_SCOPE_PATH}sw.js`
