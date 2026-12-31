import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import { StatCard } from '../stat-card'

describe('StatCard', () => {
  it('should render label and value', () => {
    render(<StatCard label="Total" value={42} />)
    expect(screen.getByText('Total')).toBeInTheDocument()
    expect(screen.getByText('42')).toBeInTheDocument()
  })

  it('should show dash when value is undefined', () => {
    render(<StatCard label="Empty" />)
    expect(screen.getByText('-')).toBeInTheDocument()
  })
})
