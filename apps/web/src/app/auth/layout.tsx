import { getMessages } from 'next-intl/server'
import { AddMessages } from '@/i18n/add-messages'
import { authMessages } from '@/i18n/client-messages'

export default async function AuthLayout({ children }: { children: React.ReactNode }) {
  return <AddMessages messages={authMessages(await getMessages())}>{children}</AddMessages>
}
