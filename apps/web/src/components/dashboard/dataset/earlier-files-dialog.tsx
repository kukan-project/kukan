'use client'

import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@kukan/ui'
import { useTranslations } from 'next-intl'

/** A resource that keeps files other than the one it serves */
export interface EarlierFiles {
  resourceId: string
  name: string | null
  /** How many versions hold one */
  versions: number
}

interface EarlierFilesDialogProps {
  /** Null while there is nothing to confirm */
  items: EarlierFiles[] | null
  onCancel: () => void
  onConfirm: () => void
}

/** Asks before making a dataset public that its earlier files go public with it */
export function EarlierFilesDialog({ items, onCancel, onConfirm }: EarlierFilesDialogProps) {
  const t = useTranslations('dataset')
  const tc = useTranslations('common')

  return (
    <Dialog open={items !== null} onOpenChange={(open) => !open && onCancel()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t('earlierFilesTitle')}</DialogTitle>
          <DialogDescription>{t('earlierFilesDescription')}</DialogDescription>
        </DialogHeader>
        <ul className="max-h-60 list-inside list-disc overflow-y-auto text-sm">
          {items?.map((item) => (
            <li key={item.resourceId} className="wrap-anywhere">
              {t('earlierFilesItem', { name: item.name || t('untitled'), count: item.versions })}
            </li>
          ))}
        </ul>
        <p className="text-sm text-muted-foreground">{t('earlierFilesHelp')}</p>
        <DialogFooter>
          <Button variant="outline" onClick={onCancel}>
            {tc('cancel')}
          </Button>
          <Button onClick={onConfirm}>{t('earlierFilesConfirm')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
