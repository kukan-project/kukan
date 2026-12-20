/**
 * `tsx bin/synth-cache.ts restore|save <cdk.out>`: the pipeline's synth step,
 * before and after `cdk synth` (lib/synth-cache.ts).
 */

import { restore, save } from '../lib/synth-cache.js'

const [command, outdir] = process.argv.slice(2)
if (command === 'restore' && outdir) {
  restore(outdir)
} else if (command === 'save' && outdir) {
  const { pruned, saved } = save(outdir)
  console.log(`Pruned ${pruned.length} unused asset(s), saved ${saved.length} for the next synth`)
} else {
  console.error('usage: synth-cache restore|save <cloud assembly directory>')
  process.exit(2)
}
