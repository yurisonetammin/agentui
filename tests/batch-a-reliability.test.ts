import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { WorkspaceBrowserService } from '../electron/main/workspace-browser'
import { applySaveToDraft, decideOpenFile, fileEditKey, isCurrentRequest, isFileDirty } from '../src/shared/file-edit'
import {
  blankProjectDraft,
  captureSend,
  clearSubmittedDraft,
  composerDraftKey,
  editComposerDraft,
  migrateProjectDraft,
  projectDraftKey,
  holdFailedSend,
  readComposerDraft,
  restoreHeldToDraft,
} from '../src/shared/composer-drafts'
import {
  continueThreadForProject,
  fallbackAfterProjectRemove,
  fallbackAfterThreadDelete,
  filterProjectTabs,
  openHomeNavigation,
  selectPrimaryThread,
  selectProjectNavigation,
} from '../src/shared/project-navigation'
import { measureWorkbench, MIN_SPLIT_PAIR, NARROW_BREAKPOINT } from '../src/shared/workbench-layout'
import type { ImageAttachment } from '../src/shared/types'

const image = (id: string): ImageAttachment => ({ id, type: 'image', data: 'abc', mimeType: 'image/png' })

describe('file edit guards', () => {
  it('normalizes workspace and relative path into one key', () => {
    expect(fileEditKey('E:\\Repo\\', 'src\\app.ts')).toBe(fileEditKey('e:/repo', 'src/app.ts'))
  })

  it('keeps the open file focused and asks before leaving a dirty buffer', () => {
    expect(decideOpenFile('a.ts', 'a.ts', true)).toBe('focus')
    expect(decideOpenFile('a.ts', 'b.ts', true)).toBe('confirm-switch')
    expect(decideOpenFile('a.ts', 'b.ts', false)).toBe('load')
    expect(isFileDirty({ baseline: 'a', draft: 'b', binary: false, truncated: false })).toBe(true)
    expect(isFileDirty({ baseline: 'a', draft: 'b', binary: true, truncated: false })).toBe(false)
  })

  it('ignores a late read and keeps keystrokes made after a save snapshot', () => {
    expect(isCurrentRequest(2, 3)).toBe(false)
    expect(isCurrentRequest(3, 3)).toBe(true)
    expect(applySaveToDraft('saved\nmore', 'saved')).toEqual({ baseline: 'saved', draft: 'saved\nmore', dirty: true })
    expect(applySaveToDraft('saved', 'saved').dirty).toBe(false)
  })
})

