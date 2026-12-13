'use client'

import { useState } from 'react'
import { Check, ChevronDown } from 'lucide-react'
import {
  cn,
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@kukan/ui'

interface SearchableOption {
  value: string
  label: string
}

interface SearchableSelectProps {
  value: string | null
  onChange: (value: string | null) => void
  options: readonly SearchableOption[]
  /** The choice of none, listed first */
  allLabel: string
  /** What is chosen, read out for the trigger */
  label: string
  searchPlaceholder: string
  emptyText: string
  /** Each opening: a caller can fetch the options only once they are wanted */
  onOpen?: () => void
  className?: string
}

/**
 * A select whose options can be narrowed by typing, for lists too long to
 * scroll through. Looks like the Select beside it; matches on the label.
 */
export function SearchableSelect({
  value,
  onChange,
  options,
  allLabel,
  label,
  searchPlaceholder,
  emptyText,
  onOpen,
  className,
}: SearchableSelectProps) {
  const [open, setOpen] = useState(false)
  const chosen = options.find((option) => option.value === value)

  const choose = (next: string | null) => {
    onChange(next)
    setOpen(false)
  }

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next)
        if (next) onOpen?.()
      }}
    >
      <PopoverTrigger asChild>
        <button
          type="button"
          role="combobox"
          aria-expanded={open}
          aria-label={label}
          className={cn(
            'flex h-9 items-center justify-between gap-2 rounded-md border border-input bg-transparent px-3 py-2 text-sm shadow-xs outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50',
            className
          )}
        >
          <span className="truncate">{chosen?.label ?? allLabel}</span>
          <ChevronDown className="size-4 shrink-0 opacity-50" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-(--radix-popover-trigger-width) min-w-60 p-0">
        <Command>
          <CommandInput placeholder={searchPlaceholder} />
          <CommandList>
            <CommandEmpty>{emptyText}</CommandEmpty>
            <CommandGroup>
              {/* Kept whatever is typed: the way back to no filter */}
              <CommandItem value={allLabel} forceMount onSelect={() => choose(null)}>
                <Check className={cn('size-4', value === null ? 'opacity-100' : 'opacity-0')} />
                {allLabel}
              </CommandItem>
              {options.map((option) => (
                <CommandItem
                  key={option.value}
                  // Matched on the label; the value keeps two of the same label apart
                  value={`${option.label} ${option.value}`}
                  onSelect={() => choose(option.value)}
                >
                  <Check
                    className={cn('size-4', value === option.value ? 'opacity-100' : 'opacity-0')}
                  />
                  <span className="truncate">{option.label}</span>
                </CommandItem>
              ))}
            </CommandGroup>
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  )
}
