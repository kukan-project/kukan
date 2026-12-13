import { describe, it, expect, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { SearchableSelect } from '../searchable-select'

const OPTIONS = [
  { value: 'city-hall', label: 'City Hall' },
  { value: 'library', label: 'Library' },
  { value: 'museum', label: 'Museum' },
]

function renderSelect(value: string | null = null) {
  const onChange = vi.fn()
  render(
    <SearchableSelect
      value={value}
      onChange={onChange}
      options={OPTIONS}
      allLabel="All organizations"
      label="Organization"
      searchPlaceholder="Search..."
      emptyText="None found"
    />
  )
  return onChange
}

describe('SearchableSelect', () => {
  it('shows what is chosen, or the choice of none', () => {
    renderSelect('library')
    expect(screen.getByRole('combobox', { name: 'Organization' })).toHaveTextContent('Library')
  })

  it('narrows the options by what is typed and chooses one', () => {
    const onChange = renderSelect()
    fireEvent.click(screen.getByRole('combobox', { name: 'Organization' }))

    fireEvent.change(screen.getByPlaceholderText('Search...'), { target: { value: 'lib' } })

    expect(screen.queryByRole('option', { name: 'Museum' })).not.toBeInTheDocument()
    // The way back to no filter stays, whatever is typed
    expect(screen.getByRole('option', { name: 'All organizations' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('option', { name: 'Library' }))
    expect(onChange).toHaveBeenCalledWith('library')
  })

  it('goes back to no filter', () => {
    const onChange = renderSelect('museum')
    fireEvent.click(screen.getByRole('combobox', { name: 'Organization' }))

    fireEvent.click(screen.getByRole('option', { name: 'All organizations' }))

    expect(onChange).toHaveBeenCalledWith(null)
  })
})
