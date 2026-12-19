/**
 * Round 4 — B2.3: automatic verification is scheduled by the main process from the *successful end of
 * a real turn*, never from an end event alone.
 *
 * Real RuntimeManager + real RPC child process (tests/support/qa-engine.js) + the production turn
 * hooks. The page is not involved at all: these turns run "in the background".
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, it } from 'vitest'
import { assertMetric, note } from './support/metrics'
import { countLines, counterCommand, createGitRepo, endedTurns, openManager, openStudio, scratch, waitFor } from './support/studio-harness'
import type { TurnHookRecord } from '../electron/main/turn-hooks'

const KEY = 'B2.3'
const stateDir = scratch('b23-state')
const repo = createGitRepo()
const starts = join(stateDir, 'starts.txt')
const studio = openStudio(stateDir)
let app: Awaited<ReturnType<typeof openManager>>

const engineLog = () => readFileSync(join(stateDir, 'qa-engine.log'), 'utf8')

/** The hook decision (started or skipped, with the reason) taken for one turn. */
function decisionFor(turnId: string): Promise<TurnHookRecord> {
  return waitFor(
    () => app.hooks.records().find((record) => record.turnId === turnId && (record.event === 'verification-started' || record.event === 'verification-skipped')),
    `verification decision of turn ${turnId}`,
  )
}

/** One real turn from the workbench side, resolved when the main process decided about its verification. */
async function turn(message: string): Promise<{ turnId: string; outcome: string; decision: TurnHookRecord; starts: number }> {
  const before = endedTurns(app.hooks)
  await app.manager.sendPrompt({ threadId: 't1', message })
  const ended = await app.nextTurnEnd(before)
  const decision = await decisionFor(ended.turnId)
  return { turnId: ended.turnId, outcome: ended.outcome, decision, starts: countLines(starts) }
}

const holding = () => engineLog().split('"holding"').length - 1

