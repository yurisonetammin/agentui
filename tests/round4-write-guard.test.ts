/**
 * Round 4 — W1–W5, B3.5, B3.6: the complete change record, target and path ownership, whole-group
 * pre-flight, mid-write failure and rollback, index protection, undo and restart recovery.
 *
 * Every write goes through the real transaction on temporary Git repositories. Mid-write failures are
 * real OS failures (a held file handle makes the replacement fail), and the restart case kills a real
 * separate Node process after its first write (tests/support/kill-driver.ts).
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, it } from 'vitest'
import { parseNameStatusZ } from '../electron/main/git/git-service'
import { PathGuard, SimulatedCrashError, objectKey, rootLockCount, sha256, withRootLock } from '../electron/main/studio-writes'
import type { OpFaultHooks } from '../electron/main/studio-writes'
import { assertMetric, note } from './support/metrics'
import { changedPaths, createGitRepo, decisionForOf, git, lockFile, lockFileSync, objectPath, openManager, openStudio, put, read, runKillDriver, scratch, text, treeDigest, treeState, type OpenStudio } from './support/studio-harness'

const P = 'p'
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms))
const reasonOf = (result: { ok: boolean; reason?: string }) => (result.ok ? null : result.reason ?? 'refused')

async function restoreOnce(svc: OpenStudio['svc'], id: string, selected: string[], confirmDeletes: string[] = [], unsavedPaths: string[] = []) {
  const preview = await svc.previewRestore({ projectId: P, id, selected, confirmDeletes, unsavedPaths })
  const outcome = await svc.restoreCheckpoint({ projectId: P, id, selected, token: preview.token, confirmDeletes, unsavedPaths })
  return { preview, outcome }
}

/** A manual checkpoint of a few files, then a later edit of every one of them. */
async function snapshotted(files: Record<string, string>, later: Record<string, string>, options: { faults?: OpFaultHooks; projectRoots?: () => string[] } = {}) {
  const stateDir = scratch('w-state')
  const repo = createGitRepo(files)
  const studio = openStudio(stateDir, options)
  studio.svc.setCheckpointSource(P, true)
  const kept = await studio.svc.captureCheckpoint({ projectId: P, cwd: repo })
  if (!kept.ok) throw new Error(kept.reason)
  for (const [rel, body] of Object.entries(later)) put(repo, rel, body)
  return { stateDir, repo, studio, id: kept.id }
}

const journals = (stateDir: string, id: string): Array<{ opId: string; journal: Record<string, unknown> }> => {
  const root = join(stateDir, 'checkpoints', id, 'ops')
  if (!existsSync(root)) return []
  return readdirSync(root)
    .filter((name) => existsSync(join(root, name, 'journal.json')))
    .map((opId) => ({ opId, journal: JSON.parse(readFileSync(join(root, opId, 'journal.json'), 'utf8')) as Record<string, unknown> }))
}

type JournalStep = { path: string; status: string; existedBefore?: boolean; backup?: string | null; beforeSha256?: string | null; afterSha256?: string | null; detail?: string | null }
const stepsOf = (journal: Record<string, unknown>) => (journal.steps as JournalStep[]).map((step) => `${step.path}:${step.status}`)

