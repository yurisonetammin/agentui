/**
 * Round 4 — B3.1–B3.4: the baseline of a real turn is on disk before the prompt leaves the app,
 * manual snapshots and turn checkpoints are kept apart and survive a restart, source retention is an
 * explicit per-project choice, and nothing is restored without a preview bound to one confirmation.
 *
 * Temporary Git repositories only. Real turns go through the real RuntimeManager with the production
 * turn hooks and the controllable engine, which writes the moment it receives the prompt.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, it } from 'vitest'
import type { CheckpointDetailView, CheckpointListView, RestoreOutcome, RestorePreview } from '../src/shared/studio-contract'
import { sha256 } from '../electron/main/studio-writes'
import { assertMetric, note } from './support/metrics'
import { createGitRepo, git, lockFile, objectPath, openManager, openStudio, put, read, scratch, text, waitFor, type OpenStudio } from './support/studio-harness'

const P = 'p'

interface Previewed {
  preview: RestorePreview
  outcome: RestoreOutcome
}

/** Preview, then restore exactly what was previewed. */
async function restore(svc: OpenStudio['svc'], input: { id: string; selected: string[]; confirmDeletes?: string[]; unsavedPaths?: string[]; token?: string }): Promise<Previewed> {
  const preview = await svc.previewRestore({ projectId: P, id: input.id, selected: input.selected, confirmDeletes: input.confirmDeletes ?? [], unsavedPaths: input.unsavedPaths ?? [] })
  const outcome = await svc.restoreCheckpoint({ projectId: P, id: input.id, selected: input.selected, token: input.token ?? preview.token, confirmDeletes: input.confirmDeletes ?? [], unsavedPaths: input.unsavedPaths ?? [] })
  return { preview, outcome }
}

const only = (studio: OpenStudio): CheckpointListView => {
  const list = studio.svc.listCheckpoints(P)
  if (list.length !== 1) throw new Error(`expected exactly one checkpoint, found ${list.length}`)
  return list[0]!
}

const bytesOf = (stateDir: string, id: string, rel: string): Buffer | null => {
  const file = objectPath(stateDir, id, rel)
  return existsSync(file) ? readFileSync(file) : null
}

const detailOf = (studio: OpenStudio, id: string): CheckpointDetailView => studio.svc.checkpointDetail(id, P)

const decisionFor = (app: Awaited<ReturnType<typeof openManager>>, turnId: string) =>
  waitFor(() => app.hooks.records().find((record) => record.turnId === turnId && (record.event === 'verification-started' || record.event === 'verification-skipped')), 'verification decision')