describe('B2.3 background turn end state', () => {
  beforeAll(async () => {
    process.env.AGENTUI_QA_ENGINE_LOG = join(stateDir, 'qa-engine.log')
    // The step is enabled and approved; it only appends a line, so every real start can be counted.
    studio.svc.saveVerification('p', [{ id: 's1', name: '计数', command: counterCommand(starts) }], true, true, repo)
    app = await openManager({ repo, svc: studio.svc, stateDir })
  }, 30_000)

  afterAll(async () => {
    await app?.stop()
    delete process.env.AGENTUI_QA_ENGINE_LOG
  })

  it('B2.3/1 runs once after a clean turn, not after failure or stop, and once more after a writing turn', async () => {
    const cumulative: number[] = []
    const outcomes: string[] = []
    const decisions: string[] = []
    // 1. success without any change
    const clean = await turn('CLEAN [[QA reply =CLEAN=]]')
    outcomes.push(clean.outcome)
    decisions.push(clean.decision.event)
    cumulative.push(clean.starts)
    // 2. failure
    const failed = await turn('FAIL [[QA fail =boom=]]')
    outcomes.push(failed.outcome)
    decisions.push(failed.decision.event)
    cumulative.push(failed.starts)
    // 3. stop: the engine holds until the workbench aborts it
    const holdingBefore = holding()
    const beforeStop = endedTurns(app.hooks)
    const sending = app.manager.sendPrompt({ threadId: 't1', message: 'ABORT [[QA hold]] [[QA reply =never=]]' })
    await waitFor(() => (holding() > holdingBefore ? true : null), 'engine holding', 10_000)
    await app.manager.abort('t1')
    await sending
    const stopped = await app.nextTurnEnd(beforeStop)
    const stopDecision = await decisionFor(stopped.turnId)
    outcomes.push(stopped.outcome)
    decisions.push(stopDecision.event)
    cumulative.push(countLines(starts))
    // 4. success with a real write
    const wrote = await turn('WRITE [[QA write out.txt 3\\n]]')
    outcomes.push(wrote.outcome)
    decisions.push(wrote.decision.event)
    cumulative.push(wrote.starts)
    assertMetric(KEY, 'verify.cumulativeStarts', [1, 1, 1, 2], cumulative)
    assertMetric(KEY, 'turn.outcomes', ['success', 'failed', 'aborted', 'success'], outcomes)
    assertMetric(KEY, 'verify.decisions', ['verification-started', 'verification-skipped', 'verification-skipped', 'verification-started'], decisions)
    const stored = app.store.snapshot().threads.find((thread) => thread.id === 't1')?.lastTurnOutcome
    note(KEY, 'turn.outcomes', { lastTurnOutcome: stored ?? null, skippedReasons: [failed.decision.detail ?? null, stopDecision.detail ?? null] })
  }, 90_000)

  it('B2.3/2 late and duplicate end events, a lost process, replay and a restart never catch up', async () => {
    // A turn that the engine ends twice: abort while it holds, then its action loop ends again.
    const holdingBefore = holding()
    const beforeDuplicate = endedTurns(app.hooks)
    await app.manager.sendPrompt({ threadId: 't1', message: 'DUP [[QA hold]]' })
    await waitFor(() => (holding() > holdingBefore ? true : null), 'second hold', 10_000)
    await app.manager.abort('t1')
    const duplicated = await app.nextTurnEnd(beforeDuplicate)
    await decisionFor(duplicated.turnId)
    await new Promise((done) => setTimeout(done, 800))
    const afterDuplicate = countLines(starts)
    const actions = engineLog().trim().split('\n').map(line => JSON.parse(line) as { event: string; wasStreaming?: boolean })
    const holds = actions.filter(row => row.event === 'holding').length
    const stopped = actions.filter(row => row.event === 'aborted' && row.wasStreaming === true).length
    assertMetric(KEY, 'verify.twoIndependentStops', { holds: 2, stopped: 2 }, { holds, stopped })
    assertMetric(KEY, 'verify.duplicateEndEvents', 'aborted', duplicated.outcome)
    // A lost process: the engine exits without ending the turn.
    const beforeCrash = endedTurns(app.hooks)
    await app.manager.sendPrompt({ threadId: 't1', message: 'CRASH [[QA crash 9]]' }).catch(() => undefined)
    const crashed = await app.nextTurnEnd(beforeCrash)
    const crashDecision = await decisionFor(crashed.turnId)
    const afterCrash = countLines(starts)
    // Re-closing the same turn and asking again for it — even claiming success — schedule nothing.
    await studio.svc.finishOpenTurn(duplicated.turnId)
    const again = await studio.svc.runAutomaticTurn({ projectId: 'p', cwd: repo, threadId: 't1', turnId: duplicated.turnId, outcome: 'success' })
    // A turn that ended any other way is recorded as handled too; a later "success" for it changes nothing.
    const settledAborted = await studio.svc.runAutomaticTurn({ projectId: 'p', cwd: repo, threadId: 't1', turnId: 'turn-ended-aborted', outcome: 'aborted' })
    const settledAgain = await studio.svc.runAutomaticTurn({ projectId: 'p', cwd: repo, threadId: 't1', turnId: 'turn-ended-aborted', outcome: 'success' })
    // Reading the history again is not a turn end either.
    app.manager.getTimeline('t1')
    await new Promise((done) => setTimeout(done, 300))
    const afterReplay = countLines(starts)
    // Restart: a new StudioService on the same state directory never resumes old turns.
    const reopened = openStudio(stateDir)
    await reopened.svc.ready
    await new Promise((done) => setTimeout(done, 300))
    const afterRestart = countLines(starts)
    assertMetric(KEY, 'verify.startsAfterDuplicateCrashReplayRestart', [2, 2, 2, 2], [afterDuplicate, afterCrash, afterReplay, afterRestart])
    assertMetric(KEY, 'verify.scheduledByReplayOrLostProcess', { asked: false, abortedThenSuccess: [false, false], crashOutcome: 'disconnected', crashDecision: 'verification-skipped' }, { asked: again.started, abortedThenSuccess: [settledAborted.started, settledAgain.started], crashOutcome: crashed.outcome, crashDecision: crashDecision.event })
    note(KEY, 'verify.launchTrace', { launches: studio.launches.length, hookRecords: app.hooks.records().length, startsFileLines: countLines(starts) })
    assertMetric(KEY, 'verify.dedupeSizeBounded', true, studio.svc.verificationDedupeSize() <= 400)
    await app.manager.reconnect('t1')
  }, 90_000)

  it('B2.3/3 records outcome, trigger reason and run count from the real RPC child process; disabled is the control', async () => {
    const records = app.hooks.records()
    const receipts = engineLog().split('\n').filter((line) => line.includes('"event":"received"')).length
    const skips = records.filter((record) => record.event === 'verification-skipped')
    const started = records.filter((record) => record.event === 'verification-started')
    assertMetric(KEY, 'turn.logReceipts', true, receipts >= 6)
    assertMetric(KEY, 'verify.skipReasons', true, skips.length >= 3 && skips.every((record) => typeof record.detail === 'string' && record.detail.length > 0))
    note(KEY, 'verify.skips', { skipped: skips.map((record) => ({ outcome: record.outcome ?? null, detail: record.detail ?? null })) })
    assertMetric(KEY, 'verify.realStartsObserved', started.length, studio.launches.filter((launch) => launch.ran).length)
    // Control: with automatic verification switched off a successful turn starts nothing.
    studio.svc.saveVerification('p', [{ id: 's1', name: '计数', command: counterCommand(starts) }], false, true, repo)
    const control = await turn('CONTROL [[QA reply =CONTROL=]]')
    assertMetric(KEY, 'verify.disabledControl', { starts: 2, decision: 'verification-skipped' }, { starts: control.starts, decision: control.decision.event })
  }, 60_000)
})
