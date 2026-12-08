import { describe, it, expect } from 'vitest'
import { createRegistry } from '@kukan/vocabulary'
import { JP_PACK } from '@kukan/vocabulary/packs/jp'
import { nameVocabularyFacets, readAreas } from '../../../services/search/vocabulary-facets'

const registry = createRegistry([JP_PACK], '2026-11-16')

describe('readAreas', () => {
  it('takes any spelling of a place to its canonical code, nationwide as it is', () => {
    expect(readAreas(registry, ['13', '130001', '*', 'nowhere']).codes).toEqual([
      '130001',
      '*',
      'nowhere',
    ])
  })

  it('takes a name a place has alone to its code, searching by every code it went by', () => {
    const reading = readAreas(registry, ['東京都', '北海道函館市', '静岡県浜松市', '222020'])
    // The old code is shown as the place's code today
    expect(reading.codes).toEqual(['130001', '012025', '221309'])
    expect(reading.searched).toEqual(expect.arrayContaining([...reading.codes, '222020']))
  })

  it('says which values named no place, and which several', () => {
    const reading = readAreas(registry, ['東京都', '中央区', 'nowhere'])
    expect(reading.codes).toEqual(['130001', '中央区', 'nowhere'])
    expect(reading.unknown).toEqual(['nowhere'])
    expect(reading.ambiguous).toEqual([
      { value: '中央区', candidates: expect.arrayContaining(['131024']) },
    ])
  })
})

describe('nameVocabularyFacets', () => {
  const facets = {
    areas: [
      { name: '130001', count: 2 },
      { name: '*', count: 1 },
    ],
    // Osaka's ward came from a dataset that holds Tokyo too
    areaPlaces: [
      { name: '131016', count: 2 },
      { name: '271004', count: 1 },
    ],
    meanings: [{ name: 'admin-area', count: 2 }],
  }

  it('names the areas, and keeps the places to those under the areas asked for', () => {
    expect(nameVocabularyFacets(facets, registry, { areas: ['130001'] })).toEqual({
      areas: [
        { name: '130001', count: 2, title: '東京都' },
        { name: '*', count: 1, title: null },
      ],
      areaPlaces: [{ name: '131016', count: 2, title: '千代田区', parent: '130001' }],
      meanings: facets.meanings,
    })
  })

  it('names places in the language asked for, as the GSI’s rules write them in English', () => {
    const named = nameVocabularyFacets(facets, registry, { areas: ['130001'], lang: 'en' })
    expect(named.areas[0]).toMatchObject({ name: '130001', title: 'Tokyo Metropolis' })
    expect(named.areaPlaces).toMatchObject([{ name: '131016', title: 'Chiyoda City' }])
  })

  it('keeps an area and a meaning asked for on the screen though nothing holds them now', () => {
    const named = nameVocabularyFacets({ areas: [], areaPlaces: [], meanings: [] }, registry, {
      areas: ['130001'],
      meanings: ['location', 'admin-area'],
    })
    expect(named.areas).toEqual([{ name: '130001', count: 0, title: '東京都' }])
    expect(named.meanings).toEqual([
      { name: 'location', count: 0 },
      { name: 'admin-area', count: 0 },
    ])
  })

  it('counts a renumbered place once, under the code valid today', () => {
    const named = nameVocabularyFacets(
      {
        areas: [{ name: '220001', count: 2 }],
        areaPlaces: [
          { name: '222020', count: 1 },
          { name: '221309', count: 1 },
        ],
        meanings: [],
      },
      registry,
      { areas: ['220001'], places: ['221309'] }
    )
    expect(named.areaPlaces).toEqual([
      { name: '221309', count: 2, title: '浜松市', parent: '220001' },
    ])
  })

  it('keeps a place asked for on the screen though nothing holds it now', () => {
    const named = nameVocabularyFacets(facets, registry, { places: ['131024'] })
    expect(named.areaPlaces).toEqual([
      { name: '131024', count: 0, title: '中央区', parent: '130001' },
    ])
  })
})
