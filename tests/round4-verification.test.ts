/**
 * Round 4 — B2.1, B2.2, B2.4, B2.5, B2.6, B2.7, B2.8 at the service level: what the page asks for is
 * what the launcher receives; nothing starts on an old, invalid or unauthorised configuration; results
 * go stale on any real change of the workspace; every end state is distinguishable.
 *
 * All commands are harmless and run in temporary repositories through the real TerminalService.
 * High-risk commands are never executed: the launcher is replaced by a stand-in that only records.
 */
import { mkdirSync, existsSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, it } from 'vitest'
import { TRUST_PRESET_LABELS } from '../src/shared/tool-policy'
import { decideVerificationRun } from '../src/shared/verification'
import type { StudioFailure, VerificationEvent, VerificationSnapshot } from '../src/shared/studio-contract'
import { assertMetric, note } from './support/metrics'
import { createGitRepo, git, openStudio, put, scratch, waitFor, type OpenStudio } from './support/studio-harness'

const P = 'p'

function settled(svc: OpenStudio['svc'], minResults: number, projectId = P): Promise<VerificationSnapshot> {
  return waitFor(async () => {
    const snapshot = await svc.verification(projectId)
    return snapshot.running.length === 0 && snapshot.results.length >= minResults ? snapshot : null
  }, `${minResults} settled verification results`, 30_000)
}

const quote = (value: string) => `"${value}"`
const append = (file: string, text: string) => `echo ${text}>> ${quote(file)}`
const readAll = (file: string) => (existsSync(file) ? readFileSync(file, 'utf8').split(/\r?\n/).map((line) => line.trim()).filter(Boolean) : [])
/** Launcher stand-in of the high-risk cases: ordinary commands run for real, high-risk ones are only recorded. */
const highRiskStandin = (command: string): string | null => (/\bgit\s+branch\s+-D\b/.test(command) ? 'QA-STANDIN: high-risk command not executed' : null)
const rejection = (run: () => unknown): string => {
  try {
    run()
    return 'accepted'
  } catch (error) {
    return (error as StudioFailure).message ?? String(error)
  }
}

describe('B2.1 what the page confirmed is what runs', () => {
  let stateDir: string
  let repo: string
  let studio: OpenStudio
  const marker = () => join(stateDir, 'b21-marker.txt')

  afterEach(() => {
    rmSync(stateDir, { recursive: true, force: true })
    rmSync(repo, { recursive: true, force: true })
  })

  it('B2.1/1 runs the saved command in the saved directory', async () => {
    ;({ stateDir, repo } = setup())
    // The user replaced AUDIT_OK by NEW_EDIT and chose "save and run": only NEW_EDIT exists on disk.
    studio.svc.saveVerification(P, [{ id: 's1', name: '输出', command: `echo NEW_EDIT> ${quote(marker())}` }], false, true, repo)
    const outcome = await studio.svc.runVerification({ projectId: P, cwd: repo, stepId: 's1', expectedCommand: `echo NEW_EDIT> ${quote(marker())}` })
    const snapshot = await settled(studio.svc, 1)
    assertMetric('B2.1', 'run.startedWithConfirmedCommand', { started: true }, { started: outcome.started })
    assertMetric('B2.1', 'run.actualDirectory', realpathSync(repo).toLowerCase(), studio.launches[0]!.cwd.toLowerCase())
    assertMetric('B2.1', 'run.markerOnDisk', ['NEW_EDIT'], readAll(marker()))
    assertMetric('B2.1', 'run.exitCode', 0, snapshot.results[0]!.exitCode)
  }, 60_000)

  it('B2.1/2 an old version, an invalid configuration and a failed save start nothing', async () => {
    ;({ stateDir, repo } = setup())
    const saved = `echo SAVED> ${quote(marker())}`
    studio.svc.saveVerification(P, [{ id: 's1', name: '输出', command: saved }], false, true, repo)
    // Old version: the page still shows the command from before the last save.
    const stale = await studio.svc.runVerification({ projectId: P, cwd: repo, stepId: 's1', expectedCommand: 'echo OLD> old.txt' })
    // Invalid: an empty command and a 2001-character command cannot even be saved.
    const empty = rejection(() => studio.svc.saveVerification(P, [{ id: 's1', name: '输出', command: '   ' }], false, true, repo))
    const tooLong = rejection(() => studio.svc.saveVerification(P, [{ id: 's1', name: '输出', command: `echo ${'x'.repeat(2000)}` }], false, true, repo))
    // Failed save: the directory does not exist.
    const failedSave = rejection(() => studio.svc.saveVerification(P, [{ id: 's1', name: '输出', command: `echo UNSAVED> ${quote(marker())}` }], false, true, join(stateDir, 'missing-dir')))
    const afterFailedSave = await studio.svc.runVerification({ projectId: P, cwd: repo, stepId: 's1', expectedCommand: `echo UNSAVED> ${quote(marker())}` })
    assertMetric('B2.1', 'run.startsOnOldInvalidOrFailedSave', [false, 'rejected', 'rejected', 'rejected', false], [stale.started, empty === 'accepted' ? 'accepted' : 'rejected', tooLong === 'accepted' ? 'accepted' : 'rejected', failedSave === 'accepted' ? 'accepted' : 'rejected', afterFailedSave.started])
    assertMetric('B2.1', 'run.launcherRequests', 0, studio.launches.length)
    note('B2.1', 'run.rejections', { empty, tooLong: tooLong.slice(0, 60), failedSave, staleReason: stale.reason ?? null })
  }, 60_000)

  it('B2.1/3 the displayed command, the launcher request and the real output agree', async () => {
    ;({ stateDir, repo } = setup())
    const command = `echo AUDIT_OK && echo SECOND_LINE`
    studio.svc.saveVerification(P, [{ id: 's1', name: '审计', command }], false, true, repo)
    const shown = (await studio.svc.verification(P)).config.steps[0]!.command
    await studio.svc.runVerification({ projectId: P, cwd: repo, stepId: 's1', expectedCommand: shown })
    const snapshot = await settled(studio.svc, 1)
    assertMetric('B2.1', 'run.shownEqualsRequestedEqualsStored', [true, true, true], [shown === studio.launches[0]!.command, studio.launches[0]!.command === snapshot.results[0]!.command, snapshot.results[0]!.output.includes('AUDIT_OK') && snapshot.results[0]!.output.includes('SECOND_LINE')])
    note('B2.1', 'run.receiverRecord', { launch: studio.launches[0], status: snapshot.results[0]!.status, exitCode: snapshot.results[0]!.exitCode, output: snapshot.results[0]!.output.trim().split(/\r?\n/) })
  }, 60_000)

  function setup() {
    stateDir = scratch('b21-state')
    repo = createGitRepo()
    studio = openStudio(stateDir)
    return { stateDir, repo }
  }
})

