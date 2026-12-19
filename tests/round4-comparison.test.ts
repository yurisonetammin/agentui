/**
 * Round 4 — C1.1 / C1.2 / C1.3 / C1.6 / C1.7 at the main-process service level.
 *
 * Every scenario uses a fresh temporary Git repository. The two lanes are real `git worktree add`
 * trees on branches this app created, and every refusal is checked against the real directory, the
 * real index and the stored record. No engine is launched here; the two-engine window run is C1.8.
 */
import { existsSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, it } from 'vitest'
import type { AdoptEntryView, AdoptOutcome, AdoptPreview, StudioFailure } from '../src/shared/studio-contract'
import type { CompareRecord } from '../src/shared/compare-plan'
import { assertMetric, note } from './support/metrics'
import { changedPaths, counterCommand, createGitRepo, git, lockFile, openStudio, put, resultsSettled, scratch, text, treeDigest, treeState, waitFor, type OpenStudio } from './support/studio-harness'

const P = 'p'
const ENGINES: [string, string] = ['pi', 'prime']

type Failure = { code: string; message: string }

/** Run something that is expected to throw and report the studio failure instead of crashing the test. */
async function attempt<T>(run: () => Promise<T>): Promise<{ value: T | null; failure: Failure | null }> {
  try {
    return { value: await run(), failure: null }
  } catch (error) {
    const failure = error as Partial<StudioFailure>
    return { value: null, failure: { code: typeof failure?.code === 'string' ? failure.code : 'throw', message: String(failure?.message ?? error) } }
  }
}

const worktreeCount = (repo: string): number => git(repo, ['worktree', 'list', '--porcelain']).split('\n').filter((line) => line.startsWith('worktree ')).length
const compareBranches = (repo: string): string[] => git(repo, ['branch', '--list', 'agentui-compare-*']).split('\n').map((line) => line.replace(/^[*+]\s*/, '').trim()).filter(Boolean)
const commitAll = (dir: string, message: string): void => {
  git(dir, ['add', '-A'])
  git(dir, ['commit', '-q', '-m', message])
}
const laneOf = (record: CompareRecord, index: 0 | 1): string => record.worktrees[index]!.path
const pathKey = (value: string): string => (process.platform === 'win32' ? resolve(value).toLowerCase() : resolve(value))
const sameDir = (a: string, b: string): boolean => {
  try {
    return pathKey(realpathSync(a)) === pathKey(realpathSync(b))
  } catch {
    return pathKey(a) === pathKey(b)
  }
}
const actions = (entries: AdoptEntryView[]): Record<string, string> => Object.fromEntries(entries.map((entry) => [entry.path, entry.action]))
const reasons = (entries: AdoptEntryView[]): Record<string, string> => Object.fromEntries(entries.map((entry) => [entry.path, entry.reason ?? '']))
const donePaths = (outcome: AdoptOutcome): string[] => outcome.results.filter((step) => step.status === 'done').map((step) => step.path)

async function startPair(repo: string, studio: OpenStudio, task = '对比任务') {
  const baseline = git(repo, ['rev-parse', 'HEAD']).trim()
  const preview = await studio.svc.previewComparison({ projectId: P, cwd: repo, task, engines: ENGINES })
  const record = await studio.svc.startComparison({ projectId: P, cwd: repo, task, engines: ENGINES, baseline, previewToken: preview.token })
  return { baseline, preview, record }
}

