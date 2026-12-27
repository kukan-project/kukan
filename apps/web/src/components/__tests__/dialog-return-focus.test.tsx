// @vitest-environment jsdom
import { useState } from 'react'
import { describe, expect, it } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  Sheet,
  SheetContent,
  SheetDescription,
  SheetTitle,
} from '@kukan/ui'

interface PageProps {
  kind: 'dialog' | 'sheet'
  autoFocus?: boolean
  modal?: boolean
}

function Page({ kind, autoFocus, modal }: PageProps) {
  const [open, setOpen] = useState(false)
  const [Root, Content, Title, Description] =
    kind === 'dialog'
      ? [Dialog, DialogContent, DialogTitle, DialogDescription]
      : [Sheet, SheetContent, SheetTitle, SheetDescription]
  return (
    <>
      <button onClick={() => setOpen(true)}>first</button>
      <button onClick={() => setOpen(true)}>second</button>
      <Root open={open} onOpenChange={setOpen} modal={modal}>
        <Content>
          <Title>title</Title>
          <Description>description</Description>
          <input aria-label="name" autoFocus={autoFocus} />
        </Content>
      </Root>
    </>
  )
}

async function openAndClose(name: string) {
  const button = screen.getByRole('button', { name })
  button.focus()
  fireEvent.click(button)
  const panel = await screen.findByRole('dialog')
  await waitFor(() => expect(panel.contains(document.activeElement)).toBe(true))
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  await waitFor(() => expect(document.activeElement).toBe(button))
}

describe.each(['dialog', 'sheet'] as const)('a %s opened without a trigger', (kind) => {
  it('returns focus to the button that opened it, each time', async () => {
    render(<Page kind={kind} />)
    await openAndClose('first')
    await openAndClose('second')
  })

  it('does so when a field inside takes focus on opening', async () => {
    render(<Page kind={kind} autoFocus />)
    await openAndClose('first')
  })

  it('leaves focus where a click beside it put it, when it is not modal', async () => {
    render(<Page kind={kind} modal={false} />)
    screen.getByRole('button', { name: 'first' }).focus()
    fireEvent.click(screen.getByRole('button', { name: 'first' }))
    await screen.findByRole('dialog')
    const other = screen.getByRole('button', { name: 'second' })
    other.focus()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(document.activeElement).toBe(other)
  })
})
