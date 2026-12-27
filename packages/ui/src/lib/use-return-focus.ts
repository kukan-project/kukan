'use client'

import * as React from 'react'

/**
 * Radix returns focus to a dialog's Trigger, and to nothing when the dialog is
 * opened from state instead. This returns it to what had focus on opening.
 *
 * Call it in a component mounted with the dialog's content: the element is read
 * while rendering, before an `autoFocus` inside the content takes focus.
 */
export function useReturnFocus(onCloseAutoFocus?: (event: Event) => void) {
  const [opener] = React.useState(() => document.activeElement)

  return (event: Event) => {
    onCloseAutoFocus?.(event)
    // Focus already moved on, by a click beside a dialog that is not modal
    if (event.defaultPrevented || document.activeElement !== document.body) return
    if (opener instanceof HTMLElement && opener !== document.body && opener.isConnected) {
      event.preventDefault()
      opener.focus()
    }
  }
}
