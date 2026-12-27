import { render, screen } from '@testing-library/react'
import { NextIntlClientProvider, useTranslations } from 'next-intl'
import { describe, it, expect, vi } from 'vitest'
import { AddMessages } from '../add-messages'

// The mock in `setup.ts` sends every message to everyone
vi.unmock('next-intl')

function Labels() {
  const t = useTranslations()
  return <p>{['common.save', 'resource.name', 'resource.extra.key'].map((k) => t(k)).join(' ')}</p>
}

describe('AddMessages', () => {
  it("adds to the parent's messages, inside a namespace too", () => {
    render(
      <NextIntlClientProvider
        locale="en"
        timeZone="UTC"
        messages={{ common: { save: 'Save' }, resource: { name: 'Name' } }}
      >
        <AddMessages messages={{ resource: { extra: { key: 'Key' } } }}>
          <Labels />
        </AddMessages>
      </NextIntlClientProvider>
    )
    expect(screen.getByText('Save Name Key')).toBeInTheDocument()
  })
})
