import { describe, it, expect } from 'vitest'
import { render } from '@testing-library/react'
import { PurgeDate } from '../purge-date'

const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString()

describe('PurgeDate', () => {
  it('is as many days after the delete as the site keeps its trash', () => {
    const { container } = render(<PurgeDate deletedAt={daysAgo(1)} retentionDays={30} />)
    const due = container.querySelector('time')!.dateTime
    expect(Math.round((Date.parse(due) - Date.now()) / 86_400_000)).toBe(29)
  })

  it.each([
    ['past its days', daysAgo(31), 'Soon'],
    ['not dated yet', null, '-'],
  ])('shows no date for one %s', (_case, deletedAt, text) => {
    const { container } = render(<PurgeDate deletedAt={deletedAt} retentionDays={30} />)
    expect(container.textContent).toBe(text)
  })
})
