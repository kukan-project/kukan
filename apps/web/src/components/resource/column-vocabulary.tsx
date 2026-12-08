'use client'

import { badgeVariants } from '@kukan/ui'
import { useTranslations } from 'next-intl'
import {
  isLocationVocabulary,
  type AreaVocabulary,
  type ColumnVocabulary,
  type LocationVocabulary,
  type PublicColumnVocabulary,
} from '@kukan/shared'

/**
 * What a column's vocabulary is called (ADR-073): its concept, then the scheme,
 * the way of writing and the axis beneath it, by the names the messages give
 * them. An id the messages do not name — a pack newer than the screen — is
 * shown as it is.
 */
function useVocabularyLabel() {
  const t = useTranslations('resource.vocabulary')
  const name = (key: string, id: string) => (t.has(key) ? t(key) : id)
  return ({ concept, scheme, representation, axis }: PublicColumnVocabulary) => ({
    concept: name(`concepts.${concept}`, concept),
    path: [
      name(`schemes.${scheme}`, scheme),
      name(`representations.${scheme}.${representation}`, representation),
      ...(axis ? [t(`axes.${axis}`)] : []),
    ].join(t('pathSeparator')),
  })
}

/**
 * A decided vocabulary: the concept as a badge, as the role is, for it is what
 * the column stands for; how it is written follows in small type, level by level.
 */
export function ColumnVocabularyLabel({ vocabulary }: { vocabulary: PublicColumnVocabulary }) {
  const { concept, path } = useVocabularyLabel()(vocabulary)
  return (
    <span className="inline-flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
      {/* A span, not the Badge's div: the label sits in a span */}
      <span className={badgeVariants({ variant: 'outline', wrap: true })}>{concept}</span>
      <span className="text-muted-foreground text-xs">{path}</span>
    </span>
  )
}

/**
 * A column's vocabulary with what it rests on, for its editors: the share of
 * values that matched, the places matched against those of each level, and the
 * time the codes point to. A column left between schemes has a line for each.
 */
export function ColumnVocabularyDetails({ vocabulary }: { vocabulary: ColumnVocabulary }) {
  return isLocationVocabulary(vocabulary) ? (
    <LocationDetails vocabulary={vocabulary} />
  ) : (
    <AreaDetails vocabulary={vocabulary} />
  )
}

/**
 * Half of a pair of latitude and longitude: the share within range, the
 * column it pairs with, and why no point was made where none was.
 */
function LocationDetails({ vocabulary }: { vocabulary: LocationVocabulary }) {
  const t = useTranslations('resource.vocabulary')
  return (
    <div className="flex flex-col gap-0.5">
      <ColumnVocabularyLabel vocabulary={vocabulary} />
      <span className="text-muted-foreground text-xs">
        {/* Text is never counted within range */}
        {vocabulary.undecided !== 'not-numeric' && (
          <>
            {t('inRange', { percent: Math.round(vocabulary.share * 100) })}
            {t('separator')}
          </>
        )}
        {t('pairWith', { column: vocabulary.pair })}
        {vocabulary.undecided && (
          <>
            {t('separator')}
            {t(`undecided.${vocabulary.undecided}`)}
          </>
        )}
      </span>
    </div>
  )
}

function AreaDetails({ vocabulary }: { vocabulary: AreaVocabulary }) {
  const t = useTranslations('resource.vocabulary')
  const shown = [
    vocabulary,
    // Recorded without one before candidates carried their concept
    ...(vocabulary.alternatives ?? []).map((a) => ({ concept: vocabulary.concept, ...a })),
  ]
  const when =
    vocabulary.periods.length === 0
      ? t('periodMixed')
      : vocabulary.periods.map((p) => periodText(t, p)).join(t('separator'))
  return (
    <div className="flex flex-col gap-0.5">
      {shown.map((v) => (
        <ColumnVocabularyLabel key={`${v.scheme}/${v.representation}`} vocabulary={v} />
      ))}
      <span className="text-muted-foreground text-xs">
        {vocabulary.alternatives && (
          <>
            {t('candidates')}
            {t('separator')}
          </>
        )}
        {t('share', { percent: Math.round(vocabulary.share * 100) })}
        {vocabulary.levels.map(({ level, matched, total }) => (
          <span key={level}>
            {t('separator')}
            {t('level', { level, matched, total })}
          </span>
        ))}
        {t('separator')}
        {when}
      </span>
    </div>
  )
}

/** One span the codes point to, in the words of the scheme's time. */
function periodText(
  t: ReturnType<typeof useTranslations<'resource.vocabulary'>>,
  { validFrom: from, validTo: to }: AreaVocabulary['periods'][number]
): string {
  if (from && to) return t('periodRange', { from, to })
  if (from) return t('periodFrom', { from })
  if (to) return t('periodTo', { to })
  return t('periodNow')
}
