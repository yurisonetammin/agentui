import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { GitService } from '../electron/main/git/git-service'
import { StudioService } from '../electron/main/studio-service'
import { PathGuard } from '../electron/main/studio-writes'
import { TerminalService } from '../electron/main/terminal-service'
import { WorkspaceBrowserService } from '../electron/main/workspace-browser'
import { memoryPreview } from '../src/shared/project-memory'
import { mergeUnsavedFiles, shouldBlockQuit } from '../src/shared/unsaved-edits'

// Round 5 migration: every old round-3 call shape now goes through the round-4 contracts
// (registered project roots, preview tokens, typed capture outcomes, freshness). The intent of
// every case is unchanged; no assertion was dropped.

function git(repo: string, args: string[]) {
  execFileSync('git', ['-C', repo, ...args], { stdio: 'ignore' })
}

function repoWith(content: string) {
  const dir = mkdtempSync(join(tmpdir(), 'agentui-repair-'))
  git(dir, ['init', '-b', 'main'])
  git(dir, ['config', 'user.email', 'repair@example.com'])
  git(dir, ['config', 'user.name', 'Repair'])
  writeFileSync(join(dir, 'note.txt'), content)
  git(dir, ['add', 'note.txt'])
  git(dir, ['commit', '-m', 'init'])
  return dir
}

function studio(dir: string, options: { engineReady?: (engine: string) => boolean } = {}) {
  const terminal = new TerminalService({ onOutput: () => undefined, onExit: () => undefined })
  const stateFile = join(mkdtempSync(join(tmpdir(), 'agentui-studio-state-')), 'studio.json')
  const projectRoots = (projectId: string) => (projectId === 'p' || projectId === 'other' ? [dir] : [])
  return new StudioService(stateFile, terminal, new GitService(), () => 'approval', {
    projectRoots,
    engineReady: options.engineReady ?? (() => true),
  })
}

async function startFromPreview(svc: StudioService, dir: string, task: string, engines: [string, string] = ['pi', 'omp']) {
  const preview = await svc.previewComparison({ projectId: 'p', cwd: dir, task, engines })
  return svc.startComparison({ projectId: 'p', cwd: dir, task, engines, baseline: preview.baseline, previewToken: preview.token })
}

