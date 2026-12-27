'use client'

import { useState } from 'react'
import { X } from 'lucide-react'
import {
  Badge,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@kukan/ui'
import { DashboardLink } from '@/components/dashboard-link'
import { useDebouncedValue } from '@/hooks/use-debounced-value'

/** A filter the address holds, with the link that takes it off */
export function FilterBadge({
  label,
  clearHref,
  clearLabel,
}: {
  label: string
  clearHref: string
  clearLabel: string
}) {
  return (
    <Badge variant="secondary" className="max-w-full gap-1 py-1 text-sm">
      <span className="truncate">{label}</span>
      <DashboardLink href={clearHref} aria-label={clearLabel} title={clearLabel}>
        <X className="h-3.5 w-3.5" />
      </DashboardLink>
    </Badge>
  )
}

/** The select's value for no filter: Radix refuses an empty one */
const ANY = 'any'

/** One of a closed list, or any */
export function FilterSelect<T extends string>({
  value,
  onChange,
  options,
  optionLabel,
  anyLabel,
  label,
  className,
}: {
  value: T | null
  onChange: (value: T | null) => void
  options: readonly T[]
  optionLabel: (option: T) => string
  anyLabel: string
  label: string
  className?: string
}) {
  return (
    <Select
      value={value ?? ANY}
      onValueChange={(v) => onChange(options.find((option) => option === v) ?? null)}
    >
      <SelectTrigger className={className} aria-label={label}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value={ANY}>{anyLabel}</SelectItem>
        {options.map((option) => (
          <SelectItem key={option} value={option}>
            {optionLabel(option)}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

/** The last day whose next still has a four-digit year, which the API takes */
const MAX_DATE = '9999-12-30'

/** The viewer's midnight that starts this day, or the next; undefined for no whole date */
function dayStart(date: string, daysLater = 0): string | undefined {
  const start = new Date(`${date}T00:00:00`)
  if (isNaN(start.getTime())) return undefined
  start.setDate(start.getDate() + daysLater)
  return start.toISOString()
}

/** A period in whole days of the viewer: `query` for the API, `days` for {@link DayRange} */
export function useDayRange() {
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  // A year being typed passes through whole dates on the way
  const debouncedFrom = useDebouncedValue(from)
  const debouncedTo = useDebouncedValue(to)
  return {
    // To the end of the day chosen
    query: { from: dayStart(debouncedFrom), to: dayStart(debouncedTo, 1) },
    days: { from, setFrom, to, setTo },
  }
}

/** The two days that bound a log's period */
export function DayRange({
  days: { from, setFrom, to, setTo },
  fromLabel,
  toLabel,
}: {
  days: ReturnType<typeof useDayRange>['days']
  fromLabel: string
  toLabel: string
}) {
  return (
    <div className="flex items-center gap-1">
      <Input
        type="date"
        className="w-[150px]"
        max={to || MAX_DATE}
        value={from}
        onChange={(e) => setFrom(e.target.value)}
        aria-label={fromLabel}
      />
      <span className="text-muted-foreground">-</span>
      <Input
        type="date"
        className="w-[150px]"
        min={from || undefined}
        max={MAX_DATE}
        value={to}
        onChange={(e) => setTo(e.target.value)}
        aria-label={toLabel}
      />
    </div>
  )
}