describe('composer draft isolation', () => {
  it('keeps each project and session draft apart', () => {
    let drafts = new Map()
    drafts = editComposerDraft(drafts, projectDraftKey('proj-a'), () => ({ text: '甲', images: [] }))
    drafts = editComposerDraft(drafts, projectDraftKey('proj-b'), () => ({ text: '乙', images: [] }))
    drafts = editComposerDraft(drafts, 'thread-b', () => ({ text: '副栏', images: [image('1')] }))
    expect(readComposerDraft(drafts, composerDraftKey(null, 'proj-a')).text).toBe('甲')
    expect(readComposerDraft(drafts, composerDraftKey(null, 'proj-b')).text).toBe('乙')
    expect(readComposerDraft(drafts, 'thread-b').images).toHaveLength(1)
    expect(readComposerDraft(drafts, 'thread-c').text).toBe('')
  })

  it('clears only the submitted version and restores it when send fails without newer text', () => {
    let drafts = editComposerDraft(new Map(), 'thread-1', () => ({ text: '第一句', images: [] }))
    const capture = captureSend(drafts, 'thread-1')
    expect(capture?.version).toBe(1)
    drafts = editComposerDraft(drafts, 'thread-1', (draft) => ({ text: `${draft.text}又`, images: [] }))
    const stale = { ...capture!, version: capture!.version }
    expect(clearSubmittedDraft(drafts, stale).get('thread-1')?.text).toBe('第一句又')

    drafts = editComposerDraft(new Map(), 'thread-1', () => ({ text: '待发送', images: [image('s')] }))
    const sent = captureSend(drafts, 'thread-1', 'steer')!
    drafts = clearSubmittedDraft(drafts, sent)
    expect(drafts.get('thread-1')?.text).toBe('')
    expect(drafts.get('thread-1')?.version).toBe(sent.version)
    drafts = editComposerDraft(drafts, 'thread-1', () => ({ text: '发送后新输入', images: [] }))
    expect(drafts.get('thread-1')?.version).toBeGreaterThan(sent.version)
    // Round 4 replaced restoreFailedDraft with an explicit held snapshot: restoring never replaces
    // the newer draft; the failed text is appended after it and its images are kept.
    const held = holdFailedSend([], sent, { threadId: 'thread-1', projectId: null, key: 'thread-1' }, '引擎拒绝', 1)
    drafts = restoreHeldToDraft(drafts, held[0]!)
    expect(drafts.get('thread-1')?.text).toContain('发送后新输入')
    expect(drafts.get('thread-1')?.text).toContain('待发送')
    expect(drafts.get('thread-1')?.images).toEqual(sent.images)

    const empty = clearSubmittedDraft(new Map([['thread-1', { text: '待发送', images: sent.images, version: sent.version }]]), sent)
    const restored = restoreHeldToDraft(empty, held[0]!)
    expect(restored.get('thread-1')?.text).toBe('待发送')
    expect(restored.get('thread-1')?.images).toEqual(sent.images)

    let delayed = editComposerDraft(new Map(), 'thread-1', () => ({ text: 'DELAY', images: [] }))
    const oldSend = captureSend(delayed, 'thread-1')!
    delayed = editComposerDraft(delayed, 'thread-1', () => ({ text: '', images: [] }))
    delayed = editComposerDraft(delayed, 'thread-1', () => ({ text: 'REPLACEMENT', images: [] }))
    delayed = clearSubmittedDraft(delayed, oldSend)
    expect(delayed.get('thread-1')?.text).toBe('REPLACEMENT')
    expect(delayed.get('thread-1')?.version).toBeGreaterThan(oldSend.version)
  })

  it('migrates a project draft after the first thread exists and blanking is explicit', () => {
    let drafts = editComposerDraft(new Map(), projectDraftKey('proj'), () => ({ text: '未发送', images: [image('p')] }))
    drafts = migrateProjectDraft(drafts, 'proj', 'thread-new')
    expect(drafts.has(projectDraftKey('proj'))).toBe(false)
    expect(drafts.get('thread-new')?.text).toBe('未发送')
    expect(drafts.get('thread-new')?.images).toHaveLength(1)
    drafts = editComposerDraft(drafts, projectDraftKey('proj'), () => ({ text: '另一份', images: [] }))
    drafts = blankProjectDraft(drafts, 'proj')
    expect(drafts.has(projectDraftKey('proj'))).toBe(false)
    expect(drafts.get('thread-new')?.text).toBe('未发送')
  })
})

describe('project navigation and layouts', () => {
  const threads = [
    { id: 'a1', projectId: 'A', updatedAt: 10 },
    { id: 'a-old', projectId: 'A', archived: true, updatedAt: 99 },
    { id: 'b1', projectId: 'B', updatedAt: 20 },
    { id: 'b2', projectId: 'B', updatedAt: 30 },
  ]

  it('selecting a thread switches the owning project, and home keeps that project', () => {
    expect(selectPrimaryThread(threads, 'b2')).toEqual({
      activeProjectId: 'B',
      activeThreadId: 'b2',
      homeOpen: false,
    })
    expect(openHomeNavigation('B')).toEqual({ activeProjectId: 'B', activeThreadId: null, homeOpen: true })
    expect(selectProjectNavigation('A', threads, 'b2')).toMatchObject({ activeProjectId: 'A', activeThreadId: null, homeOpen: true })
  })

  it('drops archived and foreign tabs and falls back inside the current project', () => {
    expect(filterProjectTabs(['b1', 'a1', 'missing', 'b1', 'a-old', 'b2'], threads, 'B')).toEqual(['b1', 'b2'])
    expect(fallbackAfterThreadDelete(threads, 'b2', 'b2', 'B')).toEqual({ activeProjectId: 'B', activeThreadId: 'b1' })
    expect(fallbackAfterThreadDelete(threads, 'b1', 'b2', 'B').activeThreadId).toBe('b2')
    expect(fallbackAfterProjectRemove([{ id: 'A' }, { id: 'B' }], threads, 'B', 'B', 'b2')).toEqual({
      activeProjectId: 'A',
      activeThreadId: null,
    })
    expect(continueThreadForProject(threads, 'A')?.id).toBe('a1')
    expect(continueThreadForProject(threads, 'B')?.id).toBe('b2')
  })
})

