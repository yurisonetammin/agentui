import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { AgentUiApi } from '../../src/shared/types'
import { expect, test } from '@playwright/test'
import { launchQaApp, PROJECT_A } from './support/fixture'

// Round-5 product-path E2E: every test launches its own isolated Electron instance (temp state,
// user-data-dir, HOME, PATH, controllable local engines, receiver log). No real model is called.

async function openHomePanel(page: Awaited<ReturnType<typeof launchQaApp>>['page'], label: string, title: string) {
  await page.getByRole('button', { name: '首页', exact: true }).click()
  await page.getByRole('button', { name: label, exact: true }).click()
  const dialog = page.getByRole('dialog', { name: title })
  await expect(dialog).toBeVisible()
  return dialog
}

test('memory panel: save, disable, refuse empty insert, then insert only the enabled record', async () => {
  const qa = await launchQaApp({ engines: 'both', threads: [{ id: 't1', project: 'a', title: '主会话' }], size: { width: 1280, height: 720 } })
  try {
    const { page } = qa
    const dialog = await openHomePanel(page, '记忆', '项目记忆')
    await dialog.getByLabel('记忆正文').fill('RS-MEM-KEEP')
    await dialog.getByRole('button', { name: '保存', exact: true }).click()
    await expect(dialog.getByText('RS-MEM-KEEP')).toBeVisible()
    await dialog.getByLabel('记忆正文').fill('RS-MEM-DROP')
    await dialog.getByRole('button', { name: '保存', exact: true }).click()
    await expect(dialog.getByText('RS-MEM-DROP')).toBeVisible()

    const dropRow = dialog.locator('li', { hasText: 'RS-MEM-DROP' })
    await dropRow.getByRole('button', { name: '停用', exact: true }).click()
    await expect(dropRow.getByRole('button', { name: '启用', exact: true })).toBeVisible()

    // Uncheck the remaining enabled record -> nothing selected -> insert is refused locally.
    const keepRow = dialog.locator('li', { hasText: 'RS-MEM-KEEP' })
    await expect(keepRow.locator('input[type="checkbox"]')).not.toBeChecked()
    await keepRow.locator('input[type="checkbox"]').check()
    await expect(dialog.getByLabel('记忆插入预览')).toContainText('RS-MEM-KEEP')
    await keepRow.locator('input[type="checkbox"]').uncheck()
    await dialog.getByRole('button', { name: '插入勾选的记忆', exact: true }).click()
    await expect(dialog).toBeVisible()
    await expect(dialog.getByRole('status')).toContainText('没有勾选')
    await keepRow.locator('input[type="checkbox"]').check()
    await dialog.getByRole('button', { name: '插入勾选的记忆', exact: true }).click()
    await expect(page.getByRole('dialog')).toHaveCount(0)
    const composer = page.locator('.composer-textarea').first()
    await expect(composer).toHaveValue(/RS-MEM-KEEP/)
    await expect(composer).not.toHaveValue(/RS-MEM-DROP/)
    expect(qa.receiver().filter((row) => row.event === 'received')).toHaveLength(0)
    expect(qa.pageErrors).toEqual([])
  } finally {
    await qa.close()
  }
})

test('checkpoint panel: policy checkbox reflects the main-process value, snapshot and preview work', async () => {
  const qa = await launchQaApp({ engines: 'both', threads: [{ id: 't1', project: 'a', title: '主会话' }], size: { width: 1280, height: 720 } })
  try {
    const { page } = qa
    const dialog = await openHomePanel(page, '检查点', '回合检查点')
    const keep = dialog.getByLabel('保留源码副本')
    await expect(keep).not.toBeChecked()
    await keep.click()
    await expect(keep).toBeChecked()
    await expect(dialog.getByText('当前：开启', { exact: false })).toBeVisible()
    // Close and reopen: the checkbox reflects the saved main-process policy, not a default.
    await page.keyboard.press('Escape')
    await expect(page.getByRole('dialog')).toHaveCount(0)
    const reopened = await openHomePanel(page, '检查点', '回合检查点')
    await expect(reopened.getByLabel('保留源码副本')).toBeChecked()
    await reopened.getByRole('button', { name: '保存当前检查点', exact: true }).click()
    await expect(reopened.getByRole('status')).toContainText('已保存当前工作区快照')
    const row = reopened.getByRole('button', { name: /手动快照/ }).first()
    await expect(row).toBeVisible()
    await row.click()
    await expect(reopened.getByText(/基线提交/)).toBeVisible()
    await reopened.getByRole('button', { name: '检查恢复差异', exact: true }).click()
    await expect(reopened.getByRole('button', { name: '确认并执行恢复', exact: true })).toBeVisible()
    await reopened.getByRole('button', { name: '取消恢复', exact: true }).click()
    expect(qa.pageErrors).toEqual([])
  } finally {
    await qa.close()
  }
})

