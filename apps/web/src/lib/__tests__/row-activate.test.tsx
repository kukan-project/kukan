import { describe, it, expect, vi } from 'vitest'
import { createPortal } from 'react-dom'
import { fireEvent, render, screen } from '@testing-library/react'
import { rowActivateProps } from '../row-activate'

function Row({ onActivate }: { onActivate: () => void }) {
  return (
    <table>
      <tbody>
        <tr {...rowActivateProps(onActivate)}>
          <td>
            cell
            <button type="button">action</button>
            <span data-row-activate="ignore">marked</span>
            {createPortal(<p>portalled</p>, document.body)}
          </td>
        </tr>
      </tbody>
    </table>
  )
}

describe('rowActivateProps', () => {
  it('activates on a click in the row', () => {
    const onActivate = vi.fn()
    render(<Row onActivate={onActivate} />)

    fireEvent.click(screen.getByText('cell'))

    expect(onActivate).toHaveBeenCalledOnce()
  })

  it('leaves the row a row of the table, out of the tab order', () => {
    render(<Row onActivate={vi.fn()} />)

    expect(screen.getByRole('row')).not.toHaveAttribute('tabindex')
  })

  it('leaves a nested control, a marked part and portalled content to themselves', () => {
    const onActivate = vi.fn()
    render(<Row onActivate={onActivate} />)

    fireEvent.click(screen.getByRole('button', { name: 'action' }))
    fireEvent.click(screen.getByText('marked'))
    // React bubbles this to the row, though it is not inside it
    fireEvent.click(screen.getByText('portalled'))

    expect(onActivate).not.toHaveBeenCalled()
  })
})
