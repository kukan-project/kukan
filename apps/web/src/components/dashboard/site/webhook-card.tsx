'use client'

import { useCallback, useEffect, useState } from 'react'
import { KeyRound } from 'lucide-react'
import { useLocale, useTranslations } from 'next-intl'
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from '@kukan/ui'
import {
  WEBHOOK_HTTPS_REQUIRED,
  WEBHOOK_NO_RESPONSE,
  webhookSucceeded,
  type WebhookResult,
} from '@kukan/shared'
import { formatDateTimeCompact } from '@/components/date-time'
import { DeleteConfirmDialog } from '@/components/dashboard/delete-confirm-dialog'
import { CopyButton } from '@/components/resource/code-block'
import { useProblemMessage } from '@/hooks/use-problem-message'
import { useVisibleInterval } from '@/hooks/use-visible-interval'
import { clientFetch, readProblem } from '@/lib/client-api'
import { WebhookFormDialog, type WebhookSettings } from './webhook-form-dialog'

const PATH = '/api/v1/admin/webhooks'
/** The worker sends the test at once, and gives the receiver 10 seconds */
const TEST_POLL_MS = 2_000

interface Endpoint extends WebhookSettings {
  id: string
  lastSentAt: string | null
  lastResult: WebhookResult | null
}

type OpenDialog =
  { kind: 'add' } | { kind: 'edit' | 'secret' | 'delete'; endpoint: Endpoint } | null

/** Which endpoint a confirmation is about: labels need not be unique */
function describeEndpoint({ label, url }: Endpoint): string {
  return label ? `${label} (${url})` : url
}

