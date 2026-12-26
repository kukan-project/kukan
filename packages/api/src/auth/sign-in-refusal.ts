/**
 * Why KUKAN refused a sign-in, carried from where that is decided to the hook
 * that records it (sign-in-log.ts). An SSO refusal is decided inside the
 * transaction it rolls back, too early to write and with a connection held.
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import type { SignInFailureReason } from '@kukan/shared'

export interface Refusal {
  /** None when the address belongs to nobody */
  userId: string | null
  reason: SignInFailureReason
}

const current = new AsyncLocalStorage<{ refusal?: Refusal }>()

/** Run a Better Auth request so that what it notes reaches its after hook */
export function withRefusalNotes<T>(run: () => Promise<T>): Promise<T> {
  return current.run({}, run)
}

export function noteRefusal(userId: string | null, reason: SignInFailureReason): void {
  const request = current.getStore()
  if (request) request.refusal = { userId, reason }
}

export function notedRefusal(): Refusal | undefined {
  return current.getStore()?.refusal
}
