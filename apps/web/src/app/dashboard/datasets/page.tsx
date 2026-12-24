'use client'

import { useState, useMemo, useEffect, useCallback, useRef } from 'react'
import Link from 'next/link'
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
import { PageHeader } from '@/components/dashboard/page-header'
import { PaginationControls } from '@/components/dashboard/pagination-controls'
import { StatCard } from '@/components/dashboard/stat-card'
import { ViewPublicLink } from '@/components/dashboard/dataset/view-public-link'
import { DeleteConfirmDialog } from '@/components/dashboard/delete-confirm-dialog'
import { DraftsTable } from '@/components/dashboard/dataset/drafts-table'
import { FormatBadges } from '@/components/format-badges'
import { usePaginatedFetch } from '@/hooks/use-paginated-fetch'
import { useDebouncedValue } from '@/hooks/use-debounced-value'
import { hasRole, useMyRoles } from '@/hooks/use-my-roles'
import { datasetEditPath, rememberDatasetList } from '@/lib/paths'

interface PkgItem {
  id: string
  name: string
  title?: string | null
  private: boolean
  state?: PackageDbState
  updated?: string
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

type CategoryFilter = 'public' | 'private' | 'drafts' | 'deleted'
const CATEGORIES: readonly CategoryFilter[] = ['public', 'private', 'drafts', 'deleted']
const PAGE_SIZE = 20

/**
 * Where the list was, as its address says it (ADR-072): the editor's
 * "← All datasets" and the browser's Back both come back to this page of
 * this view, not the first page of public datasets.
 */
interface ListState {
  category: CategoryFilter
  name: string
  q: string
  org: string
  group: string
  offset: number
}

function readListState(params: { get(key: string): string | null }): ListState {
  const category = params.get('category')
  const page = Number(params.get('page'))
  return {
    category: CATEGORIES.includes(category as CategoryFilter)
      ? (category as CategoryFilter)
      : 'public',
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
  if (state.category !== 'public') params.set('category', state.category)
  if (state.name) params.set('name', state.name)
  if (state.q) params.set('q', state.q)
  if (state.org) params.set('org', state.org)
  // Drafts are listed without the search index, which groups need (ADR-039)
  if (state.group && state.category !== 'drafts') params.set('group', state.group)
  const page = Math.floor(state.offset / PAGE_SIZE) + 1
  if (page > 1) params.set('page', String(page))
  const query = params.toString()
  return query ? `${pathname}?${query}` : pathname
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
  const [activeCategory, setActiveCategory] = useState<CategoryFilter>(initial.category)

  // Stats (inactive categories fetched separately; active category uses pagination.total)
  const [inactiveStats, setInactiveStats] = useState<Partial<Record<CategoryFilter, number>>>({})

  const fetchInactiveStats = useCallback(async (active: CategoryFilter) => {
    try {
      const calls: { key: CategoryFilter; url: string }[] = []
      if (active !== 'public')
        calls.push({ key: 'public', url: '/api/v1/packages?my_org=true&private=false&limit=1' })
      if (active !== 'private')
        calls.push({ key: 'private', url: '/api/v1/packages?my_org=true&private=true&limit=1' })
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
      // Silently ignore — stat cards will show stale or missing values
    }
  }, [])

  // Filter options
  const [groups, setGroups] = useState<OptionItem[]>([])

  // The memberships answer both what to offer as an org filter and who may
  // purge (admin in the owning org — the API enforces the same)
  const { can: canInOrg, items: memberships } = useMyRoles('organizations')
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

  // Build dynamic URL
  const filterUrl = useMemo(() => {
    // Drafts use the direct-DB listing (state=draft, no my_org) which rejects
    // search-index-backed filters like groups (ADR-039)
    const isDrafts = activeCategory === 'drafts'
    const params = new URLSearchParams(isDrafts ? { state: 'draft' } : { my_org: 'true' })
    if (debouncedName) params.set('name', debouncedName)
    if (debouncedKeyword) params.set('q', debouncedKeyword)
    if (orgFilter) params.set('organization', orgFilter)
    if (!isDrafts) {
      if (groupFilter) params.set('groups', groupFilter)
      if (activeCategory === 'public') params.set('private', 'false')
      else if (activeCategory === 'private') params.set('private', 'true')
      else if (activeCategory === 'deleted') params.set('state', 'deleted')
    }
    return `/api/v1/packages?${params}`
  }, [debouncedName, debouncedKeyword, orgFilter, groupFilter, activeCategory])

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
        name: debouncedName,
        q: debouncedKeyword,
        org: orgFilter,
        group: groupFilter,
        offset: pagination.attemptedOffset,
      }),
    [
      pathname,
      activeCategory,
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
  const stats: Record<CategoryFilter, number | undefined> = {
    public: activeCategory === 'public' ? pagination.total : inactiveStats.public,
    private: activeCategory === 'private' ? pagination.total : inactiveStats.private,
    drafts: activeCategory === 'drafts' ? pagination.total : inactiveStats.drafts,
    deleted: activeCategory === 'deleted' ? pagination.total : inactiveStats.deleted,
  }

  function handleSelect(setter: (v: string) => void) {
    return (value: string) => setter(value === ALL ? '' : value)
  }

  const isDeletedView = activeCategory === 'deleted'

  // The same POST the editor's danger zone sends, so a soft-deleted dataset
  // can be erased without opening it
  const [purgeTarget, setPurgeTarget] = useState<PkgItem | null>(null)
  const [purging, setPurging] = useState(false)

  async function handlePurge() {
    if (!purgeTarget) return
    setPurging(true)
    try {
      const res = await clientFetch(`/api/v1/packages/${purgeTarget.id}/purge`, {
        method: 'POST',
      })
      if (res.ok) {
        setPurgeTarget(null)
        pagination.fetchPage(0)
      }
    } finally {
      setPurging(false)
    }
  }

  return (
    <div className="flex flex-col gap-6">
      <PageHeader title={t('manageTitle')}>
        <Button asChild>
          <Link href="/dashboard/datasets/new">{tc('new')}</Link>
        </Button>
      </PageHeader>

      {/* Stats Cards */}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard
          label={t('tabPublic')}
          value={stats.public}
          active={activeCategory === 'public'}
          onClick={() => setActiveCategory('public')}
        />
        <StatCard
          label={t('tabPrivate')}
          value={stats.private}
          active={activeCategory === 'private'}
          onClick={() => setActiveCategory('private')}
        />
        <StatCard
          label={t('tabDrafts')}
          value={stats.drafts}
          active={activeCategory === 'drafts'}
          onClick={() => setActiveCategory('drafts')}
        />
        <StatCard
          label={t('tabDeleted')}
          value={stats.deleted}
          variant="destructive"
          active={activeCategory === 'deleted'}
          onClick={() => setActiveCategory('deleted')}
        />
      </div>

      {/* Filter bar */}
      <div className="flex flex-wrap items-end gap-2">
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
        {/* Group filter is not supported by the draft listing (ADR-039) */}
        {activeCategory !== 'drafts' && (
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
        )}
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
                <TableHead className="w-[120px] text-right">{tc('actions')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {items.map((pkg) => {
                const pkgGroups = parseGroups(pkg.groups)
                const pkgTags = pkg.tags?.split(',').filter(Boolean) ?? []
                const editHref = isDeletedView
                  ? `${datasetEditPath(pkg.id)}?state=deleted`
                  : datasetEditPath(pkg.id)
                const canPurge = isDeletedView && !!pkg.ownerOrg && canInOrg(pkg.ownerOrg, 'admin')
                return (
                  <TableRow key={pkg.id} {...rowActivateProps(() => router.push(editHref))}>
                    <TableCell className="font-mono text-sm">{pkg.name}</TableCell>
                    <TableCell colSpan={2}>
                      <div className="font-medium">{pkg.title || '-'}</div>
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
                        <Badge variant="secondary">{tc('private')}</Badge>
                      ) : (
                        <Badge>{tc('public')}</Badge>
                      )}
                    </TableCell>
                    <TableCell>
                      <FormatBadges formats={pkg.formats} />
                    </TableCell>
                    {/* A deleted dataset has no public page to open — it gets
                        the purge its editor's danger zone offers instead */}
                    <TableCell className="text-right">
                      {!isDeletedView && <ViewPublicLink href={`/dataset/${pkg.name}`} />}
                      {canPurge && (
                        <Button
                          variant="ghost"
                          size="sm"
                          className="text-destructive hover:text-destructive"
                          onClick={() => setPurgeTarget(pkg)}
                        >
                          {t('purgeAction')}
                        </Button>
                      )}
                    </TableCell>
                  </TableRow>
                )
              })}
            </TableBody>
          </Table>
          <PaginationControls {...pagination} onPageChange={pagination.fetchPage} />
        </>
      )}

      <DeleteConfirmDialog
        open={purgeTarget !== null}
        onOpenChange={(open) => {
          if (!open) setPurgeTarget(null)
        }}
        title={t('purgeDataset')}
        description={t('purgeDatasetConfirm')}
        target={purgeTarget ? purgeTarget.title || purgeTarget.name : undefined}
        onConfirm={handlePurge}
        isDeleting={purging}
        confirmLabel={t('purgeDataset')}
      />
    </div>
  )
}
