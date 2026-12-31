'use client'

import { Tabs, TabsList, TabsTrigger } from '@kukan/ui'

export interface CountTab<T extends string> {
  value: T
  label: string
  /** Left out while it loads */
  count?: number
}

interface CountTabsProps<T extends string> {
  tabs: readonly CountTab<T>[]
  value: T
  onValueChange: (value: T) => void
  /** What the tabs choose between, read out for the tab list */
  label: string
}

/**
 * The views of an admin list, each with how many it holds. The list itself
 * is rendered outside: the tabs only choose its filter.
 */
export function CountTabs<T extends string>({
  tabs,
  value,
  onValueChange,
  label,
}: CountTabsProps<T>) {
  return (
    <Tabs value={value} onValueChange={(v) => onValueChange(v as T)}>
      {/* y hidden: the triggers' underline reaches past the list, and would bring a scrollbar */}
      <div className="overflow-x-auto overflow-y-hidden">
        <TabsList aria-label={label}>
          {tabs.map((tab) => (
            <TabsTrigger
              key={tab.value}
              value={tab.value}
              className="px-3"
              // The list is no TabsContent, so the panel id Radix would name does not exist
              aria-controls={undefined}
            >
              {tab.label}
              <span className="tabular-nums text-muted-foreground">({tab.count ?? '–'})</span>
            </TabsTrigger>
          ))}
        </TabsList>
      </div>
    </Tabs>
  )
}
