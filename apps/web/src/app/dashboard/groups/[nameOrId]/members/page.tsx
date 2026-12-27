'use client'

import { useState, useEffect, useCallback, useRef } from 'react'
import { useParams } from 'next/navigation'
import {
  Alert,
  AlertDescription,
  Button,
  Input,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Badge,
} from '@kukan/ui'
import { useTranslations } from 'next-intl'
import { clientFetch, readProblem } from '@/lib/client-api'
import { DashboardLink } from '@/components/dashboard-link'
import { PageHeader } from '@/components/dashboard/page-header'
import { useFetch } from '@/hooks/use-fetch'
import { useMyRoles } from '@/hooks/use-my-roles'
import { useProblemMessage } from '@/hooks/use-problem-message'

interface Member {
  id: string
  userId: string
  role: string
  userName: string
  email: string
  emailVerified: boolean
  displayName?: string | null
  created: string
}

interface SearchUser {
  id: string
  name: string
  email: string
  emailVerified: boolean
  displayName?: string | null
}

export default function GroupMembersPage() {
  const params = useParams<{ nameOrId: string }>()
  const nameOrId = params.nameOrId
  const t = useTranslations('members')
  const tg = useTranslations('category')
  const tc = useTranslations('common')
  const describeProblem = useProblemMessage()

  // The heading and every request below use this one row, whatever the URL held
  const { data: grp, loading: grpLoading } = useFetch<{
    id: string
    name: string
    title?: string | null
  }>(`/api/v1/groups/${encodeURIComponent(nameOrId)}`)
  const grpId = grp?.id

  const [members, setMembers] = useState<Member[]>([])
  const membersRef = useRef(members)
  membersRef.current = members
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  // Any member may read this list, but only an admin may change it
  const { can, ready: rolesReady } = useMyRoles('groups')
  const canManage = !!grp && can(grp.id, 'admin')

  // Add member state
  const [searchQuery, setSearchQuery] = useState('')
  const [searchResults, setSearchResults] = useState<SearchUser[]>([])
  const [selectedUserId, setSelectedUserId] = useState<string | null>(null)
  const [selectedRole, setSelectedRole] = useState('member')
  const [adding, setAdding] = useState(false)

  const fetchMembers = useCallback(async () => {
    if (!grpId) return
    const res = await clientFetch(`/api/v1/groups/${grpId}/members`)
    if (res.ok) {
      const data = await res.json()
      setMembers(data.items)
    }
    setLoading(false)
  }, [grpId])

  useEffect(() => {
    fetchMembers()
  }, [fetchMembers])

  // Search users with debounce
  useEffect(() => {
    if (searchQuery.length < 2) {
      setSearchResults([])
      return
    }
    const timer = setTimeout(async () => {
      const res = await clientFetch(`/api/v1/users?q=${encodeURIComponent(searchQuery)}&limit=5`)
      if (res.ok) {
        const data = await res.json()
        // Filter out existing members
        const memberIds = new Set(membersRef.current.map((m) => m.userId))
        setSearchResults(data.items.filter((u: SearchUser) => !memberIds.has(u.id)))
      }
    }, 300)
    return () => clearTimeout(timer)
  }, [searchQuery])

  const handleAddMember = async () => {
    if (!selectedUserId) return
    setAdding(true)
    setError(null)

    const res = await clientFetch(`/api/v1/groups/${grpId}/members`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_id: selectedUserId, role: selectedRole }),
    })

    if (!res.ok) {
      const problem = await readProblem(res)
      setError(describeProblem(problem) ?? t('failedToAdd'))
    } else {
      setSelectedUserId(null)
      setSearchQuery('')
      setSearchResults([])
      setSelectedRole('member')
      await fetchMembers()
    }
    setAdding(false)
  }

  const handleRemoveMember = async (userId: string) => {
    const res = await clientFetch(`/api/v1/groups/${grpId}/members/${userId}`, { method: 'DELETE' })
    if (res.ok) {
      await fetchMembers()
    }
  }

  const roleBadge = (role: string) => {
    switch (role) {
      case 'admin':
        return <Badge>{t('roleAdmin')}</Badge>
      case 'editor':
        return <Badge variant="secondary">{t('roleEditor')}</Badge>
      default:
        return <Badge variant="outline">{t('roleMember')}</Badge>
    }
  }

  if (!grpLoading && !grp) {
    return <p className="py-12 text-center text-muted-foreground">{tc('notFound')}</p>
  }

  if (!grp || loading || !rolesReady) {
    return <p className="py-12 text-center text-muted-foreground">{tc('loading')}</p>
  }

  return (
    <div className="flex flex-col gap-6">
      <PageHeader title={tg('categoryMembers', { name: grp.title || grp.name })}>
        <Button variant="outline" asChild>
          <DashboardLink href="/dashboard/groups">{tc('back')}</DashboardLink>
        </Button>
      </PageHeader>

      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}

      {canManage && (
        <div className="rounded-lg border p-4">
          <h2 className="mb-3 text-sm font-medium">{t('addMember')}</h2>
          <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
            <div className="flex-1">
              <Input
                placeholder={t('searchPlaceholder')}
                value={searchQuery}
                onChange={(e) => {
                  setSearchQuery(e.target.value)
                  setSelectedUserId(null)
                }}
              />
              {searchResults.length > 0 && !selectedUserId && (
                <div className="mt-1 rounded-md border bg-background shadow-sm">
                  {searchResults.map((u) => (
                    <button
                      key={u.id}
                      type="button"
                      className="w-full px-3 py-2 text-left text-sm hover:bg-accent"
                      onClick={() => {
                        setSelectedUserId(u.id)
                        setSearchQuery(u.displayName || u.name)
                        setSearchResults([])
                      }}
                    >
                      <span className="font-medium">{u.displayName || u.name}</span>
                      <span className="ml-2 text-muted-foreground">{u.email}</span>
                      {!u.emailVerified && (
                        <Badge variant="outline" className="ml-2">
                          {t('emailUnverified')}
                        </Badge>
                      )}
                    </button>
                  ))}
                </div>
              )}
            </div>
            <Select value={selectedRole} onValueChange={setSelectedRole}>
              <SelectTrigger className="w-[140px]" aria-label={tc('role')}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="member">{t('roleMember')}</SelectItem>
                <SelectItem value="editor">{t('roleEditor')}</SelectItem>
                <SelectItem value="admin">{t('roleAdmin')}</SelectItem>
              </SelectContent>
            </Select>
            <Button onClick={handleAddMember} disabled={!selectedUserId || adding}>
              {adding ? tc('adding') : tc('add')}
            </Button>
          </div>
        </div>
      )}

      {/* Members table */}
      {members.length === 0 ? (
        <p className="py-12 text-center text-muted-foreground">{t('noMembers')}</p>
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{tc('user')}</TableHead>
              <TableHead>{tc('email')}</TableHead>
              <TableHead>{tc('role')}</TableHead>
              {canManage && <TableHead className="w-[80px]">{tc('actions')}</TableHead>}
            </TableRow>
          </TableHeader>
          <TableBody>
            {members.map((m) => (
              <TableRow key={m.id}>
                <TableCell className="font-medium">{m.displayName || m.userName}</TableCell>
                <TableCell>
                  {m.email}
                  {!m.emailVerified && (
                    <Badge variant="outline" className="ml-2">
                      {t('emailUnverified')}
                    </Badge>
                  )}
                </TableCell>
                <TableCell>{roleBadge(m.role)}</TableCell>
                {canManage && (
                  <TableCell>
                    <Button
                      variant="ghost"
                      size="sm"
                      className="text-destructive hover:text-destructive"
                      onClick={() => {
                        if (
                          confirm(
                            t('confirmRemoveFromCategory', { name: m.displayName || m.userName })
                          )
                        ) {
                          handleRemoveMember(m.userId)
                        }
                      }}
                    >
                      {tc('delete')}
                    </Button>
                  </TableCell>
                )}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </div>
  )
}
