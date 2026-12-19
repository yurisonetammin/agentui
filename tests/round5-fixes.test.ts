import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { GitService } from '../electron/main/git/git-service'
import { StudioService } from '../electron/main/studio-service'
import { TerminalService } from '../electron/main/terminal-service'

// Round-5 regression cases: unknown-project memory writes, structural studio.json corruption,
// memory length limits on create and edit, stale restore tokens, and preview token drift.

function terminal() {
  return new TerminalService({ onOutput: () => undefined, onExit: () => undefined })
}

function repoWith(content = '1\n') {
  const dir = mkdtempSync(join(tmpdir(), 'agentui-r5-'))
  execFileSync('git', ['init', '-b', 'main', dir], { stdio: 'ignore' })
  execFileSync('git', ['-C', dir, 'config', 'user.email', 'r5@example.com'])
  execFileSync('git', ['-C', dir, 'config', 'user.name', 'R5'])
  execFileSync('git', ['-C', dir, 'config', 'core.autocrlf', 'false'])
  writeFileSync(join(dir, 'note.txt'), content)
  execFileSync('git', ['-C', dir, 'add', '.'])
  execFileSync('git', ['-C', dir, 'commit', '-m', 'init'], { stdio: 'ignore' })
  return dir
}

function studio(dir: string, stateDir = mkdtempSync(join(tmpdir(), 'agentui-r5-state-'))) {
  const stateFile = join(stateDir, 'studio.json')
  const svc = new StudioService(stateFile, terminal(), new GitService(), () => 'approval', {
    projectRoots: (projectId) => (projectId === 'p' ? [dir] : []),
    engineReady: () => true,
  })
  return { svc, stateFile, stateDir }
}

