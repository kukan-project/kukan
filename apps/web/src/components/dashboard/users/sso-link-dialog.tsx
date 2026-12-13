'use client'

import { useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import {
  Alert,
  AlertDescription,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  Field,
  FieldControl,
  FieldDescription,
  FieldLabel,
  Input,
} from '@kukan/ui'
import { formatDateTimeCompact } from '@/components/date-time'
import { useFetch } from '@/hooks/use-fetch'
import { useProblemMessage } from '@/hooks/use-problem-message'
import { clientFetch, readProblem } from '@/lib/client-api'

export interface SsoLinkTarget {
  id: string
  name: string
  email: string
  ssoLinked: boolean
  ssoReservedEmail: string | null
  ssoReservationExpires: string | null
}

const REFUSAL_KEYS = {
  'idp-unverified': 'ssoRefusalIdpUnverified',
  'domain-not-listed': 'ssoRefusalDomainNotListed',
  'local-unverified': 'ssoRefusalLocalUnverified',
  'linked-to-another': 'ssoRefusalLinkedToAnother',
  inactive: 'ssoRefusalInactive',
} as const

/** What the server can tell before the person signs in, and what the last try showed */
interface LinkStatus {
  /** Why the next sign-in would not link by email; null: it would */
  autoLinkRefusal: 'domain-not-listed' | 'local-unverified' | null
  /** Linking ends the user's password, sessions and API tokens (ADR-076 §4) */
  revokesAccess: boolean
  lastRefusal: { at: string; reason: keyof typeof REFUSAL_KEYS } | null
}

interface Props {
  target: SsoLinkTarget | null
  /** The IdP is saved but off: links and reservations wait for it to be turned on */
  idpOff?: boolean
  onClose: () => void
  /** After a change, for the list to show it */
  onChanged: () => Promise<void> | void
}

/**
 * One user's link to the site's IdP (ADR-076 §4): reserve the next sign-in,
 * withdraw the reservation, or undo a wrong link.
 */
export function SsoLinkDialog({ target, idpOff, onClose, onChanged }: Props) {
  const t = useTranslations('dashboard.adminUsers')
  const locale = useLocale()
  const describeProblem = useProblemMessage()
  const [email, setEmail] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [shownFor, setShownFor] = useState<string | null>(null)
  const { data: status } = useFetch<LinkStatus>(
    target ? `/api/v1/admin/sso/links/${target.id}` : null
  )

  // A fresh form for each user the dialog opens for
  if (target && target.id !== shownFor) {
    setShownFor(target.id)
    setEmail(target.ssoReservedEmail ?? target.email)
    setError(null)
  }

  async function send(path: string, method: string, body?: object) {
    setBusy(true)
    setError(null)
    try {
      const res = await clientFetch(path, {
        method,
        headers: { 'Content-Type': 'application/json' },
        ...(body && { body: JSON.stringify(body) }),
      })
      if (!res.ok) {
        const problem = await readProblem(res)
        setError(describeProblem(problem) ?? t('ssoLinkError', { detail: res.status }))
        return
      }
      await onChanged()
      onClose()
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open={!!target} onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t('ssoLinkTitle', { name: target?.name ?? '' })}</DialogTitle>
          <DialogDescription>
            {target?.ssoLinked
              ? t('ssoLinked')
              : target?.ssoReservedEmail
                ? t('ssoReserved', {
                    email: target.ssoReservedEmail,
                    expires: formatDateTimeCompact(target.ssoReservationExpires ?? '', locale),
                  })
                : t('ssoNotLinked')}
          </DialogDescription>
        </DialogHeader>

        {target && (
          <div className="flex flex-col gap-4">
            {idpOff && (
              <Alert variant="warning">
                <AlertDescription>
                  {t(target.ssoLinked ? 'ssoIdpOffLinked' : 'ssoIdpOffReserve')}
                </AlertDescription>
              </Alert>
            )}
            {error && (
              <Alert variant="destructive">
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            )}

            {target.ssoLinked ? (
              <div className="flex flex-col gap-2">
                <p className="text-sm text-muted-foreground">{t('ssoUnlinkWarning')}</p>
                <Button
                  variant="destructive"
                  className="w-fit"
                  disabled={busy}
                  onClick={() => send(`/api/v1/admin/sso/links/${target.id}`, 'DELETE')}
                >
                  {t('ssoUnlink')}
                </Button>
              </div>
            ) : (
              <div className="flex flex-col gap-3">
                {status && (
                  <div className="flex flex-col gap-1 text-sm">
                    <p className="font-medium">
                      {status.autoLinkRefusal
                        ? t('ssoNoAutoLink', { reason: t(REFUSAL_KEYS[status.autoLinkRefusal]) })
                        : t('ssoAutoLink')}
                    </p>
                    <p className="text-muted-foreground">
                      {status.autoLinkRefusal
                        ? t('ssoNoAutoLinkCondition')
                        : t('ssoAutoLinkCondition')}
                    </p>
                  </div>
                )}
                {status?.lastRefusal && (
                  <Alert variant="destructive">
                    <AlertDescription>
                      {t('ssoLastRefusal', {
                        at: formatDateTimeCompact(status.lastRefusal.at, locale),
                        reason: t(REFUSAL_KEYS[status.lastRefusal.reason]),
                      })}
                    </AlertDescription>
                  </Alert>
                )}
                {status?.revokesAccess && (
                  <Alert>
                    <AlertDescription>{t('ssoReserveRevokes')}</AlertDescription>
                  </Alert>
                )}
                <Field id="sso-reserve-email">
                  <FieldLabel>{t('ssoReserveEmail')}</FieldLabel>
                  <FieldControl>
                    <Input
                      type="email"
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      disabled={busy}
                    />
                  </FieldControl>
                  <FieldDescription>
                    {t('ssoReserveHelp', { email: target.email })}
                  </FieldDescription>
                </Field>
                <div className="flex flex-wrap gap-2">
                  <Button
                    disabled={busy || !email.trim()}
                    onClick={() =>
                      send(`/api/v1/admin/sso/reservations/${target.id}`, 'PUT', {
                        email: email.trim(),
                      })
                    }
                  >
                    {t('ssoReserve')}
                  </Button>
                  {target.ssoReservedEmail && (
                    <Button
                      variant="outline"
                      disabled={busy}
                      onClick={() => send(`/api/v1/admin/sso/reservations/${target.id}`, 'DELETE')}
                    >
                      {t('ssoCancelReservation')}
                    </Button>
                  )}
                </div>
              </div>
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}
