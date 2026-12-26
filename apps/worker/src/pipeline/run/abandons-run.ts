import { interruptsRun } from '@/heavy/process'
import { RunCancelledError } from './step-tracker'

/**
 * Whether `err` ends the run rather than the step it came out of, so the step
 * rethrows it unrecorded. A kill is not the step failing: the record belongs to
 * whoever holds the claim now. Nor is a stop or a short container
 * (`interruptsRun`): the run's outer catch decides what of those is recorded.
 */
export function abandonsRun(err: unknown): boolean {
  return err instanceof RunCancelledError || interruptsRun(err)
}