describe('W1 complete change record', () => {
  afterEach(() => {
    delete process.env.AGENTUI_QA_ENGINE_LOG
  })

  it('W1/1 the record is the union of the paths before and after the turn and keeps both ends of a rename', async () => {
    const stateDir = scratch('w1-state')
    const repo = createGitRepo({ 'keep.txt': 'K\n', 'old-name.txt': 'OLD\n', 'gone.txt': 'G\n' })
    const studio = openStudio(stateDir)
    studio.svc.setCheckpointSource(P, true)
    process.env.AGENTUI_QA_ENGINE_LOG = join(stateDir, 'qa-engine.log')
    const app = await openManager({ repo, svc: studio.svc, stateDir })
    await app.manager.sendPrompt({ threadId: 't1', message: 'CHANGES [[QA gitmv old-name.txt new-name.txt]] [[QA delete gone.txt]] [[QA write born.txt BORN\\n]]' })
    const ended = await app.nextTurnEnd(0)
    await decisionForOf(app, ended.turnId)
    const detail = studio.svc.checkpointDetail(studio.svc.listCheckpoints(P)[0]!.id, P)
    const byPath = new Map(detail.files.map((file) => [file.path, file]))
    const renamed = byPath.get('new-name.txt')
    const source = byPath.get('old-name.txt')
    const born = byPath.get('born.txt')
    const gone = byPath.get('gone.txt')
    assertMetric('W1', 'record.pathUnion', ['born.txt', 'gone.txt', 'keep.txt', 'new-name.txt', 'old-name.txt'], [...byPath.keys()].filter((rel) => rel !== 'README.md' || byPath.has('README.md')).sort())
    // Per path: the new name did not exist before the turn (its content came from the old name), the old name ceased to exist.
    assertMetric('W1', 'record.renameBothEnds', { oldPath: 'old-name.txt', kind: 'rename', renamedBefore: 'missing', renamedAfter: 'bytes', sourceBefore: sha256(Buffer.from('OLD\n')), sourceAfter: 'missing', sourceKind: 'delete' }, { oldPath: renamed?.oldPath ?? null, kind: renamed?.kind ?? null, renamedBefore: renamed?.before.presence ?? null, renamedAfter: renamed?.after.presence ?? null, sourceBefore: source?.before.sha256 ?? null, sourceAfter: source?.after.presence ?? null, sourceKind: source?.kind ?? null })
    assertMetric('W1', 'record.addAndDelete', { born: 'add', bornBefore: 'missing', bornAfter: 'bytes', gone: 'delete', goneBefore: 'bytes', goneAfter: 'missing' }, { born: born?.kind, bornBefore: born?.before.presence, bornAfter: born?.after.presence, gone: gone?.kind, goneBefore: gone?.before.presence, goneAfter: gone?.after.presence })
    note('W1', 'record.kinds', Object.fromEntries(detail.files.map((file) => [file.path, `${file.kind}/${file.origin}/${file.before.presence}->${file.after.presence}`])))
    await app.stop()
  }, 90_000)

  it('W1/2 405 paths are all accounted for; empty, missing, unreadable and uncaptured are recorded apart', async () => {
    const stateDir = scratch('w1-state')
    const files: Record<string, string> = { 'README.md': 'R\n', 'empty.txt': '', 'gone.txt': 'G\n', 'locked.txt': 'LOCKED\n' }
    for (let index = 1; index <= 405; index += 1) files[`bulk/file-${String(index).padStart(4, '0')}.txt`] = `f${index}\n`
    const repo = createGitRepo(files)
    const outside = scratch('w1-outside')
    writeFileSync(join(outside, 'x.txt'), 'OUTSIDE\n')
    rmSync(join(repo, 'gone.txt'))
    // A directory junction inside the tree that leads outside of it (needs no privilege on Windows).
    let junctionCreated = true
    try {
      symlinkSync(outside, join(repo, 'link'), 'junction')
    } catch {
      junctionCreated = false
    }
    // An OS handle that denies read access: the file exists but cannot be read.
    const held = await lockFile(join(repo, 'locked.txt'), 'none')
    const studio = openStudio(stateDir)
    studio.svc.setCheckpointSource(P, true)
    try {
      const kept = await studio.svc.captureCheckpoint({ projectId: P, cwd: repo })
      if (!kept.ok) throw new Error(kept.reason)
      const detail = studio.svc.checkpointDetail(kept.id, P)
      const byPath = new Map(detail.files.map((file) => [file.path, file]))
      const bulk = detail.files.filter((file) => file.path.startsWith('bulk/'))
      // Accounted: the stored bytes hash to what the record says, or the entry names why it has none.
      const accounted = bulk.filter((file) => (file.before.presence === 'bytes' && sha256(readFileSync(objectPath(stateDir, kept.id, file.path))) === file.before.sha256) || Boolean(file.skipped)).length
      const presence = (rel: string) => byPath.get(rel)?.before.presence ?? 'not listed'
      const linkEntries = detail.files.filter((file) => file.path.startsWith('link')).map((file) => `${file.path}:${file.before.presence}:${file.skipped ?? ''}`)
      assertMetric('W1', 'checkpoint.accountedPaths', 405, accounted)
      assertMetric('W1', 'record.distinctStates', { 'empty.txt': 'empty', 'gone.txt': 'missing', 'locked.txt': 'read-failed' }, { 'empty.txt': presence('empty.txt'), 'gone.txt': presence('gone.txt'), 'locked.txt': presence('locked.txt') })
      assertMetric('W1', 'record.unreadableHasReasonAndNoObject', [true, true], [Boolean(byPath.get('locked.txt')?.skipped), !existsSync(objectPath(stateDir, kept.id, 'locked.txt'))])
      note('W1', 'record.specialPaths', { junctionCreated, linkEntries, lockedReason: byPath.get('locked.txt')?.skipped ?? null, stats: kept.stats })
      // An empty selection is not a success, and an uncaptured entry blocks explicitly.
      const empty = await restoreOnce(studio.svc, kept.id, [])
      const unreadable = await studio.svc.previewRestore({ projectId: P, id: kept.id, selected: ['locked.txt'] })
      assertMetric('W1', 'record.emptySelectionIsNotSuccess', { ok: false, reason: true }, { ok: empty.outcome.ok, reason: Boolean(empty.outcome.reason) })
      assertMetric('W1', 'record.uncapturedBlocks', ['blocked'], unreadable.entries.map((entry) => entry.action))
      note('W1', 'record.blockReasons', { empty: empty.outcome.reason ?? null, unreadable: unreadable.entries.map((entry) => entry.reason ?? null) })
    } finally {
      await held.release()
    }
    rmSync(outside, { recursive: true, force: true })
  }, 120_000)

  it('W1/3 Git NUL-separated output keeps every character of both ends of a rename', async () => {
    const repo = createGitRepo({ 'old name.txt': 'A\n', 'plain.txt': 'B\n' })
    // A space, a semicolon and non-ASCII characters in both names.
    git(repo, ['mv', 'old name.txt', '新 名字;q.txt'])
    git(repo, ['commit', '-m', 'rename'])
    const studio = openStudio(scratch('w1-state'))
    const entries = await studio.git.diffNameStatusZ(repo, 'HEAD~1')
    // A tab inside a name would break every line-based parser; the NUL-separated parser keeps it.
    const crafted = parseNameStatusZ('R100\0old\tname.txt\0new\tname.txt\0M\0plain.txt\0')
    assertMetric('W1', 'git.nulSeparatedRename', [{ status: 'R100', path: '新 名字;q.txt', oldPath: 'old name.txt' }], entries)
    assertMetric('W1', 'git.tabSurvives', [{ status: 'R100', path: 'new\tname.txt', oldPath: 'old\tname.txt' }, { status: 'M', path: 'plain.txt', oldPath: null }], crafted)
  }, 60_000)
})

