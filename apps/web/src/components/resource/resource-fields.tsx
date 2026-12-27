'use client'

import { Badge } from '@kukan/ui'
import { useTranslations } from 'next-intl'
import type { ColumnProfile, PublicColumnVocabulary, ResourceSchema } from '@kukan/shared'
import { useParquetSchema } from '@/hooks/use-parquet-schema'
import { columnTypeKey, formatBytes } from '@/lib/format-utils'
import { ColumnVocabularyLabel } from './column-vocabulary'
import { AddedColumnBadge, isAddedColumn } from '@/lib/table-cells'

/**
 * A column's role as `/schema` serves it (ADR-063), and what it stands for
 * where that is decided (ADR-073). Why the rules decided either is for the
 * resource's editors, on the column-role settings.
 */
export type ColumnRoleView = Pick<ColumnProfile, 'role'> & { vocabulary?: PublicColumnVocabulary }

interface ResourceFieldsProps {
  resourceId: string
  /** The resource's settled primary key, marked on its columns */
  primaryKey?: string[] | null
  /** The stored column schema, which says which column each role is for */
  schema?: ResourceSchema | null
  /** Each column's role, at its position in `schema` */
  columnRoles?: ColumnRoleView[] | null
}

/**
 * Whether the schema speaks of a footer field: by position, since a table can
 * have two columns of one name, and checked by name, since the footer and the
 * schema are written by one interpretation but read by two requests.
 */
function describes(
  schema: ResourceSchema | null | undefined,
  index: number,
  name: string
): schema is ResourceSchema {
  return schema?.columns[index]?.name === name
}

/**
 * Lists the field (column) names of a tabular resource, read from the generated
 * Parquet schema. Renders nothing when no Parquet preview exists (e.g. oversize
 * CSV or a resource not yet processed), so it is safe to mount for any CSV/TSV.
 */
export function ResourceFields({
  resourceId,
  primaryKey,
  schema,
  columnRoles,
}: ResourceFieldsProps) {
  const t = useTranslations('resource')
  const { fields, loading, error } = useParquetSchema(resourceId)
  // Absent on tables interpreted before roles; the column is left out rather
  // than shown empty
  const hasRoles = (columnRoles?.length ?? 0) > 0
  // Left out where no column has one, as most tables have none
  const hasVocabulary = columnRoles?.some((r) => r.vocabulary) ?? false

  // No schema (not a Parquet resource), still loading, or read error: hide entirely.
  // The footer read is cheap, so we omit a skeleton to avoid a flash-then-disappear
  // for resources without a Parquet preview.
  if (loading || error || !fields?.length) return null

  return (
    <details className="group" open>
      <summary className="flex cursor-pointer list-none items-center gap-2 text-sm font-medium text-muted-foreground [&::-webkit-details-marker]:hidden">
        <span className="transition-transform group-open:rotate-90">&#9654;</span>
        {t('fields')}
        <span className="text-xs font-normal">{t('fieldsCount', { count: fields.length })}</span>
      </summary>
      <div
        role="group"
        aria-label={t('fields')}
        tabIndex={0}
        className="mt-4 overflow-x-auto rounded-lg border"
      >
        <table className="w-full border-collapse text-sm">
          <thead className="border-b bg-muted">
            <tr>
              <th className="px-4 py-2 text-left font-medium text-muted-foreground">
                {t('fieldName')}
              </th>
              <th className="px-4 py-2 text-left font-medium text-muted-foreground">
                {t('fieldType')}
              </th>
              {hasRoles && (
                <th className="px-4 py-2 text-left font-medium text-muted-foreground">
                  {t('fieldRole')}
                </th>
              )}
              {hasVocabulary && (
                <th className="px-4 py-2 text-left font-medium text-muted-foreground">
                  {t('fieldVocabulary')}
                </th>
              )}
              <th className="px-4 py-2 text-left font-medium text-muted-foreground">
                {t('fieldPhysicalType')}
              </th>
              <th className="px-4 py-2 text-left font-medium text-muted-foreground">
                {t('fieldLogicalType')}
              </th>
              <th className="px-4 py-2 text-left font-medium text-muted-foreground">
                {t('fieldNullable')}
              </th>
              <th className="px-4 py-2 text-right font-medium whitespace-nowrap text-muted-foreground">
                {t('fieldSize')}
              </th>
            </tr>
          </thead>
          <tbody>
            {fields.map((field, i) => {
              const keyOrder = primaryKey?.indexOf(field.name) ?? -1
              const described = describes(schema, i, field.name)
              const role = described ? columnRoles?.[i] : undefined
              const added = described && isAddedColumn(schema.columns[i])
              return (
                <tr key={i} className="border-b last:border-b-0">
                  <td className="px-4 py-2 font-medium">
                    {field.name}
                    {added && <AddedColumnBadge className="ml-2" />}
                    {primaryKey && keyOrder >= 0 && (
                      <Badge className="ml-2">
                        {primaryKey.length > 1
                          ? t('fieldPrimaryKeyOrdered', { order: keyOrder + 1 })
                          : t('fieldPrimaryKey')}
                      </Badge>
                    )}
                  </td>
                  <td className="px-4 py-2">
                    <Badge variant="secondary">{t(columnTypeKey(field.type))}</Badge>
                  </td>
                  {hasRoles && (
                    <td className="px-4 py-2">
                      {role && <Badge variant="outline">{t(`fieldRoles.${role.role}`)}</Badge>}
                    </td>
                  )}
                  {hasVocabulary && (
                    <td className="px-4 py-2">
                      {role?.vocabulary && <ColumnVocabularyLabel vocabulary={role.vocabulary} />}
                    </td>
                  )}
                  <td className="px-4 py-2 font-mono text-xs">{field.physicalType ?? '—'}</td>
                  <td className="px-4 py-2 font-mono text-xs">{field.logicalType ?? '—'}</td>
                  <td className="px-4 py-2">
                    <Badge variant={field.nullable ? 'outline' : 'default'}>
                      {field.nullable ? t('fieldNullableYes') : t('fieldNullableNo')}
                    </Badge>
                  </td>
                  <td className="px-4 py-2 text-right whitespace-nowrap tabular-nums">
                    {formatBytes(field.compressedSize)}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    </details>
  )
}
