/**
 * Run jobs of commands a few at a time, each job's commands in turn, every
 * output line led by its job's label. For the Web Function's parallel builds
 * (constructs/web-function-builds.ts), which CDK's bundling, being
 * synchronous, can only wait for as a process of its own: run directly, this
 * reads `{ concurrency, jobs }` as JSON on stdin and fails if any job failed.
 *
 * Run by Node itself, with no tsx: nothing here may import another module of
 * the package or use syntax type stripping cannot erase.
 */

import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'

export interface Job {
  label: string
  /** Argument vectors, run one after another; the job stops at the first that fails. */
  commands: string[][]
}

/** Run the jobs, at most `concurrency` at once; resolves to the labels of those that failed. */
export async function runJobs(jobs: Job[], concurrency: number): Promise<string[]> {
  const failed: string[] = []
  let next = 0
  const worker = async () => {
    while (next < jobs.length) {
      const job = jobs[next++]
      for (const command of job.commands) {
        if (!(await run(job.label, command))) {
          failed.push(job.label)
          break
        }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, worker))
  return failed
}

function run(label: string, [file, ...args]: string[]): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(file, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    for (const [stream, out] of [
      [child.stdout, process.stdout],
      [child.stderr, process.stderr],
    ] as const) {
      createInterface({ input: stream }).on('line', (line) => out.write(`[${label}] ${line}\n`))
    }
    child.on('error', (error) => {
      process.stderr.write(`[${label}] ${error.message}\n`)
      resolve(false)
    })
    child.on('close', (code) => resolve(code === 0))
  })
}

if (import.meta.main) {
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer)
  const { concurrency, jobs } = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
    concurrency: number
    jobs: Job[]
  }
  const failed = await runJobs(jobs, concurrency)
  if (failed.length) {
    process.stderr.write(`Failed: ${failed.join(', ')}\n`)
    process.exit(1)
  }
}
