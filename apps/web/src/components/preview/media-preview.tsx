'use client'

import { useEffect, useRef, useState } from 'react'
import { useTranslations } from 'next-intl'
import { useSight } from '@/hooks/use-shown'
import { PreviewError } from './resource-preview'

interface MediaPreviewProps {
  resourceId: string
  kind: 'audio' | 'video'
}

/**
 * The browser's own player over the preview route. That route answers Range
 * requests, so seeking fetches only the part played; `preload="metadata"`
 * keeps opening the page to the few bytes that give the duration (and a
 * video's size and, in most browsers, its first frame).
 */
export function MediaPreview({ resourceId, kind }: MediaPreviewProps) {
  const t = useTranslations('resource')
  const [failed, setFailed] = useState(false)
  const mediaRef = useRef<HTMLMediaElement>(null)
  const { displayed } = useSight(mediaRef)

  // A dataset's page keeps the previews it has opened, hidden, when another
  // resource or tab is picked: pause then, or the sound plays on from a player
  // no one sees. Scrolled out of view it plays on, as in a background tab.
  useEffect(() => {
    if (!displayed) mediaRef.current?.pause()
  }, [displayed])

  // Server-rendered, the element may have failed before hydration attached onError
  useEffect(() => {
    if (mediaRef.current && unplayable(mediaRef.current)) setFailed(true)
  }, [])

  if (failed) return <PreviewError />

  const player = {
    controls: true,
    preload: 'metadata',
    src: `/api/v1/resources/${encodeURIComponent(resourceId)}/preview`,
    'aria-label': t('preview'),
    onError: (e: React.SyntheticEvent<HTMLMediaElement>) => {
      if (unplayable(e.currentTarget)) setFailed(true)
    },
  }

  return (
    <div className="rounded-lg border bg-muted/20 p-4">
      {kind === 'video' ? (
        <video
          ref={mediaRef as React.RefObject<HTMLVideoElement | null>}
          {...player}
          // Without it an iPhone plays full screen only
          playsInline
          className="mx-auto max-h-[668px] max-w-full"
        />
      ) : (
        <audio
          ref={mediaRef as React.RefObject<HTMLAudioElement | null>}
          {...player}
          className="w-full"
        />
      )}
    </div>
  )
}

/**
 * Failed before anything could be read: a missing file, or a codec the browser
 * lacks. A later error (a Range request lost mid-play) keeps the player and its
 * place, and the player's own controls retry it.
 */
function unplayable(media: HTMLMediaElement): boolean {
  return media.error !== null && media.readyState === HAVE_NOTHING
}

/** `HTMLMediaElement.HAVE_NOTHING`, a constant not every DOM (happy-dom) defines */
const HAVE_NOTHING = 0