test('template panel: cold open carries an enabled memory exactly once, disabled one zero times, no send', async () => {
  const qa = await launchQaApp({
    engines: 'both',
    threads: [{ id: 't1', project: 'a', title: '主会话' }],
    size: { width: 1280, height: 720 },
    seed: (_state, { tempDir }) => {
      const now = Date.now()
      writeFileSync(join(tempDir, 'studio.json'), JSON.stringify({
        formatVersion: 4,
        verification: [],
        results: [],
        comparisons: [],
        templateBodies: {},
        templateVariables: {},
        keepCheckpointSource: {},
        memories: [
          { id: 'mem-on', projectId: PROJECT_A, kind: 'convention', body: 'MEMORY-ONLY-1219', source: '手动', createdAt: now, updatedAt: now, enabled: true },
          { id: 'mem-off', projectId: PROJECT_A, kind: 'convention', body: 'MEMORY-DISABLED-1219', source: '手动', createdAt: now, updatedAt: now, enabled: false },
        ],
      }))
    },
  })
  try {
    const { page } = qa
    const dialog = await openHomePanel(page, '模板', '工作流模板')
    await dialog.getByLabel('范围', { exact: true }).fill('src')
    await dialog.getByLabel('关注点', { exact: true }).fill('错误处理')
    await dialog.getByText('附上已启用的项目记忆').click()
    await expect(dialog.getByText('MEMORY-ONLY-1219')).toBeVisible()
    await expect(dialog.getByText('MEMORY-DISABLED-1219')).toHaveCount(0)
    await dialog.getByRole('button', { name: '放入草稿', exact: true }).click()
    await expect(page.getByRole('dialog')).toHaveCount(0)
    const value = await page.locator('.composer-textarea').first().inputValue()
    expect(value.split('MEMORY-ONLY-1219').length - 1).toBe(1)
    expect(value).not.toContain('MEMORY-DISABLED-1219')
    expect(value).toContain('src')
    // Generation/insertion never sends a prompt to an engine.
    expect(qa.receiver().filter((row) => row.event === 'received')).toHaveLength(0)
    expect(qa.pageErrors).toEqual([])
  } finally {
    await qa.close()
  }
})

test('verification panel: saves a step, runs it and shows the passed result without reopening', async () => {
  const qa = await launchQaApp({ engines: 'both', threads: [{ id: 't1', project: 'a', title: '主会话' }], size: { width: 1280, height: 720 } })
  try {
    const { page } = qa
    const dialog = await openHomePanel(page, '验证', '项目验证')
    await dialog.getByRole('button', { name: '添加步骤', exact: true }).click()
    await dialog.getByLabel('步骤名称 1').fill('面板回声')
    await dialog.getByLabel('步骤命令 1').fill('echo R5_PANEL_OK')
    await dialog.getByRole('button', { name: '保存', exact: true }).click()
    await expect(dialog.getByRole('status')).toContainText('已保存')
    await expect(dialog.getByText('未启用', { exact: false })).toBeVisible()
    await dialog.getByRole('button', { name: '运行此步', exact: true }).click()
    await expect(dialog.getByRole('status')).toContainText('已开始运行')
    // The finished status arrives through the live event subscription, with no reopen.
    await expect(dialog.locator('[aria-label="验证结果"] li', { hasText: '面板回声' }).first()).toContainText('通过', { timeout: 15_000 })
    const results = await dialog.getByRole('status').textContent()
    expect(results).toBeTruthy()
    expect(qa.pageErrors).toEqual([])
  } finally {
    await qa.close()
  }
})

test('compare panel: preview locks a full baseline and creates no worktree before confirmation', async () => {
  const qa = await launchQaApp({ engines: 'both', threads: [{ id: 't1', project: 'a', title: '主会话' }], size: { width: 1280, height: 720 } })
  try {
    const { page } = qa
    const before = execFileSync('git', ['-C', qa.repoA, 'worktree', 'list', '--porcelain'], { encoding: 'utf8' })
    const dialog = await openHomePanel(page, '对比', '多引擎对比')
    await dialog.getByLabel('对比任务').fill('同一件事 R5')
    await dialog.getByRole('button', { name: '预览基线', exact: true }).click()
    await expect(dialog.getByRole('status')).toContainText('基线已锁定')
    await expect(dialog.getByText(/锁定基线 [0-9a-f]{40}/)).toBeVisible()
    const after = execFileSync('git', ['-C', qa.repoA, 'worktree', 'list', '--porcelain'], { encoding: 'utf8' })
    const branches = execFileSync('git', ['-C', qa.repoA, 'branch', '--list'], { encoding: 'utf8' })
    expect(after).toBe(before)
    expect(branches.trim()).toBe('* main')
    expect(qa.receiver().filter((row) => row.event === 'received')).toHaveLength(0)
    expect(qa.pageErrors).toEqual([])
  } finally {
    await qa.close()
  }
})

