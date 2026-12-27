'use client'

import { useEffect, useState, useMemo, useCallback, useRef } from 'react'
import { useDebouncedValue } from '@/hooks/use-debounced-value'
import { useLocale, useTranslations } from 'next-intl'
import { useForm, useWatch, type Control } from 'react-hook-form'
import { z } from 'zod'
import {
  Trash2,
  RotateCcw,
  XCircle,
  KeyRound,
  Link2,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
} from 'lucide-react'
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  Checkbox,
  RadioGroup,
  RadioGroupItem,
  Input,
  Field,
  FieldControl,
  FieldDescription,
  FieldLabel,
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
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@kukan/ui'
import { rowActivateProps } from '@/lib/row-activate'
import { signInLogHref } from '@/lib/audit-log'
import { DashboardLink } from '@/components/dashboard-link'
import { useUser } from '@/components/dashboard/user-provider'
import { SignInSummary } from '@/components/dashboard/users/sign-in-summary'
import { SsoLinkDialog, type SsoLinkTarget } from '@/components/dashboard/users/sso-link-dialog'
import { PageHeader } from '@/components/dashboard/page-header'
import { PaginationControls } from '@/components/dashboard/pagination-controls'
import { CountTabs } from '@/components/dashboard/count-tabs'
import { SearchableSelect } from '@/components/searchable-select'
import { MembershipPopover } from '@/components/dashboard/users/membership-popover'
import { DeleteConfirmDialog } from '@/components/dashboard/delete-confirm-dialog'
import { passwordLengthSchema, userFieldsSchema, type UserRole } from '@kukan/shared'
import { PASSWORD_LENGTH_KEYS } from '@/lib/password-messages'
import { NewPasswordField } from '@/components/auth/password-field'
import { PasswordStrengthMeter } from '@/components/auth/password-strength-meter'
import { clientFetch, readProblem } from '@/lib/client-api'
import { usePaginatedFetch } from '@/hooks/use-paginated-fetch'
import { useFetch } from '@/hooks/use-fetch'
import { useSiteSettings } from '@/hooks/use-site-settings'
import { StackedDateTime } from '@/components/date-time'
import { useZodResolver } from '@/hooks/use-zod-resolver'
import { useProblemMessage } from '@/hooks/use-problem-message'

/** How many users each view shows, under the same filters as the list */
interface UserStatsResponse {
  all: number
  sysadmin: number
  user: number
  deleted: number
}

/** The tabs: users by role */
const VIEWS = ['all', 'sysadmin', 'user'] as const satisfies readonly ('all' | UserRole)[]
type UserView = (typeof VIEWS)[number]

/** The select's value for no filter: Radix refuses an empty one */
const ANY = 'any'

type SortKey = 'created' | 'name'
interface Sort {
  by: SortKey
  order: 'asc' | 'desc'
}
/** Newest first, as the list has always opened */
const DEFAULT_SORT: Sort = { by: 'created', order: 'desc' }

interface UserItem extends SsoLinkTarget {
  displayName: string | null
  role: UserRole
  state: string
  createdAt: string
  /** Whether the address is known to be theirs: one no sysadmin or IdP vouched for is not (ADR-076 §4) */
  emailVerified: boolean
  /** How they can sign in (ADR-076) */
  hasPassword: boolean
  /** Active organizations and groups they are in */
  organizationCount: number
  groupCount: number
}

const createUserSchema = userFieldsSchema.extend({
  password: passwordLengthSchema(PASSWORD_LENGTH_KEYS),
})

type CreateUserValues = z.infer<typeof createUserSchema>
type EditUserValues = z.infer<typeof userFieldsSchema>

const setPasswordSchema = z.object({
  newPassword: passwordLengthSchema(PASSWORD_LENGTH_KEYS),
})

type SetPasswordValues = z.infer<typeof setPasswordSchema>

/**
 * The meter's own subscriber: `watch` on the page would re-render the table and
 * every dialog on each keystroke in the create form.
 */
function CreateUserStrength({ control }: { control: Control<CreateUserValues> }) {
  const [password, name, email, displayName] = useWatch({
    control,
    name: ['password', 'name', 'email', 'displayName'],
  })
  return <PasswordStrengthMeter password={password ?? ''} account={{ name, email, displayName }} />
}

