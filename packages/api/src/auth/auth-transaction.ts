/**
 * Better Auth's transactions, shared with KUKAN's code that runs inside them.
 *
 * With the adapter's transactions on (ADR-076 §3), a sign-up or an SSO
 * sign-in holds a pooled connection while its hooks run. A hook querying
 * through a second connection then needs two at once, and as many sign-ins
 * as the pool has connections hold them all and wait for each other (the web
 * pool has five). Queries through `authAwareDb` run in the transaction
 * instead: one connection per sign-in, and the hooks' writes commit or roll
 * back with it.
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import type { Database, Transaction } from '@kukan/db'

interface OpenTransaction {
  tx: Transaction
  /** Cleared on commit or rollback: an after-commit hook must not use it */
  open: boolean
  /** The address the IdP vouched for in this SSO sign-in, for the user it may create */
  idpVerifiedEmail?: string
}

const current = new AsyncLocalStorage<OpenTransaction>()

/** The database to hand Better Auth's adapter: its transactions are recorded for `authAwareDb` */
export function adapterDatabase(db: Database): Database {
  return new Proxy(db, {
    get(target, prop, receiver) {
      if (prop !== 'transaction') return Reflect.get(target, prop, receiver)
      return (run: (tx: Transaction) => Promise<unknown>, config?: unknown) =>
        target.transaction(
          async (tx) => {
            const state: OpenTransaction = { tx, open: true }
            try {
              return await current.run(state, () => run(tx))
            } finally {
              state.open = false
            }
          },
          config as Parameters<Database['transaction']>[1]
        )
    },
  })
}

/** `db`, but inside a Better Auth transaction, that transaction */
export function authAwareDb(db: Database): Database {
  return new Proxy(db, {
    get(target, prop) {
      const state = current.getStore()
      const source = (state?.open ? state.tx : target) as Database
      return Reflect.get(source, prop, source)
    },
  })
}

/**
 * Keep the address the IdP vouched for in this SSO sign-in, so the user the
 * sign-in creates counts as verified only then (ADR-076 §4)
 */
export function noteIdpVerifiedEmail(email: string): void {
  const state = current.getStore()
  if (state) state.idpVerifiedEmail = email
}

/** Whether the IdP vouched for `email` in the SSO sign-in this transaction is */
export function idpVerifiedInTransaction(email: string): boolean {
  return current.getStore()?.idpVerifiedEmail === email.toLowerCase()
}