/** Where the site sends its events (ADR-089) */
export function WebhookCard() {
  const t = useTranslations('dashboard.adminSite')
  const tc = useTranslations('common')
  const locale = useLocale()
  const describeProblem = useProblemMessage()

  /** Null until the first answer: the card stays hidden */
  const [endpoints, setEndpoints] = useState<Endpoint[] | null>(null)
  const [dialog, setDialog] = useState<OpenDialog>(null)
  /** The secret just made, shown until the next one or the page is left */
  const [made, setMade] = useState<{ id: string; secret: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  /** While a test is out: to which, and when its last delivery was as it was asked for */
  const [testing, setTesting] = useState<{ id: string; since: string | null } | null>(null)

  const load = useCallback(async (): Promise<Endpoint[] | undefined> => {
    try {
      const res = await clientFetch(PATH)
      if (!res.ok) return undefined
      const { items }: { items: Endpoint[] } = await res.json()
      setEndpoints(items)
      return items
    } catch {
      return undefined
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  useVisibleInterval(
    async () => {
      const items = await load()
      if (!items) return
      const tested = items.find(({ id }) => id === testing?.id)
      if (tested?.lastSentAt !== testing?.since) setTesting(null)
    },
    TEST_POLL_MS,
    testing !== null
  )

  if (!endpoints) return null

  function open(next: OpenDialog) {
    setError(null)
    setDialog(next)
  }

  /** The answer, or null where it failed and the card says so */
  async function send(method: string, path: string, body?: object): Promise<Response | null> {
    setBusy(true)
    setError(null)
    try {
      const res = await clientFetch(`${PATH}${path}`, {
        method,
        ...(body && {
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        }),
      })
      if (res.ok) return res
      setError(
        t('webhookFailed', { detail: describeProblem(await readProblem(res)) ?? res.status })
      )
    } catch {
      setError(t('webhookFailed', { detail: tc('error') }))
    } finally {
      setBusy(false)
    }
    return null
  }

  async function save(settings: WebhookSettings) {
    const existing = dialog?.kind === 'edit' ? dialog.endpoint : null
    const res = existing
      ? await send('PUT', `/${existing.id}`, settings)
      : await send('POST', '', settings)
    // The dialog stays, with what was typed and why it was refused
    if (!res) return
    const { endpoint, secret }: { endpoint: Endpoint; secret?: string } = await res.json()
    setEndpoints((current) =>
      existing
        ? current!.map((e) => (e.id === endpoint.id ? endpoint : e))
        : [...current!, endpoint]
    )
    if (secret) setMade({ id: endpoint.id, secret })
    setDialog(null)
  }

  async function regenerate({ id }: Endpoint) {
    const res = await send('POST', `/${id}/secret`)
    setDialog(null)
    if (res) setMade({ id, secret: ((await res.json()) as { secret: string }).secret })
  }

  async function remove({ id }: Endpoint) {
    const res = await send('DELETE', `/${id}`)
    setDialog(null)
    if (!res) return
    if (testing?.id === id) setTesting(null)
    setEndpoints((current) => current!.filter((e) => e.id !== id))
  }

  async function test({ id, lastSentAt }: Endpoint) {
    setBusy(true)
    // Read again: an event may have been sent since the page was opened, and its
    // result must not be taken for the test's
    const latest = (await load())?.find((endpoint) => endpoint.id === id)
    const since = latest ? latest.lastSentAt : lastSentAt
    if (await send('POST', `/${id}/test`)) setTesting({ id, since })
  }

  function result(value: WebhookResult): string {
    if (value === WEBHOOK_NO_RESPONSE) return t('webhookNoResponse')
    if (value === WEBHOOK_HTTPS_REQUIRED) return t('webhookHttpsRequired')
    return webhookSucceeded(value)
      ? t('webhookSucceeded', { status: value })
      : t('webhookRefused', { status: value })
  }

  function status({ id, lastSentAt, lastResult }: Endpoint): string {
    if (testing?.id === id) return t('webhookTesting')
    if (!lastSentAt || !lastResult) return t('webhookNeverSent')
    return t('webhookLast', {
      date: formatDateTimeCompact(lastSentAt, locale),
      result: result(lastResult),
    })
  }

  const editing = dialog?.kind === 'edit' ? dialog.endpoint : null
  const formOpen = dialog?.kind === 'add' || editing !== null

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">{t('webhookTitle')}</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <p className="text-sm text-muted-foreground">{t('webhookDescription')}</p>

        {endpoints.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t('webhookNone')}</p>
        ) : (
          <ul className="flex flex-col divide-y rounded-md border">
            {endpoints.map((endpoint) => (
              <li
                key={endpoint.id}
                aria-label={endpoint.label ?? endpoint.url}
                className="flex flex-col gap-2 p-4"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="flex flex-col gap-1">
                    {endpoint.label && (
                      <span className="text-sm font-medium break-words">{endpoint.label}</span>
                    )}
                    <span
                      className={
                        endpoint.label
                          ? 'text-xs text-muted-foreground break-all'
                          : 'text-sm font-medium break-all'
                      }
                    >
                      {endpoint.url}
                    </span>
                  </div>
                  <Badge variant={endpoint.enabled ? 'default' : 'secondary'}>
                    {t(endpoint.enabled ? 'webhookOn' : 'webhookOff')}
                  </Badge>
                </div>
                <div className="flex flex-wrap gap-1">
                  {endpoint.events.map((event) => (
                    <Badge key={event} variant="secondary" className="font-mono font-normal">
                      {event}
                    </Badge>
                  ))}
                </div>
                <p className="text-sm text-muted-foreground" role="status">
                  {status(endpoint)}
                </p>
                {/* In its own row: above the list, it reads as one secret for all */}
                {made?.id === endpoint.id && (
                  <Alert variant="warning" role="status">
                    <KeyRound aria-hidden="true" />
                    <AlertTitle className="line-clamp-none">{t('webhookSecretTitle')}</AlertTitle>
                    <AlertDescription>
                      <p>{t('webhookSecretOnce')}</p>
                      <div className="flex items-center gap-1">
                        <code className="w-fit rounded border bg-background px-2 py-1 font-mono text-sm break-all">
                          {made.secret}
                        </code>
                        <CopyButton text={made.secret} className="shrink-0" />
                      </div>
                    </AlertDescription>
                  </Alert>
                )}
                <div className="flex flex-wrap gap-2">
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => open({ kind: 'edit', endpoint })}
                    disabled={busy}
                  >
                    {tc('edit')}
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => test(endpoint)}
                    disabled={busy || testing !== null}
                  >
                    {t('webhookTest')}
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => open({ kind: 'secret', endpoint })}
                    disabled={busy}
                  >
                    {t('webhookRegenerate')}
                  </Button>
                  <Button
                    variant="destructive"
                    size="sm"
                    onClick={() => open({ kind: 'delete', endpoint })}
                    disabled={busy}
                  >
                    {tc('delete')}
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        )}

        <Button className="self-start" onClick={() => open({ kind: 'add' })} disabled={busy}>
          {t('webhookAdd')}
        </Button>

        {error && !formOpen && (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
      </CardContent>

      {formOpen && (
        <WebhookFormDialog
          initial={editing}
          busy={busy}
          error={error}
          onSave={save}
          onClose={() => open(null)}
        />
      )}
      {dialog?.kind === 'secret' && (
        <DeleteConfirmDialog
          open
          onOpenChange={(next) => !next && setDialog(null)}
          title={t('webhookRegenerate')}
          description={t('webhookRegenerateConfirm')}
          target={describeEndpoint(dialog.endpoint)}
          onConfirm={() => regenerate(dialog.endpoint)}
          isDeleting={busy}
          confirmLabel={t('webhookRegenerate')}
          confirmingLabel={t('webhookRegenerate')}
        />
      )}
      {dialog?.kind === 'delete' && (
        <DeleteConfirmDialog
          open
          onOpenChange={(next) => !next && setDialog(null)}
          title={t('webhookRemove')}
          description={t('webhookRemoveConfirm')}
          target={describeEndpoint(dialog.endpoint)}
          onConfirm={() => remove(dialog.endpoint)}
          isDeleting={busy}
        />
      )}
    </Card>
  )
}
