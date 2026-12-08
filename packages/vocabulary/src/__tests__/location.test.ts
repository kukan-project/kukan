import { describe, it, expect } from 'vitest'
import { judgePair, locationClues, type AxisCounts, type CluePair } from '../location'

describe('locationClues', () => {
  it.each([
    [['緯度', '経度']],
    [['地点緯度', '地点経度']],
    [['lat', 'lng']],
    [['Latitude', 'Longitude']],
    [['LAT', 'LONG']],
    [['北緯', '東経']],
    [['緯度(世界測地系WGS84 10進数)', '経度(世界測地系WGS84 10進数)']],
    [['世界_10進_Y', '世界_10進_X']],
    [['座標Lat', '座標Lng']],
    [['ｌａｔ', 'ｌｏｎ']],
    [['point lat', 'point lon']],
  ])('pairs %j', (names) => {
    expect(locationClues(names)).toEqual([
      expect.objectContaining({ lat: names[0], lon: names[1] }),
    ])
  })

  it.each([
    [['X', 'Y']],
    [['x座標', 'y座標']],
    [['緯度']],
    [['東経110度CS', '東経124/128度CS']],
    [['発生緯度(分)', '発生経度(分)']],
    [['緯度確度(±秒)', '経度確度(±秒)']],
    [['long_name', 'latest']],
    [['Population', 'TranslationCode']],
  ])('finds no pair in %j', (names) => {
    expect(locationClues(names)).toEqual([])
  })

  it('pairs by stem where there is more than one of an axis', () => {
    expect(
      locationClues(['教育機関_緯度', '教育機関_経度', '住所_緯度', '住所_経度', '名称'])
    ).toEqual([
      expect.objectContaining({ lat: '教育機関_緯度', lon: '教育機関_経度' }),
      expect.objectContaining({ lat: '住所_緯度', lon: '住所_経度' }),
    ])
  })

  it('leaves out a column of an axis whose stem has no partner', () => {
    // A broadcast satellite's name beside a real pair: the pair still stands
    expect(locationClues(['緯度', '経度', '東経110度CS'])).toEqual([
      expect.objectContaining({ lat: '緯度', lon: '経度' }),
    ])
  })

  it('leaves degrees out once minutes and seconds are split off', () => {
    expect(
      locationClues([
        '発生緯度(度)',
        '発生緯度(分)',
        '発生緯度(秒)',
        '発生経度(度)',
        '発生経度(分)',
        '発生経度(秒)',
      ])
    ).toEqual([expect.objectContaining({ lat: '発生緯度(度)', lon: '発生経度(度)' })])
  })

  it('reads the datum and the sexagesimal mark the names carry', () => {
    expect(locationClues(['日本_60進_Y', '日本_60進_X'])).toEqual([
      { lat: '日本_60進_Y', lon: '日本_60進_X', datum: 'other', sexagesimal: true },
    ])
    expect(locationClues(['緯度(日本測地系)', '経度(日本測地系)'])[0].datum).toBe('other')
    expect(locationClues(['lat_tokyo_datum', 'lon_tokyo_datum'])[0].datum).toBe('other')
    expect(locationClues(['世界_10進_Y', '世界_10進_X'])[0]).toEqual({
      lat: '世界_10進_Y',
      lon: '世界_10進_X',
      datum: 'world',
      sexagesimal: false,
    })
    expect(locationClues(['緯度', '経度'])[0].datum).toBeUndefined()
  })

  it('takes no city of the same name for a datum', () => {
    expect(locationClues(['tokyo_lat', 'tokyo_lon'])[0].datum).toBeUndefined()
  })
})

describe('judgePair', () => {
  const clue: CluePair = { lat: '緯度', lon: '経度', sexagesimal: false }
  const axis = (over: Partial<AxisCounts> = {}): AxisCounts => ({
    numeric: true,
    withValue: 100,
    zero: 0,
    inRange: 100,
    integersOnly: false,
    readsAsNumber: 0,
    ...over,
  })
  const counts = (lat = axis(), lon = axis(), points = 100) => ({ lat, lon, points })

  it('decides a pair within range', () => {
    expect(judgePair(clue, counts())).toEqual({ decided: true, share: { lat: 1, lon: 1 } })
  })

  it('decides a list of one place', () => {
    const one = axis({ withValue: 1, inRange: 1 })
    expect(judgePair(clue, counts(one, one, 1))).toMatchObject({ decided: true })
  })

  it('counts 0 as no value', () => {
    const some = axis({ zero: 40, inRange: 60 })
    expect(judgePair(clue, counts(some, some, 60))).toMatchObject({ decided: true })
  })

  it('takes no pair out of range: swapped, or a missing value of -9999', () => {
    expect(judgePair(clue, counts(axis({ inRange: 0 })))).toBeNull()
    expect(judgePair(clue, counts(axis({ inRange: 85 })))).toBeNull()
  })

  it('takes no pair of degrees alone', () => {
    expect(judgePair(clue, counts(axis({ integersOnly: true })))).toBeNull()
  })

  it('takes no empty pair', () => {
    const none = axis({ withValue: 0, inRange: 0 })
    expect(judgePair(clue, counts(none, none, 0))).toBeNull()
  })

  it('takes no pair with no row that makes a point', () => {
    // Latitudes in some rows, longitudes in others
    expect(judgePair(clue, counts(axis({ withValue: 50, inRange: 50 }), axis(), 0))).toBeNull()
  })

  it('records a pair left as text, for its type to be settled', () => {
    const text = axis({ numeric: false, inRange: 0, readsAsNumber: 97 })
    expect(judgePair(clue, counts(text, axis(), 0))).toMatchObject({ undecided: 'not-numeric' })
    const prose = axis({ numeric: false, inRange: 0, readsAsNumber: 3 })
    expect(judgePair(clue, counts(prose, axis(), 0))).toBeNull()
  })

  it('makes no shape of a sexagesimal pair, or of another datum', () => {
    expect(judgePair({ ...clue, sexagesimal: true }, counts())).toMatchObject({
      undecided: 'sexagesimal',
    })
    expect(judgePair({ ...clue, datum: 'other' }, counts())).toMatchObject({
      undecided: 'other-datum',
    })
  })
})
