'use client'

import { useTranslations } from 'next-intl'
import {
  carriesFileMetadata,
  fileMetadataConcerns,
  type FileMetadataField,
  type FileMetadataReading,
} from '@kukan/shared'
import { Alert, AlertDescription } from '@kukan/ui'
import { DefinitionRows } from '@/components/dashboard/definition-rows'
import { useFetch } from '@/hooks/use-fetch'

/**
 * What the people and software that made the file left inside it (ADR-081), for
 * the dataset's editors: the names and places to check first, the rest folded.
 */
export function ResourceFileMetadata({
  resourceId,
  format,
  reloadKey,
  processing,
}: {
  resourceId: string
  format: string | null
  /** Moves when a run settles, which is what reads the file */
  reloadKey: number
  /** A run is under way: what is there may be of the file before */
  processing: boolean
}) {
  const t = useTranslations('fileMetadata')
  const carries = carriesFileMetadata(format)
  const { data, error, loading } = useFetch<{ reading: FileMetadataReading | null }>(
    carries && !processing
      ? `/api/v1/resources/${encodeURIComponent(resourceId)}/file-metadata`
      : null,
    reloadKey
  )
  if (!carries || (!processing && !error && (loading || !data))) return null

  return (
    <section
      className="flex flex-col gap-4 border-t pt-4"
      aria-labelledby="resource-file-metadata-heading"
    >
      <div className="flex flex-col gap-1">
        <h2 id="resource-file-metadata-heading" className="text-sm font-semibold">
          {t('heading')}
        </h2>
        <p className="text-sm text-muted-foreground">{t('lead')}</p>
      </div>
      {processing ? (
        <p className="text-sm text-muted-foreground">{t('processing')}</p>
      ) : error || !data ? (
        <p className="text-sm text-muted-foreground">{t('loadFailed')}</p>
      ) : !data.reading ? (
        <p className="text-sm text-muted-foreground">{t('unread')}</p>
      ) : data.reading.status === 'failed' ? (
        <Alert variant="warning" role="status">
          <AlertDescription>{t(`failed.${data.reading.reason}`)}</AlertDescription>
        </Alert>
      ) : (
        <Reading format={format} reading={data.reading} />
      )}
    </section>
  )
}

function Reading({
  format,
  reading,
}: {
  format: string | null
  reading: Extract<FileMetadataReading, { status: 'read' }>
}) {
  const t = useTranslations('fileMetadata')
  const concerns = fileMetadataConcerns(format, reading.fields)
  return (
    <>
      {concerns.length > 0 ? (
        <Alert variant="warning" role="status">
          <AlertDescription className="flex flex-col gap-3">
            <p className="font-medium">{t('concerns')}</p>
            <DefinitionRows
              rows={concerns.map(({ kind, values }) => [
                t(`kinds.${kind}`),
                values.map((value) => <div key={value}>{value}</div>),
              ])}
            />
            <p className="text-muted-foreground">{t('howToRemove')}</p>
          </AlertDescription>
        </Alert>
      ) : (
        <p className="text-sm">{t('noConcerns')}</p>
      )}
      {(reading.truncated || reading.warning) && (
        <div className="flex flex-col gap-1 text-sm text-muted-foreground">
          {reading.truncated && <p>{t('truncated')}</p>}
          {reading.warning && (
            <p className="wrap-anywhere">{t('warning', { warning: reading.warning })}</p>
          )}
        </div>
      )}
      {reading.fields.length > 0 && <AllFields fields={reading.fields} />}
    </>
  )
}

/** Every item as the file names it, under where in the file it is from. */
function AllFields({ fields }: { fields: FileMetadataField[] }) {
  const t = useTranslations('fileMetadata')
  // Not Map.groupBy, which browsers Next still builds for do not have
  const groups = new Map<string, FileMetadataField[]>()
  for (const field of fields) {
    const group = groups.get(field.group)
    if (group) group.push(field)
    else groups.set(field.group, [field])
  }
  return (
    <details className="rounded-md border px-3 py-2">
      <summary className="cursor-pointer text-sm text-muted-foreground">
        {t('allFields', { count: fields.length })}
      </summary>
      <div className="mt-3 flex max-h-96 flex-col gap-4 overflow-y-auto">
        {[...groups].map(([group, items]) => (
          <div key={group} className="flex flex-col gap-1">
            <h3 className="text-xs font-semibold text-muted-foreground">{group}</h3>
            <DefinitionRows rows={items.map((f) => [f.name, [f.value].flat().join(', ')])} />
          </div>
        ))}
      </div>
    </details>
  )
}