describe('C1.1 adoption is planned from the complete difference and protects the user version', () => {
  it('C1.1/1 a committed lane change to a file the user edited afterwards is refused as a group, even with confirmation', async () => {
    // deletion committed in the lane, later edit in the main directory
    const repoA = createGitRepo({ 'README.md': 'R\n', 'app.ts': 'BASE\n', 'other.txt': 'KEEP\n' })
    const a = openStudio(scratch('c11-del'))
    const pairA = await startPair(repoA, a)
    const laneA = laneOf(pairA.record, 0)
    git(laneA, ['rm', '-q', 'app.ts'])
    git(laneA, ['commit', '-q', '-m', 'lane deletes app.ts'])
    put(repoA, 'app.ts', 'LATER HUMAN EDIT\n')
    const beforeA = treeState(repoA)
    const planA = await a.svc.planAdoption({ projectId: P, comparisonId: pairA.record.id, engine: 'pi', confirmDeletes: ['app.ts'] })
    const outcomeA = await a.svc.adoptComparison({ projectId: P, comparisonId: pairA.record.id, engine: 'pi', token: planA.token, confirmDeletes: ['app.ts'] })
    const afterA = treeState(repoA)
    const storedA = a.svc.listComparisons(P).find((item) => item.id === pairA.record.id)!
    assertMetric('C1.1', 'adopt.dirtyTargetAfter', 'LATER HUMAN EDIT', text(repoA, 'app.ts').trim())
    assertMetric('C1.1', 'adopt.committedDeletionRefused', { ok: false, planAction: 'blocked', written: [], adopted: null, treeChanged: [], indexSame: true, untouched: 'KEEP' }, {
      ok: outcomeA.ok,
      planAction: planA.entries.find((entry) => entry.path === 'app.ts')?.action ?? null,
      written: donePaths(outcomeA),
      adopted: storedA.adopted,
      treeChanged: changedPaths(beforeA, afterA),
      indexSame: beforeA.indexEntries === afterA.indexEntries,
      untouched: text(repoA, 'other.txt').trim(),
    })
    note('C1.1', 'adopt.committedDeletionRefused', { planReason: reasons(planA.entries)['app.ts'] ?? null, report: outcomeA.report })

    // edit committed in the lane, later edit of the same file in the main directory
    const repoB = createGitRepo({ 'README.md': 'R\n', 'app.ts': 'BASE\n' })
    const b = openStudio(scratch('c11-mod'))
    const pairB = await startPair(repoB, b)
    const laneB = laneOf(pairB.record, 0)
    put(laneB, 'app.ts', 'LANE VERSION\n')
    commitAll(laneB, 'lane edits app.ts')
    put(repoB, 'app.ts', 'LATER HUMAN EDIT\n')
    const beforeB = treeState(repoB)
    const planB = await b.svc.planAdoption({ projectId: P, comparisonId: pairB.record.id, engine: 'pi' })
    const outcomeB = await b.svc.adoptComparison({ projectId: P, comparisonId: pairB.record.id, engine: 'pi', token: planB.token, confirmDeletes: [] })
    const afterB = treeState(repoB)
    assertMetric('C1.1', 'adopt.editedTargetRefused', { ok: false, planAction: 'blocked', written: [], treeChanged: [], target: 'LATER HUMAN EDIT' }, {
      ok: outcomeB.ok,
      planAction: planB.entries.find((entry) => entry.path === 'app.ts')?.action ?? null,
      written: donePaths(outcomeB),
      treeChanged: changedPaths(beforeB, afterB),
      target: text(repoB, 'app.ts').trim(),
    })
    note('C1.1', 'adopt.editedTargetRefused', { planReason: reasons(planB.entries)['app.ts'] ?? null })
  }, 90_000)

  it('C1.1/2 user deleted target, rename of both ends, same-name addition, committed and uncommitted differences, empty lane', async () => {
    // (a) the user deleted a file the lane only edited: adopting would recreate it
    const repoA = createGitRepo({ 'm.txt': 'BASE\n' })
    const a = openStudio(scratch('c112-a'))
    const pairA = await startPair(repoA, a)
    put(laneOf(pairA.record, 0), 'm.txt', 'LANE EDIT\n')
    commitAll(laneOf(pairA.record, 0), 'lane edit')
    rmSync(join(repoA, 'm.txt'))
    const planA = await a.svc.planAdoption({ projectId: P, comparisonId: pairA.record.id, engine: 'pi' })
    const outcomeA = await a.svc.adoptComparison({ projectId: P, comparisonId: pairA.record.id, engine: 'pi', token: planA.token, confirmDeletes: [] })
    assertMetric('C1.1', 'adopt.userDeletedTarget', { ok: false, action: 'blocked', recreated: false, reason: '目标文件已被删除' }, {
      ok: outcomeA.ok,
      action: planA.entries[0]?.action ?? null,
      recreated: existsSync(join(repoA, 'm.txt')),
      reason: (reasons(planA.entries)['m.txt'] ?? '').split('；')[0]!,
    })

    // (b) rename in the lane: the old path is a deletion in the main directory and needs its own confirmation
    const repoB = createGitRepo({ 'old.txt': 'OLD\n', 'keep.txt': 'K\n' })
    const b = openStudio(scratch('c112-b'))
    const pairB = await startPair(repoB, b)
    const laneB = laneOf(pairB.record, 0)
    git(laneB, ['mv', 'old.txt', 'new.txt'])
    put(laneB, 'new.txt', 'RENAMED\n')
    commitAll(laneB, 'rename')
    const headBefore = git(repoB, ['rev-parse', 'HEAD']).trim()
    const planNo = await b.svc.planAdoption({ projectId: P, comparisonId: pairB.record.id, engine: 'pi' })
    const outcomeNo = await b.svc.adoptComparison({ projectId: P, comparisonId: pairB.record.id, engine: 'pi', token: planNo.token, confirmDeletes: [] })
    const oldKept = text(repoB, 'old.txt') === 'OLD\n' && !existsSync(join(repoB, 'new.txt'))
    const planYes = await b.svc.planAdoption({ projectId: P, comparisonId: pairB.record.id, engine: 'pi', confirmDeletes: ['old.txt'] })
    const outcomeYes = await b.svc.adoptComparison({ projectId: P, comparisonId: pairB.record.id, engine: 'pi', token: planYes.token, confirmDeletes: ['old.txt'] })
    assertMetric('C1.1', 'adopt.renameBothEnds', { withoutConfirm: { ok: false, nothingWritten: true }, withConfirm: { ok: true, old: 'missing', content: 'RENAMED', keep: 'K', headSame: true } }, {
      withoutConfirm: { ok: outcomeNo.ok, nothingWritten: oldKept },
      withConfirm: {
        ok: outcomeYes.ok,
        old: existsSync(join(repoB, 'old.txt')) ? 'present' : 'missing',
        content: existsSync(join(repoB, 'new.txt')) ? text(repoB, 'new.txt').trim() : 'missing',
        keep: text(repoB, 'keep.txt').trim(),
        headSame: git(repoB, ['rev-parse', 'HEAD']).trim() === headBefore,
      },
    })
    note('C1.1', 'adopt.renameBothEnds', { planWithoutConfirm: planNo.entries.map((entry) => [entry.path, entry.kind, entry.action, entry.reason ?? null]), planWithConfirm: planYes.entries.map((entry) => [entry.path, entry.kind, entry.action]) })

    // (c) the lane adds a path that already exists (untracked) in the main directory
    const repoC = createGitRepo({ 'c.txt': 'C\n' })
    const c = openStudio(scratch('c112-c'))
    const pairC = await startPair(repoC, c)
    const laneC = laneOf(pairC.record, 0)
    put(laneC, 'extra.txt', 'FROM LANE\n')
    commitAll(laneC, 'add extra')
    put(repoC, 'extra.txt', 'LOCAL\n')
    const planC = await c.svc.planAdoption({ projectId: P, comparisonId: pairC.record.id, engine: 'pi' })
    const outcomeC = await c.svc.adoptComparison({ projectId: P, comparisonId: pairC.record.id, engine: 'pi', token: planC.token, confirmDeletes: [] })
    assertMetric('C1.1', 'adopt.sameNameAdditionRefused', { ok: false, action: 'blocked', localFile: 'LOCAL', reason: '目标已有同名文件' }, {
      ok: outcomeC.ok,
      action: planC.entries.find((entry) => entry.path === 'extra.txt')?.action ?? null,
      localFile: text(repoC, 'extra.txt').trim(),
      reason: (reasons(planC.entries)['extra.txt'] ?? '').split('（')[0]!,
    })

    // (d) committed, unstaged and untracked changes of one lane are adopted together
    const repoD = createGitRepo({ 'c.txt': 'C\n', 'd.txt': 'D\n' })
    const d = openStudio(scratch('c112-d'))
    const pairD = await startPair(repoD, d)
    const laneD = laneOf(pairD.record, 0)
    put(laneD, 'c.txt', 'C2\n')
    commitAll(laneD, 'committed edit')
    put(laneD, 'd.txt', 'D2\n')
    put(laneD, 'e.txt', 'E\n')
    const planD = await d.svc.planAdoption({ projectId: P, comparisonId: pairD.record.id, engine: 'pi' })
    const outcomeD = await d.svc.adoptComparison({ projectId: P, comparisonId: pairD.record.id, engine: 'pi', token: planD.token, confirmDeletes: [] })
    assertMetric('C1.1', 'adopt.committedAndUncommitted', { plan: { 'c.txt': 'write', 'd.txt': 'write', 'e.txt': 'write' }, kinds: { 'c.txt': 'modify', 'd.txt': 'modify', 'e.txt': 'add' }, ok: true, disk: { 'c.txt': 'C2', 'd.txt': 'D2', 'e.txt': 'E' }, count: 3 }, {
      plan: actions(planD.entries),
      kinds: Object.fromEntries(planD.entries.map((entry) => [entry.path, entry.kind])),
      ok: outcomeD.ok,
      disk: { 'c.txt': text(repoD, 'c.txt').trim(), 'd.txt': text(repoD, 'd.txt').trim(), 'e.txt': text(repoD, 'e.txt').trim() },
      count: donePaths(outcomeD).length,
    })

    // (e) a lane without any change has nothing to adopt
    const planE = await d.svc.planAdoption({ projectId: P, comparisonId: pairD.record.id, engine: 'prime' })
    const outcomeE = await d.svc.adoptComparison({ projectId: P, comparisonId: pairD.record.id, engine: 'prime', token: planE.token, confirmDeletes: [] })
    assertMetric('C1.1', 'adopt.emptyLaneRefused', { ok: false, empty: true, entries: 0, reason: '没有任何变化' }, {
      ok: outcomeE.ok,
      empty: planE.empty,
      entries: planE.entries.length,
      reason: (outcomeE.reason ?? '').includes('没有任何变化') ? '没有任何变化' : (outcomeE.reason ?? ''),
    })
  }, 180_000)

  it('C1.1/3 preview and execution come from the same plan; after a refusal the target, index, unselected paths and adoption marker are intact', async () => {
    const repo = createGitRepo({ 'x.txt': 'X\n', 'y.txt': 'Y\n', 'z.txt': 'Z\n' })
    const studio = openStudio(scratch('c113'))
    const { record } = await startPair(repo, studio)
    const lane = laneOf(record, 0)
    put(lane, 'x.txt', 'X2\n')
    put(lane, 'y.txt', 'Y2\n')
    put(lane, 'z.txt', 'Z2\n')
    commitAll(lane, 'lane changes')
    const base = { projectId: P, comparisonId: record.id, engine: 'pi' }
    const plan = await studio.svc.planAdoption({ ...base })
    const before = treeState(repo)
    // A selection other than the one that was previewed is not the plan the user saw.
    const otherSelection = await studio.svc.adoptComparison({ ...base, token: plan.token, confirmDeletes: [], selectedPaths: ['x.txt'] })
    const refusedState = treeState(repo)
    const markerAfterRefusal = studio.svc.listComparisons(P)[0]!.adopted
    const selected = await studio.svc.planAdoption({ ...base, selectedPaths: ['x.txt', 'y.txt'] })
    const adopted = await studio.svc.adoptComparison({ ...base, token: selected.token, confirmDeletes: [], selectedPaths: ['x.txt', 'y.txt'] })
    const after = treeState(repo)
    const stored = studio.svc.listComparisons(P)[0]!
    assertMetric('C1.1', 'adopt.samePlanOnly', { refusal: { ok: false, treeSame: true, markerNull: true }, adoption: { ok: true, written: ['x.txt', 'y.txt'], disk: { x: 'X2', y: 'Y2', z: 'Z' }, indexSame: true, marker: 'pi', changed: ['x.txt', 'y.txt'] } }, {
      refusal: { ok: otherSelection.ok, treeSame: treeDigest(before) === treeDigest(refusedState), markerNull: markerAfterRefusal === null },
      adoption: {
        ok: adopted.ok,
        written: donePaths(adopted).sort(),
        disk: { x: text(repo, 'x.txt').trim(), y: text(repo, 'y.txt').trim(), z: text(repo, 'z.txt').trim() },
        indexSame: refusedState.indexEntries === after.indexEntries,
        marker: stored.adopted,
        changed: changedPaths(refusedState, after).sort(),
      },
    })
    note('C1.1', 'adopt.samePlanOnly', { planEntries: plan.entries.map((entry) => [entry.path, entry.action]), selectedEntries: selected.entries.map((entry) => [entry.path, entry.action, entry.reason ?? null]), refusalReport: otherSelection.report })
  }, 90_000)
})

