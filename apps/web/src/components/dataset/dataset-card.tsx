'use client'

import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { Building2, Calendar, FileText, FolderOpen, Search, Sparkles, Tag } from 'lucide-react'
import { Badge, Card, CardContent, CardHeader, CardTitle } from '@kukan/ui'
import { FormatBadge, TableBadge } from '@/components/format-badge'
import { FormatBadges } from '@/components/format-badges'
import { CompactDate } from '@/components/date-time'
import { LinkPendingIndicator } from '@/components/link-pending-indicator'
import { PrivateBadge } from '@/components/private-badge'
import { tagPath } from '@/lib/paths'
import { parseGroups } from '@/lib/parse-groups'
import { foldMatched } from '@/lib/matched-resources'
import { sectionTrail } from '@/lib/resource-sections'
import type { MatchedResource, MatchedResourcesCount } from '@kukan/search-adapter'

/** Tailwind classes for search term highlighting */
const HIGHLIGHT_MARK =
  '[&>mark]:rounded-sm [&>mark]:bg-highlight/60 [&>mark]:px-0.5 [&>mark+mark]:pl-0 [&>mark+mark]:rounded-l-none [&>mark:has(+mark)]:pr-0 [&>mark:has(+mark)]:rounded-r-none'

/** A field as the search marked it, or as it is: only the marked copy is HTML. */
function Highlighted({
  as: Tag = 'span',
  html,
  text,
  className = '',
}: {
  as?: 'p' | 'span'
  html?: string
  text?: string
  className?: string
}) {
  return html ? (
    <Tag className={`${className} ${HIGHLIGHT_MARK}`} dangerouslySetInnerHTML={{ __html: html }} />
  ) : (
    <Tag className={className}>{text}</Tag>
  )
}

export interface DatasetCardItem {
  id: string
  name: string
  title?: string | null
  notes?: string | null
  private: boolean
  formats?: string
  resourceCount?: number
  orgName?: string | null
  orgTitle?: string | null
  tags?: string
  groups?: string
  created?: string
  updated?: string
  matchedResources?: MatchedResource[]
  /** How many matched in all, when the list above is capped (see the search adapter) */
  matchedResourcesCount?: MatchedResourcesCount
  highlightedTitle?: string
  highlightedNotes?: string
  matchSource?: 'semantic'
}

