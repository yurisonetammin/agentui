/**
 * Machine-readable assertion records of the round-4 formal tests.
 *
 * Every measured value is printed as one JSON line (`[R4-ASSERT]`) together with the expected value,
 * the comparison and whether it held, plus the `[runId|key|test]` marker the evidence checker looks
 * for. The evidence ledger is built from these lines of the raw test logs — the actual value is
 * always the one measured by the test, never typed in by hand.
 */
import { expect } from 'vitest'

export type MetricOp = 'eq' | 'lte' | 'gte'

export const RUN_ID = process.env.AGENTUI_R4_RUN_ID ?? 'dev'

function holds(expected: unknown, actual: unknown, op: MetricOp): boolean {
  if (op === 'eq') return JSON.stringify(actual) === JSON.stringify(expected)
  if (typeof actual !== 'number' || !Number.isFinite(actual)) return false
  return op === 'lte' ? actual <= (expected as number) : actual >= (expected as number)
}

/** Assert one measured value and print the record line. A failed record fails the test. */
export function assertMetric(key: string, test: string, expected: unknown, actual: unknown, op: MetricOp = 'eq'): void {
  const ok = holds(expected, actual, op)
  process.stdout.write(`\n[R4-ASSERT] ${JSON.stringify({ runId: RUN_ID, key, test, expected, actual, op, ok })}\n[${RUN_ID}|${key}|${test}] actual=${JSON.stringify(actual)}\n`)
  if (!ok) throw new Error(`${key} ${test}: expected ${JSON.stringify(expected)} (${op}), measured ${JSON.stringify(actual)}`)
  expect(ok).toBe(true)
}

/** A measured observation that is reported but is not part of the pass/fail decision. */
export function note(key: string, test: string, observed: Record<string, unknown>): void {
  process.stdout.write(`\n[R4-NOTE] ${JSON.stringify({ runId: RUN_ID, key, test, ...observed })}\n`)
}