/** As CreateUserStrength, judged against the user whose password is being set. */
function SetPasswordStrength({
  control,
  account,
}: {
  control: Control<SetPasswordValues>
  account: UserItem
}) {
  const password = useWatch({ control, name: 'newPassword' })
  return <PasswordStrengthMeter password={password ?? ''} account={account} />
}

/** A dialog that acts on one user once confirmed, and stays open to say why it was refused */
function useUserAction(
  request: (userId: string) => Promise<Response>,
  refusal: (res: Response) => Promise<string>,
  onDone: () => Promise<unknown>
) {
  const [target, setTarget] = useState<UserItem | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  return {
    target,
    busy,
    error,
    open: (user: UserItem) => {
      setError(null)
      setTarget(user)
    },
    close: () => setTarget(null),
    run: async () => {
      if (!target) return
      setBusy(true)
      setError(null)
      const res = await request(target.id)
      setBusy(false)
      if (!res.ok) {
        setError(await refusal(res))
        return
      }
      setTarget(null)
      await onDone()
    },
  }
}

export default function AdminUsersPage() {
  const user = useUser()
  const locale = useLocale()
  const t = useTranslations('dashboard.adminUsers')
  const tc = useTranslations('common')
  const describeProblem = useProblemMessage()

  // What the site takes now, against which each user's credentials are shown
  const site = useSiteSettings()
  // Nothing is dimmed until the settings are known
  const settingsKnown = !site.loading && !site.error

  // Filters: the view's tab, and those the counts on the tabs follow too
  const [view, setView] = useState<UserView>('all')
  const [searchQuery, setSearchQuery] = useState('')
  const debouncedQuery = useDebouncedValue(searchQuery)
  const [includeDeleted, setIncludeDeleted] = useState(false)
  /** Can sign in with a password now, and is linked to the IdP; null takes either */
  const [password, setPassword] = useState<boolean | null>(null)
  const [ssoLinked, setSsoLinked] = useState<boolean | null>(null)
  /** An organization's name: its members only */
  const [organization, setOrganization] = useState<string | null>(null)
  // Fetched once the filter is first opened, not with every visit to the list.
  // A sysadmin's own memberships are every active organization.
  const [organizationsWanted, setOrganizationsWanted] = useState(false)
  // The IdP as saved, on or off: links and reservations can be made while it
  // is off, ready for when it is turned on. Without one there are none.
  const { data: ssoConfig } = useFetch<{ provider: { enabled: boolean } | null }>(
    '/api/v1/admin/sso'
  )
  const idp = ssoConfig?.provider ?? null
  const { data: organizationData, loading: organizationsLoading } = useFetch<{
    items: { name: string; title?: string | null }[]
  }>(organizationsWanted ? '/api/v1/users/me/organizations' : null)
  const organizationOptions = useMemo(
    () =>
      (organizationData?.items ?? [])
        .map((org) => ({ value: org.name, label: org.title || org.name }))
        .sort((a, b) => a.label.localeCompare(b.label, locale)),
    [organizationData, locale]
  )
  const [sort, setSort] = useState<Sort>(DEFAULT_SORT)

  const filterQuery = useMemo(() => {
    const params = new URLSearchParams()
    if (debouncedQuery) params.set('q', debouncedQuery)
    if (includeDeleted) params.set('includeDeleted', 'true')
    if (password !== null) params.set('password', String(password))
    if (ssoLinked !== null) params.set('ssoLinked', String(ssoLinked))
    if (organization) params.set('organization', organization)
    return params
  }, [debouncedQuery, includeDeleted, password, ssoLinked, organization])

  const usersUrl = useMemo(() => {
    const params = new URLSearchParams(filterQuery)
    if (view !== 'all') params.set('role', view)
    if (sort.by !== DEFAULT_SORT.by) params.set('orderBy', sort.by)
    params.set('sortOrder', sort.order)
    return `/api/v1/admin/users?${params}`
  }, [filterQuery, view, sort])

  // Counts for the tabs
  const statsUrl = `/api/v1/admin/users/stats${filterQuery.size ? `?${filterQuery}` : ''}`
  const [stats, setStats] = useState<UserStatsResponse | null>(null)
  const statsRequest = useRef(0)

  const fetchStats = useCallback(async () => {
    const id = ++statsRequest.current
    try {
      const res = await clientFetch(statsUrl)
      if (!res.ok) return
      const data: UserStatsResponse = await res.json()
      // A filter changed meanwhile: the newer answer is the one to show
      if (id === statsRequest.current) setStats(data)
    } catch {
      // The counts stay as they were; the list beside them says if it failed
    }
  }, [statsUrl])

  useEffect(() => {
    fetchStats()
  }, [fetchStats])

  /** Name A to Z, time newest first; clicking the current column turns it round */
  const toggleSort = (by: SortKey) =>
    setSort((current) =>
      current.by === by
        ? { by, order: current.order === 'asc' ? 'desc' : 'asc' }
        : { by, order: by === 'name' ? 'asc' : 'desc' }
    )

  /** A column the list can be sorted by, its header the control that does it */
  const sortableHead = (by: SortKey, label: string, className?: string) => {
    const active = sort.by === by
    const Icon = !active ? ArrowUpDown : sort.order === 'asc' ? ArrowUp : ArrowDown
    return (
      <TableHead
        className={className}
        aria-sort={!active ? undefined : sort.order === 'asc' ? 'ascending' : 'descending'}
      >
        <button
          type="button"
          onClick={() => toggleSort(by)}
          className="inline-flex cursor-pointer items-center gap-1 hover:text-foreground"
        >
          {label}
          <Icon className={active ? 'h-3.5 w-3.5' : 'h-3.5 w-3.5 opacity-40'} />
        </button>
      </TableHead>
    )
  }

  const { items, loading, error, fetchPage, offset, total, pageSize, totalPages, currentPage } =
    usePaginatedFetch<UserItem>(usersUrl)

  const offsetRef = useRef(offset)
  useEffect(() => {
    offsetRef.current = offset
  }, [offset])

  /** The list where it stands, and the counts over it */
  const refresh = () => Promise.all([fetchPage(offsetRef.current), fetchStats()])

  /** Why the server refused, in the reader's language where it can say */
  const refusal = (fallback: string) => async (res: Response) =>
    describeProblem(await readProblem(res)) ?? fallback

  // Create user dialog
  const [dialogOpen, setDialogOpen] = useState(false)
  const [createError, setCreateError] = useState<string | null>(null)

  const {
    register,
    handleSubmit,
    reset,
    setValue,
    control,
    formState: { errors, isSubmitting },
  } = useForm<CreateUserValues>({
    resolver: useZodResolver<CreateUserValues>(createUserSchema),
    defaultValues: { role: 'user' },
  })

  const onCreateUser = async (values: CreateUserValues) => {
    setCreateError(null)
    const res = await clientFetch('/api/v1/admin/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...values, displayName: values.displayName || undefined }),
    })
    if (!res.ok) {
      setCreateError(await refusal(t('createError'))(res))
      return
    }
    setDialogOpen(false)
    reset()
    await Promise.all([fetchPage(0), fetchStats()])
  }

  // Edit user dialog
  const [editTarget, setEditTarget] = useState<UserItem | null>(null)
  const [editError, setEditError] = useState<string | null>(null)

  const editForm = useForm<EditUserValues>({
    resolver: useZodResolver<EditUserValues>(userFieldsSchema),
  })

  const openEditDialog = (u: UserItem) => {
    setEditError(null)
    editForm.reset({
      name: u.name,
      email: u.email,
      displayName: u.displayName ?? '',
      role: u.role,
    })
    setEditTarget(u)
  }

  const onEditUser = async (values: EditUserValues) => {
    if (!editTarget) return
    setEditError(null)
    const res = await clientFetch(`/api/v1/admin/users/${editTarget.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: values.name,
        // Only when changed: an unchanged one would be checked for nothing
        email: values.email !== editTarget.email ? values.email : undefined,
        displayName: values.displayName || undefined,
        role: values.role,
      }),
    })
    if (!res.ok) {
      setEditError(await refusal(t('editError'))(res))
      return
    }
    setEditTarget(null)
    await refresh()
  }

  // Set password dialog
  const [passwordTarget, setPasswordTarget] = useState<UserItem | null>(null)
  const [passwordError, setPasswordError] = useState<string | null>(null)

  const passwordForm = useForm<SetPasswordValues>({
    resolver: useZodResolver<SetPasswordValues>(setPasswordSchema),
  })

  const openPasswordDialog = (u: UserItem) => {
    setPasswordError(null)
    passwordForm.reset({ newPassword: '' })
    setPasswordTarget(u)
  }

  const onSetPassword = async (values: SetPasswordValues) => {
    if (!passwordTarget) return
    setPasswordError(null)
    const res = await clientFetch(`/api/v1/admin/users/${passwordTarget.id}/password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(values),
    })
    if (!res.ok) {
      setPasswordError(await refusal(t('setPasswordError'))(res))
      return
    }
    setPasswordTarget(null)
  }

  // SSO link dialog (ADR-076 §4)
  const [linkTarget, setLinkTarget] = useState<UserItem | null>(null)
  const deletion = useUserAction(
    (id) => clientFetch(`/api/v1/admin/users/${id}`, { method: 'DELETE' }),
    refusal(t('deleteError')),
    refresh
  )
  const restoration = useUserAction(
    (id) => clientFetch(`/api/v1/admin/users/${id}/restore`, { method: 'POST' }),
    refusal(t('restoreError')),
    refresh
  )
  const purge = useUserAction(
    (id) => clientFetch(`/api/v1/admin/users/${id}/purge`, { method: 'POST' }),
    refusal(t('purgeError')),
    refresh
  )

  /** A filter by a way in: either, yes, or no */
  const signInRadios = (
    method: 'password' | 'sso',
    value: boolean | null,
    onChange: (value: boolean | null) => void
  ) => (
    <div className="flex items-center gap-3">
      <span className="text-sm" aria-hidden>
        {t(`signInFilter.${method}.label`)}
      </span>
      <RadioGroup
        aria-label={t(`signInFilter.${method}.label`)}
        value={value === null ? ANY : String(value)}
        onValueChange={(v) => onChange(v === ANY ? null : v === 'true')}
        className="flex items-center gap-3"
      >
        {(
          [
            [ANY, 'any'],
            ['true', 'yes'],
            ['false', 'no'],
          ] as const
        ).map(([v, key]) => (
          <Field key={v} orientation="horizontal" className="w-fit gap-1.5">
            <FieldControl>
              <RadioGroupItem value={v} />
            </FieldControl>
            <FieldLabel className="cursor-pointer font-normal">
              {t(`signInFilter.${method}.${key}`)}
            </FieldLabel>
          </Field>
        ))}
      </RadioGroup>
    </div>
  )

  /** A credential the user holds, struck out when the settings or the account's state refuse it now */
  const credentialBadge = (label: string, usable: boolean) =>
    usable ? (
      <Badge variant="outline">{label}</Badge>
    ) : (
      <Badge
        variant="outline"
        className="text-muted-foreground line-through"
        title={t('signInUnavailable')}
      >
        {label}
      </Badge>
    )

  const roleBadge = (role: UserRole) => {
    if (role === 'sysadmin') return <Badge>{t('roleSysadmin')}</Badge>
    return <Badge variant="outline">{t('roleUser')}</Badge>
  }

  const stateBadge = (state: string) => {
    if (state === 'active') return <Badge variant="secondary">{t('stateActive')}</Badge>
    if (state === 'deleted') return <Badge variant="destructive">{t('stateDeleted')}</Badge>
    return <Badge variant="destructive">{state}</Badge>
  }

  return (
    <div className="flex flex-col gap-6">
      <PageHeader title={t('title')}>
        <Button
          onClick={() => {
            setCreateError(null)
            reset()
            setDialogOpen(true)
          }}
        >
          {t('createUser')}
        </Button>
      </PageHeader>

      {/* How people sign in (ADR-038, ADR-076), changed on a page of its own */}
      <SignInSummary site={site} />

      <div className="flex flex-col gap-3">
        <CountTabs
          label={t('viewsLabel')}
          value={view}
          onValueChange={setView}
          tabs={VIEWS.map((v) => ({
            value: v,
            label: t(`view.${v}`),
            count: stats?.[v],
          }))}
        />

        <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
          {signInRadios('password', password, setPassword)}
          {/* Only while the site signs in through an IdP */}
          {settingsKnown && site.ssoSignIn !== null && signInRadios('sso', ssoLinked, setSsoLinked)}
          <Field orientation="horizontal" className="w-fit gap-1.5">
            <FieldControl>
              <Checkbox
                checked={includeDeleted}
                onCheckedChange={(checked) => setIncludeDeleted(checked === true)}
              />
            </FieldControl>
            <FieldLabel className="cursor-pointer font-normal">
              {t('includeDeleted', { count: stats?.deleted ?? '–' })}
            </FieldLabel>
          </Field>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <Input
            placeholder={t('searchPlaceholder')}
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="w-80"
            aria-label={t('searchPlaceholder')}
          />
          <SearchableSelect
            value={organization}
            onChange={setOrganization}
            options={organizationOptions}
            allLabel={t('organizationFilter')}
            label={t('membershipOrganizations')}
            searchPlaceholder={t('organizationSearch')}
            emptyText={organizationsLoading ? tc('loading') : t('organizationNotFound')}
            onOpen={() => setOrganizationsWanted(true)}
            className="w-72"
          />
        </div>
      </div>

      {/* Users Table */}
      {loading && !items.length ? (
        <p className="py-12 text-center text-muted-foreground">{tc('loading')}</p>
      ) : error ? (
        <div className="flex flex-col items-center gap-2 py-12">
          <p className="text-muted-foreground">{tc('fetchError')}</p>
          <Button variant="outline" size="sm" onClick={() => fetchPage(offset)}>
            {tc('retry')}
          </Button>
        </div>
      ) : items.length === 0 ? (
        <p className="py-12 text-center text-muted-foreground">{t('noUsers')}</p>
      ) : (
        <>
          {/* The fixed columns take 670px; below this the user column, the only
              one left to give, would lose the email. The table scrolls instead.
              Keep it under the dashboard's widest content (895px), or it always scrolls. */}
          <Table className="min-w-[890px] table-fixed">
            <TableHeader>
              <TableRow>
                {sortableHead('name', t('colUser'))}
                <TableHead className="w-[140px]">{t('colRoleState')}</TableHead>
                <TableHead className="w-[150px]">{t('colMemberships')}</TableHead>
                <TableHead className="w-[120px]">{t('colSignIn')}</TableHead>
                {sortableHead('created', t('colCreated'), 'w-[140px]')}
                {/* Three 32px icon buttons, 4px apart, inside 8px padding */}
                <TableHead className="w-[120px]">{t('colActions')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {items.map((u) => (
                <TableRow
                  key={u.id}
                  {...rowActivateProps(
                    () => openEditDialog(u),
                    u.state !== 'active' ? 'opacity-50' : undefined
                  )}
                >
                  <TableCell>
                    <div className="flex min-w-0 items-baseline gap-2">
                      <button
                        type="button"
                        aria-haspopup="dialog"
                        className="shrink-0 cursor-pointer font-medium hover:underline"
                        onClick={() => openEditDialog(u)}
                      >
                        {u.name}
                      </button>
                      {u.displayName && (
                        <span className="truncate text-sm" title={u.displayName}>
                          {u.displayName}
                        </span>
                      )}
                    </div>
                    <div className="truncate text-sm text-muted-foreground" title={u.email}>
                      {u.email}
                    </div>
                    {/* Below the address, which it would cut short beside it */}
                    {!u.emailVerified && (
                      <Badge variant="outline" className="mt-1">
                        {t('emailUnverified')}
                      </Badge>
                    )}
                  </TableCell>
                  <TableCell>
                    <div className="flex flex-col items-start gap-1">
                      {roleBadge(u.role)}
                      {stateBadge(u.state)}
                    </div>
                  </TableCell>
                  {/* The cell is the popover's, opened by the counts: a click
                      beside them, or on "none", does not open the editor either */}
                  <TableCell className="cursor-default" data-row-activate="ignore">
                    <MembershipPopover
                      userId={u.id}
                      organizationCount={u.organizationCount}
                      groupCount={u.groupCount}
                    />
                  </TableCell>
                  <TableCell>
                    <div className="flex flex-col items-start gap-1">
                      {u.hasPassword &&
                        credentialBadge(
                          t('signInPassword'),
                          u.state === 'active' &&
                            (!settingsKnown ||
                              site.passwordSignIn === 'everyone' ||
                              u.role === 'sysadmin')
                        )}
                      {u.ssoLinked &&
                        credentialBadge(
                          t('signInSso'),
                          u.state === 'active' && (!settingsKnown || site.ssoSignIn !== null)
                        )}
                      {u.ssoReservedEmail && (
                        <Badge variant="secondary">{t('signInReserved')}</Badge>
                      )}
                    </div>
                  </TableCell>
                  <TableCell className="whitespace-nowrap text-sm text-muted-foreground">
                    <StackedDateTime value={u.createdAt} />
                  </TableCell>
                  <TableCell>
                    {/* Row click opens the edit dialog; these buttons act on their own. */}
                    <div className="flex items-center gap-1">
                      {u.state === 'active' && idp && (
                        <Button
                          variant="ghost"
                          size="icon"
                          className="h-8 w-8"
                          onClick={() => setLinkTarget(u)}
                          title={t('ssoLink')}
                        >
                          <Link2 className="h-4 w-4" />
                        </Button>
                      )}
                      {u.id !== user.id && u.state === 'active' && (
                        <>
                          <Button
                            variant="ghost"
                            size="icon"
                            className="h-8 w-8"
                            onClick={() => openPasswordDialog(u)}
                            title={t('setPassword')}
                          >
                            <KeyRound className="h-4 w-4" />
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon"
                            className="h-8 w-8 text-destructive hover:text-destructive"
                            onClick={() => {
                              deletion.open(u)
                            }}
                            title={t('deleteUser')}
                          >
                            <Trash2 className="h-4 w-4" />
                          </Button>
                        </>
                      )}
                      {u.id !== user.id && u.state === 'deleted' && (
                        <>
                          <Button
                            variant="ghost"
                            size="icon"
                            className="h-8 w-8"
                            onClick={() => {
                              restoration.open(u)
                            }}
                            title={t('restoreUser')}
                          >
                            <RotateCcw className="h-4 w-4" />
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon"
                            className="h-8 w-8 text-destructive hover:text-destructive"
                            onClick={() => {
                              purge.open(u)
                            }}
                            title={t('purgeUser')}
                          >
                            <XCircle className="h-4 w-4" />
                          </Button>
                        </>
                      )}
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          <PaginationControls
            offset={offset}
            total={total}
            pageSize={pageSize}
            totalPages={totalPages}
            currentPage={currentPage}
            onPageChange={fetchPage}
          />
        </>
      )}

      {/* Create User Dialog */}
      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('createUserTitle')}</DialogTitle>
            <DialogDescription>{t('createUserDescription')}</DialogDescription>
          </DialogHeader>
          <form method="post" onSubmit={handleSubmit(onCreateUser)} className="flex flex-col gap-4">
            {createError && (
              <Alert variant="destructive">
                <AlertDescription>{createError}</AlertDescription>
              </Alert>
            )}
            <Field id="create-name" error={errors.name && t('fieldNameError')}>
              <FieldLabel>{t('fieldName')}</FieldLabel>
              <FieldControl>
                <Input placeholder={t('fieldNamePlaceholder')} {...register('name')} />
              </FieldControl>
            </Field>
            <Field id="create-displayName">
              <FieldLabel>{t('fieldDisplayName')}</FieldLabel>
              <FieldControl>
                <Input
                  placeholder={t('fieldDisplayNamePlaceholder')}
                  {...register('displayName')}
                />
              </FieldControl>
            </Field>
            <Field id="create-email" error={errors.email && t('fieldEmailError')}>
              <FieldLabel>{t('fieldEmail')}</FieldLabel>
              <FieldControl>
                <Input type="email" placeholder="user@example.com" {...register('email')} />
              </FieldControl>
            </Field>
            <NewPasswordField
              id="create-password"
              label={t('fieldPassword')}
              errorKey={errors.password?.message}
              meter={<CreateUserStrength control={control} />}
              {...register('password')}
            />
            <Field>
              <FieldLabel>{t('fieldRole')}</FieldLabel>
              <Select defaultValue="user" onValueChange={(v) => setValue('role', v as UserRole)}>
                <FieldControl>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                </FieldControl>
                <SelectContent>
                  <SelectItem value="user">{t('roleUser')}</SelectItem>
                  <SelectItem value="sysadmin">{t('roleSysadmin')}</SelectItem>
                </SelectContent>
              </Select>
            </Field>
            <DialogFooter>
              <Button type="submit" disabled={isSubmitting}>
                {isSubmitting ? tc('creating') : tc('create')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Edit User Dialog */}
      <Dialog open={!!editTarget} onOpenChange={(open) => !open && setEditTarget(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('editUserTitle')}</DialogTitle>
            <DialogDescription>
              {t('editUserDescription')}{' '}
              {editTarget && (
                <DashboardLink
                  href={signInLogHref(editTarget.name)}
                  className="text-foreground underline underline-offset-4"
                >
                  {t('userSignInLogLink')}
                </DashboardLink>
              )}
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={editForm.handleSubmit(onEditUser)} className="flex flex-col gap-4">
            {editError && (
              <Alert variant="destructive">
                <AlertDescription>{editError}</AlertDescription>
              </Alert>
            )}
            <Field id="edit-name" error={editForm.formState.errors.name && t('fieldNameError')}>
              <FieldLabel>{t('fieldName')}</FieldLabel>
              <FieldControl>
                <Input placeholder={t('fieldNamePlaceholder')} {...editForm.register('name')} />
              </FieldControl>
            </Field>
            <Field id="edit-email" error={editForm.formState.errors.email && t('fieldEmailError')}>
              <FieldLabel>{t('fieldEmail')}</FieldLabel>
              <FieldControl>
                <Input
                  type="email"
                  placeholder="user@example.com"
                  {...editForm.register('email')}
                />
              </FieldControl>
              {editTarget && !editTarget.emailVerified && (
                <FieldDescription>{t('emailUnverifiedHint')}</FieldDescription>
              )}
            </Field>
            <Field id="edit-displayName">
              <FieldLabel>{t('fieldDisplayName')}</FieldLabel>
              <FieldControl>
                <Input
                  placeholder={t('fieldDisplayNamePlaceholder')}
                  {...editForm.register('displayName')}
                />
              </FieldControl>
            </Field>
            <Field>
              <FieldLabel>{t('fieldRole')}</FieldLabel>
              <Select
                value={editForm.watch('role')}
                onValueChange={(v) => editForm.setValue('role', v as UserRole)}
              >
                <FieldControl>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                </FieldControl>
                <SelectContent>
                  <SelectItem value="user">{t('roleUser')}</SelectItem>
                  <SelectItem value="sysadmin">{t('roleSysadmin')}</SelectItem>
                </SelectContent>
              </Select>
            </Field>
            <DialogFooter>
              <Button type="submit" disabled={editForm.formState.isSubmitting}>
                {editForm.formState.isSubmitting ? t('saving') : tc('save')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Set Password Dialog */}
      <Dialog open={!!passwordTarget} onOpenChange={(open) => !open && setPasswordTarget(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('setPasswordTitle', { name: passwordTarget?.name ?? '' })}</DialogTitle>
            <DialogDescription>{t('setPasswordDescription')}</DialogDescription>
          </DialogHeader>
          <form
            method="post"
            onSubmit={passwordForm.handleSubmit(onSetPassword)}
            className="flex flex-col gap-4"
          >
            {passwordError && (
              <Alert variant="destructive">
                <AlertDescription>{passwordError}</AlertDescription>
              </Alert>
            )}
            <NewPasswordField
              id="set-password"
              label={t('fieldNewPassword')}
              errorKey={passwordForm.formState.errors.newPassword?.message}
              meter={
                passwordTarget && (
                  <SetPasswordStrength control={passwordForm.control} account={passwordTarget} />
                )
              }
              {...passwordForm.register('newPassword')}
            />
            <DialogFooter>
              <Button variant="outline" type="button" onClick={() => setPasswordTarget(null)}>
                {tc('cancel')}
              </Button>
              <Button type="submit" disabled={passwordForm.formState.isSubmitting}>
                {passwordForm.formState.isSubmitting ? t('saving') : t('setPassword')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <SsoLinkDialog
        idpOff={idp ? !idp.enabled : false}
        target={linkTarget}
        onClose={() => setLinkTarget(null)}
        onChanged={async () => {
          await refresh()
        }}
      />

      {/* Delete User Dialog */}
      <DeleteConfirmDialog
        open={!!deletion.target}
        onOpenChange={(open) => !open && deletion.close()}
        title={t('deleteUserTitle')}
        description={deletion.error || t('deleteUserWarning')}
        onConfirm={deletion.run}
        isDeleting={deletion.busy}
      />

      {/* Restore User Dialog */}
      <Dialog open={!!restoration.target} onOpenChange={(open) => !open && restoration.close()}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('restoreUserTitle')}</DialogTitle>
            <DialogDescription>
              {restoration.error || t('restoreUserDescription')}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => restoration.close()}>
              {tc('cancel')}
            </Button>
            <Button onClick={restoration.run} disabled={restoration.busy}>
              {restoration.busy ? tc('loading') : t('restoreUser')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Purge User Dialog */}
      <DeleteConfirmDialog
        open={!!purge.target}
        onOpenChange={(open) => !open && purge.close()}
        title={t('purgeUserTitle')}
        description={purge.error || t('purgeUserWarning')}
        onConfirm={purge.run}
        isDeleting={purge.busy}
        confirmLabel={t('purgeUser')}
      />
    </div>
  )
}