describe('C1.2 / C1.3 the same validation for preview, creation and start; a pinned common baseline', () => {
  it('C1.2/1 preview, creation and start validate the project and the real tree with the same rules', async () => {
    const repo = createGitRepo({ 'a.txt': 'A\n' })
    const owned: string[] = [repo]
    const studio = openStudio(scratch('c12'), { projectRoots: (id) => (id === P ? owned : []) })
    const baseline = git(repo, ['rev-parse', 'HEAD']).trim()
    const plain = scratch('c12-plain')
    const noCommit = scratch('c12-nocommit')
    git(noCommit, ['init', '-q', '-b', 'main'])
    // registered directories of the project, so the tree itself (not the ownership) is what is checked
    owned.push(plain, noCommit)
    const foreign = createGitRepo({ 'b.txt': 'B\n' })
    const codes = async (cwd: string, task: string, engines: [string, string], projectId = P) => {
      const preview = await attempt(() => studio.svc.previewComparison({ projectId, cwd, task, engines }))
      const start = await attempt(() => studio.svc.startComparison({ projectId, cwd, task, engines, baseline, previewToken: 'x'.repeat(64) }))
      return { preview: preview.failure?.code ?? 'none', start: start.failure?.code ?? 'none' }
    }
    const blank = await codes(repo, '   ', ENGINES)
    const same = await codes(repo, '任务', ['pi', 'pi'])
    const notGit = await codes(plain, '任务', ENGINES)
    const empty = await codes(noCommit, '任务', ENGINES)
    const unowned = await codes(foreign, '任务', ENGINES)
    const unknown = await codes(repo, '任务', ENGINES, 'no-such-project')
    const expected = { blankTask: 'invalid-input', sameEngine: 'invalid-input', notGit: 'unsupported', noCommit: 'unsupported', unownedDirectory: 'forbidden', unknownProject: 'not-found' }
    assertMetric('C1.2', 'preview.validation', expected, { blankTask: blank.preview, sameEngine: same.preview, notGit: notGit.preview, noCommit: empty.preview, unownedDirectory: unowned.preview, unknownProject: unknown.preview })
    assertMetric('C1.2', 'start.validation', expected, { blankTask: blank.start, sameEngine: same.start, notGit: notGit.start, noCommit: empty.start, unownedDirectory: unowned.start, unknownProject: unknown.start })
  }, 90_000)

  it('C1.2/2 blank task, duplicate or missing engines, an engine that went away and an invalid directory create no resource', async () => {
    const repo = createGitRepo({ 'a.txt': 'A\n' })
    const stateDir = scratch('c122')
    let ready = new Set(['pi', 'prime'])
    const studio = openStudio(stateDir, { engineReady: (engine) => ready.has(engine), projectRoots: () => [repo] })
    const baseline = git(repo, ['rev-parse', 'HEAD']).trim()
    const foreign = createGitRepo({ 'b.txt': 'B\n' })
    const resources = () => ({ worktrees: worktreeCount(repo), branches: compareBranches(repo).length, records: studio.svc.listComparisons(P).length })
    const expectZero = async (label: string, run: () => Promise<unknown>) => {
      const before = resources()
      const outcome = await attempt(run)
      const after = resources()
      return { label, code: outcome.failure?.code ?? 'none', created: after.worktrees - before.worktrees + (after.branches - before.branches) + (after.records - before.records) }
    }
    const rows = [
      await expectZero('blank task', () => studio.svc.startComparison({ projectId: P, cwd: repo, task: ' ', engines: ENGINES, baseline, previewToken: 'x'.repeat(64) })),
      await expectZero('same engine twice', () => studio.svc.startComparison({ projectId: P, cwd: repo, task: 'T', engines: ['pi', 'pi'], baseline, previewToken: 'x'.repeat(64) })),
      await expectZero('one engine', () => studio.svc.startComparison({ projectId: P, cwd: repo, task: 'T', engines: ['pi'] as unknown as [string, string], baseline, previewToken: 'x'.repeat(64) })),
      await expectZero('no engines', () => studio.svc.startComparison({ projectId: P, cwd: repo, task: 'T', engines: [] as unknown as [string, string], baseline, previewToken: 'x'.repeat(64) })),
      await expectZero('no preview', () => studio.svc.startComparison({ projectId: P, cwd: repo, task: 'T', engines: ENGINES, baseline })),
      await expectZero('foreign directory', () => studio.svc.startComparison({ projectId: P, cwd: foreign, task: 'T', engines: ENGINES, baseline, previewToken: 'x'.repeat(64) })),
    ]
    // Previewed while both were ready; the second engine disappeared before the confirmed start.
    const preview = await studio.svc.previewComparison({ projectId: P, cwd: repo, task: 'T', engines: ENGINES })
    ready = new Set(['pi'])
    rows.push(await expectZero('engine gone after preview', () => studio.svc.startComparison({ projectId: P, cwd: repo, task: 'T', engines: ENGINES, baseline, previewToken: preview.token })))
    rows.push(await expectZero('preview with one engine ready', () => studio.svc.previewComparison({ projectId: P, cwd: repo, task: 'T', engines: ENGINES })))
    ready = new Set(['pi', 'prime'])
    const previewOk = await studio.svc.previewComparison({ projectId: P, cwd: repo, task: 'T', engines: ENGINES })
    assertMetric('C1.2', 'refusals.createNothing', { created: [0, 0, 0, 0, 0, 0, 0, 0], codes: ['invalid-input', 'invalid-input', 'invalid-input', 'invalid-input', 'stale', 'forbidden', 'failed', 'failed'], recovered: true }, {
      created: rows.map((row) => row.created),
      codes: rows.map((row) => row.code),
      recovered: previewOk.token.length === 32,
    })
    note('C1.2', 'refusals.createNothing', { cases: rows.map((row) => [row.label, row.code]) })
  }, 90_000)

  it('C1.2/3 a valid start really creates two branches and two trees on the baseline and leaves the main tree alone', async () => {
    const repo = createGitRepo({ 'a.txt': 'A\n' })
    put(repo, 'a.txt', 'STAGED-EDIT\n')
    git(repo, ['add', 'a.txt'])
    put(repo, 'dirty.txt', 'UNCOMMITTED\n')
    const studio = openStudio(scratch('c123'))
    const before = treeState(repo)
    const worktreesBefore = worktreeCount(repo)
    const { record, preview } = await startPair(repo, studio)
    const laneHeads = record.worktrees.map((lane) => git(lane.path, ['rev-parse', 'HEAD']).trim())
    const laneDirty: number[] = []
    for (const lane of record.worktrees) laneDirty.push((await studio.git.getStatus(lane.path)).changes.length)
    const branches = compareBranches(repo)
    const after = treeState(repo)
    assertMetric('C1.2', 'start.twoTreesOneBaseline', { newWorktrees: 2, newBranches: 2, branchPrefix: true, laneHeads: [record.baseline, record.baseline], laneDirty: [0, 0], mainChanged: [], previewNamedDirty: ['a.txt', 'dirty.txt'], enginesLaunched: 0 }, {
      newWorktrees: worktreeCount(repo) - worktreesBefore,
      newBranches: branches.length,
      branchPrefix: branches.length === 2 && branches.every((branch) => branch.startsWith('agentui-compare-')),
      laneHeads,
      laneDirty,
      mainChanged: changedPaths(before, after),
      previewNamedDirty: preview.dirtyPaths,
      enginesLaunched: studio.launches.length,
    })
    note('C1.2', 'start.twoTreesOneBaseline', { branches, lanePaths: record.worktrees.map((lane) => lane.path), engines: record.engines })
  }, 90_000)

  it('C1.3/1 + C1.3/2 the preview is bound to commit, branch, content, index, configuration, task, engines and confirmation; refusing costs no tree', async () => {
    const repo = createGitRepo({ 'dirty.txt': 'D0\n', 'tracked.txt': 'T\n' })
    const starts = join(scratch('c13-starts'), 'starts.txt')
    const studio = openStudio(scratch('c13'))
    const staleStarts = async (previewToken: string, change: { task?: string; engines?: [string, string] }) => {
      const before = { worktrees: worktreeCount(repo), records: studio.svc.listComparisons(P).length }
      const outcome = await attempt(() => studio.svc.startComparison({ projectId: P, cwd: repo, task: change.task ?? '任务', engines: change.engines ?? ENGINES, baseline: git(repo, ['rev-parse', 'HEAD']).trim(), previewToken }))
      return { code: outcome.failure?.code ?? 'none', newTrees: worktreeCount(repo) - before.worktrees, newRecords: studio.svc.listComparisons(P).length - before.records }
    }
    const preview = await studio.svc.previewComparison({ projectId: P, cwd: repo, task: '任务', engines: ENGINES })
    // 1. the same dirty path, only its content changes
    put(repo, 'dirty.txt', 'D1\n')
    const contentOnly = await staleStarts(preview.token, {})
    put(repo, 'dirty.txt', 'D0\n')
    // 2. another branch at the same commit
    git(repo, ['checkout', '-q', '-b', 'feature'])
    const branchSwitch = await staleStarts(preview.token, {})
    git(repo, ['checkout', '-q', 'main'])
    git(repo, ['branch', '-q', '-D', 'feature'])
    // 3. a new commit; everything after this is previewed again on the new baseline
    put(repo, 'tracked.txt', 'T1\n')
    commitAll(repo, 'new commit')
    const newCommit = await staleStarts(preview.token, {})
    // a dirty path (unstaged) so that the next step really changes the index
    put(repo, 'dirty.txt', 'D2\n')
    const preview2 = await studio.svc.previewComparison({ projectId: P, cwd: repo, task: '任务', engines: ENGINES })
    // 4. the index changes (the same dirty file is staged; its content stays the same)
    git(repo, ['add', 'dirty.txt'])
    const indexChanged = await staleStarts(preview2.token, {})
    git(repo, ['reset', '-q', '--', 'dirty.txt'])
    // 5. the verification configuration changes
    studio.svc.saveVerification(P, [{ id: 's1', name: '计数', command: counterCommand(starts) }], true, true, repo)
    const configChanged = await staleStarts(preview2.token, {})
    // 6. another task, 7. the same engines in another order
    const preview3 = await studio.svc.previewComparison({ projectId: P, cwd: repo, task: '任务', engines: ENGINES })
    const taskChanged = await staleStarts(preview3.token, { task: '别的任务' })
    const enginesChanged = await staleStarts(preview3.token, { engines: ['prime', 'pi'] })
    const rows = [contentOnly, branchSwitch, newCommit, indexChanged, configChanged, taskChanged, enginesChanged]
    note('C1.3', 'preview.driftRefused', { cases: ['dirty content only', 'branch switch', 'new commit', 'index change', 'configuration change', 'task change', 'engine order'].map((label, index) => [label, rows[index]!.code, rows[index]!.newTrees]) })
    assertMetric('C1.3', 'preview.driftNewTrees', 0, rows.reduce((sum, row) => sum + row.newTrees, 0))
    assertMetric('C1.3', 'preview.driftRefused', { codes: ['stale', 'stale', 'stale', 'stale', 'stale', 'stale', 'stale'], records: [0, 0, 0, 0, 0, 0, 0] }, { codes: rows.map((row) => row.code), records: rows.map((row) => row.newRecords) })
  }, 120_000)

  it('C1.3/3 only a new preview and confirmation creates two trees, both on the new baseline', async () => {
    const repo = createGitRepo({ 'a.txt': 'A\n' })
    const studio = openStudio(scratch('c133'))
    const preview = await studio.svc.previewComparison({ projectId: P, cwd: repo, task: '任务', engines: ENGINES })
    put(repo, 'a.txt', 'A2\n')
    commitAll(repo, 'second commit')
    const refused = await attempt(() => studio.svc.startComparison({ projectId: P, cwd: repo, task: '任务', engines: ENGINES, baseline: preview.baseline, previewToken: preview.token }))
    const treesAfterRefusal = worktreeCount(repo)
    const fresh = await studio.svc.previewComparison({ projectId: P, cwd: repo, task: '任务', engines: ENGINES })
    const record = await studio.svc.startComparison({ projectId: P, cwd: repo, task: '任务', engines: ENGINES, baseline: fresh.baseline, previewToken: fresh.token })
    const heads = record.worktrees.map((lane) => git(lane.path, ['rev-parse', 'HEAD']).trim())
    assertMetric('C1.3', 'baseline.freshPreviewOnly', { refusedBefore: 'stale', treesAfterRefusal: 1, tokenChanged: true, created: 2, bothOnBaseline: true, baselineIsHead: true }, {
      refusedBefore: refused.failure?.code ?? 'none',
      treesAfterRefusal: treesAfterRefusal,
      tokenChanged: fresh.token !== preview.token,
      created: worktreeCount(repo) - treesAfterRefusal,
      bothOnBaseline: heads.length === 2 && heads.every((head) => head === fresh.baseline),
      baselineIsHead: fresh.baseline === git(repo, ['rev-parse', 'HEAD']).trim(),
    })
  }, 90_000)
})