describe('B2.2 step management, automatic switch and saved order', () => {
  it('B2.2/1 any single step and all steps in order run on request', async () => {
    const stateDir = scratch('b22-state')
    const repo = createGitRepo()
    const order = join(stateDir, 'order.txt')
    const studio = openStudio(stateDir)
    const steps = [1, 2, 3].map((index) => ({ id: `s${index}`, name: `第${index}步`, command: append(order, `s${index}`) }))
    studio.svc.saveVerification(P, steps, false, true, repo)
    // Only the second step.
    await studio.svc.runVerification({ projectId: P, cwd: repo, stepId: 's2', expectedCommand: steps[1]!.command })
    await settled(studio.svc, 1)
    const onlySecond = readAll(order)
    // All steps, in the saved order.
    rmSync(order, { force: true })
    const all = await studio.svc.runSavedSteps({ projectId: P, cwd: repo, commands: steps.map((step) => ({ id: step.id, command: step.command })) })
    assertMetric('B2.2', 'steps.singleThenAll', { onlySecond: ['s2'], all: ['s1', 's2', 's3'], ok: true }, { onlySecond, all: readAll(order), ok: all.ok })
  }, 60_000)

  it('B2.2/2 a manual run leaves the automatic switch alone and an invalid approval is explained', async () => {
    const stateDir = scratch('b22-state')
    const repo = createGitRepo()
    const studio = openStudio(stateDir)
    const command = append(join(stateDir, 'o.txt'), 'x')
    studio.svc.saveVerification(P, [{ id: 's1', name: '一', command }], true, true, repo)
    const before = await studio.svc.verification(P)
    await studio.svc.runVerification({ projectId: P, cwd: repo, stepId: 's1', expectedCommand: command })
    await settled(studio.svc, 1)
    const afterManual = (await studio.svc.verification(P)).config
    // The user edits a command: the approval no longer covers it; the switch is still what the user set.
    studio.svc.saveVerification(P, [{ id: 's1', name: '一', command: append(join(stateDir, 'o.txt'), 'y') }], true, false, repo)
    const edited = (await studio.svc.verification(P)).config
    const automatic = await studio.svc.runAutomaticTurn({ projectId: P, cwd: repo, threadId: 't', turnId: 'turn-1', outcome: 'success' })
    // A preset change is a different reason than a content change.
    studio.setTrust('readonly')
    const afterPreset = (await studio.svc.verification(P)).config
    assertMetric('B2.2', 'auto.switchUnchangedByManualRun', [true, true, true, true], [before.config.enabled, afterManual.enabled, afterManual.approvalCurrent, edited.enabled])
    assertMetric('B2.2', 'auto.invalidApprovalExplained', { editedCurrent: false, editedNote: '步骤内容或顺序已变化，需要重新确认', presetNote: `信任策略已从「${TRUST_PRESET_LABELS.approval}」变为「${TRUST_PRESET_LABELS.readonly}」，需要重新确认`, ran: false }, { editedCurrent: edited.approvalCurrent, editedNote: edited.approvalNote, presetNote: afterPreset.approvalNote, ran: automatic.started })
  }, 60_000)

  it('B2.2/3 the saved order survives a restart; nothing invalid is shortened silently', async () => {
    const stateDir = scratch('b22-state')
    const repo = createGitRepo()
    const studio = openStudio(stateDir)
    const steps = ['c', 'a', 'b'].map((name, index) => ({ id: `s${index}`, name, command: `echo ${name}` }))
    studio.svc.saveVerification(P, steps, false, true, repo)
    const reopened = openStudio(stateDir)
    const afterRestart = (await reopened.svc.verification(P)).config.steps.map((step) => step.command)
    const long = `echo ${'y'.repeat(2001)}`
    const cases = {
      empty: rejection(() => studio.svc.saveVerification(P, [{ id: 's1', name: 'x', command: ' ' }], false, true, repo)),
      tooLong: rejection(() => studio.svc.saveVerification(P, [{ id: 's1', name: 'x', command: long }], false, true, repo)),
      tooMany: rejection(() => studio.svc.saveVerification(P, Array.from({ length: 13 }, (_, index) => ({ id: `n${index}`, name: `n${index}`, command: 'echo ok' })), false, true, repo)),
      duplicate: rejection(() => studio.svc.saveVerification(P, [{ id: 's1', name: 'x', command: 'echo 1' }, { id: 's1', name: 'y', command: 'echo 2' }], false, true, repo)),
      noId: rejection(() => studio.svc.saveVerification(P, [{ id: '', name: 'x', command: 'echo 1' }], false, true, repo)),
      missingDirectory: rejection(() => studio.svc.saveVerification(P, steps, false, true, join(repo, 'nope'))),
    }
    const stored = (await studio.svc.verification(P)).config.steps
    assertMetric('B2.2', 'steps.orderAfterRestart', ['echo c', 'echo a', 'echo b'], afterRestart)
    assertMetric('B2.2', 'steps.invalidRejectedWithoutShortening', [true, true, true, true, true, true], Object.values(cases).map((value) => value !== 'accepted'))
    assertMetric('B2.2', 'steps.savedConfigUntouchedByRejections', ['echo c', 'echo a', 'echo b'], stored.map((step) => step.command))
    note('B2.2', 'steps.rejectionReasons', cases)
  }, 60_000)
})

