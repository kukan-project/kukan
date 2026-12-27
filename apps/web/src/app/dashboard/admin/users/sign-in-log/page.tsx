import { redirect } from 'next/navigation'
import { signInLogHref } from '@/lib/audit-log'

/** Where the sign-in log was before it joined the audit log */
export default async function SignInLogRedirect({
  searchParams,
}: {
  searchParams: Promise<{ user?: string | string[] }>
}) {
  const { user } = await searchParams
  redirect(signInLogHref(typeof user === 'string' ? user : undefined))
}