describe('C1.6 / C1.7 adoption confirmation, re-verification, history and cleanup', () => {
  it('C1.6/1 the deletion permission is bound to the real target and the exact selection; any change needs a new preview', async () => {
    const repo = createGitRepo({ 'gone.txt': 'G\n', 'a.txt': 'A\n', 'b.txt': 'B\n' })
    const studio = openStudio(scratch('c161'))
    const { record } = await startPair(repo, studio)
    const lane = laneOf(record, 0)
    git(lane, ['rm', '-q', 'gone.txt'])
    put(lane, 'a.txt', 'A2\n')
    put(lane, 'b.txt', 'B2\n')
    commitAll(lane, 'lane changes')
    const base = { projectId: P, comparisonId: record.id, engine: 'pi' }
    const confirmed = await studio.svc.planAdoption({ ...base, confirmDeletes: ['gone.txt'] })
    // 1. the same preview token, but the deletion permission is taken away
    const permissionRemoved = await studio.svc.adoptComparison({ ...base, token: confirmed.token, confirmDeletes: [] })
    // 2. a plan made without the permission, the permission added when adopting
    const unconfirmed = await studio.svc.planAdoption({ ...base })
    const permissionAdded = await studio.svc.adoptComparison({ ...base, token: unconfirmed.token, confirmDeletes: ['gone.txt'] })
    // 3. the real target changes after the plan was shown
    put(repo, 'gone.txt', 'USER\n')
    const targetChanged = await studio.svc.adoptComparison({ ...base, token: confirmed.token, confirmDeletes: ['gone.txt'] })
    put(repo, 'gone.txt', 'G\n')
    // 4. a selection other than the one in the plan
    const otherSelection = await studio.svc.adoptComparison({ ...base, token: confirmed.token, confirmDeletes: ['gone.txt'], selectedPaths: ['a.txt'] })
    const stateAfterRefusals = treeState(repo)
    const untouchedByRefusals = text(repo, 'gone.txt') === 'G\n' && text(repo, 'a.txt') === 'A\n' && text(repo, 'b.txt') === 'B\n'
    // 5. the same plan, the same selection
    const selected = await studio.svc.planAdoption({ ...base, confirmDeletes: ['gone.txt'], selectedPaths: ['a.txt'] })
    const adopted = await studio.svc.adoptComparison({ ...base, token: selected.token, confirmDeletes: ['gone.txt'], selectedPaths: ['a.txt'] })
    const final = treeState(repo)
    assertMetric('C1.6', 'adopt.permissionBound', { permissionRemoved: false, permissionAdded: false, targetChanged: false, otherSelection: false, nothingWrittenByRefusals: true, samePlanAndSelection: true, written: ['a.txt'], gone: 'G', b: 'B', changed: ['a.txt'] }, {
      permissionRemoved: permissionRemoved.ok,
      permissionAdded: permissionAdded.ok,
      targetChanged: targetChanged.ok,
      otherSelection: otherSelection.ok,
      nothingWrittenByRefusals: untouchedByRefusals,
      samePlanAndSelection: adopted.ok,
      written: donePaths(adopted).sort(),
      gone: text(repo, 'gone.txt').trim(),
      b: text(repo, 'b.txt').trim(),
      changed: changedPaths(stateAfterRefusals, final).sort(),
    })
    note('C1.6', 'adopt.permissionBound', { reports: [permissionRemoved.reason, permissionAdded.reason, targetChanged.reason, otherSelection.reason].filter(Boolean), selectedEntries: selected.entries.map((entry) => [entry.path, entry.action, entry.reason ?? null]) })
  }, 120_000)

  it('C1.6/2 adoption re-verifies in the target directory, or reports pending authorisation / nothing configured; a lane result is never reused', async () => {
    const run = async (mode: 'started' | 'pending' | 'none') => {
      const repo = createGitRepo({ 'f.txt': 'F\n' })
      const stateDir = scratch(`c162-${mode}`)
      const starts = join(stateDir, 'starts.txt')
      const roots = new Set<string>([repo])
      const studio = openStudio(stateDir, { projectRoots: () => [...roots] })
      const steps = [{ id: 's1', name: '计数', command: counterCommand(starts) }]
      if (mode === 'pending') studio.svc.saveVerification(P, steps, true, false, repo)
      const { record } = await startPair(repo, studio)
      const lane = laneOf(record, 0)
      roots.add(lane)
      let laneRunId: string | null = null
      let laneResultStatus: string | null = null
      if (mode === 'started') {
        // A genuinely older green result, produced while the steps were authorised for the lane directory only.
        studio.svc.saveVerification(P, steps, true, true, lane)
        const old = await studio.svc.runVerification({ projectId: P, cwd: lane, stepId: 's1' })
        const first = await resultsSettled(studio.svc, 1)
        laneRunId = old.runId ?? null
        laneResultStatus = first.results.find((result) => result.id === laneRunId)?.status ?? null
        // The user then authorises the main directory; adoption re-verifies there.
        studio.svc.saveVerification(P, steps, true, true, repo)
      }
      put(lane, 'f.txt', 'LANE\n')
      commitAll(lane, 'lane edit')
      const plan = await studio.svc.planAdoption({ projectId: P, comparisonId: record.id, engine: 'pi' })
      const adopted = await studio.svc.adoptComparison({ projectId: P, comparisonId: record.id, engine: 'pi', token: plan.token, confirmDeletes: [] })
      if (mode === 'started') await waitFor(async () => ((await studio.svc.verification(P)).results.length >= 2 && studio.svc.listComparisons(P)[0]!.verificationRunIds.length === 1 ? true : null), 're-verification result', 20_000)
      const snapshot = await studio.svc.verification(P)
      const stored = studio.svc.listComparisons(P)[0]!
      const newResult = snapshot.results.find((result) => result.id === stored.verificationRunIds[0])
      return {
        state: adopted.verification,
        storedState: stored.verification,
        runs: stored.verificationRunIds.length,
        targetIsMainDir: newResult ? sameDir(newResult.cwd, repo) : false,
        newResultStatus: newResult?.status ?? null,
        oldLaneResultReused: laneRunId !== null && stored.verificationRunIds.includes(laneRunId),
        laneResultStatus,
        launchesAfterAdoption: studio.launches.length - (mode === 'started' ? 1 : 0),
        laneLaunchesAfterAdoption: studio.launches.filter((launch) => sameDir(launch.cwd, lane)).length - (mode === 'started' ? 1 : 0),
      }
    }
    const started = await run('started')
    const pending = await run('pending')
    const none = await run('none')
    assertMetric('C1.6', 'verify.afterAdoption', {
      started: { state: 'started', stored: 'started', runs: 1, targetIsMainDir: true, newResultStatus: 'passed', oldLaneResultReused: false, laneLaunchesAfterAdoption: 0 },
      pending: { state: 'pending-authorization', stored: 'pending-authorization', runs: 0, launches: 0 },
      none: { state: 'not-configured', stored: 'not-configured', runs: 0, launches: 0 },
    }, {
      started: { state: started.state, stored: started.storedState, runs: started.runs, targetIsMainDir: started.targetIsMainDir, newResultStatus: started.newResultStatus, oldLaneResultReused: started.oldLaneResultReused, laneLaunchesAfterAdoption: started.laneLaunchesAfterAdoption },
      pending: { state: pending.state, stored: pending.storedState, runs: pending.runs, launches: pending.launchesAfterAdoption },
      none: { state: none.state, stored: none.storedState, runs: none.runs, launches: none.launchesAfterAdoption },
    })
    note('C1.6', 'verify.afterAdoption', { olderLaneResultStatus: started.laneResultStatus, launchesAfterAdoption: started.launchesAfterAdoption })
  }, 180_000)

  it('C1.6/3 after the confirmed adoption: disk, index and history agree, the old confirmation is dead and the new verification ran in the target', async () => {
    const repo = createGitRepo({ 'm.txt': 'M\n', 'new.txt': 'X\n', 'keep.txt': 'K\n' })
    const stateDir = scratch('c163')
    const starts = join(stateDir, 'starts.txt')
    const studio = openStudio(stateDir)
    studio.svc.saveVerification(P, [{ id: 's1', name: '计数', command: counterCommand(starts) }], true, true, repo)
    const { record } = await startPair(repo, studio)
    const lane = laneOf(record, 0)
    put(lane, 'm.txt', 'LANE 2\n')
    rmSync(join(lane, 'new.txt'))
    put(lane, 'born.txt', 'BORN\n')
    commitAll(lane, 'lane: edit, delete and add')
    put(repo, 'user.txt', 'USER\n')
    const before = treeState(repo)
    const plan = await studio.svc.planAdoption({ projectId: P, comparisonId: record.id, engine: 'pi', confirmDeletes: ['new.txt'] })
    const adopted = await studio.svc.adoptComparison({ projectId: P, comparisonId: record.id, engine: 'pi', token: plan.token, confirmDeletes: ['new.txt'] })
    const journalFile = join(stateDir, 'ops', 'comparisons', record.id, String(adopted.opId), 'journal.json')
    const journal = existsSync(journalFile) ? (JSON.parse(readFileSync(journalFile, 'utf8')) as { status: string; kind: string; steps: Array<{ path: string; status: string }> }) : null
    const stored = studio.svc.listComparisons(P)[0]!
    const after = treeState(repo)
    const snapshot = await waitFor(async () => {
      const current = await studio.svc.verification(P)
      return current.results.length >= 1 && studio.svc.listComparisons(P)[0]!.verificationRunIds.length === 1 ? current : null
    }, 're-verification', 20_000)
    const again = await studio.svc.adoptComparison({ projectId: P, comparisonId: record.id, engine: 'pi', token: plan.token, confirmDeletes: ['new.txt'] })
    const final = studio.svc.listComparisons(P)[0]!
    assertMetric('C1.6', 'adopt.diskIndexHistory', { ok: true, disk: { m: 'LANE 2', born: 'BORN', new: 'missing', keep: 'K', user: 'USER' }, indexSame: true, stagedDiffSame: true, headSame: true, changed: ['born.txt', 'm.txt', 'new.txt'], adopted: 'pi', adoptedOpId: true, journal: { exists: true, kind: 'adopt', status: 'done', steps: 3 }, phase: 'adopted' }, {
      ok: adopted.ok,
      disk: { m: text(repo, 'm.txt').trim(), born: existsSync(join(repo, 'born.txt')) ? text(repo, 'born.txt').trim() : 'missing', new: existsSync(join(repo, 'new.txt')) ? 'present' : 'missing', keep: text(repo, 'keep.txt').trim(), user: text(repo, 'user.txt').trim() },
      indexSame: before.indexEntries === after.indexEntries,
      stagedDiffSame: before.cachedDiff === after.cachedDiff,
      headSame: before.head === after.head,
      changed: changedPaths(before, after).sort(),
      adopted: stored.adopted,
      adoptedOpId: Boolean(stored.adoptedOpId),
      journal: { exists: Boolean(journal), kind: journal?.kind ?? null, status: journal?.status ?? null, steps: journal?.steps.length ?? 0 },
      phase: stored.phase,
    })
    assertMetric('C1.6', 'adopt.reverifiedInTarget', { state: 'started', runs: 1, cwdIsTarget: true, launches: 1, laneLaunches: 0, oldConfirmation: false, markerStillSingle: true }, {
      state: adopted.verification,
      runs: final.verificationRunIds.length,
      cwdIsTarget: snapshot.results.length > 0 && snapshot.results.every((result) => sameDir(result.cwd, repo)),
      launches: studio.launches.length,
      laneLaunches: studio.launches.filter((launch) => sameDir(launch.cwd, lane)).length,
      oldConfirmation: again.ok,
      markerStillSingle: final.adopted === 'pi' && final.adoptedOpId === stored.adoptedOpId,
    })
    note('C1.6', 'adopt.reverifiedInTarget', { verificationRunIds: final.verificationRunIds, againReason: again.reason ?? null, report: adopted.report })
  }, 120_000)

  it('C1.7/1 creation, attachment, adoption and cleanup are each on disk before the call returns', async () => {
    const stateDir = scratch('c171')
    const repo = createGitRepo({ 'f.txt': 'F\n' })
    let studio = openStudio(stateDir)
    const { record } = await startPair(repo, studio)
    studio = openStudio(stateDir)
    const afterStart = structuredClone(studio.svc.listComparisons(P)[0]!)
    const onDiskAfterStart = afterStart.worktrees.filter((laneInfo) => laneInfo.path && existsSync(laneInfo.path)).length
    studio.svc.attachComparisonThread(record.id, 'pi', 'lane-pi')
    studio = openStudio(stateDir)
    const afterAttach = structuredClone(studio.svc.listComparisons(P)[0]!)
    const lane = laneOf(record, 0)
    put(lane, 'f.txt', 'LANE\n')
    commitAll(lane, 'lane')
    const plan = await studio.svc.planAdoption({ projectId: P, comparisonId: record.id, engine: 'pi' })
    await studio.svc.adoptComparison({ projectId: P, comparisonId: record.id, engine: 'pi', token: plan.token, confirmDeletes: [] })
    studio = openStudio(stateDir)
    const afterAdopt = structuredClone(studio.svc.listComparisons(P)[0]!)
    const onDiskAfterAdopt = afterAdopt.worktrees.filter((laneInfo) => laneInfo.path && existsSync(laneInfo.path)).length
    const preview = await studio.svc.cleanupPreview(record.id)
    await studio.svc.cleanupComparison(record.id, { token: preview.token })
    studio = openStudio(stateDir)
    const afterCleanup = structuredClone(studio.svc.listComparisons(P)[0]!)
    assertMetric('C1.7', 'phases.persisted', { prepared: { phase: 'prepared', recordedLanes: 2, onDisk: 2 }, attached: { phase: 'running', thread: 'lane-pi' }, adopted: { phase: 'adopted', marker: 'pi', opId: true, onDisk: 2 }, cleaned: { phase: 'cleaned', lanesWithPaths: 0, onDisk: 0 } }, {
      prepared: { phase: afterStart.phase, recordedLanes: afterStart.worktrees.length, onDisk: onDiskAfterStart },
      attached: { phase: afterAttach.phase, thread: afterAttach.worktrees[0]!.threadId },
      adopted: { phase: afterAdopt.phase, marker: afterAdopt.adopted, opId: Boolean(afterAdopt.adoptedOpId), onDisk: onDiskAfterAdopt },
      cleaned: { phase: afterCleanup.phase, lanesWithPaths: afterCleanup.worktrees.filter((laneInfo) => laneInfo.path).length, onDisk: afterCleanup.worktrees.filter((laneInfo) => laneInfo.path && existsSync(laneInfo.path)).length },
    })
  }, 120_000)

  it('C1.7/2 a lane whose worktree creation fails keeps what really exists on record; after a restart the rest is cleaned and nothing is orphaned', async () => {
    const repo = createGitRepo({ 'f.txt': 'F\n', 'README.md': 'R\n' })
    // A post-checkout hook that fails on the second checkout: the second lane's branch and directory
    // come into existence, but `git worktree add` reports a failure.
    writeFileSync(
      join(repo, '.git', 'hooks', 'post-checkout'),
      ['#!/bin/sh', 'common="$(git rev-parse --git-common-dir)"', 'n=$(cat "$common/checkout-count" 2>/dev/null || echo 0)', 'n=$((n+1))', 'echo "$n" > "$common/checkout-count"', '[ "$n" -ne 2 ]', ''].join('\n'),
    )
    const stateDir = scratch('c172')
    let studio = openStudio(stateDir)
    const baseline = git(repo, ['rev-parse', 'HEAD']).trim()
    const preview = await studio.svc.previewComparison({ projectId: P, cwd: repo, task: '任务', engines: ENGINES })
    const started = await attempt(() => studio.svc.startComparison({ projectId: P, cwd: repo, task: '任务', engines: ENGINES, baseline, previewToken: preview.token }))
    studio = openStudio(stateDir)
    const record = studio.svc.listComparisons(P)[0]
    const hookRuns = Number(readFileSync(join(repo, '.git', 'checkout-count'), 'utf8').trim())
    const onDisk = record ? record.worktrees.map((lane) => ({ engine: lane.engine, recorded: lane.path.length > 0, exists: lane.path ? existsSync(lane.path) : false })) : []
    // every worktree git registered under this comparison's root must have a path on record
    const registeredPaths = git(repo, ['worktree', 'list', '--porcelain']).split('\n').filter((line) => line.startsWith('worktree ')).map((line) => line.slice('worktree '.length)).filter((path) => path.includes('.worktrees'))
    const recordedPaths = record?.worktrees.map((lane) => lane.path) ?? []
    const everythingOnRecord = registeredPaths.length > 0 && registeredPaths.every((path) => recordedPaths.some((recorded) => recorded && sameDir(recorded, path)))
    const registered = worktreeCount(repo)
    const branchList = compareBranches(repo)
    const plan: { value: AdoptPreview | null; failure: Failure | null } = record ? await attempt(() => studio.svc.planAdoption({ projectId: P, comparisonId: record.id, engine: 'pi' })) : { value: null, failure: { code: 'none', message: 'no record' } }
    const cleanupPreview = record ? await studio.svc.cleanupPreview(record.id) : null
    const cleaned = record && cleanupPreview ? await studio.svc.cleanupComparison(record.id, { token: cleanupPreview.token }) : { ok: false, removed: [], branches: [] }
    studio = openStudio(stateDir)
    const final = record ? studio.svc.listComparisons(P)[0]! : null
    assertMetric('C1.7', 'halfBuilt.continues', { startFailed: 'failed', hookRan: 2, phase: 'failed', recordedLanes: 2, everythingThatExistsIsOnRecord: true, gitWorktrees: 3, gitBranches: 2, firstLaneStillUsable: true, cleanupRefusedNothing: 0, cleaned: true, worktreesAfter: 1, branchesAfter: 0, phaseAfter: 'cleaned' }, {
      startFailed: started.failure?.code ?? 'none',
      hookRan: hookRuns,
      phase: record?.phase ?? 'none',
      recordedLanes: record?.worktrees.length ?? 0,
      everythingThatExistsIsOnRecord: everythingOnRecord,
      gitWorktrees: registered,
      gitBranches: branchList.length,
      firstLaneStillUsable: plan.value !== null,
      cleanupRefusedNothing: cleanupPreview ? cleanupPreview.blocked : -1,
      cleaned: cleaned.ok,
      worktreesAfter: worktreeCount(repo),
      branchesAfter: compareBranches(repo).length,
      phaseAfter: final?.phase ?? 'none',
    })
    note('C1.7', 'halfBuilt.continues', { message: started.failure?.message ?? null, lanes: onDisk, registeredPaths, recordedPaths, branchesBefore: branchList, phaseNote: record?.phaseNote ?? null, cleanupPreview: cleanupPreview?.items.map((item) => [item.engine, item.exists, item.halfRemoved, item.reason]) ?? null, cleanupReason: cleaned.ok ? null : cleaned.reason ?? null })
  }, 180_000)

  it('C1.7/3 cleanup states its impact and refuses uncommitted content, a running session and a lane it does not own; an interrupted removal continues after a restart', async () => {
    const repo = createGitRepo({ 'f.txt': 'F\n', 'README.md': 'R\n' })
    const stateDir = scratch('c173')
    let running: string | null = null
    const open = (): OpenStudio => openStudio(stateDir, { threadStatus: (threadId) => (threadId === running ? { status: 'streaming' as const, pendingCount: 0 } : null) })
    let studio = open()
    const { record } = await startPair(repo, studio)
    const pi = laneOf(record, 0)
    const prime = laneOf(record, 1)
    const piBranch = record.worktrees[0]!.branch
    // the user's own worktree next to the ones this app created
    const userTree = `${repo}-user`
    git(repo, ['worktree', 'add', '-q', '-b', 'user-branch', userTree])
    put(userTree, 'mine.txt', 'USER WORK\n')
    const userTreeIntact = () => existsSync(join(userTree, '.git')) && text(userTree, 'mine.txt') === 'USER WORK\n'

    // 1. uncommitted content in the pi lane
    put(pi, 'f.txt', 'UNCOMMITTED\n')
    let preview = await studio.svc.cleanupPreview(record.id)
    let outcome = await studio.svc.cleanupComparison(record.id, { token: preview.token })
    const uncommitted = { blocked: preview.blocked, reason: preview.items[0]!.reason, removed: outcome.removed.length, stillThere: existsSync(pi) && existsSync(prime) }
    // 2. a session still running in the prime lane (the pi change is committed, so its branch will be kept)
    commitAll(pi, 'lane work')
    running = 'lane-prime'
    studio.svc.attachComparisonThread(record.id, 'prime', 'lane-prime')
    preview = await studio.svc.cleanupPreview(record.id)
    outcome = await studio.svc.cleanupComparison(record.id, { token: preview.token })
    const session = { blocked: preview.blocked, reason: preview.items[1]!.reason, removed: outcome.removed.length, stillThere: existsSync(pi) && existsSync(prime), piImpact: preview.items[0]!.impact, piKeepsBranch: preview.items[0]!.keepsBranch }
    running = null
    // 3. a stored record that points at the user's own worktree
    const file = join(stateDir, 'studio.json')
    const stored = JSON.parse(readFileSync(file, 'utf8')) as { comparisons: Array<{ worktrees: Array<{ path: string }> }> }
    const realPrime = stored.comparisons[0]!.worktrees[1]!.path
    stored.comparisons[0]!.worktrees[1]!.path = realpathSync(userTree)
    writeFileSync(file, JSON.stringify(stored))
    studio = open()
    preview = await studio.svc.cleanupPreview(record.id)
    outcome = await studio.svc.cleanupComparison(record.id, { token: preview.token })
    const foreign = { blocked: preview.blocked, owned: preview.items[1]!.owned, reason: preview.items[1]!.reason, removed: outcome.removed.length, intact: userTreeIntact() }
    stored.comparisons[0]!.worktrees[1]!.path = realPrime
    writeFileSync(file, JSON.stringify(stored))
    studio = open()
    // 4. the state changed after the preview
    preview = await studio.svc.cleanupPreview(record.id)
    put(prime, 'README.md', 'CHANGED\n')
    outcome = await studio.svc.cleanupComparison(record.id, { token: preview.token })
    const stale = { ok: outcome.ok, removed: outcome.removed.length }
    put(prime, 'README.md', 'R\n')
    // 5. half of the removal: another program holds a file of the prime lane
    const lock = await lockFile(join(prime, 'README.md'), 'rw')
    rmSync(join(prime, 'README.md.lock-ready'), { force: true })
    preview = await studio.svc.cleanupPreview(record.id)
    outcome = await studio.svc.cleanupComparison(record.id, { token: preview.token })
    const half = { ok: outcome.ok, removed: outcome.removed.length, piGone: !existsSync(pi), primeThere: existsSync(prime), locked: lock.locked }
    // restart while the file is still held: nothing more is removed, the remainder is still known
    studio = open()
    preview = await studio.svc.cleanupPreview(record.id)
    const restarted = { blocked: preview.blocked, listed: preview.items.map((item) => item.exists), halfRemoved: preview.items[1]!.halfRemoved }
    outcome = await studio.svc.cleanupComparison(record.id, { token: preview.token })
    const stillHeld = { ok: outcome.ok, removed: outcome.removed.length, primeThere: existsSync(prime) }
    await lock.release()
    preview = await studio.svc.cleanupPreview(record.id)
    outcome = await studio.svc.cleanupComparison(record.id, { token: preview.token })
    studio = open()
    const final = studio.svc.listComparisons(P)[0]!
    assertMetric('C1.7', 'cleanup.safe', {
      uncommitted: { blocked: 1, removed: 0, stillThere: true },
      session: { blocked: 1, removed: 0, stillThere: true, keepsBranch: true },
      notOwned: { blocked: 1, owned: false, removed: 0, userTreeIntact: true },
      stale: { ok: false, removed: 0 },
      half: { ok: false, removed: 1, firstGone: true, secondThere: true, fileWasHeld: true },
      restarted: { listed: [false, true], refusedWhileHeld: true, nothingMoreRemoved: true },
      finished: { ok: true, worktrees: 2, branches: 1, userTreeIntact: true, piBranchKept: true, phase: 'cleaned' },
    }, {
      uncommitted: { blocked: uncommitted.blocked, removed: uncommitted.removed, stillThere: uncommitted.stillThere },
      session: { blocked: session.blocked, removed: session.removed, stillThere: session.stillThere, keepsBranch: session.piKeepsBranch },
      notOwned: { blocked: foreign.blocked, owned: foreign.owned, removed: foreign.removed, userTreeIntact: foreign.intact },
      stale: { ok: stale.ok, removed: stale.removed },
      half: { ok: half.ok, removed: half.removed, firstGone: half.piGone, secondThere: half.primeThere, fileWasHeld: half.locked },
      restarted: { listed: restarted.listed, refusedWhileHeld: !stillHeld.ok, nothingMoreRemoved: stillHeld.removed === 0 },
      finished: { ok: outcome.ok, worktrees: worktreeCount(repo), branches: compareBranches(repo).length, userTreeIntact: userTreeIntact(), piBranchKept: compareBranches(repo).includes(piBranch), phase: final.phase },
    })
    note('C1.7', 'cleanup.safe', { reasons: { uncommitted: uncommitted.reason, session: session.reason, notOwned: foreign.reason }, piImpact: session.piImpact, halfRemovedAfterRestart: restarted.halfRemoved, remainderReason: stillHeld.ok ? null : 'held file', finishedBranches: compareBranches(repo) })
  }, 300_000)
})
