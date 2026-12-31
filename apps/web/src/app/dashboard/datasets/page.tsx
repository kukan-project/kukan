'use client'

import { useState, useMemo, useEffect, useCallback, useRef } from 'react'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import {
  Button,
  Badge,
  Input,
  Field,
  FieldControl,
  FieldLabel,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@kukan/ui'
import { Building2, FolderOpen, Tag } from 'lucide-react'
import { useTranslations } from 'next-intl'
import { SEARCH_QUERY_MAX_CHARS, type PackageDbState } from '@kukan/shared'
import { clientFetch } from '@/lib/client-api'
import { parseGroups } from '@/lib/parse-groups'
import { rowActivateProps } from '@/lib/row-activate'
import { DashboardLink } from '@/components/dashboard-link'
import { PageHeader } from '@/components/dashboard/page-header'
import { PaginationControls } from '@/components/dashboard/pagination-controls'
import { CountTabs } from '@/components/dashboard/count-tabs'
import { ViewPublicLink } from '@/components/dashboard/dataset/view-public-link'
import { PurgeDate } from '@/components/dashboard/purge-date'
import { DraftsTable } from '@/components/dashboard/dataset/drafts-table'
import { FormatBadges } from '@/components/format-badges'
import { PrivateBadge } from '@/components/private-badge'
import { useFetch } from '@/hooks/use-fetch'
import { usePaginatedFetch } from '@/hooks/use-paginated-fetch'
import { useDebouncedValue } from '@/hooks/use-debounced-value'
import { useSiteSettings } from '@/hooks/use-site-settings'
import { hasRole, useMyRoles } from '@/hooks/use-my-roles'
import { datasetEditPath, rememberDatasetList } from '@/lib/paths'

interface PkgItem {
  id: string
  name: string
  title?: string | null
  private: boolean
  state?: PackageDbState
  updated?: string
  /** In the deleted view only; null until the worker has dated an old one */
  deletedAt?: string | null
  formats?: string
  ownerOrg?: string | null
  orgName?: string | null
  orgTitle?: string | null
  tags?: string
  groups?: string
}

interface OptionItem {
  id: string
  name: string
  title?: string | null
  /** Present on the memberships endpoint only, used to match the my_org scope */
  role?: string
}

const ALL = '__all__'

type CategoryFilter = 'registered' | 'drafts' | 'deleted'
const CATEGORIES: readonly CategoryFilter[] = ['registered', 'drafts', 'deleted']
type Visibility = 'public' | 'private'
const VISIBILITIES: readonly Visibility[] = ['public', 'private']
const PAGE_SIZE = 20

/**
 * Where the list was, as its address says it (ADR-072): the editor's
 * "← All datasets" and the browser's Back both come back to this page of
 * this view, not the first page of the registered ones.
 */
interface ListState {
  category: CategoryFilter
  /** Of the registered datasets only; both when empty */
  visibility: Visibility | ''
  name: string
  q: string
  org: string
  group: string
  offset: number
}

function readListState(params: { get(key: string): string | null }): ListState {
  const category = params.get('category')
  // Public and private were views of their own: an address kept from then still opens one
  const visibility = params.get('visibility') ?? category
  const page = Number(params.get('page'))
  return {
    category: CATEGORIES.includes(category as CategoryFilter)
      ? (category as CategoryFilter)
      : 'registered',
    visibility: VISIBILITIES.includes(visibility as Visibility) ? (visibility as Visibility) : '',
    name: params.get('name') ?? '',
    q: params.get('q') ?? '',
    org: params.get('org') ?? '',
    group: params.get('group') ?? '',
    offset: Number.isInteger(page) && page > 1 ? (page - 1) * PAGE_SIZE : 0,
  }
}

/** The other half of {@link readListState}: defaults are left out of the address */
function writeListState(pathname: string, state: ListState): string {
  const params = new URLSearchParams()
  if (state.category !== 'registered') params.set('category', state.category)
  else if (state.visibility) params.set('visibility', state.visibility)
  if (state.name) params.set('name', state.name)
  if (state.q) params.set('q', state.q)
  if (state.org) params.set('org', state.org)
  if (state.group) params.set('group', state.group)
  const page = Math.floor(state.offset / PAGE_SIZE) + 1
  if (page > 1) params.set('page', String(page))
  const query = params.toString()
  return query ? `${pathname}?${query}` : pathname
}

function withVisibility(url: string, visibility: Visibility): string {
  return `${url}&private=${visibility === 'private'}`
}

/**
 * An address that arrives from outside while the list is open — a link to the
 * plain list, or another page of another view — opens the list afresh from it.
 * Taken into the open list instead, a view and a page changed together were
 * applied one after the other, and the view's change sent the page back to
 * the first.
 */
export default function DatasetsManagePage() {
  const [generation, setGeneration] = useState(0)
  return <DatasetsList key={generation} onAddressChanged={() => setGeneration((n) => n + 1)} />
}

function DatasetsList({ onAddressChanged }: { onAddressChanged: () => void }) {
  const t = useTranslations('dataset')
  const tc = useTranslations('common')
  const router = useRouter()
  const pathname = usePathname()
  const searchParams = useSearchParams()
  // Read once: from here on this page's state leads and the address follows
  const [initial] = useState(() => readListState(searchParams))

  // Filter state
  const [nameFilter, setNameFilter] = useState(initial.name)
  const debouncedName = useDebouncedValue(nameFilter)
  const [keyword, setKeyword] = useState(initial.q)
  const debouncedKeyword = useDebouncedValue(keyword)
  const [orgFilter, setOrgFilter] = useState(initial.org)
  const [groupFilter, setGroupFilter] = useState(initial.group)
  const [visibilityFilter, setVisibilityFilter] = useState(initial.visibility)
  const [activeCategory, setActiveCategory] = useState<CategoryFilter>(initial.category)

  // Stats (inactive categories fetched separately; active category uses pagination.total)
  const [inactiveStats, setInactiveStats] = useState<Partial<Record<CategoryFilter, number>>>({})

  const fetchInactiveStats = useCallback(async (active: CategoryFilter) => {
    try {
      const calls: { key: CategoryFilter; url: string }[] = []
      if (active !== 'registered')
        calls.push({ key: 'registered', url: '/api/v1/packages?my_org=true&limit=1' })
      if (active !== 'drafts')
        calls.push({ key: 'drafts', url: '/api/v1/packages?state=draft&limit=1' })
      if (active !== 'deleted')
        calls.push({
          key: 'deleted',
          url: '/api/v1/packages?my_org=true&state=deleted&limit=1',
        })
      const responses = await Promise.all(calls.map((c) => clientFetch(c.url)))
      const results = await Promise.all(responses.map((r) => (r.ok ? r.json() : null)))
      const newStats: Partial<Record<CategoryFilter, number>> = {}
      calls.forEach((c, i) => {
        if (results[i]) newStats[c.key] = results[i].total
      })
      setInactiveStats(newStats)
    } catch {
      // Silently ignore — the tab counts will show stale or missing values
    }
  }, [])

  // Filter options
  const [groups, setGroups] = useState<OptionItem[]>([])

  const { items: memberships } = useMyRoles('organizations')
  // The listing is scoped with my_org, so an organization the viewer cannot
  // write in could only ever come back empty
  const organizations = useMemo(
    () => memberships.filter((org) => hasRole(org.role, 'editor')),
    [memberships]
  )

  // Fetch the group filter options once on mount. Categories need no such filter.
  useEffect(() => {
    clientFetch('/api/v1/groups?limit=100')
      .then(async (res) => {
        if (res.ok) setGroups((await res.json()).items)
      })
      .catch(() => {})
  }, [])

  // Refetch inactive stats when active category changes
  useEffect(() => {
    fetchInactiveStats(activeCategory)
  }, [fetchInactiveStats, activeCategory])

  // Build dynamic URL, without the visibility: its options are counted under the others
  const baseUrl = useMemo(() => {
    // Drafts have a listing of their own, which my_org does not apply to (ADR-039)
    const params = new URLSearchParams(
      activeCategory === 'drafts' ? { state: 'draft' } : { my_org: 'true' }
    )
    if (debouncedName) params.set('name', debouncedName)
    if (debouncedKeyword) params.set('q', debouncedKeyword)
    if (orgFilter) params.set('organization', orgFilter)
    if (groupFilter) params.set('groups', groupFilter)
    if (activeCategory === 'deleted') params.set('state', 'deleted')
    return `/api/v1/packages?${params}`
  }, [debouncedName, debouncedKeyword, orgFilter, groupFilter, activeCategory])
  const isRegisteredView = activeCategory === 'registered'
  const filterUrl =
    isRegisteredView && visibilityFilter ? withVisibility(baseUrl, visibilityFilter) : baseUrl

  const countUrl = (visibility: Visibility) =>
    isRegisteredView ? `${withVisibility(baseUrl, visibility)}&limit=1` : null
  const visibilityCounts: Record<Visibility, number | undefined> = {
    public: useFetch<{ total: number }>(countUrl('public')).data?.total,
    private: useFetch<{ total: number }>(countUrl('private')).data?.total,
  }

  const { items, loading, error, ...pagination } = usePaginatedFetch<PkgItem>(
    filterUrl,
    PAGE_SIZE,
    {
      initialOffset: initial.offset,
    }
  )

  // The address follows the view — the page last asked for, so a view whose
  // first page failed is not remembered at the page the old view was on —
  // replacing rather than adding history: a
  // filter typed or a page turned is not a place to go Back to. The last list
  // address is kept for the editor's way back (DATASET_LIST_KEY).
  const listHref = useMemo(
    () =>
      writeListState(pathname, {
        category: activeCategory,
        visibility: visibilityFilter,
        name: debouncedName,
        q: debouncedKeyword,
        org: orgFilter,
        group: groupFilter,
        offset: pagination.attemptedOffset,
      }),
    [
      pathname,
      activeCategory,
      visibilityFilter,
      debouncedName,
      debouncedKeyword,
      orgFilter,
      groupFilter,
      pagination.attemptedOffset,
    ]
  )
  // Until the first page has loaded, the page number is not yet the one the
  // address asked for; written then, it would drop it
  const [opened, setOpened] = useState(false)
  useEffect(() => {
    // A failed first read holds no page either: written then, the address
    // would lose the page it asked for to a passing error
    if (!loading && !error) setOpened(true)
  }, [loading, error])
  // The address this page last wrote. Any other one arrived from outside, and
  // the list opens again from it rather than writing its own state back over it.
  const written = useRef<string | null>(null)
  const current = `${pathname}${searchParams.size ? `?${searchParams}` : ''}`
  useEffect(() => {
    if (!opened) return
    // The address moved from outside and the view has not taken it yet
    if (written.current !== null && current !== written.current && current !== listHref) return
    rememberDatasetList(listHref)
    written.current = listHref
    if (current !== listHref) router.replace(listHref, { scroll: false })
    // Only the view moving writes; the address moving is the effect below
  }, [opened, listHref, router])
  useEffect(() => {
    if (written.current === null || current === written.current) return
    onAddressChanged()
  }, [current])

  // Merge active category total from pagination with inactive stats
  const stats: Partial<Record<CategoryFilter, number>> = {
    ...inactiveStats,
    [activeCategory]: pagination.total,
  }

  function handleSelect(setter: (v: string) => void) {
    return (value: string) => setter(value === ALL ? '' : value)
  }

  const { trashRetentionDays } = useSiteSettings()
  const isDeletedView = activeCategory === 'deleted'

  return (
    <div className="flex flex-col gap-6">
      <PageHeader title={t('manageTitle')}>
        <Button asChild>
          <DashboardLink href="/dashboard/datasets/new">{tc('new')}</DashboardLink>
        </Button>
      </PageHeader>

      <CountTabs
        label={t('viewsLabel')}
        value={activeCategory}
        onValueChange={setActiveCategory}
        tabs={[
          { value: 'registered', label: t('tabRegistered'), count: stats.registered },
          { value: 'drafts', label: t('tabDrafts'), count: stats.drafts },
          { value: 'deleted', label: t('tabDeleted'), count: stats.deleted },
        ]}
      />

      {/* Filter bar */}
      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap gap-2">
          <Field className="w-fit gap-1">
            <FieldLabel className="text-xs text-muted-foreground">{tc('organizations')}</FieldLabel>
            <Select value={orgFilter || ALL} onValueChange={handleSelect(setOrgFilter)}>
              <FieldControl>
                <SelectTrigger className="w-40">
                  <SelectValue />
                </SelectTrigger>
              </FieldControl>
              <SelectContent>
                <SelectItem value={ALL}>{tc('showAll')}</SelectItem>
                {organizations.map((org) => (
                  <SelectItem key={org.id} value={org.name}>
                    {org.title || org.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          <Field className="w-fit gap-1">
            <FieldLabel className="text-xs text-muted-foreground">{tc('categories')}</FieldLabel>
            <Select value={groupFilter || ALL} onValueChange={handleSelect(setGroupFilter)}>
              <FieldControl>
                <SelectTrigger className="w-40">
                  <SelectValue />
                </SelectTrigger>
              </FieldControl>
              <SelectContent>
                <SelectItem value={ALL}>{tc('showAll')}</SelectItem>
                {groups.map((g) => (
                  <SelectItem key={g.id} value={g.name}>
                    {g.title || g.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          {isRegisteredView && (
            <Field className="w-fit gap-1">
              <FieldLabel className="text-xs text-muted-foreground">{t('visibility')}</FieldLabel>
              <Select
                value={visibilityFilter || ALL}
                onValueChange={(v) => setVisibilityFilter(v === ALL ? '' : (v as Visibility))}
              >
                <FieldControl>
                  <SelectTrigger className="w-40">
                    <SelectValue />
                  </SelectTrigger>
                </FieldControl>
                <SelectContent>
                  <SelectItem value={ALL}>{tc('showAll')}</SelectItem>
                  {VISIBILITIES.map((v) => (
                    <SelectItem key={v} value={v}>
                      {tc(v)}
                      {visibilityCounts[v] !== undefined && ` (${visibilityCounts[v]})`}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
          )}
        </div>
        <div className="flex gap-2">
          <Field className="min-w-0 flex-1 gap-1">
            <FieldLabel className="text-xs text-muted-foreground">{tc('urlIdentifier')}</FieldLabel>
            <FieldControl>
              <Input
                value={nameFilter}
                onChange={(e) => setNameFilter(e.target.value)}
                className="font-mono text-sm"
              />
            </FieldControl>
          </Field>
          <Field className="min-w-0 flex-1 gap-1">
            <FieldLabel className="text-xs text-muted-foreground">{tc('title')}</FieldLabel>
            <FieldControl>
              <Input
                value={keyword}
                maxLength={SEARCH_QUERY_MAX_CHARS}
                onChange={(e) => setKeyword(e.target.value)}
              />
            </FieldControl>
          </Field>
        </div>
      </div>

      {loading ? (
        <p className="py-12 text-center text-muted-foreground">{tc('loading')}</p>
      ) : error ? (
        <div className="flex flex-col items-center gap-2 py-12">
          <p className="text-muted-foreground">{tc('fetchError')}</p>
          <Button
            variant="outline"
            size="sm"
            // The page that failed, not the one shown before it: the address's
            // before the first page arrived, the first page after a filter changed
            onClick={() => pagination.fetchPage(pagination.attemptedOffset)}
          >
            {tc('retry')}
          </Button>
        </div>
      ) : items.length === 0 ? (
        <p className="py-12 text-center text-muted-foreground">{t('noDatasets')}</p>
      ) : activeCategory === 'drafts' ? (
        <>
          <DraftsTable items={items} onDeleted={() => pagination.fetchPage(0)} />
          <PaginationControls {...pagination} onPageChange={pagination.fetchPage} />
        </>
      ) : (
        <>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{tc('urlIdentifier')}</TableHead>
                <TableHead colSpan={2}>{tc('title')}</TableHead>
                <TableHead className="whitespace-nowrap">{t('visibility')}</TableHead>
                <TableHead className="whitespace-nowrap">{tc('format')}</TableHead>
                {/* A deleted dataset is restored or purged on its own page */}
                {!isDeletedView ? (
                  <TableHead className="w-[120px] text-right">{tc('actions')}</TableHead>
                ) : (
                  !!trashRetentionDays && (
                    <TableHead className="whitespace-nowrap">{tc('purgeDate')}</TableHead>
                  )
                )}
              </TableRow>
            </TableHeader>
            <TableBody>
              {items.map((pkg) => {
                const pkgGroups = parseGroups(pkg.groups)
                const pkgTags = pkg.tags?.split(',').filter(Boolean) ?? []
                const editHref = isDeletedView
                  ? `${datasetEditPath(pkg.id)}?state=deleted`
                  : datasetEditPath(pkg.id)
                return (
                  <TableRow key={pkg.id} {...rowActivateProps(() => router.push(editHref))}>
                    <TableCell className="font-mono text-sm">{pkg.name}</TableCell>
                    <TableCell colSpan={2}>
                      <div className="font-medium">
                        <DashboardLink href={editHref} className="hover:underline">
                          {pkg.title || pkg.name}
                        </DashboardLink>
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                        {pkg.orgTitle && (
                          <span className="flex items-center gap-1">
                            <Building2 className="h-3 w-3" />
                            {pkg.orgTitle}
                          </span>
                        )}
                        {pkgGroups.length > 0 && (
                          <span className="flex items-center gap-1">
                            <FolderOpen className="h-3 w-3" />
                            {pkgGroups.map((g) => g.title).join(', ')}
                          </span>
                        )}
                        {pkgTags.length > 0 && (
                          <span className="flex items-center gap-1">
                            <Tag className="h-3 w-3" />
                            {pkgTags.join(', ')}
                          </span>
                        )}
                      </div>
                    </TableCell>
                    <TableCell className="whitespace-nowrap">
                      {isDeletedView ? (
                        <Badge variant="destructive">{t('tabDeleted')}</Badge>
                      ) : pkg.private ? (
                        <PrivateBadge />
                      ) : (
                        <Badge>{tc('public')}</Badge>
                      )}
                    </TableCell>
                    <TableCell>
                      <FormatBadges formats={pkg.formats} />
                    </TableCell>
                    {!isDeletedView ? (
                      <TableCell className="text-right">
                        <ViewPublicLink href={`/dataset/${pkg.name}`} />
                      </TableCell>
                    ) : (
                      !!trashRetentionDays && (
                        <TableCell className="whitespace-nowrap">
                          <PurgeDate deletedAt={pkg.deletedAt} retentionDays={trashRetentionDays} />
                        </TableCell>
                      )
                    )}
                  </TableRow>
                )
              })}
            </TableBody>
          </Table>
          <PaginationControls {...pagination} onPageChange={pagination.fetchPage} />
        </>
      )}
    </div>
  )
}
