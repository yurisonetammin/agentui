import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { expect, test } from '@playwright/test'
import { launchQaApp, PROJECT_A, PROJECT_B } from './support/fixture'

test('archive and delete keep navigation on the original project and persist the empty home', async () => {
  const qa = await launchQaApp({ projects: 2, threads: [
    { id: 'a1', project: 'a', title: '当前项' },
    { id: 'b1', project: 'b', title: '另一项目' },
    { id: 'a2', project: 'a', title: '下一项' },
  ] })
  try {
    const { page } = qa
    const selection = () => {
      const state = JSON.parse(readFileSync(qa.statePath, 'utf8'))
      return [state.activeProjectId, state.activeThreadId]
    }
    await page.locator('.sidebar-more summary').click()
    await page.getByRole('button', { name: '会话管理', exact: true }).click()
    await page.getByRole('button', { name: '归档会话“当前项”' }).click()
    await expect.poll(selection).toEqual([PROJECT_A, 'a2'])
    await expect(page.locator('.thread-row.active')).toContainText('下一项')
    page.once('dialog', d => void d.accept())
    await page.getByRole('button', { name: '删除会话“下一项”' }).click()
    await expect.poll(selection).toEqual([PROJECT_A, null])
    await page.getByRole('button', { name: '关闭会话管理' }).click()
    await expect(page.locator('#home-welcome-title')).toHaveText('创建第一个任务')
    await expect(page.locator('.home-thread-item')).toHaveCount(0)
    expect(qa.pageErrors).toEqual([])
  } finally { await qa.close() }
})

test('same-title split drafts preserve attachment hashes and ignore composing Enter', async () => {
  const qa = await launchQaApp({ projects: 2, size: { width: 1440, height: 900 }, threads: [
    { id: 'a1', project: 'a', title: '同名' },
    { id: 'b1', project: 'b', title: '同名', harness: 'prime' },
  ] })
  try {
    const { page } = qa
    const primary = page.locator('.composer-textarea')
    const secondary = page.locator('.split-pane-input')
    await primary.fill('ORIGINAL')
    const png = readFileSync('assets/icon.png')
    const images = Array.from({ length: 5 }, (_, index) => ({
      name: index + '.png', mimeType: 'image/png', buffer: Buffer.concat([png, Buffer.from([index])]),
    }))
    await page.locator('input[type=file][multiple]').first().setInputFiles(images)
    await expect(page.locator('.attachment-chip')).toHaveCount(4)
    await page.locator('summary[aria-label="工作区工具"]').click()
    await page.locator('.tool-overflow-menu').getByRole('button', { name: '分屏', exact: true }).click()
    await secondary.fill('副栏输入中')
    await secondary.dispatchEvent('keydown', { key: 'Enter', isComposing: true })
    await page.getByLabel('与左侧主会话互换').click()
    await expect(primary).toHaveValue('副栏输入中')
    await expect(secondary).toHaveValue('ORIGINAL')
    await expect(page.getByLabel('发送到分屏会话')).toBeDisabled()
    await page.getByRole('button', { name: '切回主栏', exact: true }).click()
    await expect(page.locator('.attachment-chip')).toHaveCount(4)
    expect(qa.receiver().filter(row => row.event === 'received')).toHaveLength(0)
    await primary.press('Enter')
    await expect.poll(() => qa.receiver().filter(r => r.event === 'received').length, { timeout: 15000 }).toBe(1)
    const received = qa.receiver().find(r => r.event === 'received')!
    expect(received.message).toBe('ORIGINAL')
    expect(received.cwd).toBe(qa.repoA)
    expect(received.images).toEqual(images.slice(0, 4).map(img => ({
      bytes: img.buffer.length, mimeType: img.mimeType, sha256: createHash('sha256').update(img.buffer).digest('hex'),
    })))
    expect(qa.pageErrors).toEqual([])
  } finally { await qa.close() }
})

test('task filters isolate interrupted sessions after restart, including rows beyond eight', async () => {
  const qa = await launchQaApp({ projects: 2, threads: Array.from({ length: 10 }, (_, i) => ({
    id: 't' + i, title: '任务' + i, project: i === 0 ? 'b' : 'a', harness: i === 0 ? 'prime' : 'pi',
  })), seed: (state) => {
    for (const t of state.threads as Array<Record<string, unknown>>) t.taskStartedAt = Date.now() - 30000
  } })
  try {
    const { page } = qa
    await page.getByRole('button', { name: '首页', exact: true }).click()
    const panel = page.locator('.home-tasks-panel')
    await expect(panel.locator('.home-task-item')).toHaveCount(8)
    await panel.getByRole('button', { name: '查看全部' }).click()
    await expect(panel.locator('.home-task-item')).toHaveCount(10)
    await panel.getByLabel('筛选项目').selectOption(PROJECT_B)
    await panel.getByLabel('筛选引擎').selectOption('prime')
    await panel.getByLabel('筛选状态').selectOption('interrupted')
    await expect(panel.locator('.home-task-item')).toHaveCount(1)
    await expect(panel.locator('.home-task-item')).toContainText('未自动重发')
    await panel.getByRole('button', { name: '清空筛选' }).click()
    await expect(panel.locator('.home-task-item')).toHaveCount(8)
    expect(qa.receiver().filter(r => r.event === 'received')).toHaveLength(0)
  } finally { await qa.close() }
})

test('a running saved plan can be stopped while its run button is busy', async () => {
  const qa = await launchQaApp({ threads: [{ id: 'a1', project: 'a', title: '停止验证' }] })
  try {
    const { page } = qa
    await page.getByRole('button', { name: '首页', exact: true }).click()
    await page.getByRole('button', { name: '验证', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: '项目验证' })
    for (const [i, cmd] of ['ping -n 25 127.0.0.1 >nul', 'echo SHOULD_NOT_START'].entries()) {
      await dialog.getByRole('button', { name: '添加步骤' }).click()
      await dialog.getByLabel('步骤命令 ' + (i + 1)).fill(cmd)
    }
    await dialog.getByRole('button', { name: '保存并按顺序运行' }).click()
    await dialog.getByRole('button', { name: '停止', exact: true }).click()
    const results = dialog.getByLabel('验证结果')
    await expect(results).toContainText('已取消', { timeout: 15000 })
    await expect(results.locator('li')).toHaveCount(1)
    await expect(results).not.toContainText('SHOULD_NOT_START')
  } finally { await qa.close() }
})