test('send retry: rejected first delivery keeps NEW-3 and retries the original snapshot exactly once', async () => {
  const qa = await launchQaApp({ engines: 'both', threads: [{ id: 't1', project: 'a', title: '重试会话' }], size: { width: 1280, height: 720 } })
  try {
    const { page } = qa
    await page.locator('.thread-row').first().click()
    const composer = page.locator('.composer-textarea').first()
    await composer.fill('REJECT-1 [[QA reject-first 1500]]')
    await composer.press('Enter')
    // The first delivery reaches the engine and is rejected by it after 1.5s.
    await expect.poll(() => qa.receiver().filter((row) => row.event === 'received').length, { timeout: 15_000 }).toBe(1)
    await composer.fill('NEW-3')
    const retry = page.getByRole('button', { name: /重新发送「REJECT-1/ })
    await expect(retry).toBeVisible({ timeout: 15_000 })
    expect(await composer.inputValue()).toBe('NEW-3')
    const before = qa.receiver().filter((row) => row.event === 'received').map((row) => row.message)
    expect(before).toEqual(['REJECT-1 [[QA reject-first 1500]]'])
    await retry.click()
    await expect.poll(() => qa.receiver().filter((row) => row.event === 'received').length, { timeout: 15_000 }).toBe(2)
    await expect(page.getByRole('button', { name: /重新发送「REJECT-1/ })).toHaveCount(0)
    expect(await composer.inputValue()).toBe('NEW-3')
    const after = qa.receiver().filter((row) => row.event === 'received').map((row) => row.message)
    expect(after).toEqual(['REJECT-1 [[QA reject-first 1500]]', 'REJECT-1 [[QA reject-first 1500]]'])
    expect(qa.pageErrors).toEqual([])
  } finally {
    await qa.close()
  }
})

test('main refuses stale restore tokens even when renderer omits or misreports a dirty buffer', async () => {
  const qa = await launchQaApp({ threads: [{ id: 't1', project: 'a', title: '写入保护' }] })
  try {
    const { page, repoA, projectId } = qa
    await page.locator('.thread-row').first().click()
    const id = await page.evaluate(async ({ projectId, cwd }) => {
      const api = (window as unknown as { agentui: AgentUiApi }).agentui
      await api.studioSetCheckpointSource(projectId, true)
      const snapshot = await api.studioCaptureCheckpoint({ projectId, cwd })
      if (!snapshot.ok) throw new Error('无法保存快照')
      return snapshot.id
    }, { projectId, cwd: repoA })
    const disk = join(repoA, 'README.md')
    writeFileSync(disk, 'LATER USER DISK\n')
    const input = { projectId, id, selected: ['README.md'], confirmDeletes: [] as string[] }
    const token = await page.evaluate(async (request) => {
      const api = (window as unknown as { agentui: AgentUiApi }).agentui
      const plan = await api.studioPreviewRestore(request)
      if (plan.counts.restore !== 1) throw new Error('预览没有命中需要恢复的文件')
      return plan.token
    }, input)
    const file = page.locator('.ws-tree-row', { hasText: 'README.md' }).first()
    if (!await file.isVisible()) await page.keyboard.press('Control+Shift+e')
    await file.click()
    const editor = page.locator('.cm-content').first()
    await editor.click()
    await page.keyboard.press('Control+End')
    await page.keyboard.insertText('DIRTY LOCAL')
    await expect(page.locator('.ws-dirty-badge')).toBeVisible()
    await qa.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.close())
    await expect(page.locator('.ws-choice')).toContainText('README.md')
    await page.getByRole('button', { name: '继续编辑' }).click()
    for (const paths of [undefined, [], ['other.ts'], ['README.md']]) {
      const result = await page.evaluate((request) => {
        const api = (window as unknown as { agentui: AgentUiApi }).agentui
        return api.studioRestoreCheckpoint(request)
      }, { ...input, token, ...(paths ? { unsavedPaths: paths } : {}) })
      expect(result.ok).toBe(false)
      expect(result.opId).toBeNull()
      expect(readFileSync(disk, 'utf8')).toBe('LATER USER DISK\n')
      await expect(editor).toContainText('DIRTY LOCAL')
    }
    // Discard only the isolated fixture's unsaved buffer after verifying all four refusals.
    await qa.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.close())
    await qa.page.getByRole('button', { name: '放弃并退出' }).click()
  } finally {
    await qa.app.evaluate(({ app }) => app.exit(0)).catch(() => undefined)
    await qa.close()
  }
})