export function DatasetCard({ pkg }: { pkg: DatasetCardItem }) {
  const t = useTranslations('dataset')
  const datasetHref = `/dataset/${pkg.name}`
  const { shown, hidden, atLeast } = foldMatched(
    pkg.matchedResources ?? [],
    pkg.matchedResourcesCount
  )

  return (
    <article className="relative">
      <Card className="transition-colors hover:bg-accent/50">
        {/* Stacked rows need more air than the wrap gap inside each row (gap-y-1) */}
        <CardHeader className="gap-3 sm:gap-2">
          <div className="flex flex-col items-start gap-3 sm:flex-row sm:justify-between sm:gap-2">
            <CardTitle className="min-w-0 text-lg sm:flex-1">
              {/* Raised: align-middle centers on the x-height, which sits below the middle of
                  Japanese text and of capitals */}
              {pkg.private && <PrivateBadge className="relative -top-0.5 mr-2 align-middle" />}
              <Link href={datasetHref} className="after:absolute after:inset-0 after:content-['']">
                {pkg.highlightedTitle ? (
                  <span
                    className={HIGHLIGHT_MARK}
                    dangerouslySetInnerHTML={{ __html: pkg.highlightedTitle }}
                  />
                ) : (
                  pkg.title || pkg.name
                )}
                <LinkPendingIndicator />
              </Link>
            </CardTitle>
            {pkg.matchSource === 'semantic' && (
              <Badge
                variant="outline"
                className="shrink-0 gap-1 border-ai/20 bg-ai/5 text-xs font-normal text-ai-tint-foreground"
              >
                <Sparkles className="h-3 w-3" />
                {t('semanticMatch')}
              </Badge>
            )}
            {(pkg.updated || pkg.created) && (
              <span className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
                <Calendar className="h-3 w-3" />
                {pkg.updated && (
                  <span>
                    {t('updatedDate')}: <CompactDate value={pkg.updated} />
                  </span>
                )}
                {pkg.created && (
                  <span>
                    {t('createdDate')}: <CompactDate value={pkg.created} />
                  </span>
                )}
              </span>
            )}
          </div>
          {(pkg.title || typeof pkg.resourceCount === 'number' || pkg.formats) && (
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
              {pkg.title && <span className="break-all font-mono">{pkg.name}</span>}
              {(typeof pkg.resourceCount === 'number' || pkg.formats) && (
                <div className="ml-auto flex flex-wrap items-center justify-end gap-x-2 gap-y-1">
                  {typeof pkg.resourceCount === 'number' && (
                    <span className="shrink-0">
                      {t('resourceCount', { count: pkg.resourceCount })}
                    </span>
                  )}
                  <FormatBadges formats={pkg.formats} />
                </div>
              )}
            </div>
          )}
          {(pkg.orgName || pkg.groups || pkg.tags) && (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-muted-foreground">
              {pkg.orgName && (
                <span className="flex items-center gap-1">
                  <Building2 className="h-3.5 w-3.5" />
                  {pkg.orgTitle || pkg.orgName}
                </span>
              )}
              {pkg.groups &&
                parseGroups(pkg.groups).map((g) => (
                  <span key={g.name} className="flex items-center gap-1">
                    <FolderOpen className="h-3.5 w-3.5" />
                    {g.title}
                  </span>
                ))}
              {pkg.tags &&
                // A tag name holds no comma (tagNameSchema), so the split is safe
                pkg.tags.split(',').map((tagName) => (
                  // Above the card's stretched link, like the matched resources
                  <Link key={tagName} href={tagPath(tagName)} className="relative z-10">
                    <Badge variant="secondary" wrap className="text-xs hover:bg-accent">
                      <Tag className="mr-0.5 h-3 w-3" />
                      {tagName}
                      <LinkPendingIndicator />
                    </Badge>
                  </Link>
                ))}
            </div>
          )}
        </CardHeader>
        {(pkg.notes ||
          pkg.highlightedNotes ||
          (pkg.matchedResources && pkg.matchedResources.length > 0)) && (
          <CardContent className="space-y-3">
            {(pkg.notes || pkg.highlightedNotes) && (
              <Highlighted
                as="p"
                html={pkg.highlightedNotes}
                text={pkg.notes ?? undefined}
                className="line-clamp-2 text-sm text-muted-foreground"
              />
            )}
            {pkg.matchedResources && pkg.matchedResources.length > 0 && (
              <div className="relative z-10">
                <p className="mb-1.5 flex items-center gap-1 text-xs font-medium text-muted-foreground">
                  <FileText className="h-3 w-3" />
                  {t('matchedResources')}
                </p>
                <ul className="space-y-1.5 border-l-2 border-muted-foreground/20 pl-3">
                  {shown.map((row) => {
                    const r = row.resource
                    return (
                      <li key={r.id}>
                        <Link
                          href={`/dataset/${pkg.name}/resource/${r.id}`}
                          onClick={(e) => e.stopPropagation()}
                          className="group/resource block rounded-sm hover:bg-accent/50"
                        >
                          <div className="flex items-center gap-2 text-sm">
                            {r.section && (
                              <span className="shrink-0 text-xs text-muted-foreground">
                                <Highlighted
                                  html={
                                    r.highlightedSection &&
                                    sectionTrail(r.highlightedSection, { html: true })
                                  }
                                  text={sectionTrail(r.section)}
                                />
                                {' ›'}
                              </span>
                            )}
                            <Highlighted
                              html={r.highlightedName}
                              text={r.name || r.id}
                              className="truncate font-medium group-hover/resource:underline"
                            />
                            <LinkPendingIndicator />
                            {r.format && <FormatBadge format={r.format} className="shrink-0" />}
                            {r.hasTable && <TableBadge className="shrink-0" />}
                            {row.others > 0 && (
                              <span className="shrink-0 text-xs text-muted-foreground">
                                {t(atLeast ? 'matchedOthersAtLeast' : 'matchedOthers', {
                                  count: row.others,
                                })}
                              </span>
                            )}
                          </div>
                          {!row.folded && (r.description || r.highlightedDescription) && (
                            <Highlighted
                              as="p"
                              html={r.highlightedDescription}
                              text={r.description}
                              className="line-clamp-1 text-xs text-muted-foreground"
                            />
                          )}
                          {/* Only where the abstract is why this is a hit — a
                              resource found by its own name is not explained by
                              generated sentences, and shown anyway they crowd
                              out what a person wrote.
                              
                              Plain, not highlighted. Marking the phrase is how
                              a *content* match is shown, and the abstract sits
                              in the metadata document; borrowing that styling
                              blurs the one distinction `matchSource` exists to
                              draw. It also draws the eye, and there is no room
                              on a card for the heading and the disclaimer the
                              resource page puts around these sentences — so the
                              label carries that on its own (ADR-053 §7). */}
                          {/* Shaped like a content match, and for the same
                              reason: both answer "why is this a hit" where the
                              name and the description do not, and both are an
                              excerpt of something longer. Name and description
                              are the resource's own metadata; these two are
                              evidence, which is what the box marks off.

                              What separates them is the label, and it has to:
                              a content snippet is the file's own words, an
                              abstract is a machine's about it (ADR-053 §7).
                              Shown only where the abstract is why this matched
                              — a resource found by its name is not explained by
                              generated sentences. */}
                          {!row.folded &&
                            r.matchedOn?.includes('summary') &&
                            (r.highlightedSummary || r.summary) && (
                              <div className="mt-1 space-y-1">
                                {/* The AI hue where the content match is
                                    primary. Same shape, its own colour: one is
                                    the file's own words and the other is a
                                    machine's about it, and which is which
                                    should be visible before either is read. */}
                                <span className="flex items-center gap-0.5 text-[10px] font-medium text-ai-tint-foreground">
                                  <Sparkles className="h-2.5 w-2.5" />
                                  {t('summaryMatch')}
                                </span>
                                {/* line-clamp clips at the padding box, so padding lives on the wrapper */}
                                <div className="rounded border border-ai/20 bg-ai/5 px-2 py-1.5">
                                  <Highlighted
                                    as="p"
                                    html={r.highlightedSummary}
                                    text={r.summary}
                                    className="line-clamp-4 text-xs break-words text-muted-foreground"
                                  />
                                </div>
                              </div>
                            )}
                          {/* A label and nothing to mark: a semantic match
                              answers "why this table" with a resource, not a
                              phrase, because the query's words usually appear
                              nowhere in it (ADR-054). The AI hue, as for the
                              abstract: this is a machine's judgement, not the
                              file's own words. */}
                          {r.matchSource === 'semantic' && (
                            <span className="mt-1 flex items-center gap-0.5 text-[10px] font-medium text-ai-tint-foreground">
                              <Sparkles className="h-2.5 w-2.5" />
                              {t('semanticMatch')}
                              {r.similarity !== undefined && (
                                <span
                                  className="ml-1 tabular-nums opacity-70"
                                  title={t('similarityHint')}
                                >
                                  {t('similarityValue', { value: r.similarity.toFixed(2) })}
                                </span>
                              )}
                            </span>
                          )}
                          {r.matchSource === 'content' && (
                            <div className="mt-1 space-y-1">
                              <span className="flex items-center gap-0.5 text-[10px] font-medium text-primary">
                                <Search className="h-2.5 w-2.5" />
                                {t('contentMatch')}
                              </span>
                              {r.contentSnippets && r.contentSnippets.length > 0 ? (
                                r.contentSnippets.map((snippet, i) => (
                                  // line-clamp clips at the padding box, so padding lives on the wrapper
                                  <div
                                    key={i}
                                    className="rounded border border-primary/20 bg-primary/5 px-2 py-1.5"
                                  >
                                    <p
                                      className={`line-clamp-4 text-xs break-words text-muted-foreground ${HIGHLIGHT_MARK}`}
                                      suppressHydrationWarning
                                      dangerouslySetInnerHTML={{
                                        __html: snippet.replace(/\n/g, ' '),
                                      }}
                                    />
                                  </div>
                                ))
                              ) : (
                                <div className="flex h-7 w-full items-center gap-2 rounded border border-primary/10 bg-primary/5 px-2">
                                  <div className="h-3 w-3 animate-spin rounded-full border-2 border-primary/20 border-t-primary/60" />
                                  <span className="text-[10px] text-muted-foreground">
                                    {t('loadingSnippet')}
                                  </span>
                                </div>
                              )}
                            </div>
                          )}
                        </Link>
                      </li>
                    )
                  })}
                </ul>
                {hidden > 0 && (
                  <p className="mt-1.5 pl-3 text-xs text-muted-foreground">
                    {t(atLeast ? 'matchedMoreAtLeast' : 'matchedMore', { count: hidden })}
                  </p>
                )}
              </div>
            )}
          </CardContent>
        )}
      </Card>
    </article>
  )
}
