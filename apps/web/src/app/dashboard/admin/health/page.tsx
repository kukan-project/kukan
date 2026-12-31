import { redirect } from 'next/navigation'
import { URL_HEALTH_PATH } from '@/lib/admin-health'

/** The sidebar's way in, as the audit log's is */
export default function HealthIndex() {
  redirect(URL_HEALTH_PATH)
}
