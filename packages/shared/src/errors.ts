/**
 * KUKAN Error Classes
 * RFC 7807 Problem Details compatible errors
 */

import type { ProblemType } from './problem-types'

export class KukanError extends Error {
  constructor(
    message: string,
    public readonly code: string,
    public readonly status: number = 500,
    public readonly details?: Record<string, unknown>,
    /** Which refusal this is, for a client that has to tell it apart (`problem-types.ts`). */
    public readonly problem?: ProblemType
  ) {
    super(message)
    this.name = 'KukanError'
  }
}

export class NotFoundError extends KukanError {
  constructor(entity: string, id?: string) {
    super(id === undefined ? `${entity} not found` : `${entity} not found: ${id}`, 'NOT_FOUND', 404)
  }
}

export class ValidationError extends KukanError {
  constructor(message: string, details?: Record<string, unknown>, problem?: ProblemType) {
    super(message, 'VALIDATION_ERROR', 400, details, problem)
  }
}

/** The strength policy's refusal, with the code Better Auth's own refusals carry for it */
export class PasswordTooWeakError extends KukanError {
  constructor() {
    super('Password is too easy to guess', 'PASSWORD_TOO_WEAK', 400)
  }
}

export class UnauthorizedError extends KukanError {
  constructor(message = 'Authentication required') {
    super(message, 'UNAUTHORIZED', 401)
  }
}

export class ForbiddenError extends KukanError {
  constructor(message = 'Forbidden', details?: Record<string, unknown>, problem?: ProblemType) {
    super(message, 'FORBIDDEN', 403, details, problem)
  }
}

/** A refusal only a system administrator is spared — one problem type for all of them. */
export class SysadminRequiredError extends ForbiddenError {
  constructor(message = 'Sysadmin role required') {
    super(message, undefined, 'sysadmin-required')
  }
}

export class ConflictError extends KukanError {
  constructor(message = 'Conflict', details?: Record<string, unknown>, problem?: ProblemType) {
    super(message, 'CONFLICT', 409, details, problem)
  }
}

export class RequestTimeoutError extends KukanError {
  constructor(message = 'Request timed out') {
    super(message, 'REQUEST_TIMEOUT', 408)
  }
}

/** The caller hung up before the work finished. 408 as the nearest standard
 *  status; the code is what says whose decision it was. */
export class RequestAbandonedError extends KukanError {
  constructor(message = 'The client closed the request') {
    super(message, 'REQUEST_ABANDONED', 408)
  }
}

export class PayloadTooLargeError extends KukanError {
  constructor(message = 'Payload too large') {
    super(message, 'PAYLOAD_TOO_LARGE', 413)
  }
}

export class TooManyRequestsError extends KukanError {
  constructor(
    message = 'Too many requests',
    /** Seconds the response's Retry-After advises, when the refusal is a momentary one. */
    readonly retryAfterSeconds?: number,
    problem?: ProblemType
  ) {
    super(message, 'TOO_MANY_REQUESTS', 429, undefined, problem)
  }
}

export class ServiceUnavailableError extends KukanError {
  constructor(message = 'Service temporarily unavailable') {
    super(message, 'SERVICE_UNAVAILABLE', 503)
  }
}

/** The most specific message in an error's chain. `fetch` reports every network
 *  failure as `TypeError: fetch failed` and leaves the reason under it — in
 *  `cause`, or in `errors` when a host was tried at several addresses. */
export function rootCauseMessage(err: unknown): string {
  if (!(err instanceof Error)) return String(err)
  let message = err.message
  let link: unknown = err
  // Bounded: this runs in the catch that records a failure, so a chain that
  // points back at itself would leave the run with nothing written at all.
  for (let depth = 0; link instanceof Error && depth < 8; depth++) {
    if (link.message) message = link.message
    link = link instanceof AggregateError ? link.errors[0] : link.cause
  }
  return message
}
