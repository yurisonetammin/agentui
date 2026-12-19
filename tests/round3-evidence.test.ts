import { execFileSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { GitService } from '../electron/main/git/git-service'
import { StudioService } from '../electron/main/studio-service'
import { TerminalService } from '../electron/main/terminal-service'
import { WorkspaceBrowserService } from '../electron/main/workspace-browser'
import { createHash } from 'node:crypto'
import { presentContextUsage, localCitations } from '../src/shared/context-detail'
import { memoryHasSecret, memoryPreview } from '../src/shared/project-memory'
import { buildTaskCenter } from '../src/shared/task-center'
import { mergeUnsavedFiles, shouldBlockQuit } from '../src/shared/unsaved-edits'
import { fallbackAfterThreadDelete } from '../src/shared/project-navigation'
import { decideVerificationRun } from '../src/shared/verification'
import { isNarrowContainer, measureWorkbench, sessionPaneNeedsReview } from '../src/shared/workbench-layout'
import { renderWorkflowTemplate, WORKFLOW_TEMPLATES } from '../src/shared/workflow-templates'
import type { ThreadEntry } from '../src/shared/types'

// Round 5 migration of the round-3 evidence script to the round-4 StudioService contract. The
// recorded IDs and their meaning are unchanged; every observation is still taken from the real
// service, files and git, never from a hand-written expected value.

const EVIDENCE = process.env.AGENTUI_ROUND3_EVIDENCE_DIR ?? mkdtempSync(join(tmpdir(), 'agentui-round3-evidence-'))
const lines: string[] = []
const results: Record<string, { ok: boolean; expected: string; actual: string }> = {}

function messageOf(error: unknown): string {
  if (error && typeof error === 'object' && 'message' in error && typeof (error as { message?: unknown }).message === 'string') return (error as { message: string }).message
  return error instanceof Error ? error.message : String(error)
}

function record(id: string, expected: string, actual: string, ok: boolean) {
  results[id] = { ok, expected, actual }
  lines.push(`${id} ${ok ? 'PASS' : 'FAIL'}\nexpected: ${expected}\nactual: ${actual}\n`)
}

function git(repo: string, args: string[], allowFail = false) {
  try {
    return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' })
  } catch (error) {
    if (allowFail) return ''
    throw error
  }
}

function repoWith(content: string) {
  const dir = mkdtempSync(join(tmpdir(), 'agentui-r3-'))
  execFileSync('git', ['init', '-b', 'main', dir], { stdio: 'ignore' })
  git(dir, ['config', 'user.email', 'round3@example.com'])
  git(dir, ['config', 'user.name', 'Round3'])
  writeFileSync(join(dir, 'note.txt'), content)
  git(dir, ['add', 'note.txt'])
  git(dir, ['commit', '-m', 'init'])
  return dir
}

function makeStudio(dir: string, trust: 'approval' | 'readonly' = 'approval', stateDir?: string) {
  const terminal = new TerminalService({ onOutput: () => undefined, onExit: () => undefined })
  const state = stateDir ?? mkdtempSync(join(tmpdir(), 'agentui-r3-state-'))
  const svc = new StudioService(join(state, 'studio.json'), terminal, new GitService(), () => trust, {
    projectRoots: (projectId) => (projectId === 'p' ? [dir] : []),
    engineReady: () => true,
  })
  return { svc, terminal, stateFile: join(state, 'studio.json'), stateDir: state }
}

function waitForResult(svc: StudioService, projectId: string, predicate: (item: Awaited<ReturnType<StudioService['verification']>>['results'][number]) => boolean, timeoutMs = 10_000) {
  return new Promise<boolean>((resolve) => {
    const started = Date.now()
    const tick = async () => {
      const snapshot = await svc.verification(projectId)
      if (snapshot.results.some(predicate)) return resolve(true)
      if (Date.now() - started > timeoutMs) return resolve(false)
      setTimeout(() => void tick(), 50)
    }
    void tick()
  })
}

describe('round3 this-run evidence', () => {
  it('records service results for the remaining data items', async () => {
    const files = mergeUnsavedFiles([
      { projectId: 'a', projectName: '甲', cwd: 'E:/a', path: 'src/app.ts' },
      { projectId: 'b', projectName: '乙', cwd: 'E:/b', path: 'src/app.ts' },
    ])
    record('A1.1', '两个项目的未保存文件都会挡住退出', `count=${files.length} block=${shouldBlockQuit(files, false)} discard=${shouldBlockQuit(files, true)}`, files.length === 2 && shouldBlockQuit(files, false) && !shouldBlockQuit(files, true))

    const dir = repoWith('one\n')
    const browser = new WorkspaceBrowserService()
    const read = browser.readFile(dir, 'note.txt')
    const hash = createHash('sha256').update(Buffer.from('one\n')).digest('hex')
    record('A1.3', '读取版本等于正文哈希', `revision=${read.revision} hash=${hash}`, read.revision === hash && read.content === 'one\n')
    const wrote = await browser.writeFile(dir, 'note.txt', 'two\n', read.revision ?? undefined)
    const stale = await browser.writeFile(dir, 'note.txt', 'three\n', read.revision ?? undefined)
    record('A1.4', '旧版本不能覆盖新正文', `first=${wrote.ok} second=${stale.ok} code=${'code' in stale ? stale.code : ''} body=${readFileSync(join(dir, 'note.txt'), 'utf8')}`, wrote.ok === true && stale.ok === false && readFileSync(join(dir, 'note.txt'), 'utf8') === 'two\n')

    const { svc, terminal } = makeStudio(dir)
    svc.saveVerification('p', [{ id: 's1', name: '检查', command: 'echo ROUND3-OK' }], false, false, dir)
    const mismatch = await svc.runVerification({ projectId: 'p', cwd: dir, stepId: 's1', expectedCommand: 'echo OTHER' })
    record('B2.1', '命令和保存的不一致时不启动', JSON.stringify(mismatch), mismatch.started === false)

    let blank = ''
    try {
      svc.saveVerification('p', [{ id: 'bad', name: '空', command: '   ' }], false, false, dir)
      blank = 'saved'
    } catch (error) {
      blank = messageOf(error)
    }
    record('B2.2', '空白命令被拒绝', blank, blank.includes('空') || blank.includes('命令'))

    const autoOff = await svc.runAutomaticTurn({ projectId: 'p', cwd: dir, turnId: 't1', outcome: 'success' })
    record('B2.3', '未启用时后台回合不跑', JSON.stringify(autoOff), autoOff.started === false)

    svc.saveVerification('p', [
      { id: 'ok', name: '通过', command: 'echo STEP-OK' },
      { id: 'bad', name: '失败', command: 'exit 3' },
      { id: 'later', name: '不应跑', command: 'echo AFTER' },
    ], true, true, dir)
    const ordered = await svc.runSavedSteps({
      projectId: 'p',
      cwd: dir,
      commands: [
        { id: 'ok', command: 'echo STEP-OK' },
        { id: 'bad', command: 'exit 3' },
        { id: 'later', command: 'echo AFTER' },
      ],
    })
    const startedCount = ordered.steps.filter((step) => step.runId !== undefined).length
    record('B2.4', '失败后停止，后面的步骤不跑', JSON.stringify(ordered), ordered.ok === false && startedCount === 2 && ordered.steps[2]?.status === 'not-run')

    const readOnly = makeStudio(dir, 'readonly').svc
    readOnly.saveVerification('p', [{ id: 'w', name: '写', command: 'echo hi> out.txt' }], true, true, dir)
    const denied = await readOnly.runVerification({ projectId: 'p', cwd: dir, stepId: 'w', automatic: true })
    const high = decideVerificationRun({ command: 'rm -rf /', preset: 'auto', automatic: true, acknowledgedHighRisk: false })
    record('B2.5', '只读拒绝写入，高风险自动被拦住', `denied=${JSON.stringify(denied)} high=${high.reason}`, denied.started === false && high.allowed === false)

    const beforeStamp = await svc.runVerification({ projectId: 'p', cwd: dir, stepId: 'ok', expectedCommand: 'echo STEP-OK' })
    const finished = await waitForResult(svc, 'p', (item) => item.stepId === 'ok' && item.finishedAt > 0)
    writeFileSync(join(dir, 'note.txt'), 'changed-after\n')
    const resultsAfter = await svc.refreshVerification('p')
    const markedStale = resultsAfter.results.some((item) => item.stepId === 'ok' && item.freshness === 'stale')
    record('B2.6', '同一脏文件再改后结果过期', `started=${beforeStamp.started} finished=${finished} stale=${markedStale} rows=${resultsAfter.results.length}`, beforeStamp.started === true && finished && markedStale)

    record('B2.7', '失败步骤带有退出码', JSON.stringify(ordered), String(ordered.reason ?? '').includes('退出码') && ordered.steps[1]?.exitCode === 3)

    const hangDir = repoWith('hang\n')
    let timeoutText = ''
    await new Promise<void>((resolve) => {
      const slow = new TerminalService({
        onOutput: (event) => { timeoutText += event.text },
        onExit: () => resolve(),
      })
      slow.start(hangDir, 'ping -n 30 127.0.0.1', 400)
    })
    record('B2.8', '短超时走同一终止路径，生产默认仍是 10 分钟', timeoutText.replace(/\s+/g, ' '), timeoutText.includes('400 毫秒') && timeoutText.includes('已自动终止'))

    svc.setCheckpointSource('p', true)
    const manual = await svc.captureCheckpoint({ projectId: 'p', cwd: dir })
    const manualDetail = manual.ok ? svc.checkpointDetail(manual.id, 'p') : null
    record('B3.2', '手动快照保存当前正文', `ok=${manual.ok} files=${manualDetail?.files.map((file) => file.path).join(',') ?? (manual.ok ? '' : manual.reason)}`, manual.ok === true && manualDetail !== null && manualDetail.files.some((file) => file.path === 'note.txt'))

    svc.setCheckpointSource('p', false)
    const keptOff = await svc.captureCheckpoint({ projectId: 'p', cwd: dir })
    record('B3.3', '关闭源码留存后不再写快照', JSON.stringify(keptOff), keptOff.ok === false)
    svc.setCheckpointSource('p', true)

    if (manual.ok) {
      writeFileSync(join(dir, 'note.txt'), 'user-edit\n')
      const preview = await svc.previewRestore({ projectId: 'p', id: manual.id, selected: ['note.txt'] })
      const restored = await svc.restoreCheckpoint({ projectId: 'p', id: manual.id, selected: ['note.txt'], token: preview.token, confirmDeletes: [] })
      const bodyAfterRestore = readFileSync(join(dir, 'note.txt'), 'utf8')
      record('B3.4', '确认后恢复手动快照里的正文', `ok=${restored.ok} body=${bodyAfterRestore}`, restored.ok === true && bodyAfterRestore === 'changed-after\n')
      const undone = await svc.undoRestore({ projectId: 'p', id: manual.id })
      record('B3.5', '撤销恢复把用户编辑写回', `ok=${undone.ok} body=${readFileSync(join(dir, 'note.txt'), 'utf8')}`, undone.ok === true && readFileSync(join(dir, 'note.txt'), 'utf8') === 'user-edit\n')
    }

    const usage = presentContextUsage({ tokens: 1200, contextWindow: 4000, percent: 30 })
    const unknown = presentContextUsage({ tokens: 1200, contextWindow: 0, percent: null })
    record('B4.1', '1200/4000 剩余 2800，非正上限不给百分比', `${usage.remainingLabel} ${usage.percent}; ${unknown.limitLabel} ${unknown.percent}`, usage.remainingLabel === '2,800' && usage.percent === 30 && unknown.percent === null && unknown.limitLabel === '未提供')
    record('B4.2', '本地 @ 引用含行号，且说明不是已读证明', localCitations('看 @src/app.ts#L1-L4').join(','), localCitations('看 @src/app.ts#L1-L4').includes('src/app.ts#L1-L4') && usage.note.includes('不把输入框文字当成已读文件'))

    const thread = { id: 't', projectId: 'p', title: '任务', harness: 'pi', cwd: dir, status: 'idle', createdAt: 1, updatedAt: 1, lastTurnEndedAt: 5 } as ThreadEntry
    const waiting = { ...thread, id: 'w', status: 'waiting_ui' as const, lastTurnEndedAt: undefined }
    const center = buildTaskCenter({ threads: [thread, waiting], projects: [{ id: 'p', name: '甲' }], pending: [{ id: 'u1', threadId: 'w', method: 'confirm', title: '确认' }, { id: 'u2', threadId: 'w', method: 'confirm', title: '再确认' }] })
    record('B1.1', '没有回合结束时间时，仅有时间线也不能算完成；等待排在前面', center.map((item) => `${item.threadId}:${item.kind}:${item.detail}`).join(' | '), center[0]?.threadId === 'w' && center[0]?.detail.includes('2'))
    record('B1.4', '同一会话两个请求合成一行，待处理数为 2', center.map((item) => `${item.threadId}:${item.detail}`).join(' | '), center.filter((item) => item.threadId === 'w').length === 1 && center[0]?.detail.includes('2'))
    const fallback = fallbackAfterThreadDelete(
      [{ id: 'a', projectId: 'p', updatedAt: 2 }, { id: 'b', projectId: 'p', updatedAt: 1 }],
      'a',
      'a',
      'p',
    )
    record('A3.2', '删掉当前会话后落到同一项目的下一会话', JSON.stringify(fallback), fallback.activeThreadId === 'b' && fallback.activeProjectId === 'p')

    const damagedDir = repoWith('keep\n')
    const damagedState = mkdtempSync(join(tmpdir(), 'agentui-r3-damaged-'))
    const damaged = makeStudio(damagedDir, 'approval', damagedState)
    damaged.svc.saveTemplateBody('review', '自定义审查 {{范围}}')
    writeFileSync(damaged.stateFile, '{')
    const reloaded = makeStudio(damagedDir, 'approval', damagedState)
    const damagedNames = readdirSync(damagedState).filter((name) => name.startsWith('studio.json.damaged'))
    record('X3', '损坏的 studio.json 被改名保留，不直接覆盖', damagedNames.join(','), damagedNames.length === 1 && reloaded.svc.templateBody('review') === null)

    let secret = ''
    try {
      svc.addMemory({ projectId: 'p', kind: 'convention', body: 'api_key=sk-testvalue' })
      secret = 'saved'
    } catch (error) {
      secret = messageOf(error)
    }
    const normal = svc.addMemory({ projectId: 'p', kind: 'convention', body: 'Token 用量按项目统计' })
    svc.updateMemory(normal.id, { projectId: 'p', enabled: false })
    const preview = memoryPreview(svc.listMemories('p').filter((item) => item.enabled))
    record('C2.4', '密钥不保存，Token 用量可以保存', secret, secret.includes('密钥') && memoryHasSecret('api_key=sk-testvalue') && !memoryHasSecret('Token 用量'))
    record('C2.1', '停用后的记忆不进入预览', preview.text, !preview.text.includes('Token 用量'))

    const template = WORKFLOW_TEMPLATES[0]!
    const missing = renderWorkflowTemplate(template, {})
    record('C3.1', '缺变量时列出缺失项', `missing=${missing.missing.join(',')} text=${missing.text}`, missing.missing.length === template.variables.length && missing.text.includes('{{') === false && missing.missing.includes('范围'))

    const other = repoWith('elsewhere\n')
    const wrong = await svc.runVerification({ projectId: 'p', cwd: other, stepId: 'ok', expectedCommand: 'echo STEP-OK' })
    record('W2', '别的仓库不能启动已保存的验证', JSON.stringify(wrong), wrong.started === false && String(wrong.reason).includes('不属于'))
    const comparePreview = await svc.previewComparison({ projectId: 'p', cwd: dir, task: '同一件事', engines: ['pi', 'prime'] })
    const compare = await svc.startComparison({ projectId: 'p', cwd: dir, task: '同一件事', engines: ['pi', 'prime'], baseline: comparePreview.baseline, previewToken: comparePreview.token })
    const lane = compare.worktrees[1]?.path
    if (!lane) throw new Error('工作树没有建成')
    // note.txt currently holds the user edit; keep it as the tracked byte for the collision check.
    if (readFileSync(join(dir, 'note.txt'), 'utf8') !== 'user-edit\n') writeFileSync(join(dir, 'note.txt'), 'user-edit\n')
    writeFileSync(join(dir, 'born.txt'), 'mine\n')
    writeFileSync(join(lane, 'born.txt'), 'new\n')
    const adoptPlan = await svc.planAdoption({ projectId: 'p', comparisonId: compare.id, engine: 'prime' })
    const collision = await svc.adoptComparison({ projectId: 'p', comparisonId: compare.id, engine: 'prime', token: adoptPlan.token, confirmDeletes: [] })
    record('W3', '目标已有同名未跟踪文件时整组不采用', JSON.stringify(collision), collision.ok === false && readFileSync(join(dir, 'born.txt'), 'utf8') === 'mine\n')
    const blankStart = await svc.startComparison({ projectId: 'p', cwd: dir, task: '  ', engines: ['pi', 'prime'], baseline: comparePreview.baseline, previewToken: comparePreview.token }).then(() => 'ran', (error) => messageOf(error))
    record('C1.2', '服务拒绝空任务', blankStart, blankStart.includes('先写下'))
    const drifted = await svc.startComparison({ projectId: 'p', cwd: dir, task: '再次', engines: ['pi', 'prime'], baseline: '0'.repeat(40), previewToken: 'stale' }).then(() => 'ran', (error) => messageOf(error))
    record('C1.3', '基线与当前 HEAD 不一致时拒绝创建', drifted, drifted.includes('重新预览'))
    record('W4', '冲突发生在写入前，主目录原文件不变', readFileSync(join(dir, 'note.txt'), 'utf8'), collision.results.length === 0 && readFileSync(join(dir, 'note.txt'), 'utf8') === 'user-edit\n')

    const narrow = measureWorkbench({ containerWidth: 1099, sidebarWidth: 260, sidebarCollapsed: false, panelOpen: false, panelWidth: 390, panelOverlays: false, splitRequested: true, splitRatio: 0.62 })
    const wide = measureWorkbench({ containerWidth: 1100, sidebarWidth: 260, sidebarCollapsed: false, panelOpen: false, panelWidth: 390, panelOverlays: false, splitRequested: true, splitRatio: 0.62 })
    record('A7.3', '1099 进入窄布局，1100 可以分屏', `1099 narrow=${narrow.narrow} review=${narrow.reviewMode}; 1100 narrow=${wide.narrow} split=${wide.splitActive}`, isNarrowContainer(1099) && !isNarrowContainer(1100) && narrow.narrow && wide.splitActive)
    record('A7.2', '宽度不足 546 时进入审阅', String(sessionPaneNeedsReview(545)), sessionPaneNeedsReview(545) && !sessionPaneNeedsReview(546))

    writeFileSync(join(EVIDENCE, 'service.log'), lines.join('\n'))
    writeFileSync(join(EVIDENCE, 'service-results.json'), JSON.stringify(results, null, 2))
    const failed = Object.entries(results).filter(([, row]) => !row.ok).map(([id]) => id)
    expect(failed).toEqual([])
  }, 90_000)

})

afterAll(() => {
  if (!process.env.AGENTUI_ROUND3_EVIDENCE_DIR) rmSync(EVIDENCE, { recursive: true, force: true })
})