test('task stop waits for the held engine to exit without executing the next write', async () => {
  const qa = await launchQaApp({ threads: [{ id: 't1', project: 'a', title: '停止目标' }] })
  try {
    const { page } = qa
    await page.locator('.thread-row').first().click()
    const composer = page.locator('.composer-textarea').first()
    await composer.fill('HOLD [[QA hold]] [[QA write late.txt LATE]]')
    await composer.press('Enter')
    const held = () => qa.receiver().find(row => row.event === 'holding')
    await expect.poll(held, { timeout: 15000 }).toBeTruthy()
    const pid = Number(held()?.pid)
    expect(pid).toBeGreaterThan(0)
    process.kill(pid, 0)
    await page.getByRole('button', { name: '首页', exact: true }).click()
    const tasks = page.locator('.home-tasks-panel')
    await expect(tasks.locator('.home-task-item')).toHaveCount(1)
    await tasks.getByRole('button', { name: '停止', exact: true }).click()
    await expect(tasks).toContainText('已停止', { timeout: 15000 })
    expect(() => process.kill(pid, 0)).toThrow()
    expect(existsSync(join(qa.repoA, 'late.txt'))).toBe(false)
    expect(qa.receiver().filter(row => row.event === 'received')).toHaveLength(1)
  } finally {
    await qa.close()
  }
})

test('saving and manually running changed steps never renews the old automatic approval', async () => {
  const qa = await launchQaApp({ threads: [{ id: 't1', project: 'a', title: '自动授权' }] })
  try {
    const { page } = qa
    const dialog = await openHomePanel(page, '验证', '项目验证')
    await dialog.getByRole('button', { name: '添加步骤' }).click()
    const command = dialog.getByLabel('步骤命令 1')
    await command.fill('echo SAFE_A')
    await dialog.getByRole('button', { name: '启用自动并确认' }).click()
    const snapshot = () => page.evaluate((projectId) =>
      (window as unknown as { agentui: AgentUiApi }).agentui.studioVerification(projectId), qa.projectId)
    await expect.poll(async () => (await snapshot()).config.approvalCurrent).toBe(true)
    await command.fill('echo SAFE_B')
    await dialog.getByRole('button', { name: '保存并按顺序运行' }).click()
    await expect(dialog.getByRole('status')).toContainText('已按保存的顺序跑完', { timeout: 15000 })
    const changed = await snapshot()
    expect(changed.config.approvalCurrent).toBe(false)
    expect(changed.results.filter(row => row.command === 'echo SAFE_B' && row.status === 'passed')).toHaveLength(1)
    await page.keyboard.press('Escape')
    await page.locator('.thread-row').first().click()
    const composer = page.locator('.composer-textarea').first()
    await composer.fill('[[QA reply CLEAN]]')
    await composer.press('Enter')
    await expect.poll(() => qa.receiver().some(r => r.event === 'finished'), { timeout: 15000 }).toBe(true)
    await expect.poll(async () => (await snapshot()).results.some(row => row.status === 'rejected')).toBe(true)
    expect((await snapshot()).results.filter(row => row.status === 'passed')).toHaveLength(1)
  } finally {
    await qa.close()
  }
})

test('memory suggestions require both approval and selection and respect later revocation', async () => {
  const qa = await launchQaApp({ threads: [{ id: 't1', project: 'a', title: '候选确认' }] })
  try {
    const { page } = qa
    const dialog = await openHomePanel(page, '记忆', '项目记忆')
    const marker = '项目约定 MEMORY-CANDIDATE-ONLY'
    await dialog.getByLabel('记忆正文').fill([marker, '建议' + 'x'.repeat(4001)].join('\n'))
    await dialog.getByRole('button', { name: '记为候选' }).click()
    await expect(dialog.getByRole('status')).toContainText('超长 1 条')
    const row = dialog.locator('li', { hasText: marker })
    const choice = row.getByRole('checkbox')
    await expect(choice).toBeDisabled()
    await row.getByRole('button', { name: '批准' }).click()
    await expect(choice).toBeEnabled()
    await expect(choice).not.toBeChecked()
    await choice.check()
    await expect(dialog.getByLabel('记忆插入预览')).toContainText(marker)
    await page.evaluate(async (projectId) => {
      const api = (window as unknown as { agentui: AgentUiApi }).agentui
      const { enabledIds } = await api.studioMemories(projectId)
      await api.studioUpdateMemory(enabledIds[0]!, { projectId, enabled: false })
    }, qa.projectId)
    await dialog.getByRole('button', { name: '插入勾选的记忆' }).click()
    await expect(dialog.getByRole('status')).toContainText('记忆已变更或停用')
    await expect(choice).toBeDisabled()
    await expect(dialog.getByLabel('记忆插入预览')).toHaveCount(0)
    expect(qa.receiver().filter(row => row.event === 'received')).toHaveLength(0)
  } finally {
    await qa.close()
  }
})