const engineLog = (stateDir: string) =>
  readFileSync(join(stateDir, 'qa-engine.log'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as { event: string; at: string; [key: string]: unknown })

describe('B3.1 baseline of a real turn', () => {
  afterEach(() => {
    delete process.env.AGENTUI_QA_ENGINE_LOG
  })

  it('B3.1/1 and B3.1/2 the prompt waits for the baseline even when the capture is slow; the engine writes at once', async () => {
    const stateDir = scratch('b31-state')
    const repo = createGitRepo({ 'README.md': '1\n' })
    put(repo, 'README.md', '2\n')
    // A slow capture (700 ms) stands for a large working tree. The engine itself is not slowed down.
    const studio = openStudio(stateDir, { captureDelayMs: 700 })
    studio.svc.setCheckpointSource(P, true)
    process.env.AGENTUI_QA_ENGINE_LOG = join(stateDir, 'qa-engine.log')
    const app = await openManager({ repo, svc: studio.svc, stateDir })
    const sentAt = Date.now()
    await app.manager.sendPrompt({ threadId: 't1', message: 'BASELINE [[QA write README.md 3\\n]]' })
    const sendResolvedAfter = Date.now() - sentAt
    const ended = await app.nextTurnEnd(0)
    await decisionFor(app, ended.turnId)
    const checkpoint = only(studio)
    const detail = detailOf(studio, checkpoint.id)
    const record = detail.files.find((file) => file.path === 'README.md')!
    const beforeBytes = bytesOf(stateDir, checkpoint.id, 'README.md')!
    const afterBytes = read(repo, 'README.md')
    const log = engineLog(stateDir)
    const receivedAt = Date.parse(log.find((line) => line.event === 'received' && String(line.message).startsWith('BASELINE'))!.at)
    const wroteAt = Date.parse(log.find((line) => line.event === 'wrote')!.at)
    const hooks = app.hooks.records()
    const baselineReadyAt = hooks.find((entry) => entry.event === 'baseline-ready')!.at
    const promptReleasedAt = hooks.find((entry) => entry.event === 'prompt-released')!.at
    // Restore to the user's version.
    const { outcome } = await restore(studio.svc, { id: checkpoint.id, selected: ['README.md'] })
    const restoredBytes = read(repo, 'README.md')
    assertMetric('B3.1', 'checkpoint.beforeAfterRestore', ['2', '3', '2'], [beforeBytes.toString('utf8').trim(), afterBytes.toString('utf8').trim(), restoredBytes.toString('utf8').trim()])
    assertMetric('B3.1', 'baseline.recordedVersions', { before: sha256(Buffer.from('2\n')), after: sha256(Buffer.from('3\n')) }, { before: record.before.sha256, after: record.after.sha256 })
    assertMetric('B3.1', 'baseline.sendWaitedForBaseline', 700, sendResolvedAfter, 'gte')
    assertMetric('B3.1', 'baseline.order', true, baselineReadyAt <= promptReleasedAt && promptReleasedAt <= receivedAt && receivedAt <= wroteAt && wroteAt <= detail.endedAt! && detail.baselineReadyAt! <= detail.promptSentAt!)
    note('B3.1', 'baseline.timeline', { baselineReadyAt, promptReleasedAt, promptSentAt: detail.promptSentAt, engineReceivedAt: receivedAt, engineWroteAt: wroteAt, turnEndedAt: detail.endedAt, restoreOk: outcome.ok })
    // The user deletes and rebuilds the file afterwards: the restore must not touch that newer file.
    rmSync(join(repo, 'README.md'))
    put(repo, 'README.md', 'REBUILT BY USER\n')
    const rebuilt = await restore(studio.svc, { id: checkpoint.id, selected: ['README.md'] })
    assertMetric('B3.1', 'baseline.userRebuildRefused', { ok: false, writes: 0, file: 'REBUILT BY USER' }, { ok: rebuilt.outcome.ok, writes: rebuilt.outcome.results.filter((step) => step.status === 'done').length, file: text(repo, 'README.md').trim() })
    note('B3.1', 'baseline.userRebuildReason', { actions: rebuilt.preview.entries.map((entry) => `${entry.path}:${entry.action}:${entry.reason ?? ''}`), reason: rebuilt.outcome.reason ?? null })
    await app.stop()
  }, 90_000)

  it('B3.1/1 without retention, or when the capture fails, nothing claims a baseline', async () => {
    const stateDir = scratch('b31-state')
    const repo = createGitRepo()
    const studio = openStudio(stateDir)
    studio.svc.setCheckpointSource(P, false)
    process.env.AGENTUI_QA_ENGINE_LOG = join(stateDir, 'qa-engine.log')
    const app = await openManager({ repo, svc: studio.svc, stateDir })
    await app.manager.sendPrompt({ threadId: 't1', message: 'NO-RETENTION [[QA reply =none=]]' })
    const first = await app.nextTurnEnd(0)
    const refused = app.hooks.records().find((entry) => entry.turnId === first.turnId && entry.event === 'baseline-failed')
    studio.svc.setCheckpointSource(P, true)
    // A directory that is not a Git workspace cannot be captured.
    const plain = scratch('b31-plain')
    const failed = await studio.svc.beginTurnCheckpoint({ projectId: P, cwd: plain, threadId: 't2', turnId: 'turn-plain' })
    await studio.svc.finishOpenTurn('turn-plain')
    const listed = studio.svc.listCheckpoints(P)
    assertMetric('B3.1', 'baseline.absentIsStated', { hookEvent: 'baseline-failed', captured: false, listed: 0 }, { hookEvent: refused?.event ?? 'none', captured: failed.ok, listed: listed.length })
    note('B3.1', 'baseline.absentReasons', { withoutRetention: refused?.detail ?? null, failedCapture: failed.ok ? null : failed.reason })
    await app.stop()
  }, 60_000)
})

describe('B3.2 snapshot kinds and records across restarts', () => {
  it('B3.2/1 a manual snapshot traces clean and modified files alike back to the saved bytes', async () => {
    const stateDir = scratch('b32-state')
    const repo = createGitRepo({ 'clean.txt': 'CLEAN-1\n', 'staged.txt': 'STAGED-1\n', 'unstaged.txt': 'UNSTAGED-1\n' })
    put(repo, 'staged.txt', 'STAGED-2\n')
    git(repo, ['add', 'staged.txt'])
    put(repo, 'unstaged.txt', 'UNSTAGED-2\n')
    put(repo, 'untracked.txt', 'UNTRACKED\n')
    const studio = openStudio(stateDir)
    studio.svc.setCheckpointSource(P, true)
    const kept = await studio.svc.captureCheckpoint({ projectId: P, cwd: repo, threadId: 't-manual' })
    if (!kept.ok) throw new Error(kept.reason)
    // Every file changes afterwards, including the one that was clean when the snapshot was taken.
    for (const rel of ['clean.txt', 'staged.txt', 'unstaged.txt', 'untracked.txt']) put(repo, rel, `LATER ${rel}\n`)
    git(repo, ['add', 'clean.txt'])
    const detail = detailOf(studio, kept.id)
    const origins = Object.fromEntries(detail.files.filter((file) => file.path.endsWith('.txt')).map((file) => [file.path, file.origin]))
    const { outcome } = await restore(studio.svc, { id: kept.id, selected: ['clean.txt', 'staged.txt', 'unstaged.txt', 'untracked.txt'] })
    const restored = Object.fromEntries(['clean.txt', 'staged.txt', 'unstaged.txt', 'untracked.txt'].map((rel) => [rel, text(repo, rel)]))
    assertMetric('B3.2', 'snapshot.originsAtSave', { 'clean.txt': 'clean', 'staged.txt': 'staged', 'unstaged.txt': 'unstaged', 'untracked.txt': 'untracked' }, origins)
    // A manual snapshot keeps the working tree as it was saved: the staged and the unstaged bytes, not HEAD.
    assertMetric('B3.2', 'snapshot.restoredToSavedBytes', { ok: true, 'clean.txt': 'CLEAN-1\n', 'staged.txt': 'STAGED-2\n', 'unstaged.txt': 'UNSTAGED-2\n', 'untracked.txt': 'UNTRACKED\n' }, { ok: outcome.ok, ...restored })
  }, 60_000)

  it('B3.2/2 manual and turn records stay apart; thread, times, review and verification survive a restart', async () => {
    const stateDir = scratch('b32-state')
    const repo = createGitRepo()
    const studio = openStudio(stateDir)
    studio.svc.setCheckpointSource(P, true)
    const manual = await studio.svc.captureCheckpoint({ projectId: P, cwd: repo, threadId: 't-manual' })
    if (!manual.ok) throw new Error(manual.reason)
    const turned = await studio.svc.beginTurnCheckpoint({ projectId: P, cwd: repo, threadId: 't-turn', turnId: 'turn-1' })
    if (!turned.ok) throw new Error(turned.reason)
    put(repo, 'born.txt', 'born\n')
    await studio.svc.finishOpenTurn('turn-1')
    const list = studio.svc.listCheckpoints(P)
    const turn = list.find((item) => item.turnId === 'turn-1')!
    studio.svc.markCheckpointReview(turn.id, P, 'reviewing')
    put(repo, 'born.txt', 'changed again\n')
    studio.svc.saveVerification(P, [{ id: 'v', name: '验证', command: 'echo ok' }], false, true, repo)
    await studio.svc.runVerification({ projectId: P, cwd: repo, stepId: 'v', expectedCommand: 'echo ok', turnId: 'turn-1' })
    await waitFor(() => studio.svc.listCheckpoints(P).find((item) => item.id === turn.id), 'checkpoint')
    await waitFor(async () => ((await studio.svc.verification(P)).running.length === 0 ? true : null), 'verification')
    // Restart.
    const reopened = openStudio(stateDir)
    await reopened.svc.ready
    const afterRestart = reopened.svc.listCheckpoints(P)
    const manualAfter = afterRestart.find((item) => item.id === manual.id)!
    const turnAfter = afterRestart.find((item) => item.id === turn.id)!
    const turnDetail = reopened.svc.checkpointDetail(turn.id, P)
    assertMetric('B3.2', 'records.kindsApart', { manual: 'manual', turn: 'worktree' }, { manual: manualAfter.baseline, turn: turnAfter.baseline })
    assertMetric('B3.2', 'records.linksAfterRestart', { manualThread: 't-manual', turnThread: 't-turn', turnId: 'turn-1', hasTimes: true, review: 'reviewing', verification: 'passed', runIds: 1 }, { manualThread: manualAfter.threadId, turnThread: turnAfter.threadId, turnId: turnAfter.turnId, hasTimes: Boolean(turnAfter.createdAt && turnAfter.endedAt && turnAfter.baselineReadyAt), review: turnDetail.review, verification: turnDetail.verification, runIds: turnDetail.verificationRunIds.length })
    assertMetric('B3.2', 'records.openTurnClosedByRestart', true, turnDetail.interrupted === false && turnAfter.state === 'closed')
  }, 60_000)

  it('B3.2/3 restore is exact to bytes and existence; a record without a trusted baseline is view-only', async () => {
    const stateDir = scratch('b32-state')
    const repo = createGitRepo({ 'crlf.txt': 'line1\r\nline2\r\n', 'empty.txt': '', '中文 文件名.txt': '中文内容\n', 'gone.txt': 'to be deleted\n' })
    const studio = openStudio(stateDir)
    studio.svc.setCheckpointSource(P, true)
    const kept = await studio.svc.captureCheckpoint({ projectId: P, cwd: repo })
    if (!kept.ok) throw new Error(kept.reason)
    // Modified after the snapshot, in every way that matters for bytes and existence.
    put(repo, 'crlf.txt', 'line1\nline2\n')
    put(repo, 'empty.txt', 'no longer empty\n')
    rmSync(join(repo, 'gone.txt'))
    put(repo, 'born.txt', 'created later\n')
    const selected = ['crlf.txt', 'empty.txt', '中文 文件名.txt', 'gone.txt', 'born.txt']
    const preview = await studio.svc.previewRestore({ projectId: P, id: kept.id, selected })
    const actions = Object.fromEntries(preview.entries.map((entry) => [entry.path, entry.action]))
    // Without the separate confirmation for the deletion, the deletion is blocked and the whole group is refused.
    const refused = await studio.svc.restoreCheckpoint({ projectId: P, id: kept.id, selected, token: preview.token, confirmDeletes: [] })
    const afterRefusal = { bornStillThere: existsSync(join(repo, 'born.txt')), crlfUnchanged: text(repo, 'crlf.txt') }
    const confirmed = await studio.svc.previewRestore({ projectId: P, id: kept.id, selected, confirmDeletes: ['born.txt'] })
    const confirmedActions = Object.fromEntries(confirmed.entries.map((entry) => [entry.path, entry.action]))
    const outcome = await studio.svc.restoreCheckpoint({ projectId: P, id: kept.id, selected, token: confirmed.token, confirmDeletes: ['born.txt'] })
    // gone.txt existed at the snapshot and was deleted afterwards: the restore brings its exact bytes back.
    const state = { crlf: read(repo, 'crlf.txt').equals(Buffer.from('line1\r\nline2\r\n', 'utf8')), empty: read(repo, 'empty.txt').length === 0, unicode: text(repo, '中文 文件名.txt'), deletedAfterSnapshotBack: existsSync(join(repo, 'gone.txt')) && text(repo, 'gone.txt') === 'to be deleted\n', born: !existsSync(join(repo, 'born.txt')) }
    assertMetric('B3.2', 'restore.actions', { 'crlf.txt': 'restore', 'empty.txt': 'restore', '中文 文件名.txt': 'none', 'gone.txt': 'restore', 'born.txt': 'blocked' }, actions)
    assertMetric('B3.2', 'restore.actionsOnceDeletionIsConfirmed', { 'crlf.txt': 'restore', 'empty.txt': 'restore', '中文 文件名.txt': 'none', 'gone.txt': 'restore', 'born.txt': 'delete' }, confirmedActions)
    assertMetric('B3.2', 'restore.deletionNeedsItsOwnConfirmation', { ok: false, bornStillThere: true, crlfUnchanged: 'line1\nline2\n' }, { ok: refused.ok, ...afterRefusal })
    assertMetric('B3.2', 'restore.exactBytesAndExistence', { ok: true, crlf: true, empty: true, unicode: '中文内容\n', deletedAfterSnapshotBack: true, born: true }, { ok: outcome.ok, ...state })
    // A record from the old format has no trusted baseline: it can be listed and read, never written back.
    const legacyDir = join(stateDir, 'checkpoints', '11111111-2222-3333-4444-555555555555')
    mkdirSync(legacyDir, { recursive: true })
    writeFileSync(join(legacyDir, 'manifest.json'), JSON.stringify({ formatVersion: 1, id: '11111111-2222-3333-4444-555555555555', projectId: P, cwd: repo, createdAt: Date.now(), endedAt: Date.now(), files: [{ path: 'crlf.txt', status: 'M', diff: '@@ -1 +1 @@\n-line1\n+changed\n' }] }))
    const reopened = openStudio(stateDir)
    const legacy = reopened.svc.listCheckpoints(P).find((item) => item.id === '11111111-2222-3333-4444-555555555555')!
    const legacyPreview = await reopened.svc.previewRestore({ projectId: P, id: legacy.id, selected: ['crlf.txt'] })
    const legacyOutcome = await reopened.svc.restoreCheckpoint({ projectId: P, id: legacy.id, selected: ['crlf.txt'], token: legacyPreview.token, confirmDeletes: [] })
    assertMetric('B3.2', 'restore.legacyReadOnly', { baseline: 'legacy', restorable: false, readOnlyReason: true, restoreOk: false, fileUntouched: true }, { baseline: legacy.baseline, restorable: legacy.restorable, readOnlyReason: Boolean(legacyPreview.readOnlyReason), restoreOk: legacyOutcome.ok, fileUntouched: read(repo, 'crlf.txt').equals(Buffer.from('line1\r\nline2\r\n', 'utf8')) })
  }, 60_000)
})

describe('B3.3 source retention and object integrity', () => {
  it('B3.3/1 retention off: manual and automatic snapshots add no source copy, and the setting reads the same after a restart', async () => {
    const stateDir = scratch('b33-state')
    const repo = createGitRepo()
    const studio = openStudio(stateDir)
    const policy = studio.svc.setCheckpointSource(P, false)
    const roots = () => (existsSync(join(stateDir, 'checkpoints')) ? readdirSync(join(stateDir, 'checkpoints')).length : 0)
    const before = roots()
    const manual = await studio.svc.captureCheckpoint({ projectId: P, cwd: repo })
    process.env.AGENTUI_QA_ENGINE_LOG = join(stateDir, 'qa-engine.log')
    const app = await openManager({ repo, svc: studio.svc, stateDir })
    await app.manager.sendPrompt({ threadId: 't1', message: 'OFF [[QA write out.txt x\\n]]' })
    const ended = await app.nextTurnEnd(0)
    await decisionFor(app, ended.turnId)
    const after = roots()
    const reopened = openStudio(stateDir)
    const afterRestart = reopened.svc.checkpointPolicy(P)
    assertMetric('B3.3', 'retention.newSourceCopies', 0, after - before)
    assertMetric('B3.3', 'retention.manualRefused', { ok: false, keepSource: false }, { ok: manual.ok, keepSource: policy.keepSource })
    assertMetric('B3.3', 'retention.settingAfterRestart', { keepSource: false, listed: 0 }, { keepSource: afterRestart.keepSource, listed: reopened.svc.listCheckpoints(P).length })
    note('B3.3', 'retention.reasons', { manual: manual.ok ? null : manual.reason, turn: app.hooks.records().find((entry) => entry.event === 'baseline-failed')?.detail ?? null, location: afterRestart.location })
    delete process.env.AGENTUI_QA_ENGINE_LOG
    await app.stop()
  }, 90_000)

  it('B3.3/2 synthetic .env, ignored, oversized, the 401st path, damaged and expired objects', async () => {
    const stateDir = scratch('b33-state')
    const files: Record<string, string> = { 'README.md': '1\n' }
    for (let index = 1; index <= 405; index += 1) files[`bulk/file-${String(index).padStart(4, '0')}.txt`] = `f${index}\n`
    const repo = createGitRepo(files)
    put(repo, '.gitignore', 'ignored/\n')
    git(repo, ['add', '.gitignore'])
    git(repo, ['commit', '-m', 'ignore'])
    put(repo, 'ignored/secret.txt', 'IGNORED-CONTENT\n')
    put(repo, '.env', 'QA_SYNTHETIC_TOKEN=not-a-real-secret\n')
    put(repo, 'big.bin', 'x'.repeat(1024 * 1024 + 1))
    const studio = openStudio(stateDir)
    studio.svc.setCheckpointSource(P, true)
    const kept = await studio.svc.captureCheckpoint({ projectId: P, cwd: repo })
    if (!kept.ok) throw new Error(kept.reason)
    const detail = detailOf(studio, kept.id)
    const byPath = new Map(detail.files.map((file) => [file.path, file]))
    const env = byPath.get('.env')
    const big = byPath.get('big.bin')
    const last = byPath.get('bulk/file-0405.txt')
    // Damage the stored object of one bulk file and remove the object of another.
    writeFileSync(objectPath(stateDir, kept.id, 'bulk/file-0001.txt'), 'BROKEN_OBJECT')
    rmSync(objectPath(stateDir, kept.id, 'bulk/file-0002.txt'))
    for (const rel of ['bulk/file-0001.txt', 'bulk/file-0002.txt', 'bulk/file-0003.txt', '.env', 'big.bin']) put(repo, rel, `LATER ${rel}\n`)
    put(repo, '.env', 'QA_SYNTHETIC_TOKEN=still-not-a-real-secret\n')
    const selected = ['bulk/file-0001.txt', 'bulk/file-0002.txt', 'bulk/file-0003.txt', '.env', 'big.bin']
    const damaged = await restore(studio.svc, { id: kept.id, selected })
    const untouched = ['bulk/file-0001.txt', 'bulk/file-0002.txt', 'bulk/file-0003.txt'].every((rel) => text(repo, rel) === `LATER ${rel}\n`)
    // Expiry: keeping one turn checkpoint removes the older ones; a manual snapshot is never pruned.
    for (let round = 1; round <= 3; round += 1) {
      const turn = await studio.svc.beginTurnCheckpoint({ projectId: P, cwd: repo, threadId: 't', turnId: `turn-${round}` })
      if (!turn.ok) throw new Error(turn.reason)
      await studio.svc.finishOpenTurn(`turn-${round}`)
    }
    const pruned = studio.svc.pruneTurnCheckpoints(P, 1)
    const remaining = studio.svc.listCheckpoints(P)
    assertMetric('B3.3', 'objects.envListedWithReasonAndNoCopy', { listed: true, reason: true, noCopy: true }, { listed: Boolean(env), reason: Boolean(env?.skipped), noCopy: bytesOf(stateDir, kept.id, '.env') === null })
    assertMetric('B3.3', 'objects.ignoredNotListed', [false, true], [byPath.has('ignored/secret.txt'), !readFileSync(join(stateDir, 'studio.json'), 'utf8').includes('IGNORED-CONTENT')])
    assertMetric('B3.3', 'objects.oversizedSkipped', { listed: true, reason: true, noCopy: true }, { listed: Boolean(big), reason: Boolean(big?.skipped), noCopy: bytesOf(stateDir, kept.id, 'big.bin') === null })
    assertMetric('B3.3', 'objects.path405Kept', { captured: true, bytes: 'f405\n' }, { captured: last?.before.presence === 'bytes', bytes: bytesOf(stateDir, kept.id, 'bulk/file-0405.txt')?.toString('utf8') ?? null })
    assertMetric('B3.3', 'objects.damagedRefused', { ok: false, untouched: true }, { ok: damaged.outcome.ok, untouched })
    assertMetric('B3.3', 'objects.expiredPrunedManualKept', { removed: 2, turnLeft: 1, manualLeft: 1 }, { removed: pruned.removed, turnLeft: remaining.filter((item) => item.baseline === 'worktree').length, manualLeft: remaining.filter((item) => item.baseline === 'manual').length })
    note('B3.3', 'objects.reasons', { env: env?.skipped ?? null, big: big?.skipped ?? null, damaged: damaged.outcome.report, stats: detail.files.reduce((acc, file) => ({ ...acc, [file.before.presence]: (acc[file.before.presence] ?? 0) + 1 }), {} as Record<string, number>) })
  }, 120_000)

  it('B3.3/3 one retention decision for manual, automatic and in-flight turns, with an audit and a per-project cleanup', async () => {
    const stateDir = scratch('b33-state')
    const repoA = createGitRepo()
    const repoB = createGitRepo()
    let registered = [repoA, repoB]
    const studio = openStudio(stateDir, { projectRoots: () => registered })
    studio.svc.setCheckpointSource('a', true)
    studio.svc.setCheckpointSource('b', false)
    // An in-flight turn of project A when retention is switched off.
    const open = await studio.svc.beginTurnCheckpoint({ projectId: 'a', cwd: repoA, threadId: 't-a', turnId: 'turn-open' })
    studio.svc.setCheckpointSource('a', false)
    put(repoA, 'after.txt', 'written during the turn\n')
    const closed = await studio.svc.finishOpenTurn('turn-open')
    const next = await studio.svc.beginTurnCheckpoint({ projectId: 'a', cwd: repoA, threadId: 't-a', turnId: 'turn-next' })
    const manualB = await studio.svc.captureCheckpoint({ projectId: 'b', cwd: repoB })
    const policyA = studio.svc.checkpointPolicy('a')
    const policyB = studio.svc.checkpointPolicy('b')
    const audit = studio.svc.storageInfo()
    const cleared = studio.svc.clearProjectData('a')
    assertMetric('B3.3', 'decision.inFlightTurnKeepsItsRecord', { opened: true, closed: true, restorable: true }, { opened: open.ok, closed: Boolean(closed), restorable: closed?.restorable ?? false })
    assertMetric('B3.3', 'decision.afterSwitchOff', { nextTurn: false, manualB: false, keepA: false, keepB: false }, { nextTurn: next.ok, manualB: manualB.ok, keepA: policyA.keepSource, keepB: policyB.keepSource })
    assertMetric('B3.3', 'decision.auditAndCleanup', { insideStateDir: true, clearedCheckpoints: 1, leftA: 0 }, { insideStateDir: audit.checkpoints.startsWith(stateDir), clearedCheckpoints: cleared.removed.checkpoints, leftA: studio.svc.listCheckpoints('a').length })
    note('B3.3', 'decision.policy', { a: policyA, b: policyB, storage: audit })
  }, 60_000)
})

describe('B3.4 preview and confirmation before a restore', () => {
  const setup = () => {
    const stateDir = scratch('b34-state')
    const repo = createGitRepo({ 'a.txt': 'SAVED-A\n', 'b.txt': 'SAVED-B\n' })
    const studio = openStudio(stateDir)
    studio.svc.setCheckpointSource(P, true)
    return { stateDir, repo, studio }
  }

  it('B3.4/1 a manual and a turn checkpoint both show the real difference first and need one confirmation of that plan', async () => {
    const { stateDir, repo, studio } = setup()
    const manual = await studio.svc.captureCheckpoint({ projectId: P, cwd: repo, threadId: 't' })
    if (!manual.ok) throw new Error(manual.reason)
    put(repo, 'a.txt', 'USER EDIT 1\n')
    put(repo, 'b.txt', 'USER EDIT 2\n')
    const manualPreview = await studio.svc.previewRestore({ projectId: P, id: manual.id, selected: ['a.txt', 'b.txt'] })
    const manualText = studio.svc.checkpointEntryPreview(manual.id, P, 'a.txt')
    const turn = await studio.svc.beginTurnCheckpoint({ projectId: P, cwd: repo, threadId: 't', turnId: 'turn-1' })
    if (!turn.ok) throw new Error(turn.reason)
    put(repo, 'a.txt', 'TURN RESULT\n')
    rmSync(join(repo, 'b.txt'))
    put(repo, 'born.txt', 'born\n')
    await studio.svc.finishOpenTurn('turn-1')
    const turnPreview = await studio.svc.previewRestore({ projectId: P, id: turn.id, selected: ['a.txt', 'b.txt', 'born.txt'], confirmDeletes: ['born.txt'] })
    assertMetric('B3.4', 'preview.manualShowsRealDifference', { token: true, a: 'restore', textBefore: 'SAVED-A\n', textCurrent: 'USER EDIT 1\n' }, { token: manualPreview.token.length === 32, a: manualPreview.entries.find((entry) => entry.path === 'a.txt')!.action, textBefore: manualText.before, textCurrent: manualText.current })
    assertMetric('B3.4', 'preview.turnShowsKinds', { a: 'restore', b: 'restore', born: 'delete' }, Object.fromEntries(turnPreview.entries.map((entry) => [entry.path === 'a.txt' ? 'a' : entry.path === 'b.txt' ? 'b' : 'born', entry.action])))
    // Without the token of a preview nothing is written.
    const noToken = await studio.svc.restoreCheckpoint({ projectId: P, id: turn.id, selected: ['a.txt'], token: 'not-a-preview', confirmDeletes: [] })
    assertMetric('B3.4', 'preview.confirmationRequired', { ok: false, fileUntouched: true }, { ok: noToken.ok, fileUntouched: text(repo, 'a.txt') === 'TURN RESULT\n' })
  }, 60_000)

  it('keeps distinct before and after text on restart and refuses to preview later credentials', async () => {
    const { stateDir, repo, studio } = setup()
    const ids: string[] = []
    for (const turnId of ['one', 'two']) {
      const turn = await studio.svc.beginTurnCheckpoint({ projectId: P, cwd: repo, threadId: 't', turnId })
      if (!turn.ok) throw new Error(turn.reason)
      ids.push(turn.id)
      put(repo, 'a.txt', turnId)
      await studio.svc.finishOpenTurn(turnId)
    }
    put(repo, 'a.txt', 'human')
    const reopened = openStudio(stateDir)
    await reopened.svc.ready
    const read = () => ids.map(id => reopened.svc.checkpointEntryPreview(id, P, 'a.txt'))
    assertMetric('A6.2', 'retained.separateTurns', [['SAVED-A\n','one','human'],['one','two','human']],
      read().map(({ before, after, current }) => [before, after, current]))
    put(repo, 'a.txt', 'token=abcdefgh1234\npassword=abcdefgh1234\n')
    assertMetric('A6.2', 'retained.withholdSensitive', [null,null], read().map(row => row.current))
  }, 30_000)

  it('B3.4/2 cancel, drift, unsaved edits and an unconfirmed deletion write nothing', async () => {
    const { repo, studio } = setup()
    const kept = await studio.svc.captureCheckpoint({ projectId: P, cwd: repo })
    if (!kept.ok) throw new Error(kept.reason)
    put(repo, 'a.txt', 'LATER A\n')
    put(repo, 'b.txt', 'LATER B\n')
    put(repo, 'born.txt', 'born\n')
    const writes = () => studio.svc.listCheckpoints(P).flatMap((item) => item.pendingOps).length
    // 1. The user previews and cancels: no restore call is made at all.
    await studio.svc.previewRestore({ projectId: P, id: kept.id, selected: ['a.txt', 'b.txt'] })
    // 2. Drift after the preview: the file changes before the confirmation.
    const driftPreview = await studio.svc.previewRestore({ projectId: P, id: kept.id, selected: ['a.txt'] })
    put(repo, 'a.txt', 'EVEN LATER\n')
    const drift = await studio.svc.restoreCheckpoint({ projectId: P, id: kept.id, selected: ['a.txt'], token: driftPreview.token, confirmDeletes: [] })
    // 3. The page reports an unsaved edit of the file.
    const unsavedPreview = await studio.svc.previewRestore({ projectId: P, id: kept.id, selected: ['b.txt'], unsavedPaths: ['b.txt'] })
    const unsaved = await studio.svc.restoreCheckpoint({ projectId: P, id: kept.id, selected: ['b.txt'], token: unsavedPreview.token, confirmDeletes: [], unsavedPaths: ['b.txt'] })
    // 4. A deletion that was not confirmed separately.
    const deletePreview = await studio.svc.previewRestore({ projectId: P, id: kept.id, selected: ['born.txt'] })
    const unconfirmed = await studio.svc.restoreCheckpoint({ projectId: P, id: kept.id, selected: ['born.txt'], token: deletePreview.token, confirmDeletes: [] })
    // Steps that reached "done" across every refused attempt: the user cancelled, so there must be none.
    const cancelWrites = [drift, unsaved, unconfirmed].flatMap((one) => one.results.filter((step) => step.status === 'done')).length
    assertMetric('B3.4', 'restore.cancelWrites', 0, cancelWrites)
    assertMetric('B3.4', 'restore.filesUntouched', { a: 'EVEN LATER\n', b: 'LATER B\n', born: true }, { a: text(repo, 'a.txt'), b: text(repo, 'b.txt'), born: existsSync(join(repo, 'born.txt')) })
    assertMetric('B3.4', 'restore.reasonsGiven', [true, true, true], [Boolean(drift.reason), Boolean(unsaved.reason), Boolean(unconfirmed.reason)])
    note('B3.4', 'restore.reasons', { drift: drift.reason ?? null, unsaved: unsavedPreview.entries.map((entry) => entry.reason ?? null), unsavedOutcome: unsaved.reason ?? null, unconfirmed: unconfirmed.reason ?? null, pendingOps: writes() })
  }, 60_000)

  it('B3.4/3 the confirmation is bound to one plan; a used, reused or altered plan writes nothing', async () => {
    const { repo, studio } = setup()
    const kept = await studio.svc.captureCheckpoint({ projectId: P, cwd: repo })
    if (!kept.ok) throw new Error(kept.reason)
    put(repo, 'a.txt', 'LATER A\n')
    const types = readFileSync(join(process.cwd(), 'src/shared/types.ts'), 'utf8')
    const preview = await studio.svc.previewRestore({ projectId: P, id: kept.id, selected: ['a.txt'] })
    const first = await studio.svc.restoreCheckpoint({ projectId: P, id: kept.id, selected: ['a.txt'], token: preview.token, confirmDeletes: [] })
    const reused = await studio.svc.restoreCheckpoint({ projectId: P, id: kept.id, selected: ['a.txt'], token: preview.token, confirmDeletes: [] })
    // The same token must not cover a larger selection.
    put(repo, 'b.txt', 'LATER B\n')
    const widened = await studio.svc.restoreCheckpoint({ projectId: P, id: kept.id, selected: ['a.txt', 'b.txt'], token: preview.token, confirmDeletes: [] })
    assertMetric('B3.4', 'confirm.planUsedOnce', { first: true, reused: false, widened: false, b: 'LATER B\n' }, { first: first.ok, reused: reused.ok, widened: widened.ok, b: text(repo, 'b.txt') })
    assertMetric('B3.4', 'confirm.noAutoOverwriteSwitch', { contractHasConfirmOverwrite: false, serviceHasConfirmOverwrite: false }, { contractHasConfirmOverwrite: /confirmOverwrite/.test(types), serviceHasConfirmOverwrite: /confirmOverwrite/.test(readFileSync(join(process.cwd(), 'electron/main/studio-service.ts'), 'utf8')) })
  }, 60_000)
})

describe('reading failures are not mistaken for absence', () => {
  it('B3.2/3 a file that cannot be read is recorded as read-failed, never as missing or added', async () => {
    const stateDir = scratch('b32-state')
    const repo = createGitRepo({ 'locked.txt': 'LOCKED\n' })
    const studio = openStudio(stateDir)
    studio.svc.setCheckpointSource(P, true)
    const lock = await lockFile(join(repo, 'locked.txt'))
    try {
      const kept = await studio.svc.captureCheckpoint({ projectId: P, cwd: repo })
      const record = kept.ok ? detailOf(studio, kept.id).files.find((file) => file.path === 'locked.txt') : undefined
      assertMetric('B3.2', 'restore.unreadableRecorded', { lockHeld: true, presence: 'read-failed', reason: true, restorable: false }, { lockHeld: lock.locked, presence: record?.before.presence ?? 'none', reason: Boolean(record?.skipped), restorable: kept.ok ? kept.list[0]!.restorable : true })
      const refused = kept.ok ? await restore(studio.svc, { id: kept.id, selected: ['locked.txt'] }) : null
      assertMetric('B3.2', 'restore.unreadableRefused', { ok: false }, { ok: refused?.outcome.ok ?? true })
    } finally {
      await lock.release()
    }
  }, 60_000)
})