describe('B2.4 whole-group check, order, stop on failure', () => {
  it('B2.4/1 a stale second step keeps the first one from starting', async () => {
    const stateDir = scratch('b24-state')
    const repo = createGitRepo()
    const starts = join(stateDir, 'starts.txt')
    const studio = openStudio(stateDir)
    const steps = [1, 2].map((index) => ({ id: `s${index}`, name: `第${index}步`, command: append(starts, `s${index}`) }))
    studio.svc.saveVerification(P, steps, false, true, repo)
    const outcome = await studio.svc.runSavedSteps({ projectId: P, cwd: repo, commands: [{ id: 's1', command: steps[0]!.command }, { id: 's2', command: 'echo OLD' }] })
    assertMetric('B2.4', 'verify.staleSecond.starts', 0, readAll(starts).length)
    assertMetric('B2.4', 'verify.staleSecond.outcome', { ok: false, statuses: ['not-run', 'not-run'] }, { ok: outcome.ok, statuses: outcome.steps.map((step) => step.status) })
    note('B2.4', 'verify.staleSecond.reason', { reason: outcome.reason ?? null, detail: outcome.steps.map((step) => step.detail ?? null) })
  }, 60_000)

  it('B2.4/2 a non-zero second step stops the third; a second group at the same time is refused', async () => {
    const stateDir = scratch('b24-state')
    const repo = createGitRepo()
    const order = join(stateDir, 'order.txt')
    const studio = openStudio(stateDir)
    const slow = `ping -n 3 127.0.0.1 >nul & ${append(order, 'first-done')}`
    const steps = [
      { id: 's1', name: '一', command: slow },
      { id: 's2', name: '二', command: `${append(order, 'second')} & exit /b 7` },
      { id: 's3', name: '三', command: append(order, 'third') },
    ]
    studio.svc.saveVerification(P, steps, false, true, repo)
    const commands = steps.map((step) => ({ id: step.id, command: step.command }))
    const first = studio.svc.runSavedSteps({ projectId: P, cwd: repo, commands })
    // A second request while the first group runs (double click, duplicate end event).
    const duplicate = await studio.svc.runSavedSteps({ projectId: P, cwd: repo, commands })
    const outcome = await first
    // Two launches in total: the steps of the first group; the refused group added none.
    assertMetric('B2.4', 'verify.duplicateGroup', { ok: false, launchesAfterBoth: 2 }, { ok: duplicate.ok, launchesAfterBoth: studio.launches.length })
    assertMetric('B2.4', 'verify.stopAfterExit7', { statuses: ['passed', 'failed', 'not-run'], exitCode: 7, lines: ['first-done', 'second'] }, { statuses: outcome.steps.map((step) => step.status), exitCode: outcome.steps[1]!.exitCode, lines: readAll(order) })
    note('B2.4', 'verify.duplicateGroup.reason', { reason: duplicate.reason ?? null, stopReason: outcome.reason ?? null })
  }, 60_000)

  it('B2.4/3 every step re-checks revocation, cancel, timeout and the target before it starts', async () => {
    const results: Record<string, unknown> = {}
    // (a) Revocation while step one runs: the configuration changes.
    {
      const stateDir = scratch('b24-state')
      const repo = createGitRepo()
      const order = join(stateDir, 'order.txt')
      const studio = openStudio(stateDir)
      const steps = [
        { id: 's1', name: '一', command: `ping -n 3 127.0.0.1 >nul & ${append(order, 'one')}` },
        { id: 's2', name: '二', command: append(order, 'two') },
      ]
      studio.svc.saveVerification(P, steps, true, true, repo)
      const running = studio.svc.runSavedSteps({ projectId: P, cwd: repo, commands: steps.map((step) => ({ id: step.id, command: step.command })) })
      await waitFor(() => studio.launches.length === 1 ? true : null, 'first launch')
      studio.svc.saveVerification(P, [steps[0]!, { id: 's2', name: '二', command: append(order, 'CHANGED') }], true, false, repo)
      const outcome = await running
      results.revoked = { statuses: outcome.steps.map((step) => step.status), detail: outcome.steps[1]!.detail ?? null, lines: readAll(order) }
    }
    // (b) Cancel while step one runs.
    {
      const stateDir = scratch('b24-state')
      const repo = createGitRepo()
      const order = join(stateDir, 'order.txt')
      const studio = openStudio(stateDir)
      const events: VerificationEvent[] = []
      studio.svc.onVerificationEvent((event) => events.push(event))
      const steps = [
        { id: 's1', name: '一', command: `ping -n 6 127.0.0.1 >nul & ${append(order, 'one-late')}` },
        { id: 's2', name: '二', command: append(order, 'two') },
      ]
      studio.svc.saveVerification(P, steps, false, true, repo)
      const running = studio.svc.runSavedSteps({ projectId: P, cwd: repo, commands: steps.map((step) => ({ id: step.id, command: step.command })) })
      const started = await waitFor(() => events.find((event) => event.type === 'started'), 'started event')
      const cancel = await studio.svc.cancelVerification(started.type === 'started' ? started.runId : '')
      const outcome = await running
      await new Promise((done) => setTimeout(done, 5500))
      results.cancelled = { cancelled: cancel.cancelled, statuses: outcome.steps.map((step) => step.status), linesAfterWait: readAll(order) }
    }
    // (c) Timeout with a short limit on the same production cleanup path.
    {
      const stateDir = scratch('b24-state')
      const repo = createGitRepo()
      const order = join(stateDir, 'order.txt')
      const studio = openStudio(stateDir, { verificationTimeoutMs: 900 })
      const steps = [
        { id: 's1', name: '一', command: `ping -n 7 127.0.0.1 >nul & ${append(order, 'late')}` },
        { id: 's2', name: '二', command: append(order, 'two') },
      ]
      studio.svc.saveVerification(P, steps, false, true, repo)
      const outcome = await studio.svc.runSavedSteps({ projectId: P, cwd: repo, commands: steps.map((step) => ({ id: step.id, command: step.command })) })
      await new Promise((done) => setTimeout(done, 6500))
      results.timedOut = { statuses: outcome.steps.map((step) => step.status), linesAfterWait: readAll(order) }
    }
    // (d) The target is no longer registered while step one runs.
    {
      const stateDir = scratch('b24-state')
      const repo = createGitRepo()
      const order = join(stateDir, 'order.txt')
      let registered = [repo]
      const studio = openStudio(stateDir, { projectRoots: () => registered })
      const steps = [
        { id: 's1', name: '一', command: `ping -n 3 127.0.0.1 >nul & ${append(order, 'one')}` },
        { id: 's2', name: '二', command: append(order, 'two') },
      ]
      studio.svc.saveVerification(P, steps, false, true, repo)
      const running = studio.svc.runSavedSteps({ projectId: P, cwd: repo, commands: steps.map((step) => ({ id: step.id, command: step.command })) })
      await waitFor(() => studio.launches.length === 1 ? true : null, 'first launch')
      registered = []
      const outcome = await running
      results.targetChanged = { statuses: outcome.steps.map((step) => step.status), lines: readAll(order) }
    }
    assertMetric('B2.4', 'verify.revokeDuringRun', { statuses: ['passed', 'not-run'], lines: ['one'] }, { statuses: (results.revoked as { statuses: string[] }).statuses, lines: (results.revoked as { lines: string[] }).lines })
    assertMetric('B2.4', 'verify.cancelDuringRun', { cancelled: true, statuses: ['cancelled', 'not-run'], linesAfterWait: [] }, results.cancelled)
    assertMetric('B2.4', 'verify.timeout', { statuses: ['timed-out', 'not-run'], linesAfterWait: [] }, results.timedOut)
    assertMetric('B2.4', 'verify.targetUnregistered', { statuses: ['passed', 'not-run'], lines: ['one'] }, results.targetChanged)
    note('B2.4', 'verify.recheckDetails', { revoked: (results.revoked as { detail: string | null }).detail, timeoutNote: 'the 10-minute production wait was not executed; the 900 ms limit goes through the same terminal timeout and process-tree cleanup path' })
  }, 120_000)
})