function sha(file: string): string {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

function messageOf(error: unknown): string {
  if (error && typeof error === 'object' && 'message' in error) return String((error as { message: unknown }).message)
  return String(error)
}

describe('round5 data protection fixes', () => {
  it('refuses a memory added for an unregistered project without touching disk', () => {
    const dir = repoWith()
    const { svc, stateFile } = studio(dir)
    svc.addMemory({ projectId: 'p', kind: 'convention', body: '已知项目' })
    const before = readFileSync(stateFile)
    const digest = sha(stateFile)
    let message = ''
    try {
      svc.addMemory({ projectId: 'unknown-project', kind: 'convention', body: '不该写入' })
    } catch (error) {
      message = messageOf(error)
    }
    expect(message).toContain('项目不存在')
    expect(sha(stateFile)).toBe(digest)
    expect(readFileSync(stateFile).equals(before)).toBe(true)
    expect(svc.memoriesView('unknown-project').records).toHaveLength(0)
    let editMessage = ''
    try {
      svc.updateMemory(svc.memoriesView('p').records[0]!.id, { projectId: 'unknown-project', enabled: false })
    } catch (error) {
      editMessage = messageOf(error)
    }
    expect(editMessage).toContain('不属于当前项目')
    expect(sha(stateFile)).toBe(digest)
  }, 30_000)

  it('enforces blank, 4000 and 4001 characters on both create and edit', () => {
    const dir = repoWith()
    const { svc } = studio(dir)
    const acceptedCreate: number[] = []
    const acceptedEdit: number[] = []
    for (const length of [0, 4000, 4001]) {
      const body = length === 0 ? '   ' : 'x'.repeat(length)
      try {
        const created = svc.addMemory({ projectId: 'p', kind: 'convention', body })
        acceptedCreate.push(created.body.length)
      } catch {
        /* rejected */
      }
    }
    expect(acceptedCreate).toEqual([4000])
    const record = svc.memoriesView('p').records[0]!
    for (const length of [0, 4000, 4001]) {
      const body = length === 0 ? ' \n ' : 'y'.repeat(length)
      try {
        const updated = svc.updateMemory(record.id, { projectId: 'p', body, kind: 'decision' })
        acceptedEdit.push(updated.record.body.length)
      } catch {
        /* rejected */
      }
    }
    expect(acceptedEdit).toEqual([4000])
    const view = svc.memoriesView('p').records[0]!
    expect(view.kind).toBe('decision')
    expect(view.updatedAt).toBeGreaterThanOrEqual(record.createdAt)
    expect(view.source).toBe('手动')
  }, 30_000)

  it('isolates syntactically valid but structurally invalid studio files and stays usable across two starts', () => {
    const dir = repoWith()
    for (const [name, content] of [
      ['broken', '{'],
      ['null-root', 'null'],
      ['null-item', '{"formatVersion":4,"comparisons":[null]}'],
    ] as const) {
      const stateDir = mkdtempSync(join(tmpdir(), `agentui-r5-${name}-`))
      const stateFile = join(stateDir, 'studio.json')
      writeFileSync(stateFile, content)
      const originalDigest = sha(stateFile)
      let first: ReturnType<typeof studio> | null = null
      expect(() => { first = studio(dir, stateDir) }).not.toThrow()
      const created = first!
      expect(existsSync(stateFile)).toBe(false)
      expect(created.svc.damagedFile).not.toBeNull()
      const damaged = readdirSync(stateDir).filter((file) => file.startsWith('studio.json.damaged'))
      expect(damaged).toHaveLength(1)
      expect(sha(join(stateDir, damaged[0]!))).toBe(originalDigest)
      // Service is usable and writes a fresh, valid file for the known project only.
      expect(() => created.svc.addMemory({ projectId: 'p', kind: 'convention', body: `可用-${name}` })).not.toThrow()
      expect(existsSync(stateFile)).toBe(true)
      // Second start reads the newly written file without an exception or another damaged copy.
      const restarted = studio(dir, stateDir)
      expect(restarted.svc.damagedFile).toBeNull()
      expect(restarted.svc.memoriesView('p').records.some((row) => row.body === `可用-${name}`)).toBe(true)
      expect(readdirSync(stateDir).filter((file) => file.startsWith('studio.json.damaged'))).toHaveLength(1)
    }
  }, 30_000)

  it('rejects a restore with an old token and leaves the file untouched', async () => {
    const dir = repoWith('1\n')
    const { svc } = studio(dir)
    svc.setCheckpointSource('p', true)
    writeFileSync(join(dir, 'note.txt'), '2\n')
    const captured = await svc.captureCheckpoint({ projectId: 'p', cwd: dir })
    expect(captured.ok).toBe(true)
    if (!captured.ok) return
    writeFileSync(join(dir, 'note.txt'), '3\n')
    const preview = await svc.previewRestore({ projectId: 'p', id: captured.id, selected: ['note.txt'] })
    writeFileSync(join(dir, 'note.txt'), '4\n')
    const stale = await svc.restoreCheckpoint({ projectId: 'p', id: captured.id, selected: ['note.txt'], token: preview.token, confirmDeletes: [] })
    expect(stale.ok).toBe(false)
    expect(readFileSync(join(dir, 'note.txt'), 'utf8')).toBe('4\n')
  }, 30_000)

  it('invalidates the comparison preview when only a dirty file content changes and creates no trees', async () => {
    const dir = repoWith('base\n')
    writeFileSync(join(dir, 'note.txt'), 'dirty-a\n')
    const { svc } = studio(dir)
    const preview = await svc.previewComparison({ projectId: 'p', cwd: dir, task: '同一件事', engines: ['pi', 'omp'] })
    const worktreesBefore = execFileSync('git', ['-C', dir, 'worktree', 'list', '--porcelain'], { encoding: 'utf8' })
    const branchesBefore = execFileSync('git', ['-C', dir, 'branch', '--list'], { encoding: 'utf8' })
    writeFileSync(join(dir, 'note.txt'), 'dirty-a\n')
    // Same path list and same length, different bytes.
    writeFileSync(join(dir, 'note.txt'), 'dirty-b\n')
    let message = ''
    try {
      await svc.startComparison({ projectId: 'p', cwd: dir, task: '同一件事', engines: ['pi', 'omp'], baseline: preview.baseline, previewToken: preview.token })
    } catch (error) {
      message = messageOf(error)
    }
    expect(message).toContain('重新预览')
    expect(svc.listComparisons('p')).toHaveLength(0)
    expect(execFileSync('git', ['-C', dir, 'worktree', 'list', '--porcelain'], { encoding: 'utf8' })).toBe(worktreesBefore)
    expect(execFileSync('git', ['-C', dir, 'branch', '--list'], { encoding: 'utf8' })).toBe(branchesBefore)
  }, 30_000)
})
