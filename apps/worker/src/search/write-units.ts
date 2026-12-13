/**
 * A resource's sections analysed in the heavy process and written to
 * PostgreSQL's search tables (ADR-061 stage 1; spec §5.2): the Index step's
 * write, which logs what this throws, and the rebuild's, which records it.
 */

import type { Database } from '@kukan/db'
import {
  replaceContentUnits,
  type AnalysedUnit,
  type GatherOption,
} from '@kukan/api/services/search/pg-content-units'
import { runHeavy } from '@/heavy'
import { ndjsonValues, siblingTempPath } from '../pipeline/node-utils'
import type { ContentUnitsInput } from '../pipeline/run/types'

export interface WriteUnitsInput extends ContentUnitsInput, GatherOption {}

export async function analyseAndWriteUnits(
  db: Database,
  { inputPath, keepHeld, regather, ...target }: WriteUnitsInput
): Promise<void> {
  // Beside its input, in the directory the caller removes
  const outPath = siblingTempPath(inputPath, 'units.ndjson')
  await runHeavy({ kind: 'analyse-units', source: target.source, inputPath, outPath }, keepHeld)
  await replaceContentUnits(db, target, () => ndjsonValues<AnalysedUnit>(outPath), { regather })
}
