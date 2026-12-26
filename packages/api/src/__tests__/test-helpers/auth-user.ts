import type { Auth } from '../../auth/auth'

/**
 * A user with a password, as the admin API creates one: sign-up is only for the
 * first user (ADR-079). `emailVerified` is what the route would set; false is a
 * user who registered themselves on an earlier version.
 */
export async function createPasswordUser(
  auth: Auth,
  credentials: { email: string; password: string; name: string },
  { emailVerified = true }: { emailVerified?: boolean } = {}
) {
  const { user } = await auth.api.createUser({ body: { ...credentials, data: { emailVerified } } })
  return user
}

/** What a browser given these response headers sends back */
export const cookieOf = (headers: Headers) =>
  headers
    .getSetCookie()
    .map((c) => c.split(';')[0])
    .join('; ')

/** {@link createPasswordUser}, signed in; `cookie` is what their browser sends */
export async function signedInUser(
  auth: Auth,
  credentials: { email: string; password: string; name: string }
) {
  const user = await createPasswordUser(auth, credentials)
  const { email, password } = credentials
  const { headers } = await auth.api.signInEmail({ body: { email, password }, returnHeaders: true })
  return { user, cookie: cookieOf(headers) }
}