describe('workbench geometry', () => {
  it('uses one breakpoint and switches to review mode when a split cannot fit', () => {
    expect(NARROW_BREAKPOINT).toBe(1100)
    const tight = measureWorkbench({
      containerWidth: 1152,
      sidebarWidth: 260,
      sidebarCollapsed: false,
      panelOpen: true,
      panelWidth: 390,
      panelOverlays: false,
      splitRequested: true,
      splitRatio: 0.5,
    })
    expect(tight.contentWidth).toBe(1152 - 260 - 390)
    expect(tight.contentWidth).toBeLessThan(MIN_SPLIT_PAIR)
    expect(tight.reviewMode).toBe(true)
    expect(tight.splitActive).toBe(false)
    expect(tight.appliedRatio).toBe(0.5)

    const restored = measureWorkbench({
      containerWidth: 1152,
      sidebarWidth: 260,
      sidebarCollapsed: false,
      panelOpen: false,
      panelWidth: 390,
      panelOverlays: false,
      splitRequested: true,
      splitRatio: 0.62,
    })
    expect(restored.splitActive).toBe(true)
    expect(restored.reviewMode).toBe(false)
    expect(restored.primaryWidth + restored.dividerWidth + restored.splitWidth).toBe(restored.contentWidth)
    const measuredPane = measureWorkbench({
      containerWidth: 1101,
      sidebarWidth: 0,
      sidebarCollapsed: false,
      panelOpen: false,
      panelWidth: 0,
      panelOverlays: true,
      splitRequested: true,
      splitRatio: 0.5,
    })
    expect(measuredPane.primaryWidth + measuredPane.dividerWidth + measuredPane.splitWidth).toBe(1101)
    expect(restored.primaryWidth).toBeGreaterThanOrEqual(280)
    expect(restored.splitWidth).toBeGreaterThanOrEqual(260)

    const edge = measureWorkbench({
      containerWidth: 1100,
      sidebarWidth: 260,
      sidebarCollapsed: false,
      panelOpen: true,
      panelWidth: 390,
      panelOverlays: false,
      splitRequested: false,
      splitRatio: 0.5,
    })
    expect(edge.narrow).toBe(false)
    expect(measureWorkbench({ ...edgeInput(1099) }).narrow).toBe(true)
    expect(measureWorkbench({ ...edgeInput(1099), panelOpen: true }).panelConsumesWidth).toBe(false)
  })
})

describe('workspace file revisions', () => {
  it('rejects a stale or missing revision and keeps same-size external edits', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentui-rev-'))
    const file = join(dir, 'note.txt')
    writeFileSync(file, 'alpha\n')
    const svc = new WorkspaceBrowserService()
    const read = svc.readFile(dir, 'note.txt')
    expect(read.revision).toMatch(/^[a-f0-9]{64}$/)

    const missing = await svc.writeFile(dir, 'note.txt', 'beta\n', '')
    expect(missing).toMatchObject({ ok: false, code: 'revision-required' })
    expect(readFileSync(file, 'utf8')).toBe('alpha\n')

    writeFileSync(file, 'gamma\n')
    const conflict = await svc.writeFile(dir, 'note.txt', 'draft\n', read.revision ?? '')
    expect(conflict.ok).toBe(false)
    if (!conflict.ok) {
      expect(conflict.code).toBe('conflict')
      expect(conflict.diskContent).toBe('gamma\n')
    }
    expect(readFileSync(file, 'utf8')).toBe('gamma\n')

    const fresh = svc.readFile(dir, 'note.txt')
    const saved = await svc.writeFile(dir, 'note.txt', 'saved\n', fresh.revision ?? '')
    expect(saved).toMatchObject({ ok: true })
    rmSync(file)
    const gone = await svc.writeFile(dir, 'note.txt', 'again\n', saved.ok ? saved.revision : '')
    expect(gone).toMatchObject({ ok: false, code: 'missing' })
  })

  it('serializes two saves that share one revision', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentui-rev-'))
    writeFileSync(join(dir, 'note.txt'), 'one\n')
    const svc = new WorkspaceBrowserService()
    const read = svc.readFile(dir, 'note.txt')
    const [first, second] = await Promise.all([
      svc.writeFile(dir, 'note.txt', 'AAA\n', read.revision ?? ''),
      svc.writeFile(dir, 'note.txt', 'BBB\n', read.revision ?? ''),
    ])
    const results = [first, second]
    expect(results.filter((item) => item.ok)).toHaveLength(1)
    expect(results.filter((item) => !item.ok && item.code === 'conflict')).toHaveLength(1)
    const disk = readFileSync(join(dir, 'note.txt'), 'utf8')
    expect(disk === 'AAA\n' || disk === 'BBB\n').toBe(true)
  })
})

function edgeInput(containerWidth: number) {
  return {
    containerWidth,
    sidebarWidth: 260,
    sidebarCollapsed: false,
    panelOpen: false,
    panelWidth: 390,
    panelOverlays: false,
    splitRequested: false,
    splitRatio: 0.5,
  }
}
