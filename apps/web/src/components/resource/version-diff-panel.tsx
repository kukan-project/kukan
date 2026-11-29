'use client'

import type { ComponentProps, ReactNode } from 'react'
import {
  Alert,
  AlertDescription,
  Badge,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@kukan/ui'
import { useTranslations } from 'next-intl'
import {
  isShapeSummary,
  type DiffRow,
  type NoTableReason,
  type VersionDiffView,
} from '@kukan/shared'
import { ShapeCell, shownOf } from '@/components/data-explorer/shape-cell'
import { useFetch } from '@/hooks/use-fetch'

/**
 * How a cell reads, with `null` distinguished from an empty string, and a shape
 * by its summary — the diff never carries its coordinates (ADR-066 §決定 6).
 */
const cell = (value: unknown, shapeClass?: string): ReactNode =>
  value === null || value === undefined ? (
    '—'
  ) : isShapeSummary(value) ? (
    <ShapeCell summary={value} className={shapeClass} />
  ) : (
    String(value)
  )

/**
 * Whether two cells read alike: a shape whose points moved and kept what its
 * cell shows reads the same on both sides, and the arrow between them would
 * say nothing changed.
 */
const sameShape = (was: unknown, now: unknown): boolean =>
  isShapeSummary(was) && isShapeSummary(now) && shownOf(was) === shownOf(now)

/**
 * Compact preview of a few rows from one side of the diff.
 *
 * With `before`, the changed rows: each cell that moved is shown as what it
 * was and what it became. Showing only the new values says a row changed and
 * gives nothing to read that against, which is the one thing "changed" is
 * supposed to say.
 */
function SampleRows({
  rows,
  before,
  label,
}: {
  rows: DiffRow[]
  before?: DiffRow[]
  label: string
}) {
  const t = useTranslations('resource')
  if (rows.length === 0) return null
  const columns = Object.keys(rows[0])
  return (
    <div className="flex flex-col gap-1">
      <span className="text-xs font-medium text-muted-foreground">{label}</span>
      <div className="overflow-x-auto">
        <Table className="text-xs">
          <TableHeader>
            <TableRow>
              {columns.map((col) => (
                // A floor, not nowrap: a wide table keeps its width in check, and a
                // long heading wraps in lines of a few words rather than a character
                <TableHead key={col} className="h-8 min-w-24 font-normal">
                  {col}
                </TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((row, i) => (
              <TableRow key={i}>
                {columns.map((col) => {
                  // Presence, not comparison: the older side is aligned by
                  // position and holds exactly the columns whose value moved.
                  // The values here are trimmed for display, so comparing them
                  // would call a cell that moved past the trim unmoved — and an
                  // absent column is either a key column or one that held
                  // still, both of which read once.
                  const was = before?.[i]?.[col]
                  const moved = before?.[i] !== undefined && col in before[i]
                  return (
                    <TableCell key={col} className="py-1">
                      {moved && sameShape(was, row[col]) ? (
                        <>
                          {cell(row[col])}
                          <span className="text-muted-foreground ml-1">{t('shapeReshaped')}</span>
                        </>
                      ) : (
                        <>
                          {moved && (
                            <>
                              <span className="text-muted-foreground line-through">
                                {cell(was, 'line-through')}
                              </span>
                              <span className="text-muted-foreground mx-1">→</span>
                            </>
                          )}
                          {cell(row[col])}
                        </>
                      )}
                    </TableCell>
                  )
                })}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </div>
  )
}

/**
 * Row-level diff against the preceding version (ADR-043 layer 2), on the
 * dashboard's version history and the public resource page's alike. Mounted
 * only while a version's diff is expanded, so the query runs on demand rather
 * than once per row when the history loads.
 */
export function VersionDiffPanel({
  resourceId,
  version,
  noTableReasonOf,
}: {
  resourceId: string
  version: number
  /** Why a version of the list is not a table, said where a diff cannot be had for it */
  noTableReasonOf?: (version: number) => NoTableReason | null
}) {
  const t = useTranslations('resource.versions')
  const { data: diff, error } = useFetch<VersionDiffView>(
    `/api/v1/resources/${resourceId}/versions/${version}/diff`
  )

  if (error) {
    return (
      <Alert variant="destructive">
        <AlertDescription>{t('diffError')}</AlertDescription>
      </Alert>
    )
  }
  if (!diff) return <p className="text-sm text-muted-foreground">{t('diffLoading')}</p>

  if (!diff.available) {
    // A string, not the number: ICU groups digits, so v1000 would read
    // "v1,000". Unused by the reasons that name no version.
    const named = String(diff.reasonVersion ?? '')
    // Not loaded because it is no table: why, here, where it is asked
    const noTable =
      diff.reason === 'not-ingested' && diff.reasonVersion != null
        ? noTableReasonOf?.(diff.reasonVersion)
        : null
    return (
      <p className="text-sm text-muted-foreground">
        {noTable
          ? t('diffUnavailableNoTable', { version: named, reason: t(`noTable.${noTable}`) })
          : t(`diffUnavailable.${diff.reason}`, { version: named })}
      </p>
    )
  }

  return (
    <div className="flex flex-col gap-3">
      <p className="text-xs text-muted-foreground">
        {t('diffAgainst', { from: diff.from, to: diff.to })}
      </p>

      {diff.schemaChanged ? (
        <div className="flex flex-col gap-1">
          {/* Columns moved, so rows of the two versions are not comparable. */}
          <p className="text-sm">{t('diffSchemaChanged')}</p>
          <div className="flex flex-wrap gap-1">
            {diff.schemaDiff.added.map((c) => (
              <Badge key={`a-${c.name}`} variant="outline" wrap>
                + {c.name} ({c.type})
              </Badge>
            ))}
            {diff.schemaDiff.removed.map((c) => (
              <Badge key={`r-${c.name}`} variant="outline" wrap>
                − {c.name} ({c.type})
              </Badge>
            ))}
            {diff.schemaDiff.retyped.map((c) => (
              <Badge key={`t-${c.name}`} variant="outline" wrap>
                {c.name}: {c.from} → {c.to}
              </Badge>
            ))}
          </div>
        </div>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="outline">{t('diffAdded', { count: diff.addedRows })}</Badge>
            <Badge variant="outline">{t('diffRemoved', { count: diff.removedRows })}</Badge>
            {/* Only where rows were matched by a key. Without one an edit is an
                addition and a removal, and "changed 0" would read as "nothing
                was edited" rather than "this cannot be told" (spec §7.1). */}
            {diff.keyed && (
              <Badge variant="outline">{t('diffChanged', { count: diff.changedRows })}</Badge>
            )}
          </div>
          {diff.addedRows === 0 &&
            diff.removedRows === 0 &&
            (!diff.keyed || diff.changedRows === 0) && (
              <p className="text-sm text-muted-foreground">{t('diffNoRowChanges')}</p>
            )}
          <SampleRows rows={diff.sampleAdded} label={t('diffSampleAdded')} />
          <SampleRows rows={diff.sampleRemoved} label={t('diffSampleRemoved')} />
          {diff.keyed && (
            <SampleRows
              rows={diff.sampleChangedAfter}
              before={diff.sampleChangedBefore}
              label={t('diffSampleChanged')}
            />
          )}
        </>
      )}
    </div>
  )
}

/**
 * The panel as the expanded row of a version table. `max-w-0` keeps the sample
 * tables' width out of the table's column sizing, so they scroll inside the
 * row instead of widening every column of the list.
 */
export function VersionDiffRow({
  colSpan,
  ...panel
}: { colSpan: number } & ComponentProps<typeof VersionDiffPanel>) {
  return (
    <TableRow>
      <TableCell colSpan={colSpan} className="max-w-0 bg-muted/30">
        <VersionDiffPanel {...panel} />
      </TableCell>
    </TableRow>
  )
}