describe('B2.5 scope and authorisation decided in the main process', () => {
  const HIGH_RISK = 'git branch -D never-created'

  it('B2.5/1 the run directory must be the saved one and registered to the project', async () => {
    const stateDir = scratch('b25-state')
    const repo = createGitRepo()
    const worktree = join(stateDir, 'lane-worktree')
    git(repo, ['worktree', 'add', '-b', 'qa-lane', worktree])
    let registered = [repo]
    const studio = openStudio(stateDir, { projectRoots: () => registered })
    const marker = join(stateDir, 'cwd.txt')
    const command = `cd> ${quote(marker)}`
    const save = () => studio.svc.saveVerification(P, [{ id: 's1', name: '看目录', command }], false, true, worktree)
    let rejection: string | undefined
    try { save() } catch (error) { rejection = (error as StudioFailure).code }
    assertMetric('B2.5', 'scope.saveOutsideProject', { code: 'forbidden', launches: 0 }, { code: rejection, launches: studio.launches.length })
    registered = [repo, worktree]
    save()
    const allowed = await studio.svc.runVerification({ projectId: P, cwd: worktree, stepId: 's1', expectedCommand: command })
    await settled(studio.svc, 1)
    const received = readAll(marker)[0]!.trim().toLowerCase()
    // Not registered: refused before any launch.
    registered = [repo]
    const refused = await studio.svc.runVerification({ projectId: P, cwd: worktree, stepId: 's1', expectedCommand: command })
    assertMetric('B2.5', 'scope.registeredWorktree', { started: true, received: realpathSync(worktree).toLowerCase() }, { started: allowed.started, received })
    assertMetric('B2.5', 'scope.unregisteredWorktree', { started: false, launches: 1 }, { started: refused.started, launches: studio.launches.length })
    note('B2.5', 'scope.unregisteredWorktree.reason', { reason: refused.reason ?? null })
    git(repo, ['worktree', 'remove', worktree, '--force'])
  }, 60_000)

  it('B2.5/2 a wrong directory, an arbitrary sub-directory, a preset change and a high-risk automatic command never start', async () => {
    const stateDir = scratch('b25-state')
    const repo = createGitRepo()
    const other = createGitRepo()
    const studio = openStudio(stateDir, { launcherStandin: () => null })
    const command = append(join(stateDir, 'o.txt'), 'x')
    studio.svc.saveVerification(P, [{ id: 's1', name: '一', command }], true, true, repo)
    mkdirSync(join(repo, 'nested', 'deep'), { recursive: true })
    const wrongDirectory = await studio.svc.runVerification({ projectId: P, cwd: other, stepId: 's1', expectedCommand: command })
    const subDirectory = await studio.svc.runVerification({ projectId: P, cwd: join(repo, 'nested', 'deep'), stepId: 's1', expectedCommand: command })
    // A junction that leads to another repository, and a `..` alias of the saved directory itself.
    symlinkSync(other, join(stateDir, 'alias-to-other'), 'junction')
    const directoryAlias = await studio.svc.runVerification({ projectId: P, cwd: join(stateDir, 'alias-to-other'), stepId: 's1', expectedCommand: command })
    const sameDirectoryAlias = await studio.svc.runVerification({ projectId: P, cwd: join(repo, 'nested', '..'), stepId: 's1', expectedCommand: command })
    await settled(studio.svc, 1)
    // Preset change: the approval was given under 审批.
    studio.setTrust('readonly')
    const presetChanged = await studio.svc.runAutomaticTurn({ projectId: P, cwd: repo, threadId: 't', turnId: 'turn-preset', outcome: 'success' })
    studio.setTrust('approval')
    // High-risk step, automatic.
    studio.svc.saveVerification(P, [{ id: 's1', name: '危险', command: HIGH_RISK }], true, true, repo)
    const highRisk = await studio.svc.runAutomaticTurn({ projectId: P, cwd: repo, threadId: 't', turnId: 'turn-high', outcome: 'success' })
    const snapshot = await studio.svc.verification(P)
    assertMetric('B2.5', 'scope.refusedStarts', [false, false, false, false, false], [wrongDirectory.started, subDirectory.started, directoryAlias.started, presetChanged.started, highRisk.started])
    // The alias of the saved directory itself is the same real directory; it ran once there.
    assertMetric('B2.5', 'scope.sameDirectoryAlias', { started: true, launches: 1, launchDirectory: realpathSync(repo).toLowerCase() }, { started: sameDirectoryAlias.started, launches: studio.launches.length, launchDirectory: studio.launches[0]?.cwd.toLowerCase() ?? null })
    assertMetric('B2.5', 'scope.refusalsRecorded', true, snapshot.results.filter((result) => result.status === 'rejected').length === 2)
    note('B2.5', 'scope.refusalReasons', { wrongDirectory: wrongDirectory.reason, subDirectory: subDirectory.reason, directoryAlias: directoryAlias.reason, presetChanged: presetChanged.reason, highRisk: highRisk.reason, recorded: snapshot.results.filter((result) => result.status === 'rejected').map((result) => result.summary) })
    rmSync(other, { recursive: true, force: true })
  }, 60_000)

  it('B2.5/3 steps are normalised before the fingerprint; a manual high-risk command needs its own confirmation', async () => {
    const stateDir = scratch('b25-state')
    const repo = createGitRepo()
    const attempts: string[] = []
    const studio = openStudio(stateDir, { launcherStandin: (command) => { attempts.push(command); return highRiskStandin(command) } })
    // Same step written with surrounding whitespace and CRLF: the normalised form is what is approved.
    studio.svc.saveVerification(P, [{ id: 's1', name: '一', command: '  echo   SAME  \r\n' }], true, true, repo)
    const normalised = (await studio.svc.verification(P)).config
    // The same command written again without the outer whitespace keeps the approval it was given.
    studio.svc.saveVerification(P, [{ id: 's1', name: '一', command: 'echo   SAME' }], true, false, repo)
    const resaved = (await studio.svc.verification(P)).config
    studio.svc.saveVerification(P, [{ id: 'h', name: '危险', command: HIGH_RISK }], true, false, repo)
    const before = attempts.length
    const withoutAcknowledgement = await studio.svc.runVerification({ projectId: P, cwd: repo, stepId: 'h', expectedCommand: HIGH_RISK })
    const afterNoAck = attempts.length
    const genericFlagOnly = await studio.svc.runVerification({ projectId: P, cwd: repo, stepId: 'h', expectedCommand: HIGH_RISK, acknowledgedHighRisk: true })
    const afterFlagOnly = attempts.length
    const otherCommand = await studio.svc.runVerification({ projectId: P, cwd: repo, stepId: 'h', expectedCommand: HIGH_RISK, acknowledgedHighRisk: true, acknowledgedCommand: 'git branch -D something-else' })
    const afterOther = attempts.length
    const confirmed = await studio.svc.runVerification({ projectId: P, cwd: repo, stepId: 'h', expectedCommand: HIGH_RISK, acknowledgedHighRisk: true, acknowledgedCommand: HIGH_RISK })
    const afterConfirmed = attempts.length
    assertMetric('B2.5', 'auth.normalisedThenApproved', { command: 'echo   SAME', current: true, resavedCommand: 'echo   SAME', resavedStillApproved: true }, { command: normalised.steps[0]!.command, current: normalised.approvalCurrent, resavedCommand: resaved.steps[0]!.command, resavedStillApproved: resaved.approvalCurrent })
    assertMetric('B2.5', 'auth.highRiskDecision', { automaticAllowed: false, manualWithoutCommandAllowed: false }, { automaticAllowed: decideVerificationRun({ command: HIGH_RISK, preset: 'approval', automatic: true }).allowed, manualWithoutCommandAllowed: decideVerificationRun({ command: HIGH_RISK, preset: 'approval', automatic: false, acknowledgedHighRisk: true, acknowledgedCommand: null }).allowed })
    assertMetric('B2.5', 'auth.manualHighRiskLauncherRequests', [0, 0, 0, 1], [afterNoAck - before, afterFlagOnly - afterNoAck, afterOther - afterFlagOnly, afterConfirmed - afterOther])
    assertMetric('B2.5', 'auth.unconfirmedRefused', [false, false, false], [withoutAcknowledgement.started, genericFlagOnly.started, otherCommand.started])
    note('B2.5', 'auth.standin', { attempts, confirmedOutcome: confirmed, reasons: [withoutAcknowledgement.reason, genericFlagOnly.reason, otherCommand.reason], note: 'the high-risk command was never executed: the launcher was replaced by a stand-in that only records' })
  }, 60_000)
})

