import { redirect } from 'next/navigation'
import { SIGN_IN_LOG_PATH } from '@/lib/audit-log'

/** The sidebar's way in: the pages are the ones under it, this the one used most */
export default function AuditLogIndex() {
  redirect(SIGN_IN_LOG_PATH)
}
