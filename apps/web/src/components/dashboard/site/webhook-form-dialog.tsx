'use client'

import { useId, useState } from 'react'
import { useTranslations } from 'next-intl'
import {
  Alert,
  AlertDescription,
  Button,
  Checkbox,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Field,
  FieldControl,
  FieldDescription,
  FieldLabel,
  Input,
  Label,
} from '@kukan/ui'
import { WEBHOOK_EVENTS, type WebhookEventType } from '@kukan/shared'
import { SwitchField } from '@/components/switch-field'

const EVENT_LABELS = {
  'dataset.published': 'webhookPublished',
  'dataset.unpublished': 'webhookUnpublished',
} as const satisfies Record<WebhookEventType, string>

export interface WebhookSettings {
  /** What the site calls it; null shows the URL */
  label: string | null
  url: string
  events: WebhookEventType[]
  enabled: boolean
}

interface WebhookFormDialogProps {
  /** What it opens with; null to add an endpoint */
  initial: WebhookSettings | null
  busy: boolean
  error: string | null
  onSave: (settings: WebhookSettings) => void
  onClose: () => void
}

/** Adds or changes one endpoint. Mounted while open, so it starts from `initial` each time. */
export function WebhookFormDialog({
  initial,
  busy,
  error,
  onSave,
  onClose,
}: WebhookFormDialogProps) {
  const t = useTranslations('dashboard.adminSite')
  const tc = useTranslations('common')
  const idPrefix = useId()
  const [label, setLabel] = useState(initial?.label ?? '')
  const [url, setUrl] = useState(initial?.url ?? '')
  const [events, setEvents] = useState<WebhookEventType[]>(initial?.events ?? [...WEBHOOK_EVENTS])
  const [enabled, setEnabled] = useState(initial?.enabled ?? true)

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent className="max-h-[85vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{t(initial ? 'webhookEdit' : 'webhookAdd')}</DialogTitle>
          <DialogDescription>
            {t(initial ? 'webhookEditDescription' : 'webhookSecretOnSave')}
          </DialogDescription>
        </DialogHeader>

        <Field id={`${idPrefix}-label`}>
          <FieldLabel>{t('webhookLabel')}</FieldLabel>
          <FieldControl>
            <Input
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              disabled={busy}
              autoComplete="off"
              maxLength={100}
            />
          </FieldControl>
          <FieldDescription>{t('webhookLabelHelp')}</FieldDescription>
        </Field>
        <Field id={`${idPrefix}-url`}>
          <FieldLabel>{t('webhookUrl')}</FieldLabel>
          <FieldControl>
            <Input
              type="url"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              disabled={busy}
              autoComplete="off"
              placeholder="https://"
            />
          </FieldControl>
          <FieldDescription>{t('webhookUrlHelp')}</FieldDescription>
        </Field>
        {/^\s*http:/i.test(url) && (
          <Alert variant="warning">
            <AlertDescription>{t('webhookHttpWarning')}</AlertDescription>
          </Alert>
        )}

        <div className="flex flex-col gap-2" role="group" aria-label={t('webhookEvents')}>
          <span className="text-sm font-medium">{t('webhookEvents')}</span>
          {WEBHOOK_EVENTS.map((event) => (
            <div key={event} className="flex items-center gap-2">
              <Checkbox
                id={`${idPrefix}-${event}`}
                checked={events.includes(event)}
                disabled={busy}
                onCheckedChange={(checked) =>
                  setEvents(
                    WEBHOOK_EVENTS.filter((e) =>
                      e === event ? checked === true : events.includes(e)
                    )
                  )
                }
              />
              <Label htmlFor={`${idPrefix}-${event}`} className="flex-wrap font-normal">
                {t(EVENT_LABELS[event])}
                <code className="font-mono text-xs text-muted-foreground">{event}</code>
              </Label>
            </div>
          ))}
        </div>

        <SwitchField
          label={t('webhookEnabled')}
          checked={enabled}
          onCheckedChange={setEnabled}
          disabled={busy}
        />

        {error && (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}

        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={busy}>
            {tc('cancel')}
          </Button>
          <Button
            onClick={() => onSave({ label, url, events, enabled })}
            disabled={busy || !url.trim() || events.length === 0}
          >
            {tc('save')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