describe('B2.6 a result is only current while the workspace is the same', () => {
  const BIG = 'x'.repeat(1024 * 1024 + 17)

  async function runOn(studio: OpenStudio, repo: string, command: string, stepId = 's1'): Promise<VerificationSnapshot> {
    studio.svc.saveVerification(P, [{ id: stepId, name: '检查', command }], false, true, repo)
    await studio.svc.runVerification({ projectId: P, cwd: repo, stepId, expectedCommand: command })
    return settled(studio.svc, 1)
  }

  it('B2.6/1 an equal-length rewrite of a big file, an index-only change and an edit during the run all make the result stale', async () => {
    const freshness: string[] = []
    // Equal-length rewrite of a file larger than 1 MiB.
    {
      const stateDir = scratch('b26-state')
      const repo = createGitRepo({ 'README.md': '1\n', 'big.bin': BIG })
      const studio = openStudio(stateDir)
      await runOn(studio, repo, 'echo ok')
      writeFileSync(join(repo, 'big.bin'), BIG.replace(/^x/, 'y'))
      freshness.push((await studio.svc.refreshVerification(P)).results[0]!.freshness)
    }
    // Only the index changes: the file content on disk stays as it was.
    {
      const stateDir = scratch('b26-state')
      const repo = createGitRepo({ 'README.md': '1\n', 'staged.txt': 'S1\n' })
      const studio = openStudio(stateDir)
      put(repo, 'staged.txt', 'working\n')
      await runOn(studio, repo, 'echo ok')
      put(repo, 'staged.txt', 'index-only\n')
      git(repo, ['add', 'staged.txt'])
      put(repo, 'staged.txt', 'working\n')
      freshness.push((await studio.svc.refreshVerification(P)).results[0]!.freshness)
    }
    // A file is edited while the verification runs.
    {
      const stateDir = scratch('b26-state')
      const repo = createGitRepo({ 'README.md': '1\n' })
      const studio = openStudio(stateDir)
      studio.svc.saveVerification(P, [{ id: 's1', name: '慢', command: 'ping -n 3 127.0.0.1 >nul' }], false, true, repo)
      const running = studio.svc.runVerification({ projectId: P, cwd: repo, stepId: 's1', expectedCommand: 'ping -n 3 127.0.0.1 >nul' })
      await waitFor(() => studio.launches.length === 1 ? true : null, 'launch')
      put(repo, 'README.md', 'edited during the run\n')
      await running
      await settled(studio.svc, 1)
      // Undo the edit: the workspace is byte-identical to the start again, but the run saw a change.
      git(repo, ['checkout', '--', 'README.md'])
      freshness.push((await studio.svc.refreshVerification(P)).results[0]!.freshness)
    }
    assertMetric('B2.6', 'verify.falseCurrentCount', 0, freshness.filter((value) => value === 'current').length)
    assertMetric('B2.6', 'verify.staleOnThreeChanges', ['stale', 'stale', 'stale'], freshness)
  }, 90_000)

  it('B2.6/2 another step on the same version does not make a result stale; an unknown workspace is never current', async () => {
    const stateDir = scratch('b26-state')
    const repo = createGitRepo()
    const studio = openStudio(stateDir)
    await runOn(studio, repo, 'echo first', 'a')
    await runOn(studio, repo, 'echo second', 'b')
    const snapshot = await studio.svc.refreshVerification(P)
    assertMetric('B2.6', 'verify.sameVersionStepsStayCurrent', ['current', 'current'], snapshot.results.map((result) => result.freshness))
    assertMetric('B2.6', 'verify.commitRecorded', git(repo, ['rev-parse', 'HEAD']).trim(), snapshot.results[0]!.head)
    // A directory that is not a Git workspace: the stamp cannot be computed, so nothing claims "current".
    const plain = scratch('b26-plain')
    writeFileSync(join(plain, 'note.txt'), 'x')
    let registered = [repo, plain]
    const mixed = openStudio(stateDir, { projectRoots: () => registered })
    mixed.svc.saveVerification(P, [{ id: 'c', name: '非仓库', command: 'echo plain' }], false, true, plain)
    await mixed.svc.runVerification({ projectId: P, cwd: plain, stepId: 'c', expectedCommand: 'echo plain' })
    await settled(mixed.svc, 1)
    const unknown = (await mixed.svc.refreshVerification(P)).results[0]!.freshness
    registered = [repo]
    assertMetric('B2.6', 'verify.unknownWorkspace', 'unknown', unknown)
    note('B2.6', 'verify.head', { head: snapshot.results.map((result) => result.head), startedAt: snapshot.results.map((result) => new Date(result.startedAt).toISOString()) })
  }, 90_000)
})

