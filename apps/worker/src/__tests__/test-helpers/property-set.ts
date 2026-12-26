/** A property set stream (MS-OLEPS), as the legacy Office formats keep their properties in. */

import { padded, u16, u32 } from './legacy-office'

const VT_I2 = 2
const VT_LPSTR = 30
const VT_FILETIME = 64
const VT_CLIPBOARD = 71

export const codePage = (n: number) => Buffer.concat([u32(VT_I2), u16(n, 0)])
export const text = (bytes: Buffer) =>
  padded(Buffer.concat([u32(VT_LPSTR), u32(bytes.length + 1), bytes, Buffer.from([0])]), 4)
export const fileTime = (units: bigint) => {
  const b = Buffer.alloc(12)
  b.writeUInt32LE(VT_FILETIME)
  b.writeBigUInt64LE(units, 4)
  return b
}
export const clipboard = (bytes: number) =>
  padded(Buffer.concat([u32(VT_CLIPBOARD), u32(bytes), Buffer.alloc(bytes)]), 4)
export const dictionary = (names: Record<number, Buffer>) =>
  padded(
    Buffer.concat([
      u32(Object.keys(names).length),
      ...Object.entries(names).flatMap(([id, name]) => [
        u32(Number(id)),
        u32(name.length + 1),
        name,
        Buffer.from([0]),
      ]),
    ]),
    4
  )

/** A stream of `sets`, each its properties by id. */
export function propertySetStream(...sets: Record<number, Buffer>[]): Buffer {
  const bodies = sets.map((set) => {
    const entries = Object.entries(set)
    let offset = 8 + entries.length * 8
    const table: Buffer[] = []
    for (const [id, value] of entries) {
      table.push(u32(Number(id)), u32(offset))
      offset += value.length
    }
    return Buffer.concat([u32(offset), u32(entries.length), ...table, ...Object.values(set)])
  })
  const header = Buffer.alloc(28)
  header.writeUInt16LE(0xfffe)
  header.writeUInt32LE(sets.length, 24)
  let at = 28 + sets.length * 20
  const list = bodies.map((body) => {
    const entry = Buffer.concat([Buffer.alloc(16), u32(at)])
    at += body.length
    return entry
  })
  return Buffer.concat([header, ...list, ...bodies])
}