describe('W2 target and path ownership', () => {
  it('W2/1 record, project, repository and worktree ownership are checked by the main process', async () => {
    const stateDir = scratch('w2-state')
    const repo = createGitRepo({ 'a.txt': 'A\n' })
    const outsideRepo = createGitRepo()
    let registered = [repo]
    const studio = openStudio(stateDir, { projectRoots: () => registered })
    studio.svc.setCheckpointSource(P, true)
    const kept = await studio.svc.captureCheckpoint({ projectId: P, cwd: repo })
    if (!kept.ok) throw new Error(kept.reason)
    put(repo, 'a.txt', 'LATER\n')
    const attempt = async (run: () => unknown | Promise<unknown>): Promise<string> => {
      try {
        await run()
        return 'allowed'
      } catch (error) {
        return (error as { code?: string }).code ?? String(error)
      }
    }
    const otherProject = await attempt(() => studio.svc.previewRestore({ projectId: 'someone-else', id: kept.id, selected: ['a.txt'] }))
    const otherDetail = await attempt(() => studio.svc.checkpointDetail(kept.id, 'someone-else'))
    const unknownRecord = await attempt(() => studio.svc.previewRestore({ projectId: P, id: '00000000-0000-0000-0000-000000000000', selected: ['a.txt'] }))
    const malformedRecord = await attempt(() => studio.svc.previewRestore({ projectId: P, id: '..\\..\\state.json', selected: ['a.txt'] }))
    const escape = await studio.svc.previewRestore({ projectId: P, id: kept.id, selected: ['../outside.txt', 'a.txt'] })
    registered = [repo]
    const unregisteredRoot = await studio.svc.captureCheckpoint({ projectId: P, cwd: outsideRepo })
    const wrongProjectRoot = await studio.svc.captureCheckpoint({ projectId: 'other-project', cwd: repo })
    assertMetric('W2', 'ownership.pathOutsideRoot', ['../outside.txt:blocked'], escape.entries.filter((entry) => entry.path === '../outside.txt').map((entry) => `${entry.path}:${entry.action}`))
    assertMetric('W2', 'ownership.recordAndProject', ['forbidden', 'forbidden', 'not-found', 'invalid-input', false, false], [otherProject, otherDetail, unknownRecord, malformedRecord, unregisteredRoot.ok, wrongProjectRoot.ok])
    assertMetric('W2', 'ownership.copyOutsideTheProject', [0, 0], [unregisteredRoot.ok ? unregisteredRoot.list.length : 0, wrongProjectRoot.ok ? wrongProjectRoot.list.length : 0])
    note('W2', 'ownership.reasons', { escape: escape.entries.map((entry) => `${entry.path}: ${entry.reason ?? entry.action}`), unregisteredRoot: unregisteredRoot.ok ? null : unregisteredRoot.reason, wrongProjectRoot: wrongProjectRoot.ok ? null : wrongProjectRoot.reason })
    rmSync(outsideRepo, { recursive: true, force: true })
  }, 60_000)

  it('W2/2 and W2/3 every parent level, the final target, links, case aliases, clashes, sensitive, binary and oversized paths', async () => {
    const stateDir = scratch('w2-state')
    const repo = createGitRepo({ 'Readme.md': 'R\n', 'dir/child.txt': 'C\n', 'clash': 'FILE\n' })
    const outside = scratch('w2-outside')
    writeFileSync(join(outside, 'x.txt'), 'OUTSIDE\n')
    const guard = new PathGuard(repo)
    const reasons: Record<string, string | null> = {}
    try {
      symlinkSync(outside, join(repo, 'link'), 'junction')
      reasons.junction = reasonOf(guard.check('link/x.txt'))
    } catch (error) {
      reasons.junction = `not created on this machine: ${String(error).slice(0, 80)}`
    }
    try {
      symlinkSync(join(outside, 'x.txt'), join(repo, 'file-link.txt'), 'file')
      reasons.fileLink = reasonOf(guard.check('file-link.txt'))
    } catch (error) {
      // Recorded, not hidden: a machine without the privilege cannot exercise the file-symlink rule for real.
      reasons.fileLink = `not created on this machine: ${String(error).slice(0, 80)}`
    }
    reasons.caseAlias = reasonOf(guard.check('readme.md'))
    reasons.fileUsedAsParent = reasonOf(guard.check('clash/child.txt'))
    reasons.fileUsedAsParentDeep = reasonOf(guard.check('clash/deeper/file.txt'))
    reasons.windowsReservedName = reasonOf(guard.check('nul.txt'))
    reasons.absolutePath = reasonOf(guard.check('C:/Windows/win.ini'))
    const newUnderExistingParent = guard.check('dir/new.txt')
    // The same rules as seen by a capture: sensitive, binary and oversized paths are listed with a reason and never copied.
    put(repo, '.env', 'QA_SYNTHETIC_TOKEN=not-a-real-secret\n')
    put(repo, 'image.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 1, 2, 3, 0, 0, 0, 0]))
    put(repo, 'big.bin', Buffer.alloc(1024 * 1024 + 1, 0x61))
    const studio = openStudio(stateDir)
    studio.svc.setCheckpointSource(P, true)
    const kept = await studio.svc.captureCheckpoint({ projectId: P, cwd: repo })
    if (!kept.ok) throw new Error(kept.reason)
    const byPath = new Map(studio.svc.checkpointDetail(kept.id, P).files.map((file) => [file.path, file]))
    const skippedWithoutCopy = (rel: string) => Boolean(byPath.get(rel)?.skipped) && !existsSync(objectPath(stateDir, kept.id, rel))
    const junctionRefused = reasons.junction !== null && !reasons.junction.startsWith('not created')
    assertMetric('W2', 'path.parentLevelsAndAliasesRefused', {junction:true,caseAlias:true,fileUsedAsParent:true,fileUsedAsParentDeep:true,reservedName:true,absolutePath:true,newFileUnderExistingParentAllowed:true}, { junction: junctionRefused, caseAlias: reasons.caseAlias !== null, fileUsedAsParent: reasons.fileUsedAsParent !== null, fileUsedAsParentDeep: reasons.fileUsedAsParentDeep !== null, reservedName: reasons.windowsReservedName !== null, absolutePath: reasons.absolutePath !== null, newFileUnderExistingParentAllowed: newUnderExistingParent.ok })
    assertMetric('W2', 'path.supportScope', { env: true, binary: true, oversized: true }, { env: skippedWithoutCopy('.env'), binary: skippedWithoutCopy('image.png'), oversized: skippedWithoutCopy('big.bin') })
    note('W2', 'path.reasons', { ...reasons, scope: ['.env', 'image.png', 'big.bin'].map((rel) => `${rel}: ${byPath.get(rel)?.skipped ?? 'not listed'}`), verificationDirectoryBoundary: 'tested separately in round4-verification.test.ts (B2.5)' })
    rmSync(outside, { recursive: true, force: true })
  }, 90_000)
})

describe('W3 whole-group pre-flight', () => {
  it('W3/1 nothing is written until every selected object was read and verified', async () => {
    const measured: Record<string, unknown> = {}
    let totalWrites = 0
    for (const damage of ['missing', 'directory', 'corrupt'] as const) {
      const { stateDir, repo, studio, id } = await snapshotted({ 'a.txt': 'SAVED-A\n', 'b.txt': 'SAVED-B\n' }, { 'a.txt': 'LATER-A\n', 'b.txt': 'LATER-B\n' })
      // The stored object of the last selected file is missing, a directory, or has other bytes than recorded.
      const object = objectPath(stateDir, id, 'b.txt')
      rmSync(object)
      if (damage === 'directory') mkdirSync(object)
      if (damage === 'corrupt') writeFileSync(object, 'BROKEN_OBJECT')
      const before = treeState(repo)
      const { outcome } = await restoreOnce(studio.svc, id, ['a.txt', 'b.txt'])
      totalWrites += outcome.results.filter((step) => step.status === 'done').length
      measured[damage] = { ok: outcome.ok, a: text(repo, 'a.txt'), b: text(repo, 'b.txt'), treeUnchanged: treeDigest(before) === treeDigest(treeState(repo)) }
    }
    assertMetric('W3', 'restore.preflightWrites', 0, totalWrites)
    assertMetric('W3', 'restore.lastObjectDamaged', { missing: { ok: false, a: 'LATER-A\n', b: 'LATER-B\n', treeUnchanged: true }, directory: { ok: false, a: 'LATER-A\n', b: 'LATER-B\n', treeUnchanged: true }, corrupt: { ok: false, a: 'LATER-A\n', b: 'LATER-B\n', treeUnchanged: true } }, measured)
  }, 90_000)

  it('W3/2 a change of the source, the target, the index, the selection or an unsaved draft voids the confirmation', async () => {
    const results: Record<string, { ok: boolean; reason: string | null; files: Record<string, string> }> = {}
    const invalidatedBy = async (name: string, change: (context: { repo: string; stateDir: string; id: string; studio: OpenStudio }) => void, restoreArgs: { selected?: string[]; unsavedPaths?: string[] } = {}) => {
      const { stateDir, repo, studio, id } = await snapshotted({ 'a.txt': 'SAVED-A\n', 'b.txt': 'SAVED-B\n' }, { 'a.txt': 'LATER-A\n', 'b.txt': 'LATER-B\n' })
      const preview = await studio.svc.previewRestore({ projectId: P, id, selected: ['a.txt'] })
      change({ repo, stateDir, id, studio })
      const outcome = await studio.svc.restoreCheckpoint({ projectId: P, id, selected: restoreArgs.selected ?? ['a.txt'], token: preview.token, confirmDeletes: [], unsavedPaths: restoreArgs.unsavedPaths ?? [] })
      results[name] = { ok: outcome.ok, reason: outcome.reason ?? null, files: { a: text(repo, 'a.txt'), b: text(repo, 'b.txt') } }
    }
    await invalidatedBy('source', ({ stateDir, id }) => writeFileSync(objectPath(stateDir, id, 'a.txt'), 'TAMPERED\n'))
    await invalidatedBy('target', ({ repo }) => put(repo, 'a.txt', 'EVEN LATER\n'))
    await invalidatedBy('index', ({ repo }) => git(repo, ['add', 'a.txt']))
    await invalidatedBy('selection', () => undefined, { selected: ['a.txt', 'b.txt'] })
    await invalidatedBy('unsavedDraft', () => undefined, { unsavedPaths: ['a.txt'] })
    assertMetric('W3', 'confirm.voidedByChanges', { source: false, target: false, index: false, selection: false, unsavedDraft: false }, Object.fromEntries(Object.entries(results).map(([name, value]) => [name, value.ok])))
    assertMetric('W3', 'confirm.filesUntouched', { source: ['LATER-A\n', 'LATER-B\n'], target: ['EVEN LATER\n', 'LATER-B\n'], index: ['LATER-A\n', 'LATER-B\n'], selection: ['LATER-A\n', 'LATER-B\n'], unsavedDraft: ['LATER-A\n', 'LATER-B\n'] }, Object.fromEntries(Object.entries(results).map(([name, value]) => [name, [value.files.a, value.files.b]])))
    note('W3', 'confirm.reasons', Object.fromEntries(Object.entries(results).map(([name, value]) => [name, value.reason])))
  }, 120_000)

  it('W3/3 excluding a conflicting path needs a new preview; a deletion permission is never inherited', async () => {
    const stateDir = scratch('w3-state')
    const repo = createGitRepo({ 'a.txt': 'BEFORE\n' })
    const studio = openStudio(stateDir)
    studio.svc.setCheckpointSource(P, true)
    const turn = await studio.svc.beginTurnCheckpoint({ projectId: P, cwd: repo, threadId: 't', turnId: 'turn-x' })
    if (!turn.ok) throw new Error(turn.reason)
    put(repo, 'a.txt', 'AFTER\n')
    put(repo, 'born.txt', 'BORN\n')
    await studio.svc.finishOpenTurn('turn-x')
    const id = studio.svc.listCheckpoints(P).find((item) => item.turnId === 'turn-x')!.id
    // The deletion is not confirmed: the whole group is refused and nothing changes.
    const unconfirmed = await restoreOnce(studio.svc, id, ['a.txt', 'born.txt'])
    const afterUnconfirmed = { ok: unconfirmed.outcome.ok, a: text(repo, 'a.txt'), born: existsSync(join(repo, 'born.txt')) }
    // Confirming the deletion once does not license a different plan, nor a later plan without it.
    const confirmed = await studio.svc.previewRestore({ projectId: P, id, selected: ['a.txt', 'born.txt'], confirmDeletes: ['born.txt'] })
    const otherPlan = await studio.svc.restoreCheckpoint({ projectId: P, id, selected: ['a.txt'], token: confirmed.token, confirmDeletes: ['born.txt'] })
    const afterOtherPlan = { ok: otherPlan.ok, a: text(repo, 'a.txt') }
    const bornOnly = await studio.svc.previewRestore({ projectId: P, id, selected: ['born.txt'] })
    // A fresh preview of the reduced plan is what the user confirms.
    const reduced = await restoreOnce(studio.svc, id, ['a.txt'])
    assertMetric('W3', 'exclude.unconfirmedRefused', { ok: false, a: 'AFTER\n', born: true }, afterUnconfirmed)
    assertMetric('W3', 'exclude.otherPlanWithOldTokenRefused', { ok: false, a: 'AFTER\n' }, afterOtherPlan)
    assertMetric('W3', 'exclude.deletePermissionNotInherited', ['blocked'], bornOnly.entries.map((entry) => entry.action))
    assertMetric('W3', 'exclude.freshPreviewConfirmedWorks', { ok: true, a: 'BEFORE\n', bornUntouched: 'BORN\n' }, { ok: reduced.outcome.ok, a: text(repo, 'a.txt'), bornUntouched: text(repo, 'born.txt') })
  }, 90_000)
})

describe('W4 mid-write failure and rollback', () => {
  it('W4/1 a real second replacement failure rolls the first one back', async () => {
    const { stateDir, repo, studio, id } = await snapshotted({ 'a.txt': 'SAVED-A\n', 'b.txt': 'SAVED-B\n' }, { 'a.txt': 'LATER-A\n', 'b.txt': 'LATER-B\n' })
    // The handle lets the file be read but blocks its replacement: the failure happens while writing, not before.
    const lock = await lockFile(join(repo, 'b.txt'), 'rw')
    const before = treeState(repo)
    const { outcome } = await restoreOnce(studio.svc, id, ['a.txt', 'b.txt'])
    const after = treeState(repo)
    await lock.release()
    const ops = studio.svc.pendingOps(P)
    const journal = journals(stateDir, id).find((op) => op.opId === outcome.opId)
    assertMetric('W4', 'restore.changedAfterRollback', 0, changedPaths(before, after).length)
    assertMetric('W4', 'rollback.stepStatuses', ['a.txt:rolled-back', 'b.txt:failed'], journal ? stepsOf(journal.journal) : [])
    assertMetric('W4', 'rollback.realFailureReported', {ok:false,needsRecovery:false,a:'LATER-A\n',b:'LATER-B\n',pending:0,indexUntouched:true}, { ok: outcome.ok, needsRecovery: outcome.needsRecovery, a: text(repo, 'a.txt'), b: text(repo, 'b.txt'), pending: ops.length, indexUntouched: before.indexEntries === after.indexEntries })
    note('W4', 'rollback.report', { report: outcome.report, reason: outcome.reason ?? null, steps: outcome.results.map((step) => `${step.path}:${step.status}:${step.detail ?? ''}`) })
  }, 90_000)

  it('W4/2 backup damage, an unreadable object, a failing rollback and a concurrent human edit are each reported on their own', async () => {
    const measured: Record<string, unknown> = {}
    // (a) Backup damage: the copy taken before the write no longer matches when the rollback needs it.
    {
      const armed = { corruptBackup: false }
      const { stateDir, repo, studio, id } = await snapshotted({ 'a.txt': 'SAVED-A\n', 'b.txt': 'SAVED-B\n' }, { 'a.txt': 'LATER-A\n', 'b.txt': 'LATER-B\n' }, {
        faults: {
          afterStep: (index, step) => {
            if (!armed.corruptBackup || index !== 0) return
            for (const op of journals(stateDir, id)) writeFileSync(join(stateDir, 'checkpoints', id, 'ops', op.opId, 'backup', objectKey(step.path)), 'DAMAGED-BACKUP')
          },
        },
      })
      armed.corruptBackup = true
      const lock = await lockFile(join(repo, 'b.txt'), 'rw')
      const { outcome } = await restoreOnce(studio.svc, id, ['a.txt', 'b.txt'])
      await lock.release()
      measured.backupDamage = { needsRecovery: outcome.needsRecovery, statuses: outcome.results.map((step) => step.status), mentionsBackup: outcome.report.join(' ').includes('备份') }
      await studio.svc.recoverOp({ projectId: P, opId: outcome.opId!, action: 'keep' })
    }
    // (b) An object that cannot be read: refused before the first write.
    {
      const { stateDir, repo, studio, id } = await snapshotted({ 'a.txt': 'SAVED-A\n', 'b.txt': 'SAVED-B\n' }, { 'a.txt': 'LATER-A\n', 'b.txt': 'LATER-B\n' })
      const held = await lockFile(objectPath(stateDir, id, 'b.txt'), 'none')
      const { outcome } = await restoreOnce(studio.svc, id, ['a.txt', 'b.txt'])
      await held.release()
      measured.unreadableObject = { ok: outcome.ok, writes: outcome.results.filter((step) => step.status === 'done').length, a: text(repo, 'a.txt') }
    }
    // (c) The rollback itself cannot replace the first file: reported, the backup is kept, and recovery finishes later.
    {
      const armed = { fail: false }
      const heldLocks: Array<{ release: () => Promise<void> }> = []
      const { repo, studio, id } = await snapshotted({ 'a.txt': 'SAVED-A\n', 'b.txt': 'SAVED-B\n' }, { 'a.txt': 'LATER-A\n', 'b.txt': 'LATER-B\n' }, {
        faults: { afterStep: (index) => { if (armed.fail && index === 0) heldLocks.push(lockFileSync(join(repo, 'a.txt'), 'rw')) } },
      })
      armed.fail = true
      const lockB = await lockFile(join(repo, 'b.txt'), 'rw')
      const { outcome } = await restoreOnce(studio.svc, id, ['a.txt', 'b.txt'])
      await lockB.release()
      for (const held of heldLocks) await held.release()
      const during = { needsRecovery: outcome.needsRecovery, a: text(repo, 'a.txt'), detailKeepsBackup: outcome.report.join(' ').includes('备份保留') }
      const recovered = await studio.svc.recoverOp({ projectId: P, opId: outcome.opId!, action: 'rollback' })
      measured.rollbackFailure = { ...during, recoveredOk: recovered.ok, aAfterRecovery: text(repo, 'a.txt') }
    }
    // (d) A person edits the first file between our write and the rollback: their version is kept.
    {
      const armed = { edit: false }
      const { repo, studio, id } = await snapshotted({ 'a.txt': 'SAVED-A\n', 'b.txt': 'SAVED-B\n' }, { 'a.txt': 'LATER-A\n', 'b.txt': 'LATER-B\n' }, {
        faults: { afterStep: (index) => { if (armed.edit && index === 0) put(repo, 'a.txt', 'HUMAN EDIT\n') } },
      })
      armed.edit = true
      const lockB = await lockFile(join(repo, 'b.txt'), 'rw')
      const { outcome } = await restoreOnce(studio.svc, id, ['a.txt', 'b.txt'])
      await lockB.release()
      measured.humanEdit = { a: text(repo, 'a.txt'), statuses: outcome.results.map((step) => step.status), needsRecovery: outcome.needsRecovery }
    }
    assertMetric('W4', 'fault.backupDamage', { needsRecovery: true, statuses: ['rollback-failed', 'failed'], mentionsBackup: true }, measured.backupDamage)
    assertMetric('W4', 'fault.unreadableObject', { ok: false, writes: 0, a: 'LATER-A\n' }, measured.unreadableObject)
    assertMetric('W4', 'fault.rollbackFailure', { needsRecovery: true, a: 'SAVED-A\n', detailKeepsBackup: true, recoveredOk: true, aAfterRecovery: 'LATER-A\n' }, measured.rollbackFailure)
    assertMetric('W4', 'fault.humanEditKept', { a: 'HUMAN EDIT\n', statuses: ['rollback-failed', 'failed'], needsRecovery: true }, measured.humanEdit)
    note('W4', 'fault.notes', { backupDamage: 'the pre-write copy was damaged by the test; the service reports that it cannot restore it instead of claiming success', rollbackFailure: 'recovery after the handle was released completed the rollback' })
  }, 180_000)

  it('W4/3 the journal on disk names every step, whether the path existed before, and where its copy is', async () => {
    const faultLog: string[] = []
    const { stateDir, repo, studio, id } = await snapshotted({ 'a.txt': 'SAVED-A\n', 'born.txt': 'BORN\n' }, { 'a.txt': 'LATER-A\n', 'born.txt': '__DELETE__\n' }, {
      faults: {
        beforeStep: (index, step) => faultLog.push(`beforeStep ${index} ${step.path} ${Date.now()}`),
        afterStep: (index, step) => faultLog.push(`afterStep ${index} ${step.path} ${Date.now()}`),
      },
    })
    rmSync(join(repo, 'born.txt'))
    const { outcome } = await restoreOnce(studio.svc, id, ['a.txt', 'born.txt'])
    const journal = journals(stateDir, id).find((op) => op.opId === outcome.opId)!.journal as { kind: string; status: string; root: string; steps: JournalStep[] }
    const a = journal.steps.find((step) => step.path === 'a.txt')!
    const born = journal.steps.find((step) => step.path === 'born.txt')!
    assertMetric('W4', 'journal.steps', ['a.txt:done', 'born.txt:done'], stepsOf(journal))
    assertMetric('W4', 'journal.existenceAndCopies', { kind: 'restore', status: 'done', aExisted: true, aBackupHoldsLater: true, bornExisted: false, bornBackup: null }, { kind: journal.kind, status: journal.status, aExisted: a.existedBefore, aBackupHoldsLater: readFileSync(join(stateDir, 'checkpoints', id, 'ops', outcome.opId!, a.backup!)).toString('utf8') === 'LATER-A\n', bornExisted: born.existedBefore, bornBackup: born.backup })
    assertMetric('W4', 'journal.faultPointsRecorded', 4, faultLog.length)
    note('W4', 'journal.faultLog', { faultLog })
  }, 90_000)
})

describe('W5 failures and the Git index', () => {
  it('W5/1 writes to one tree run one after another; another tree is not kept waiting', async () => {
    const order: string[] = []
    const rootA = scratch('w5-root-a')
    const rootB = scratch('w5-root-b')
    const first = withRootLock(rootA, async () => {
      order.push('A1-start')
      await sleep(400)
      order.push('A1-end')
    })
    const other = withRootLock(rootB, async () => {
      order.push('B')
    })
    const second = withRootLock(rootA, async () => {
      order.push('A2')
    })
    await Promise.all([first, other, second])
    // The same through the service: two restores of one checkpoint at once; the second waits and is then refused.
    const { repo, studio, id } = await snapshotted({ 'a.txt': 'SAVED-A\n' }, { 'a.txt': 'LATER-A\n' })
    const both = await Promise.all([restoreOnce(studio.svc, id, ['a.txt']), restoreOnce(studio.svc, id, ['a.txt'])])
    assertMetric('W5', 'lock.order', ['A1-start', 'B', 'A1-end', 'A2'], order)
    assertMetric('W5', 'lock.releasedAfterwards', 0, rootLockCount())
    assertMetric('W5', 'lock.concurrentRestores', { okCount: 1, refusedCount: 1, a: 'SAVED-A\n' }, { okCount: both.filter((one) => one.outcome.ok).length, refusedCount: both.filter((one) => !one.outcome.ok).length, a: text(repo, 'a.txt') })
  }, 90_000)

  it('W5/2 a refused operation leaves index, staged difference, directories and bytes identical; a successful one changes only the confirmed paths', async () => {
    const files = { 'a.txt': 'SAVED-A\n', 'b.txt': 'SAVED-B\n', 'staged.txt': 'S1\n', 'untracked.txt': 'U\n' }
    const later = { 'a.txt': 'LATER-A\n', 'b.txt': 'LATER-B\n', 'staged.txt': 'S2\n' }
    const { stateDir, repo, studio, id } = await snapshotted(files, later)
    git(repo, ['add', 'staged.txt'])
    put(repo, 'staged.txt', 'S3\n')
    mkdirSync(join(repo, 'unrelated', 'deep'), { recursive: true })
    put(repo, 'unrelated/deep/note.txt', 'NOTE\n')
    const refusedBefore = treeState(repo)
    const damaged = objectPath(stateDir, id, 'b.txt')
    writeFileSync(damaged, 'BROKEN')
    const refused = await restoreOnce(studio.svc, id, ['a.txt', 'b.txt'])
    const refusedAfter = treeState(repo)
    // Success on a fresh repository with the same shape.
    const ok = await snapshotted(files, later)
    git(ok.repo, ['add', 'staged.txt'])
    put(ok.repo, 'staged.txt', 'S3\n')
    mkdirSync(join(ok.repo, 'unrelated', 'deep'), { recursive: true })
    put(ok.repo, 'unrelated/deep/note.txt', 'NOTE\n')
    const successBefore = treeState(ok.repo)
    const done = await restoreOnce(ok.studio.svc, ok.id, ['a.txt'], [])
    const successAfter = treeState(ok.repo)
    assertMetric('W5', 'index.refusedLeavesEverything', { sameDigest: true, changed: [] }, { sameDigest: treeDigest(refusedBefore) === treeDigest(refusedAfter), changed: changedPaths(refusedBefore, refusedAfter) })
    assertMetric('W5', 'index.successChangesOnlyConfirmedPaths', {ok:true,changed:['a.txt'],indexEntriesSame:true,stagedDiffSame:true,headSame:true,stagedStillS3:true,unrelatedKept:true}, { ok: done.outcome.ok, changed: changedPaths(successBefore, successAfter), indexEntriesSame: successBefore.indexEntries === successAfter.indexEntries, stagedDiffSame: successBefore.cachedDiff === successAfter.cachedDiff, headSame: successBefore.head === successAfter.head, stagedStillS3: text(ok.repo, 'staged.txt') === 'S3\n', unrelatedKept: text(ok.repo, 'unrelated/deep/note.txt') === 'NOTE\n' })
    note('W5', 'index.digests', { refusedBefore: treeDigest(refusedBefore).slice(0, 16), refusedAfter: treeDigest(refusedAfter).slice(0, 16), stagedDiffSha256: sha256(Buffer.from(successBefore.cachedDiff, 'utf8')).slice(0, 16), refusedReason: refused.outcome.reason ?? null })
  }, 120_000)

  it('W5/3 the process is killed after its first write; after the restart the user\'s own changes are intact and the operation is finished', async () => {
    const { stateDir, repo, studio, id } = await snapshotted({ 'a.txt': 'SAVED-A\n', 'b.txt': 'SAVED-B\n', 'staged.txt': 'S1\n', 'untracked.txt': 'U\n' }, { 'a.txt': 'LATER-A\n', 'b.txt': 'LATER-B\n', 'staged.txt': 'S2\n' })
    git(repo, ['add', 'staged.txt'])
    put(repo, 'staged.txt', 'S3\n')
    put(repo, 'untracked.txt', 'U2\n')
    mkdirSync(join(repo, 'unrelated', 'deep'), { recursive: true })
    put(repo, 'unrelated/deep/note.txt', 'NOTE\n')
    const before = treeState(repo)
    const killed = await runKillDriver(stateDir, id, ['a.txt', 'b.txt'])
    const afterKill = treeState(repo)
    // Restart: a new service on the same state directory sees the unfinished operation.
    const reopened = openStudio(stateDir)
    await reopened.svc.ready
    const pending = reopened.svc.pendingOps(P)
    const recovered = pending.length ? await reopened.svc.recoverOp({ projectId: P, opId: pending[0]!.opId, action: 'rollback' }) : null
    const afterRecovery = treeState(repo)
    assertMetric('W5', 'kill.processDiedAfterFirstWrite', { died:true,killPointWritten:true, a: `file:${sha256(Buffer.from('SAVED-A\n'))}`, b: `file:${sha256(Buffer.from('LATER-B\n'))}` }, { died: killed.exitCode !== 0 && killed.exitCode !== null, killPointWritten: killed.killPoint !== null, a: afterKill.files['a.txt']!, b: afterKill.files['b.txt']! })
    assertMetric('W5', 'kill.userChangesIntact', { changed: ['a.txt'], staged: true, unstaged: true, untracked: true, unrelated: true, indexSame: true }, { changed: changedPaths(before, afterKill), staged: afterKill.cachedDiff === before.cachedDiff, unstaged: afterKill.files['staged.txt'] === before.files['staged.txt'], untracked: afterKill.files['untracked.txt'] === before.files['untracked.txt'], unrelated: afterKill.files['unrelated/deep/note.txt'] === before.files['unrelated/deep/note.txt'], indexSame: afterKill.indexEntries === before.indexEntries })
    assertMetric('W5', 'kill.restartRecognisesAndFinishes', { pending: 1, status: 'applying', recovered: true, treeEqualsBefore: true, pendingAfter: 0 }, { pending: pending.length, status: pending[0]?.status ?? 'none', recovered: recovered?.ok ?? false, treeEqualsBefore: treeDigest(afterRecovery) === treeDigest(before), pendingAfter: reopened.svc.pendingOps(P).length })
    note('W5', 'kill.timeline', { killPoint: killed.killPoint, driverStdout: killed.stdout.trim().split('\n').slice(-3), pending: pending.map((op) => ({ opId: op.opId, status: op.status, steps: op.steps })), recoveryReport: recovered?.report ?? null })
  }, 180_000)
})

describe('B3.5 undoing a restore', () => {
  it('B3.5/1 a file added in the turn is recreated by the undo after the restore removed it, and the other way round', async () => {
    const stateDir = scratch('b35-state')
    const repo = createGitRepo({ 'keep.txt': 'K\n', 'gone.txt': 'ORIGINAL BYTES\n' })
    const studio = openStudio(stateDir)
    studio.svc.setCheckpointSource(P, true)
    const turn = await studio.svc.beginTurnCheckpoint({ projectId: P, cwd: repo, threadId: 't', turnId: 'turn-1' })
    if (!turn.ok) throw new Error(turn.reason)
    put(repo, 'born.txt', 'BORN\n')
    rmSync(join(repo, 'gone.txt'))
    await studio.svc.finishOpenTurn('turn-1')
    const id = studio.svc.listCheckpoints(P).find((item) => item.turnId === 'turn-1')!.id
    const restored = await restoreOnce(studio.svc, id, ['born.txt', 'gone.txt'], ['born.txt'])
    const afterRestore = { born: existsSync(join(repo, 'born.txt')), gone: text(repo, 'gone.txt') }
    const undone = await studio.svc.undoRestore({ projectId: P, id, opId: restored.outcome.opId })
    const afterUndo = { born: existsSync(join(repo, 'born.txt')), bornBytes: existsSync(join(repo, 'born.txt')) ? text(repo, 'born.txt') : null, gone: existsSync(join(repo, 'gone.txt')) }
    assertMetric('B3.5', 'undo.bothDirections', {restoreOk:true,afterRestore:{born:false,gone:'ORIGINAL BYTES\n'},undoOk:true,afterUndo:{born:true,bornBytes:'BORN\n',gone:false}}, { restoreOk: restored.outcome.ok, afterRestore, undoOk: undone.ok, afterUndo })
  }, 90_000)

  it('B3.5/2 a later human edit, a repeated undo and an interrupted undo are all safe', async () => {
    const measured: Record<string, unknown> = {}
    // (a) The file was edited after the restore: the undo refuses and keeps the edit.
    {
      const { repo, studio, id } = await snapshotted({ 'a.txt': 'SAVED-A\n' }, { 'a.txt': 'LATER-A\n' })
      const restored = await restoreOnce(studio.svc, id, ['a.txt'])
      put(repo, 'a.txt', 'HUMAN EDIT\n')
      const undone = await studio.svc.undoRestore({ projectId: P, id, opId: restored.outcome.opId })
      measured.laterEdit = { ok: undone.ok, a: text(repo, 'a.txt') }
    }
    // (b) Undoing twice: the second undo refuses.
    {
      const { repo, studio, id } = await snapshotted({ 'a.txt': 'SAVED-A\n' }, { 'a.txt': 'LATER-A\n' })
      const restored = await restoreOnce(studio.svc, id, ['a.txt'])
      const first = await studio.svc.undoRestore({ projectId: P, id, opId: restored.outcome.opId })
      const second = await studio.svc.undoRestore({ projectId: P, id, opId: restored.outcome.opId })
      measured.repeated = { first: first.ok, second: second.ok, a: text(repo, 'a.txt') }
    }
    // (c) The undo is interrupted after its write: after a restart it is listed and can be finished.
    {
      const armed = { crash: false }
      const { stateDir, repo, studio, id } = await snapshotted({ 'a.txt': 'SAVED-A\n' }, { 'a.txt': 'LATER-A\n' }, {
        faults: { crashAfterWrite: () => { if (armed.crash) throw new SimulatedCrashError('undo interrupted') } },
      })
      const restored = await restoreOnce(studio.svc, id, ['a.txt'])
      armed.crash = true
      let thrown = ''
      try {
        await studio.svc.undoRestore({ projectId: P, id, opId: restored.outcome.opId })
      } catch (error) {
        thrown = error instanceof Error ? error.name : String(error)
      }
      const reopened = openStudio(stateDir)
      const pending = reopened.svc.pendingOps(P)
      const recovered = pending.length ? await reopened.svc.recoverOp({ projectId: P, opId: pending[0]!.opId, action: 'rollback' }) : null
      measured.interrupted = { thrown, pendingAfterRestart: pending.length, recovered: recovered?.ok ?? false, pendingAfter: reopened.svc.pendingOps(P).length, a: text(repo, 'a.txt') }
    }
    assertMetric('B3.5', 'undo.laterEditRefused', { ok: false, a: 'HUMAN EDIT\n' }, measured.laterEdit)
    assertMetric('B3.5', 'undo.repeatedRefused', { first: true, second: false, a: 'LATER-A\n' }, measured.repeated)
    // After the recovery of the interrupted undo the file is back in the state the restore had left it.
    assertMetric('B3.5', 'undo.interruptedRecovered', { thrown: 'SimulatedCrashError', pendingAfterRestart: 1, recovered: true, pendingAfter: 0, a: 'SAVED-A\n' }, measured.interrupted)
  }, 120_000)

  it('B3.5/3 empty, missing and deleted stay apart through the three phases of one operation, also after a restart', async () => {
    const { stateDir, repo, studio, id } = await snapshotted({ 'empty.txt': '', 'data.txt': 'D\n' }, { 'data.txt': 'LATER\n', 'empty.txt': '__DELETE__\n' })
    rmSync(join(repo, 'empty.txt'))
    const phase = () => ({ empty: existsSync(join(repo, 'empty.txt')) ? `file:${read(repo, 'empty.txt').length}` : 'missing', data: text(repo, 'data.txt') })
    const before = phase()
    const restored = await restoreOnce(studio.svc, id, ['empty.txt', 'data.txt'])
    const afterRestore = phase()
    const reopened = openStudio(stateDir)
    const undone = await reopened.svc.undoRestore({ projectId: P, id, opId: restored.outcome.opId })
    const afterUndo = phase()
    const undoneJournal = journals(stateDir, id).find((op) => op.opId === restored.outcome.opId)
    assertMetric('B3.5', 'undo.threePhases', { before: { empty: 'missing', data: 'LATER\n' }, afterRestore: { empty: 'file:0', data: 'D\n' }, undoAfterRestart: true, afterUndo: { empty: 'missing', data: 'LATER\n' } }, { before, afterRestore, undoAfterRestart: undone.ok, afterUndo })
    assertMetric('B3.5', 'undo.sameOperationId', {recorded:true,undone:true}, { recorded: Boolean(undoneJournal), undone: (undoneJournal?.journal.undoneBy as string | null) === (undone.opId ?? null) })
  }, 90_000)
})

describe('B3.6 restore under load and over time', () => {
  it('B3.6/1 more than 25 turns, then a restart: the earliest kept record and the latest one are both there', async () => {
    const stateDir = scratch('b36-state')
    const repo = createGitRepo({ 'log.txt': 'start\n' })
    const studio = openStudio(stateDir)
    studio.svc.setCheckpointSource(P, true)
    const ids: string[] = []
    for (let round = 1; round <= 26; round += 1) {
      const turn = await studio.svc.beginTurnCheckpoint({ projectId: P, cwd: repo, threadId: 't', turnId: `turn-${round}` })
      if (!turn.ok) throw new Error(turn.reason)
      put(repo, 'log.txt', `round ${round}\n`)
      await studio.svc.finishOpenTurn(`turn-${round}`)
      ids.push(turn.id)
    }
    const reopened = openStudio(stateDir)
    const list = reopened.svc.listCheckpoints(P)
    assertMetric('B3.6', 'history.after26TurnsAndRestart', { listed: 26, earliestKept: true, latestKept: true, states: 'closed' }, { listed: list.length, earliestKept: list.some((item) => item.id === ids[0]), latestKept: list.some((item) => item.id === ids[25]), states: [...new Set(list.map((item) => item.state))].join(',') })
  }, 120_000)

  it('B3.6/2 and B3.6/3 a damaged object, expiry, a write failure and the cleanup policy each have their own result; a truncated preview is never the restore data', async () => {
    const measured: Record<string, unknown> = {}
    {
      const long = 'line\n'.repeat(100_000)
      const { stateDir, repo, studio, id } = await snapshotted({ 'long.txt': long, 'small.txt': 'SMALL\n' }, { 'long.txt': 'x\n', 'small.txt': 'LATER\n' })
      const previewText = studio.svc.checkpointEntryPreview(id, P, 'long.txt')
      writeFileSync(objectPath(stateDir, id, 'small.txt'), 'BROKEN')
      const damaged = await restoreOnce(studio.svc, id, ['small.txt'])
      const restored = await restoreOnce(studio.svc, id, ['long.txt'])
      measured.preview = { truncated: previewText.truncated, shownLength: previewText.before?.length ?? 0, restoredOk: restored.outcome.ok, restoredLength: text(repo, 'long.txt').length, restoredExact: text(repo, 'long.txt') === long }
      measured.damaged = { ok: damaged.outcome.ok, small: text(repo, 'small.txt') }
    }
    {
      const { repo, studio, id } = await snapshotted({ 'a.txt': 'SAVED-A\n', 'b.txt': 'SAVED-B\n' }, { 'a.txt': 'LATER-A\n', 'b.txt': 'LATER-B\n' })
      const lock = await lockFile(join(repo, 'b.txt'), 'rw')
      const failed = await restoreOnce(studio.svc, id, ['a.txt', 'b.txt'])
      await lock.release()
      measured.writeFailure = { ok: failed.outcome.ok, changed: failed.outcome.results.filter((step) => step.status === 'done').length }
    }
    {
      const { studio } = await snapshotted({ 'a.txt': 'A\n' }, {})
      const cleared = studio.svc.clearCheckpoints(P, 'manual')
      measured.cleanup = { removed: cleared.removed, left: studio.svc.listCheckpoints(P).length }
    }
    assertMetric('B3.6', 'faults.previewIsDisplayOnly', { truncated: true, shownAtMost: 350_200, restoredExact: true }, { truncated: (measured.preview as { truncated: boolean }).truncated, shownAtMost: (measured.preview as { shownLength: number }).shownLength <= 350_200 ? 350_200 : (measured.preview as { shownLength: number }).shownLength, restoredExact: (measured.preview as { restoredExact: boolean }).restoredExact })
    assertMetric('B3.6', 'faults.eachResult', { damaged: { ok: false, small: 'LATER\n' }, writeFailure: { ok: false, changed: 0 }, cleanup: { removed: 1, left: 0 } }, { damaged: measured.damaged, writeFailure: measured.writeFailure, cleanup: measured.cleanup })
    note('B3.6', 'faults.notes', { previewLength: (measured.preview as { shownLength: number }).shownLength, restoredLength: (measured.preview as { restoredLength: number }).restoredLength, uiAndIpc: 'the window and IPC paths of B3.6/3 are exercised by the Electron end-to-end matrix' })
  }, 120_000)
})