describe('B2.7 results and end states', () => {
  it('B2.7/1 and B2.7/2 every end state is distinct and arrives as an event without reopening anything', async () => {
    const stateDir = scratch('b27-state')
    const repo = createGitRepo()
    const studio = openStudio(stateDir, { verificationTimeoutMs: 900 })
    const events: VerificationEvent[] = []
    studio.svc.onVerificationEvent((event) => events.push(event))
    // Emit the same 1800 lines in a single command so console loop overhead
    // cannot consume the separate 900 ms timeout test's budget.
    const outputFile = join(stateDir, 'long-output.txt')
    writeFileSync(outputFile, Array.from({ length: 1800 }, (_, i) => `line-${i + 1}-0123456789\r\n`).join(''))
    const long = `type ${quote(outputFile)}`
    const steps = [
      { id: 'pass', name: '通过', command: 'echo ALL_GOOD' },
      { id: 'long', name: '长输出', command: long },
      { id: 'fail', name: '失败', command: 'echo boom 1>&2 & exit /b 3' },
    ]
    studio.svc.saveVerification(P, steps, false, true, repo)
    for (const step of steps) {
      await studio.svc.runVerification({ projectId: P, cwd: repo, stepId: step.id, expectedCommand: step.command })
      await settled(studio.svc, steps.indexOf(step) + 1)
    }
    // Cancelled.
    studio.svc.saveVerification(P, [...steps, { id: 'slow', name: '慢', command: 'ping -n 8 127.0.0.1 >nul' }], false, true, repo)
    const running = studio.svc.runVerification({ projectId: P, cwd: repo, stepId: 'slow', expectedCommand: 'ping -n 8 127.0.0.1 >nul' })
    const started = await waitFor(() => events.find((event) => event.type === 'started' && event.stepId === 'slow'), 'slow started')
    await studio.svc.cancelVerification(started.type === 'started' ? started.runId : '')
    await running
    // Timed out.
    await studio.svc.runVerification({ projectId: P, cwd: repo, stepId: 'slow', expectedCommand: 'ping -n 8 127.0.0.1 >nul' })
    await settled(studio.svc, 5)
    // Rejected: an automatic run of a group that was not approved for automatic use.
    studio.svc.saveVerification(P, [{ id: 'r', name: '未授权', command: 'echo nope' }], true, false, repo)
    await studio.svc.runAutomaticTurn({ projectId: P, cwd: repo, threadId: 't', turnId: 'turn-r', outcome: 'success' })
    const snapshot = await studio.svc.refreshVerification(P)
    const byStep = new Map(snapshot.results.map((result) => [result.stepId, result]))
    const statuses = [byStep.get('pass')!.status, byStep.get('long')!.status, byStep.get('fail')!.status, ...snapshot.results.filter((result) => result.stepId === 'slow').map((result) => result.status), byStep.get('r')!.status]
    const longResult = byStep.get('long')!
    const finished = events.filter((event) => event.type === 'finished').length
    const sawRunning = (await studio.svc.verification('p')).running
    assertMetric('B2.7', 'results.endStates', ['passed', 'passed', 'failed', 'timed-out', 'cancelled', 'rejected'], statuses)
    assertMetric('B2.7', 'results.longOutputBounded', { truncated: true, keptAtMost: 20_000, exitCodeOfFailure: 3, summaries: true }, { truncated: longResult.outputTruncated, keptAtMost: longResult.output.length <= 20_000 ? 20_000 : longResult.output.length, exitCodeOfFailure: byStep.get('fail')!.exitCode, summaries: [byStep.get('fail')!.summary, byStep.get('r')!.summary].every((summary) => summary.length > 0) })
    assertMetric('B2.7', 'results.liveEvents', { finishedEvents: 6, outputEvents: true, runningAfter: 0 }, { finishedEvents: finished, outputEvents: events.filter((event) => event.type === 'output').length > 0, runningAfter: sawRunning.length })
    note('B2.7', 'results.details', { summaries: snapshot.results.map((result) => `${result.stepId}: ${result.summary}`), longOutputLength: longResult.output.length, failedSummary: byStep.get('fail')!.summary, rejectedSummary: byStep.get('r')!.summary })
  }, 120_000)
})

