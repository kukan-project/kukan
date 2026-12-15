'use client'

import { useEffect, useRef, useState } from 'react'
import { useTranslations } from 'next-intl'
import { useSight } from '@/hooks/use-shown'
import { PreviewError } from './resource-preview'

interface AudioPreviewProps {
  resourceId: string
}

/**
 * The browser's own player over the preview route. That route answers Range
 * requests, so seeking fetches only the part played; `preload="metadata"`
 * keeps opening the page to the few bytes that give the duration.
 */
export function AudioPreview({ resourceId }: AudioPreviewProps) {
  const t = useTranslations('resource')
  const [failed, setFailed] = useState(false)
  const audioRef = useRef<HTMLAudioElement>(null)
  const { displayed } = useSight(audioRef)
  const previewUrl = `/api/v1/resources/${encodeURIComponent(resourceId)}/preview`

  // A dataset's page keeps the previews it has opened, hidden, when another
  // resource or tab is picked: pause then, or the sound plays on from a player
  // no one sees. Scrolled out of view it plays on, as in a background tab.
  useEffect(() => {
    if (!displayed) audioRef.current?.pause()
  }, [displayed])

  // Server-rendered, the element may have failed before hydration attached onError
  useEffect(() => {
    if (audioRef.current && unplayable(audioRef.current)) setFailed(true)
  }, [])

  if (failed) return <PreviewError />

  return (
    <div className="rounded-lg border bg-muted/20 p-4">
      <audio
        ref={audioRef}
        controls
        preload="metadata"
        src={previewUrl}
        aria-label={t('preview')}
        className="w-full"
        onError={(e) => unplayable(e.currentTarget) && setFailed(true)}
      />
    </div>
  )
}

/**
 * Failed before anything could be read: a missing file, or a codec the browser
 * lacks. A later error (a Range request lost mid-play) keeps the player and its
 * place, and the player's own controls retry it.
 */
function unplayable(audio: HTMLAudioElement): boolean {
  return audio.error !== null && audio.readyState === HAVE_NOTHING
}

/** `HTMLMediaElement.HAVE_NOTHING`, a constant not every DOM (happy-dom) defines */
const HAVE_NOTHING = 0
