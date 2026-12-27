import type { MouseEvent } from 'react'
import { cn } from '@kukan/ui'

/** True when the event came from an interactive control nested in the row, which
 *  should handle its own click rather than activating the row, or from a part of
 *  the row marked `data-row-activate="ignore"` (a cell that is a control's own). */
function fromNestedControl(target: EventTarget | null): boolean {
  return !!(target as HTMLElement | null)?.closest(
    'a, button, input, select, textarea, [data-row-activate="ignore"]'
  )
}

/** True when the event came from content portalled out of the row (a popover
 *  opened from a cell): React bubbles it to the row, though it is not inside it. */
function fromPortal(e: MouseEvent): boolean {
  return !(e.currentTarget as Node).contains(e.target as Node)
}

const ACTIVATABLE_CLASS = 'cursor-pointer hover:bg-muted/50'

/**
 * Props that let a click anywhere on a table row run `onActivate`. Clicks on a
 * nested link/button/input, or in a popover a cell opened, are ignored, so
 * those don't each need their own stopPropagation.
 *
 * A convenience for the mouse only: the row must also hold a link or button
 * that does the same, for the keyboard and screen readers. The row itself
 * takes no role, which would stop it being read as a row of the table.
 *
 * @param onActivate what the row does — e.g. `() => router.push(href)` or opening a dialog.
 * @param className extra classes merged onto the row (e.g. a dimmed state).
 */
export function rowActivateProps(onActivate: () => void, className?: string) {
  return {
    className: cn(ACTIVATABLE_CLASS, className),
    onClick: (e: MouseEvent) => {
      if (!fromNestedControl(e.target) && !fromPortal(e)) onActivate()
    },
  }
}