describe('B2.8 regression matrix', () => {
  it('B2.8/1 every branch of the matrix is exercised with a real decision in this one test', async () => {
    const stateDir = scratch('b28-state')
    const repo = createGitRepo()
    const order = join(stateDir, 'order.txt')
    const attempts: string[] = []
    const studio = openStudio(stateDir, { verificationTimeoutMs: 800, launcherStandin: (command) => { attempts.push(command); return highRiskStandin(command) } })
    const events: VerificationEvent[] = []
    studio.svc.onVerificationEvent((event) => events.push(event))
    const commandsOf = (steps: Array<{ id: string; command: string }>) => steps.map((step) => ({ id: step.id, command: step.command }))
    const measured: Record<string, boolean> = {}

    // Clean configuration, manual run.
    const clean = [{ id: 'a', name: '一', command: append(order, 'a') }, { id: 'b', name: '二', command: append(order, 'b') }, { id: 'c', name: '三', command: append(order, 'c') }]
    studio.svc.saveVerification(P, clean, false, true, repo)
    await studio.svc.runSavedSteps({ projectId: P, cwd: repo, commands: commandsOf(clean) })
    measured.cleanConfigManual = (await settled(studio.svc, 3)).results.filter((result) => result.status === 'passed').length === 3
    // Manual run of the second step only.
    rmSync(order, { force: true })
    await studio.svc.runVerification({ projectId: P, cwd: repo, stepId: 'b', expectedCommand: clean[1]!.command })
    await settled(studio.svc, 3)
    measured.manualSecondStepOnly = JSON.stringify(readAll(order)) === JSON.stringify(['b'])
    // Step order.
    rmSync(order, { force: true })
    await studio.svc.runSavedSteps({ projectId: P, cwd: repo, commands: commandsOf(clean) })
    measured.orderKept = JSON.stringify(readAll(order)) === JSON.stringify(['a', 'b', 'c'])
    // Configuration change invalidates the approval; re-approval makes it current again.
    studio.svc.saveVerification(P, clean, true, true, repo)
    studio.svc.saveVerification(P, [clean[0]!, clean[1]!, { id: 'c', name: '三', command: append(order, 'changed') }], true, false, repo)
    const afterChange = await studio.svc.verification(P)
    studio.svc.saveVerification(P, [clean[0]!, clean[1]!, { id: 'c', name: '三', command: append(order, 'changed') }], true, true, repo)
    const afterReapproval = await studio.svc.verification(P)
    measured.reapprovedAfterChange = afterChange.config.approvalCurrent === false && afterChange.config.approvalNote !== null && afterReapproval.config.approvalCurrent === true && afterReapproval.config.approvalNote === null
    // Background turn on a clean workspace and on an unchanged one; the same turn twice.
    const background = await studio.svc.runAutomaticTurn({ projectId: P, cwd: repo, threadId: 't', turnId: 'turn-bg', outcome: 'success' })
    rmSync(order, { force: true })
    const zeroChange = await studio.svc.runAutomaticTurn({ projectId: P, cwd: repo, threadId: 't', turnId: 'turn-zero', outcome: 'success' })
    const duplicate = await studio.svc.runAutomaticTurn({ projectId: P, cwd: repo, threadId: 't', turnId: 'turn-zero', outcome: 'success' })
    const stopped = await studio.svc.runAutomaticTurn({ projectId: P, cwd: repo, threadId: 't', turnId: 'turn-stopped', outcome: 'aborted' })
    measured.backgroundTurn = background.started === true
    measured.zeroChangeTurn = zeroChange.started === true
    measured.duplicateEndEvent = duplicate.started === false && stopped.started === false
    // Wrong directory, unregistered sub-directory.
    const other = createGitRepo()
    mkdirSync(join(repo, 'nested'), { recursive: true })
    let registered = [repo]
    const scoped = openStudio(stateDir, { projectRoots: () => registered, launcherStandin: (command) => { attempts.push(command); return highRiskStandin(command) } })
    const wrongDirectory = await scoped.svc.runVerification({ projectId: P, cwd: other, stepId: 'a', expectedCommand: clean[0]!.command })
    const subDirectory = await scoped.svc.runVerification({ projectId: P, cwd: join(repo, 'nested'), stepId: 'a', expectedCommand: clean[0]!.command })
    measured.wrongDirectory = wrongDirectory.started === false && (wrongDirectory.reason ?? '').length > 0
    measured.unregisteredSubdirectory = subDirectory.started === false && (subDirectory.reason ?? '').length > 0
    registered = [repo, join(repo, 'nested')]
    // Not enabled, readonly, high risk automatic and manual without its own confirmation.
    studio.svc.saveVerification(P, clean, false, true, repo)
    const notEnabled = await studio.svc.runAutomaticTurn({ projectId: P, cwd: repo, threadId: 't', turnId: 'turn-off', outcome: 'success' })
    studio.setTrust('readonly')
    const readonlyRefusal = await studio.svc.runVerification({ projectId: P, cwd: repo, stepId: 'a', expectedCommand: clean[0]!.command })
    studio.setTrust('approval')
    studio.svc.saveVerification(P, [{ id: 'h', name: '危险', command: 'git branch -D x' }], true, true, repo)
    const highRiskAutomatic = await studio.svc.runAutomaticTurn({ projectId: P, cwd: repo, threadId: 't', turnId: 'turn-high', outcome: 'success' })
    const highRiskManual = await studio.svc.runVerification({ projectId: P, cwd: repo, stepId: 'h', expectedCommand: 'git branch -D x', acknowledgedHighRisk: true })
    const requestsBefore = attempts.length
    measured.notEnabled = notEnabled.started === false
    measured.readonlyRefusesWrite = readonlyRefusal.started === false
    measured.highRiskAutomatic = highRiskAutomatic.started === false
    measured.highRiskManualWithoutConfirmation = highRiskManual.started === false && attempts.length === requestsBefore
    // Non-zero exit, timeout, cancel.
    const chain = [{ id: 'ok', name: '过', command: append(order, 'ok') }, { id: 'bad', name: '败', command: 'exit /b 5' }, { id: 'never', name: '不跑', command: append(order, 'never') }]
    studio.svc.saveVerification(P, chain, false, true, repo)
    rmSync(order, { force: true })
    const chained = await studio.svc.runSavedSteps({ projectId: P, cwd: repo, commands: commandsOf(chain) })
    measured.nonZeroExit = chained.steps.map((step) => step.status).join(',') === 'passed,failed,not-run' && chained.steps[1]!.exitCode === 5 && readAll(order).join(',') === 'ok'
    const slow = [{ id: 'slow', name: '慢', command: 'ping -n 5 127.0.0.1 >nul' }]
    studio.svc.saveVerification(P, slow, false, true, repo)
    await studio.svc.runVerification({ projectId: P, cwd: repo, stepId: 'slow', expectedCommand: slow[0]!.command })
    const timedOut = await settled(studio.svc, 8)
    note('B2.8', 'matrix.timeoutDebug', { newest: timedOut.results.slice(0, 4).map((result) => `${result.stepId}:${result.status}:${result.id.slice(0, 8)}`), startedSlow: events.filter((event) => event.type === 'started' && event.stepId === 'slow').map((event) => (event.type === 'started' ? event.runId.slice(0, 8) : '')), launches: studio.launches.length })
    // Cancel is checked on its own service instance with a longer run limit so the 800 ms timeout of
    // the timeout branch above can never win the race against the cancel request on a loaded machine.
    const cancelStudio = openStudio(scratch('b28-cancel'), { verificationTimeoutMs: 15_000 })
    cancelStudio.svc.saveVerification(P, slow, false, true, repo)
    const cancelRun = await cancelStudio.svc.runVerification({ projectId: P, cwd: repo, stepId: 'slow', expectedCommand: slow[0]!.command })
    if (cancelRun.started && cancelRun.runId) await cancelStudio.svc.cancelVerification(cancelRun.runId)
    const cancelled = await settled(cancelStudio.svc, 1)
    measured.timeout = timedOut.results[0]!.status === 'timed-out'
    measured.cancel = cancelled.results[0]!.status === 'cancelled'
    // Restart keeps the saved order.
    const reopened = openStudio(stateDir)
    measured.restartKeepsOrder = JSON.stringify((await reopened.svc.verification(P)).config.steps.map((step) => step.id)) === JSON.stringify(['slow'])

    assertMetric('B2.8', 'matrix.branchesNotCovered', [], Object.entries(measured).filter(([, covered]) => !covered).map(([name]) => name))
    note('B2.8', 'matrix.branches', { measured, attempts, wrongDirectoryReason: wrongDirectory.reason, subDirectoryReason: subDirectory.reason, notEnabledReason: notEnabled.reason, readonlyReason: readonlyRefusal.reason, highRiskAutomaticReason: highRiskAutomatic.reason, highRiskManualReason: highRiskManual.reason })
    rmSync(other, { recursive: true, force: true })
  }, 120_000)

  it('B2.8/2 the timeout path really reclaims the process tree; B2.8/3 the short limit uses the same path', async () => {
    const stateDir = scratch('b28-state')
    const repo = createGitRepo()
    const late = join(stateDir, 'late.txt')
    const studio = openStudio(stateDir, { verificationTimeoutMs: 800 })
    // 8 seconds of work with an 800 ms limit: a surviving process would write LATE about 7 s later.
    studio.svc.saveVerification(P, [{ id: 'slow', name: '慢', command: `ping -n 9 127.0.0.1 >nul & ${append(late, 'LATE')}` }], false, true, repo)
    const began = Date.now()
    await studio.svc.runVerification({ projectId: P, cwd: repo, stepId: 'slow', expectedCommand: `ping -n 9 127.0.0.1 >nul & ${append(late, 'LATE')}` })
    const snapshot = await settled(studio.svc, 1)
    const waited = Date.now() - began
    await new Promise((done) => setTimeout(done, 9_000 - waited))
    assertMetric('B2.8', 'timeout.resultStatus', 'timed-out', snapshot.results[0]!.status)
    assertMetric('B2.8', 'timeout.processTreeReclaimed', [], readAll(late))
    note('B2.8', 'timeout.scope', { limitMs: 800, waitedMs: Date.now() - began, productionLimitMs: 600_000, productionWaitExecuted: false, path: 'TerminalService.start(cwd, command, limit) → timer → stop() → killProcessTree, identical to the 10-minute production limit' })
  }, 60_000)
})