describe('repair P0 data protection', () => {
  it('keeps quit blocked while any project still has an unsaved file', () => {
    const files = mergeUnsavedFiles([
      { projectId: 'a', projectName: 'A', cwd: 'E:/a', path: 'src/app.ts' },
      { projectId: 'a', projectName: 'A', cwd: 'E:/a', path: 'src/app.ts' },
      { projectId: 'b', projectName: 'B', cwd: 'E:/b', path: 'src/app.ts' },
    ])
    expect(files).toHaveLength(2)
    expect(shouldBlockQuit(files, false)).toBe(true)
    expect(shouldBlockQuit([], false)).toBe(false)
    expect(shouldBlockQuit(files, true)).toBe(false)
  })

  it('restores the pre-turn bytes and refuses a rebuilt file', async () => {
    const dir = repoWith('1\n')
    writeFileSync(join(dir, 'note.txt'), '2\n')
    const svc = studio(dir)
    svc.setCheckpointSource('p', true)
    const started = await svc.beginTurnCheckpoint({ projectId: 'p', cwd: dir, threadId: 't', turnId: 'turn-1' })
    expect(started.ok).toBe(true)
    if (!started.ok) return
    writeFileSync(join(dir, 'note.txt'), '3\n')
    await svc.finishTurnCheckpoint(started.id)
    const preview = await svc.previewRestore({ projectId: 'p', id: started.id, selected: ['note.txt'] })
    expect(preview.entries[0]?.action).toBe('restore')
    const restored = await svc.restoreCheckpoint({ projectId: 'p', id: started.id, selected: ['note.txt'], token: preview.token, confirmDeletes: [] })
    expect(restored.ok).toBe(true)
    expect(readFileSync(join(dir, 'note.txt'), 'utf8')).toBe('2\n')
    const staged = execFileSync('git', ['-C', dir, 'diff', '--cached', '--name-only'], { encoding: 'utf8' })
    expect(staged.trim()).toBe('')

    const dir2 = repoWith('keep\n')
    const svc2 = studio(dir2)
    svc2.setCheckpointSource('p', true)
    const started2 = await svc2.beginTurnCheckpoint({ projectId: 'p', cwd: dir2, turnId: 'turn-2' })
    if (!started2.ok) throw new Error('begin failed')
    execFileSync('git', ['-C', dir2, 'rm', 'note.txt'], { stdio: 'ignore' })
    await svc2.finishTurnCheckpoint(started2.id)
    writeFileSync(join(dir2, 'note.txt'), 'rebuilt\n')
    const preview2 = await svc2.previewRestore({ projectId: 'p', id: started2.id, selected: ['note.txt'] })
    expect(preview2.entries[0]?.action).toBe('blocked')
    expect(preview2.entries[0]?.reason).toContain('不能覆盖')
    const blocked = await svc2.restoreCheckpoint({ projectId: 'p', id: started2.id, selected: ['note.txt'], token: preview2.token, confirmDeletes: ['note.txt'] })
    expect(blocked.ok).toBe(false)
    expect(readFileSync(join(dir2, 'note.txt'), 'utf8')).toBe('rebuilt\n')
  }, 20_000)

  it('adopts nothing when an untracked target collides', async () => {
    const dir = repoWith('tracked\n')
    writeFileSync(join(dir, 'local.txt'), 'mine\n')
    const svc = studio(dir)
    const record = await startFromPreview(svc, dir, '改同一个文件')
    const lane = record.worktrees[0]!
    writeFileSync(join(lane.path, 'local.txt'), 'theirs\n')
    execFileSync('git', ['-C', lane.path, 'rm', 'note.txt'], { stdio: 'ignore' })
    const plan = await svc.planAdoption({ projectId: 'p', comparisonId: record.id, engine: 'pi' })
    expect(plan.entries.some((entry) => entry.action === 'blocked')).toBe(true)
    const result = await svc.adoptComparison({ projectId: 'p', comparisonId: record.id, engine: 'pi', token: plan.token, confirmDeletes: [] })
    expect(result.ok).toBe(false)
    expect(result.adopted).toBe(false)
    expect(existsSync(join(dir, 'local.txt'))).toBe(true)
    expect(readFileSync(join(dir, 'local.txt'), 'utf8')).toBe('mine\n')
    expect(existsSync(join(dir, 'note.txt'))).toBe(true)
    expect(svc.listComparisons('p')[0]?.adopted).toBeNull()
  }, 30_000)

  it('runs an enabled automatic check from the main process and does not repeat the turn', async () => {
    const dir = repoWith('1\n')
    const svc = studio(dir)
    svc.saveVerification('p', [{ id: 's1', name: '检查', command: 'echo AUDIT_OK' }], true, true, dir)
    const first = await svc.runAutomaticTurn({ projectId: 'p', cwd: dir, threadId: 'hidden', turnId: 'turn-bg', outcome: 'success' })
    expect(first.started).toBe(true)
    const again = await svc.runAutomaticTurn({ projectId: 'p', cwd: dir, threadId: 'hidden', turnId: 'turn-bg', outcome: 'success' })
    expect(again.started).toBe(false)
    const listed = await svc.refreshVerification('p')
    expect(listed.results.some((item) => item.command === 'echo AUDIT_OK' && item.turnId === 'turn-bg')).toBe(true)
  })

  it('drops a disabled memory from the next preview', () => {
    const dir = repoWith('1\n')
    const svc = studio(dir)
    const saved = svc.addMemory({ projectId: 'p', kind: 'convention', body: '提交前先跑类型检查' })
    const disabled = svc.updateMemory(saved.id, { projectId: 'p', enabled: false })
    expect(disabled.record.enabled).toBe(false)
    expect(disabled.enabledIds).toEqual([])
    const preview = memoryPreview(svc.listMemories('p').filter((item) => item.enabled))
    expect(preview.text).toBe('')
  })

  it('refuses a comparison with a blank task before creating a worktree', async () => {
    const dir = repoWith('1\n')
    const svc = studio(dir)
    await expect(svc.previewComparison({ projectId: 'p', cwd: dir, task: '   ', engines: ['pi', 'omp'] })).rejects.toThrow(/先写下/)
    await expect(svc.startComparison({
      projectId: 'p', cwd: dir, task: '   ', engines: ['pi', 'omp'], baseline: 'a'.repeat(40),
    })).rejects.toThrow(/先写下/)
    expect(svc.listComparisons('p')).toHaveLength(0)
  })

  it('saves a manual snapshot of the working tree and can undo that restore', async () => {
    const dir = repoWith('1\n')
    writeFileSync(join(dir, 'note.txt'), '2\n')
    const svc = studio(dir)
    svc.setCheckpointSource('p', true)
    const captured = await svc.captureCheckpoint({ projectId: 'p', cwd: dir })
    expect(captured.ok).toBe(true)
    if (!captured.ok) return
    const list = svc.listCheckpoints('p')
    expect(list[0]?.baseline).toBe('manual')
    writeFileSync(join(dir, 'note.txt'), '3\n')
    const preview = await svc.previewRestore({ projectId: 'p', id: captured.id, selected: ['note.txt'] })
    expect(preview.entries[0]?.action).toBe('restore')
    const restored = await svc.restoreCheckpoint({ projectId: 'p', id: captured.id, selected: ['note.txt'], token: preview.token, confirmDeletes: [] })
    expect(restored.ok).toBe(true)
    expect(readFileSync(join(dir, 'note.txt'), 'utf8')).toBe('2\n')
    const undone = await svc.undoRestore({ projectId: 'p', id: captured.id })
    expect(undone.ok).toBe(true)
    expect(readFileSync(join(dir, 'note.txt'), 'utf8')).toBe('3\n')
  }, 30_000)

  it('previews a comparison without creating a worktree', async () => {
    const dir = repoWith('1\n')
    const svc = studio(dir)
    const preview = await svc.previewComparison({ projectId: 'p', cwd: dir, task: '同一件事', engines: ['pi', 'omp'] })
    expect(preview.baseline.length).toBe(40)
    expect(preview.token.length).toBeGreaterThan(20)
    expect(svc.listComparisons('p')).toHaveLength(0)
  })

  it('hashes the same bytes it returns as file content', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentui-read-'))
    writeFileSync(join(dir, 'note.txt'), 'same-bytes\n')
    const file = new WorkspaceBrowserService().readFile(dir, 'note.txt')
    expect(file.revision).toBe(createHash('sha256').update(Buffer.from('same-bytes\n')).digest('hex'))
    expect(file.content).toBe('same-bytes\n')
  })

  it('refuses to adopt a file onto a directory and keeps the target', async () => {
    const dir = repoWith('tracked\n')
    mkdirSync(join(dir, 'box'))
    const svc = studio(dir)
    const record = await startFromPreview(svc, dir, '写一个同名路径')
    const lane = record.worktrees[0]!
    writeFileSync(join(lane.path, 'box'), 'not-a-dir\n')
    const plan = await svc.planAdoption({ projectId: 'p', comparisonId: record.id, engine: 'pi', confirmDeletes: [] })
    expect(plan.entries.some((entry) => entry.action === 'blocked' && /目录/.test(entry.reason ?? ''))).toBe(true)
    const result = await svc.adoptComparison({ projectId: 'p', comparisonId: record.id, engine: 'pi', token: plan.token, confirmDeletes: [] })
    expect(result.ok).toBe(false)
    expect(result.adopted).toBe(false)
    expect(new PathGuard(dir).check('box')).toMatchObject({ ok: false })
    expect(existsSync(join(dir, 'box'))).toBe(true)
  }, 30_000)

  it('keeps a custom template and does not overwrite a damaged studio file in place', () => {
    const dir = repoWith('1\n')
    const stateDir = mkdtempSync(join(tmpdir(), 'agentui-damaged-state-'))
    const stateFile = join(stateDir, 'studio.json')
    const terminal = new TerminalService({ onOutput: () => undefined, onExit: () => undefined })
    const make = () => new StudioService(stateFile, terminal, new GitService(), () => 'approval', { projectRoots: () => [dir] })
    const svc = make()
    expect(svc.saveTemplateBody('review', '自定义审查 {{范围}}')).toContain('自定义审查')
    expect(svc.templateBody('review')).toContain('自定义审查')
    svc.resetTemplateBody('review')
    expect(svc.templateBody('review')).toBeNull()
    writeFileSync(stateFile, '{')
    const reloaded = make()
    // The damaged copy is isolated next to the reloaded state file.
    expect(reloaded.templateBody('review')).toBeNull()
    expect(reloaded.damagedFile).not.toBeNull()
    expect(existsSync(stateFile)).toBe(false)
    expect(readdirSync(stateDir).some((name) => name.startsWith('studio.json.damaged'))).toBe(true)
  })

  it('withdraws automatic approval when the saved command changes', async () => {
    const dir = repoWith('1\n')
    const svc = studio(dir)
    svc.saveVerification('p', [{ id: 's1', name: '检查', command: 'echo AUDIT_OK' }], true, true, dir)
    const changed = svc.saveVerification('p', [{ id: 's1', name: '检查', command: 'echo NEW' }], false, false, dir)
    expect(changed.config.enabled).toBe(false)
    expect(changed.config.approvalCurrent).toBe(false)
    expect(changed.config.approvedFingerprint).toBeNull()
    const blocked = await svc.runAutomaticTurn({ projectId: 'p', cwd: dir, turnId: 'after-change', outcome: 'success' })
    expect(blocked.started).toBe(false)
  })

  it('recognizes a symlink when the operating system can create one', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentui-link-'))
    const file = join(dir, 'a.txt')
    const link = join(dir, 'b.txt')
    writeFileSync(file, 'a')
    let created = false
    try {
      symlinkSync(file, link)
      created = true
    } catch {
      created = false
    }
    if (created) {
      const check = new PathGuard(dir).check('b.txt')
      expect(check.ok).toBe(false)
      if (!check.ok) expect(check.reason).toContain('符号链接')
    } else {
      expect(new PathGuard(dir).check('a.txt').ok).toBe(true)
    }
  })

  it('marks a verification stale after the worktree changes and keeps 25 turn checkpoints', async () => {
    const dir = repoWith('1\n')
    const svc = studio(dir)
    svc.setCheckpointSource('p', true)
    svc.saveVerification('p', [{ id: 's1', name: '检查', command: 'echo AUDIT_OK' }], true, true, dir)
    await svc.runAutomaticTurn({ projectId: 'p', cwd: dir, turnId: 'stamp', outcome: 'success' })
    writeFileSync(join(dir, 'extra.txt'), 'later\n')
    const fresh = await svc.refreshVerification('p')
    expect(fresh.results.some((item) => item.command === 'echo AUDIT_OK' && item.freshness === 'stale')).toBe(true)
    for (let index = 0; index < 25; index += 1) {
      const started = await svc.beginTurnCheckpoint({ projectId: 'p', cwd: dir, turnId: `n-${index}` })
      expect(started.ok).toBe(true)
      if (started.ok) await svc.finishTurnCheckpoint(started.id)
    }
    expect(svc.listCheckpoints('p').filter((item) => item.baseline === 'worktree')).toHaveLength(25)
    const pruned = svc.pruneTurnCheckpoints('p', 20)
    expect(pruned.removed).toBe(5)
    expect(svc.listCheckpoints('p').filter((item) => item.baseline === 'worktree')).toHaveLength(20)
  }, 90_000)

  it('reads two lane diffs without changing the main worktree', async () => {
    const dir = repoWith('same\n')
    const svc = studio(dir)
    const record = await startFromPreview(svc, dir, '两条不同改法')
    writeFileSync(join(record.worktrees[0]!.path, 'note.txt'), 'left\n')
    writeFileSync(join(record.worktrees[1]!.path, 'note.txt'), 'right\n')
    const detail = await svc.compareLanes(record.id)
    expect(detail.lanes[0]?.changes.some((change) => change.path === 'note.txt')).toBe(true)
    expect(detail.lanes[1]?.changes.some((change) => change.path === 'note.txt')).toBe(true)
    expect(readFileSync(join(dir, 'note.txt'), 'utf8')).toBe('same\n')
    const staged = execFileSync('git', ['-C', dir, 'diff', '--cached', '--name-only'], { encoding: 'utf8' })
    expect(staged.trim()).toBe('')
  }, 30_000)

  it('refuses to clean a comparison worktree that still has edits', async () => {
    const dir = repoWith('1\n')
    const svc = studio(dir)
    const record = await startFromPreview(svc, dir, '留下改动')
    writeFileSync(join(record.worktrees[0]!.path, 'note.txt'), 'dirty\n')
    const preview = await svc.cleanupPreview(record.id)
    expect(preview.blocked).toBeGreaterThan(0)
    const cleaned = await svc.cleanupComparison(record.id, { token: preview.token })
    expect(cleaned.ok).toBe(false)
    expect(cleaned.reason).toContain('未提交')
    expect(existsSync(record.worktrees[0]!.path)).toBe(true)
  }, 30_000)

  it('records an empty file as empty and a missing file as missing', async () => {
    const dir = repoWith('1\n')
    writeFileSync(join(dir, 'empty.txt'), '')
    const svc = studio(dir)
    svc.setCheckpointSource('p', true)
    const started = await svc.beginTurnCheckpoint({ projectId: 'p', cwd: dir, turnId: 'empty' })
    expect(started.ok).toBe(true)
    if (!started.ok) return
    const before = svc.checkpointDetail(started.id, 'p').files
    expect(before.find((file) => file.path === 'empty.txt')?.before.presence).toBe('empty')
    expect(before.find((file) => file.path === 'note.txt')?.before.presence).toBe('bytes')
    writeFileSync(join(dir, 'born.txt'), 'new\n')
    await svc.finishTurnCheckpoint(started.id)
    const after = svc.checkpointDetail(started.id, 'p').files
    expect(after.some((file) => file.path === 'born.txt' && file.after.presence === 'bytes' && file.after.sha256)).toBe(true)
  }, 30_000)

  it('rejects an empty verification command and reloads the saved steps', async () => {
    const dir = repoWith('1\n')
    const svc = studio(dir)
    expect(() => svc.saveVerification('p', [{ id: 's1', name: '空', command: '   ' }], false, false, dir)).toThrow(/不能为空/)
    svc.saveVerification('p', [{ id: 's1', name: '检查', command: 'echo AUDIT_OK' }], false, false, dir)
    const stateDir = join(svc.storageInfo().file, '..')
    const terminal = new TerminalService({ onOutput: () => undefined, onExit: () => undefined })
    const again = new StudioService(join(stateDir, 'studio.json'), terminal, new GitService(), () => 'approval', { projectRoots: () => [dir] })
    expect((await again.verification('p')).config.steps[0]?.command).toBe('echo AUDIT_OK')
  }, 30_000)

  it('keeps the git index when a later path collides', async () => {
    const dir = repoWith('tracked\n')
    writeFileSync(join(dir, 'staged.txt'), 'staged\n')
    execFileSync('git', ['-C', dir, 'add', 'staged.txt'])
    writeFileSync(join(dir, 'dirty.txt'), 'dirty\n')
    mkdirSync(join(dir, 'box'))
    const before = execFileSync('git', ['-C', dir, 'ls-files', '--stage', '-z'], { encoding: 'utf8' })
    const svc = studio(dir)
    const record = await startFromPreview(svc, dir, '碰撞')
    writeFileSync(join(record.worktrees[0]!.path, 'box'), 'file\n')
    writeFileSync(join(record.worktrees[0]!.path, 'fresh.txt'), 'fresh\n')
    const plan = await svc.planAdoption({ projectId: 'p', comparisonId: record.id, engine: 'pi', confirmDeletes: [] })
    const result = await svc.adoptComparison({ projectId: 'p', comparisonId: record.id, engine: 'pi', token: plan.token, confirmDeletes: [] })
    expect(result.ok).toBe(false)
    expect(existsSync(join(dir, 'fresh.txt'))).toBe(false)
    expect(execFileSync('git', ['-C', dir, 'ls-files', '--stage', '-z'], { encoding: 'utf8' })).toBe(before)
  }, 30_000)

  it('refuses to run a verification command that is no longer the saved one', async () => {
    const dir = repoWith('1\n')
    const svc = studio(dir)
    svc.saveVerification('p', [{ id: 's1', name: '检查', command: 'echo AUDIT_OK' }], false, true, dir)
    const ran = await svc.runVerification({ projectId: 'p', cwd: dir, stepId: 's1', expectedCommand: 'echo NEW_EDIT' })
    expect(ran.started).toBe(false)
    if (!ran.started) expect(ran.reason).toContain('保存')
  })
})
