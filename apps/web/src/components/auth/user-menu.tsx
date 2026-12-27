'use client'

import { useRouter } from 'next/navigation'
import {
  Avatar,
  AvatarFallback,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@kukan/ui'
import { useTranslations } from 'next-intl'
import { signOut } from '@/lib/auth-client'
import { DashboardLink } from '@/components/dashboard-link'

interface UserMenuProps {
  user: {
    name: string
    email: string
    displayName?: string | null
  }
}

export function UserMenu({ user }: UserMenuProps) {
  const router = useRouter()
  const t = useTranslations('common')

  const displayLabel = user.displayName || user.name
  const initials = displayLabel
    .split(/[\s-_]+/)
    .map((n) => n[0])
    .join('')
    .toUpperCase()
    .slice(0, 2)

  const handleSignOut = async () => {
    await signOut()
    router.push('/')
    router.refresh()
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" className="relative size-8 rounded-full">
          <Avatar className="size-8">
            <AvatarFallback>{initials}</AvatarFallback>
          </Avatar>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent className="w-56" align="end">
        <DropdownMenuLabel>
          <div className="flex flex-col gap-1">
            <p className="text-sm font-medium leading-none">{displayLabel}</p>
            <p className="text-xs leading-none text-muted-foreground">{user.email}</p>
          </div>
        </DropdownMenuLabel>
        <DropdownMenuSeparator />
        <DropdownMenuGroup>
          <DropdownMenuItem asChild>
            <DashboardLink href="/dashboard">{t('dashboard')}</DashboardLink>
          </DropdownMenuItem>
          <DropdownMenuItem asChild>
            <DashboardLink href="/dashboard/profile">{t('profile')}</DashboardLink>
          </DropdownMenuItem>
          <DropdownMenuItem asChild>
            <DashboardLink href="/dashboard/api-tokens">{t('apiTokens')}</DashboardLink>
          </DropdownMenuItem>
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        <DropdownMenuGroup>
          <DropdownMenuItem onClick={handleSignOut}>{t('logout')}</DropdownMenuItem>
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
