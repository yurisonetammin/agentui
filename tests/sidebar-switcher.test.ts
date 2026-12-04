import { describe, expect, it } from 'vitest'
import { getConnectedHarnesses, HARNESS_IDS, HARNESS_LABELS, type HarnessId, type HarnessStatus } from '../src/shared/types'

function makeStatuses(readyIds: HarnessId[]): Record<HarnessId, HarnessStatus> {
  const readySet = new Set(readyIds)
  return Object.fromEntries(
    HARNESS_IDS.map((id) => [
      id,
      {
        id,
        name: HARNESS_LABELS[id],
        path: readySet.has(id) ? `/usr/bin/${id}` : null,
        version: readySet.has(id) ? '1.0.0' : null,
        ready: readySet.has(id),
        agentDir: `/tmp/${id}`,
        sessionRoot: `/tmp/${id}/sessions`,
      },
    ]),
  ) as Record<HarnessId, HarnessStatus>
}

describe('sidebar engine switcher helpers', () => {
  it('returns only connected (ready) harnesses in canonical HARNESS_IDS order', () => {
    const connected = getConnectedHarnesses(makeStatuses(['claude', 'pi', 'prime']))
    expect(connected.map((s) => s.id)).toEqual(['pi', 'prime', 'claude'])
    expect(connected.every((s) => s.ready)).toBe(true)
  })

  it('returns an empty list when no harnesses are connected', () => {
    expect(getConnectedHarnesses(makeStatuses([]))).toEqual([])
  })
})