describe('Explicit verification plans', () => {
  it('runs the selected subset in saved order and rejects stale or empty selections before launch', async () => {
    const state = scratch('plan')
    const repo = createGitRepo()
    const studio = openStudio(state, { projectRoots: () => [repo] })
    const marker = join(state, 'steps.txt')
    const commands = ['first', 'skip', 'last'].map(id => ({ id, name: id, command: append(marker, id) }))
    studio.svc.saveVerification(P, commands, false, false, repo)
    const run = (selectedIds: string[], steps = commands) =>
      studio.svc.runSavedSteps({ projectId: P, cwd: repo, commands: steps, selectedIds })
    const denied = await Promise.all([run([]), run(['unknown']), run(['first', 'first']),
      run(['first'], [...commands].reverse()), run(['first'], commands.map(c => c.id === 'last' ? { ...c, command: 'echo stale' } : c))])
    assertMetric('C3.3', 'plan.badSelections', { accepted: 0, launches: 0 }, {
      accepted: denied.filter(result => result.ok).length, launches: studio.launches.length,
    })
    const outcome = await run(['last', 'first'])
    assertMetric('C3.3', 'plan.selectedOnly', { ok: true, order: ['first', 'last'], count: 2 }, {
      ok: outcome.ok, order: readAll(marker), count: studio.launches.length,
    })
  }, 60000)
})

it('rechecks saved commands and project membership after asynchronous workspace preparation', async () => {
  const state = scratch('prepare')
  const repo = createGitRepo()
  let roots = [repo]
  const studio = openStudio(state, { projectRoots: () => roots })
  const save = (command: string) => studio.svc.saveVerification(P, [{ id: 's', name: '检查', command }], true, true, repo)
  const run = () => studio.svc.runVerification({ projectId: P, cwd: repo, stepId: 's' })
  save('echo A')
  const replaced = run()
  save('echo B')
  const first = await replaced
  const removed = run()
  roots = []
  const second = await removed
  assertMetric('B2.5', 'prepare.ownershipAndCommand', [false, false, 0], [first.started, second.started, studio.launches.length])
}, 30000)
