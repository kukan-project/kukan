import { customType } from 'drizzle-orm/pg-core'

/** A pgvector column type without a fixed dimension, read and written as a JSON array */
export const pgvector = (name: 'vector' | 'halfvec') =>
  customType<{ data: number[]; driverData: string }>({
    dataType() {
      return name
    },
    toDriver(value: number[]): string {
      return JSON.stringify(value)
    },
    fromDriver(value: string): number[] {
      return JSON.parse(value) as number[]
    },
  })
