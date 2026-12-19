import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test'
import type { AgentUiApi } from '../../src/shared/types'

const ROOT = resolve(process.cwd())
const require = createRequire(join(ROOT, 'package.json'))
const electronExecutable = require('electron') as string

interface E2EContext {
  app: ElectronApplication
  page: Page
  tempDir: string
  projectDir: string
  consoleErrors: string[]
  pageErrors: string[]
}

async function launchIsolatedApp(): Promise<E2EContext> {
  const tempDir = mkdtempSync(join(tmpdir(), 'agentui-e2e-'))
  const projectDir = join(tempDir, 'sample-repo')
  mkdirSync(join(projectDir, 'src'), { recursive: true })
  writeFileSync(join(projectDir, 'README.md'), '# Sample E2E Repo\n', 'utf8')
  writeFileSync(join(projectDir, 'src', 'index.ts'), 'export const greeting = "hello agentui"\n', 'utf8')
  execFileSync('git', ['init', '-b', 'main', projectDir], { stdio: 'ignore' })
  execFileSync('git', ['-C', projectDir, 'config', 'user.name', 'E2E User'])
  execFileSync('git', ['-C', projectDir, 'config', 'user.email', 'e2e@example.com'])
  execFileSync('git', ['-C', projectDir, 'add', '.'])
  execFileSync('git', ['-C', projectDir, 'commit', '-m', 'chore: initial commit'], { stdio: 'ignore' })
  writeFileSync(join(projectDir, 'README.md'), '# Sample E2E Repo\n\nUpdated line for diff review.\n', 'utf8')

  // Seed a Pi-style JSONL session so full-text search can index and open it end-to-end.
  const sessionPath = join(tempDir, 'seeded-session.jsonl')
  writeFileSync(
    sessionPath,
    [
      JSON.stringify({ type: 'session', id: 'e2e-sess-1', cwd: projectDir }),
      JSON.stringify({
        type: 'message',
        message: { role: 'user', content: [{ type: 'text', text: '请帮我排查 quantum_flux_capacitor 超时问题' }] },
      }),
      JSON.stringify({
        type: 'message',
        message: { role: 'assistant', content: [{ type: 'text', text: '已定位到重试退避配置过短，建议调大上限。' }] },
      }),
    ].join('\n'),
    'utf8',
  )

  const now = Date.now()
  const statePath = join(tempDir, 'state.json')
  writeFileSync(
    statePath,
    JSON.stringify(
      {
        activeProjectId: 'e2e-proj-1',
        projects: [
          {
            id: 'e2e-proj-1',
            name: 'sample-repo',
            path: projectDir,
            addedAt: now,
            defaultHarness: 'pi',
            trustPreset: 'approval',
          },
        ],
        threads: [
          {
            id: 'e2e-thread-1',
            projectId: 'e2e-proj-1',
            title: 'E2E 初始会话',
            harness: 'pi',
            cwd: projectDir,
            sessionPath,
            thinkingLevel: 'medium',
            createdAt: now,
            updatedAt: now,
            status: 'idle',
          },
        ],
      },
      null,
      2,
    ),
    'utf8',
  )

  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) env[k] = v
  }
  env.AGENTUI_STATE_PATH = statePath
  // Never inherit dev server / node-mode switches from the launching shell: they break the real app.
  delete env.ELECTRON_RENDERER_URL
  delete env.ELECTRON_RUN_AS_NODE
  delete env.NODE_OPTIONS
  const userDataDir = join(tempDir, 'user-data')
  mkdirSync(userDataDir, { recursive: true })
  const userDataArg = `--user-data-dir=${userDataDir}`

  const packagedExe = process.env.AGENTUI_E2E_EXECUTABLE?.trim()
  let app: ElectronApplication
  try {
    app = await electron.launch(
      packagedExe
        ? { executablePath: packagedExe, args: [userDataArg], env }
        : { executablePath: electronExecutable, args: [ROOT, userDataArg], env },
    )
  } catch (error) {
    rmSync(tempDir, { recursive: true, force: true })
    throw error
  }

  if (packagedExe) {
    const running = await app.evaluate(({ app }) => ({ path: process.execPath, packaged: app.isPackaged, version: app.getVersion() }))
    expect(running.packaged).toBe(true)
    expect(resolve(running.path).toLowerCase()).toBe(resolve(packagedExe).toLowerCase())
    expect(running.version).toBe(require('./package.json').version)
    console.log('[packaged]', running.version, running.path)
  }
  const page = await app.firstWindow()
  const consoleErrors: string[] = []
  const pageErrors: string[] = []
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text())
  })
  page.on('pageerror', (err) => {
    pageErrors.push(err.message)
  })

  try {
    await page.waitForLoadState('domcontentloaded')
    await page.waitForSelector('.app-shell', { timeout: 20_000 })
    // The empty shell renders before hydration. Wait for this fixture's project and thread.
    await page.locator('.thread-row', { hasText: 'E2E 初始会话' }).first().waitFor({ state: 'visible', timeout: 20_000 })
  } catch (error) {
    await app.close().catch(() => undefined)
    rmSync(tempDir, { recursive: true, force: true })
    throw error
  }
  return { app, page, tempDir, projectDir, consoleErrors, pageErrors }
}

test.describe('AgentUI Electron E2E regression', () => {
  let ctx: E2EContext | null = null

  test.beforeEach(async () => {
    ctx = await launchIsolatedApp()
  })

  test.afterEach(async () => {
    if (ctx) {
      await ctx.app.close().catch(() => undefined)
      rmSync(ctx.tempDir, { recursive: true, force: true })
      ctx = null
    }
  })

  test('boots cleanly with preload API, sandboxed renderer, and production CSP', async () => {
    const { page } = ctx!
    const apiMethods = await page.evaluate(() => {
      const api = (globalThis as unknown as { agentui?: AgentUiApi }).agentui
      return api ? Object.keys(api) : []
    })
    expect(apiMethods.length).toBeGreaterThanOrEqual(80)
    expect(apiMethods).toContain('searchSessions')
    expect(apiMethods).toContain('setProjectTrust')
    expect(apiMethods).toContain('browserWindowShow')
    expect(apiMethods).toContain('herdrStatus')

    // Confirm production CSP meta tag is injected with strict script-src 'self' and sandbox isolates Node globals
    const security = await page.evaluate(() => {
      const doc = (globalThis as unknown as { document: { querySelector: (s: string) => { getAttribute: (k: string) => string | null } | null } }).document
      const csp = doc.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute('content') ?? ''
      const g = globalThis as unknown as Record<string, unknown>
      return {
        csp,
        hasNodeRequire: typeof g.require !== 'undefined',
        hasNodeProcess: typeof g.process !== 'undefined',
      }
    })
    expect(security.csp).toContain("script-src 'self'")
    expect(security.csp).not.toContain('unsafe-eval')
    expect(security.csp).not.toContain("script-src 'self' 'unsafe-inline'")
    expect(security.hasNodeRequire).toBe(false)
    expect(security.hasNodeProcess).toBe(false)
    expect(ctx!.pageErrors).toEqual([])
  })

  test('persists project trust presets and rejects invalid presets', async () => {
    const { page } = ctx!
    const updated = await page.evaluate(async () => {
      const api = (globalThis as unknown as { agentui: AgentUiApi }).agentui
      const proj = await api.setProjectTrust('e2e-proj-1', 'readonly')
      const state = await api.getState()
      const persisted = state.projects.find((p) => p.id === 'e2e-proj-1')?.trustPreset
      let rejected = false
      try {
        await api.setProjectTrust('e2e-proj-1', 'invalid-preset' as never)
      } catch {
        rejected = true
      }
      await api.setProjectTrust('e2e-proj-1', 'approval')
      return { direct: proj.trustPreset, persisted, rejected }
    })
    expect(updated).toEqual({ direct: 'readonly', persisted: 'readonly', rejected: true })
  })

  test('lists workspace files, previews code, and blocks path traversal', async () => {
    const { page, projectDir } = ctx!
    const res = await page.evaluate(async (cwd) => {
      const api = (globalThis as unknown as { agentui: AgentUiApi }).agentui
      const entries = await api.listWorkspaceDir(cwd)
      const file = await api.readWorkspaceFile(cwd, 'src/index.ts')
      let escaped = false
      try {
        await api.readWorkspaceFile(cwd, '../state.json')
        escaped = true
      } catch {
        escaped = false
      }
      return { names: entries.map((e) => e.name), content: file.content, language: file.language, escaped }
    }, projectDir)

    expect(res.names).toContain('src')
    expect(res.names).toContain('README.md')
    expect(res.content).toContain('hello agentui')
    expect(res.language).toBe('typescript')
    expect(res.escaped).toBe(false)
  })

  test('runs a command in the zero-native embedded terminal and captures output + exit', async () => {
    const { page, projectDir } = ctx!
    const result = await page.evaluate(async (cwd) => {
      const api = (globalThis as unknown as { agentui: AgentUiApi }).agentui
      return await new Promise<{ output: string; code: number | null }>((resolvePromise, reject) => {
        let output = ''
        let targetId = ''
        const earlyOut = new Map<string, string>()
        const unsubOut = api.onTerminalOutput((ev) => {
          if (targetId && ev.runId === targetId) output += ev.text
          else earlyOut.set(ev.runId, (earlyOut.get(ev.runId) ?? '') + ev.text)
        })
        const finish = (code: number | null) => {
          unsubOut()
          unsubExit()
          resolvePromise({ output, code })
        }
        const earlyExit = new Map<string, number | null>()
        const unsubExit = api.onTerminalExit((ev) => {
          if (targetId && ev.runId === targetId) finish(ev.code)
          else earlyExit.set(ev.runId, ev.code)
        })
        api
          .terminalStart(cwd, 'echo AGENTUI_E2E_OK')
          .then((runId) => {
            targetId = runId
            output += earlyOut.get(runId) ?? ''
            if (earlyExit.has(runId)) finish(earlyExit.get(runId) ?? null)
          })
          .catch((err) => {
            unsubOut()
            unsubExit()
            reject(err)
          })
      })
    }, projectDir)

    expect(result.code).toBe(0)
    expect(result.output).toContain('AGENTUI_E2E_OK')
  })

  test('searches full-text session history in Command Palette and opens matching session', async () => {
    const { page } = ctx!
    await page.click('.sidebar-search')
    const input = page.locator('.palette-search input')
    await expect(input).toBeVisible()
    await input.fill('quantum_flux_capacitor')

    const ftsBar = page.locator('.palette-fts-bar')
    await expect(ftsBar).toContainText('命中 1 条')

    const hitOption = page.locator('.palette-results button', { hasText: 'E2E 初始会话' }).filter({ hasText: '全文' })
    await expect(hitOption).toBeVisible()
    await expect(hitOption).toContainText('quantum_flux_capacitor')

    await hitOption.click()
    await expect(page.locator('.command-palette')).toHaveCount(0)
    await expect(page.locator('.timeline-scroll')).toContainText('quantum_flux_capacitor')

    // Turn Navigator appears in header and lists the loaded user turn
    const turnTrigger = page.locator('.turn-nav-trigger')
    await expect(turnTrigger).toBeVisible()
    await expect(turnTrigger).toContainText('1 轮')
    await turnTrigger.click()
    const jumpBtn = page.locator('.turn-nav-jump').first()
    await expect(jumpBtn).toContainText('quantum_flux_capacitor')
    await jumpBtn.click()
  })

  test('persists fine-grained Allow/Ask/Deny permission rules and renders them in Settings', async () => {
    const { page } = ctx!
    await page.getByRole('button', { name: '设置', exact: true }).click()
    await expect(page.locator('.settings-sidebar')).toBeVisible()

    const permNav = page.locator('.settings-sidebar button', { hasText: '项目与权限' }).first()
    await permNav.click()

    const patternInput = page.locator('#projects-rules input[aria-label="规则匹配模式"]')
    await expect(patternInput).toBeVisible()
    await patternInput.fill('npm test*')
    await page.locator('#projects-rules button', { hasText: '添加规则' }).click()
    await expect(page.locator('.perm-rule-list')).toContainText('npm test*')

    const persistedCount = await page.evaluate(async () => {
      const api = (globalThis as unknown as { agentui: AgentUiApi }).agentui
      const state = await api.getState()
      return state.projects.find((p) => p.id === 'e2e-proj-1')?.permissionRules?.length ?? 0
    })
    expect(persistedCount).toBe(1)

    // Clean up rule via UI delete button
    await page.locator('.perm-rule-row button[aria-label*="删除规则"]').first().click()
    await expect(page.locator('.perm-rule-row')).toHaveCount(0)

    await page.keyboard.press('Escape')
    await expect(page.locator('.settings-sidebar')).toHaveCount(0)
  })

  test('annotates a Diff line range and injects formatted review comment into Composer', async () => {
    const { page } = ctx!
    await page.locator('.thread-row', { hasText: 'E2E 初始会话' }).first().click()
    await expect(page.locator('.composer-textarea')).toBeVisible()
    const toolsMenu = page.locator('summary[aria-label="工作区工具"]')
    await toolsMenu.click()
    const changesBtn = page.locator('.tool-overflow-menu').getByRole('button', { name: '变更', exact: true })
    if ((await changesBtn.getAttribute('aria-pressed')) === 'true') {
      await toolsMenu.click()
    } else {
      await changesBtn.click()
    }
    await expect(page.locator('.git-delivery-bar')).toBeVisible()
    await expect(page.locator('.git-branch-name')).toHaveText('main')

    const gutter = page.locator('.diff-line.add .diff-gutter.is-selectable').first()
    await expect(gutter).toBeVisible()
    await gutter.click()

    const commentInput = page.locator('.diff-comment-input')
    await expect(commentInput).toBeVisible()
    await commentInput.fill('请润色这一行文案')
    await page.locator('.diff-comment-actions button.btn-primary').click()

    await expect(page.locator('.diff-comment-box')).toHaveCount(0)
    const composerVal = await page.locator('.composer-textarea').inputValue()
    expect(composerVal).toContain('@README.md#L')
    expect(composerVal).toContain('请润色这一行文案')
    expect(composerVal).toContain('```diff')

    // Switch to Side-by-Side Diff mode and verify split rows render cleanly
    const splitToggle = page.locator('.diff-viewer-bar button', { hasText: '并排' })
    await expect(splitToggle).toBeVisible()
    await splitToggle.click()
    await expect(page.locator('.diff-split-wrap')).toBeVisible()
    await expect(page.locator('.diff-split-row').first()).toBeVisible()
  })

  test('edits and saves a workspace file with CodeMirror 6 and lists external editors', async () => {
    const { page, projectDir } = ctx!
    await page.locator('.thread-row', { hasText: 'E2E 初始会话' }).first().click()
    await expect(page.locator('.composer-textarea')).toBeVisible()
    await page.locator('summary[aria-label="工作区工具"]').click()
    const filesBtn = page.locator('.tool-overflow-menu').getByRole('button', { name: '文件', exact: true })
    await filesBtn.click()
    await expect(filesBtn).toBeHidden()
    await expect(page.locator('.ws-files-panel')).toBeVisible()

    // Open README.md in CodeMirror 6 editor
    await page.locator('.ws-tree-row', { hasText: 'README.md' }).click()
    await expect(page.locator('.ws-cm-wrap .cm-editor')).toBeVisible()

    // Verify workspace:writeFile & listExternalEditors IPC round-trip
    const editResult = await page.evaluate(async (cwd) => {
      const api = (globalThis as unknown as { agentui: AgentUiApi }).agentui
      const editors = await api.listExternalEditors()
      const orig = await api.readWorkspaceFile(cwd, 'src/index.ts')
      const updated = `${orig.content}// edited-via-p1\n`
      const saved = await api.writeWorkspaceFile(cwd, 'src/index.ts', updated, orig.revision ?? '')
      const reread = await api.readWorkspaceFile(cwd, 'src/index.ts')
      // Restore original content so git state stays clean for other tests
      await api.writeWorkspaceFile(cwd, 'src/index.ts', orig.content, saved.ok ? saved.revision : (reread.revision ?? ''))
      return {
        hasExplorer: editors.some((e) => e.id === 'explorer' && e.available),
        savedOk: reread.content.includes('edited-via-p1'),
      }
    }, projectDir)
    expect(editResult.hasExplorer).toBe(true)
    expect(editResult.savedOk).toBe(true)
  })

  test('opens Dual-Pane Split View and switches threads side by side', async () => {
    const { page } = ctx!
    await page.locator('.project-actions button[title*="新建对话"]').first().click()

    await page.locator('summary[aria-label="工作区工具"]').click()
    const splitBtn = page.locator('.tool-overflow-menu').getByRole('button', { name: '分屏', exact: true })
    await expect(splitBtn).toBeEnabled()
    await splitBtn.click()
    await expect(page.locator('.split-thread-pane')).toBeVisible()
    await expect(page.locator('.split-pane-select')).toBeVisible()

    // Swap panes and close split view
    await page.locator('button[aria-label="与左侧主会话互换"]').click()
    await expect(page.locator('.split-thread-pane')).toBeVisible()
    await page.locator('button[aria-label="关闭分屏"]').click()
    await expect(page.locator('.split-thread-pane')).toHaveCount(0)
  })

  test('creates, toggles, and deletes a Cron scheduled task in Settings', async () => {
    const { page } = ctx!
    await page.getByRole('button', { name: '设置', exact: true }).click()
    await expect(page.locator('.settings-sidebar')).toBeVisible()

    const schedNav = page.locator('.settings-sidebar button', { hasText: '定时任务' }).first()
    await expect(schedNav).toBeVisible()
    await schedNav.click()
    await expect(page.locator('#schedules-create')).toBeVisible()
    await expect(page.locator('#schedules-prime')).toBeVisible()

    await page.locator('#schedules-create input[placeholder*="每日代码变更摘要"]').fill('E2E 每日巡检')
    await page.locator('#schedules-create textarea').fill('检查最近提交并输出摘要')
    await page.locator('#schedules-create button[type="submit"]').click()

    await expect(page.locator('.schedule-task-list')).toContainText('E2E 每日巡检')

    // Toggle task off then delete it
    await page.locator('.schedule-task-item button[role="switch"]').first().click()
    await expect(page.locator('.schedule-task-item')).toContainText('已暂停')
    await page.locator('.schedule-task-item button[aria-label*="删除任务"]').first().click()
    await expect(page.locator('.schedule-task-item')).toHaveCount(0)

    await page.keyboard.press('Escape')
    await expect(page.locator('.settings-sidebar')).toHaveCount(0)
  })

  test('opens Settings page and navigates key sections cleanly', async () => {
    const { page } = ctx!
    await page.getByRole('button', { name: '设置', exact: true }).click()
    await expect(page.locator('.settings-sidebar')).toBeVisible()

    for (const label of ['MCP 服务器', '插件', '技能', '定时任务', '使用情况', '浏览器', 'Herdr', '外观与布局']) {
      const navBtn = page.locator('.settings-sidebar button', { hasText: label }).first()
      await expect(navBtn).toBeVisible()
      await navBtn.click()
    }

    await page.keyboard.press('Escape')
    await expect(page.locator('.settings-sidebar')).toHaveCount(0)
  })

  test('switches color theme presets, preset/custom wallpapers, and real-time frosted glass sliders', async () => {
    const { page } = ctx!
    await page.getByRole('button', { name: '设置', exact: true }).click()
    await expect(page.locator('.settings-sidebar')).toBeVisible()

    await page.locator('.settings-sidebar button', { hasText: '外观与布局' }).first().click()
    await expect(page.locator('#appearance-preset')).toBeVisible()

    // Select Catppuccin color preset
    await page.locator('.theme-preset-card[data-preset-id="catppuccin"]').click()
    await expect(page.locator('html')).toHaveAttribute('data-theme-preset', 'catppuccin')

    // Enable built-in gradient wallpaper
    await page.locator('#appearance-wallpaper button', { hasText: '内置渐变' }).click()
    await expect(page.locator('.app-shell')).toHaveAttribute('data-wallpaper-active', 'true')
    await expect(page.locator('.wallpaper-backdrop .wallpaper-gradient')).toBeVisible()

    // Adjust all four frosted glass sliders and confirm immediate CSS variable updates + persistence
    await page.locator('input[aria-label="面板不透明度"]').fill('70')
    await page.locator('input[aria-label="面板毛玻璃模糊"]').fill('18')
    await page.locator('input[aria-label="背景壁纸模糊"]').fill('9')
    await page.locator('input[aria-label="背景暗幕遮罩"]').fill('42')

    const cssVars = await page.evaluate(() => {
      const shell = (globalThis as unknown as { document: { querySelector: (s: string) => { style: { getPropertyValue: (k: string) => string } } | null } }).document.querySelector('.app-shell')
      return {
        opacity: shell?.style.getPropertyValue('--surface-opacity'),
        backdrop: shell?.style.getPropertyValue('--glass-backdrop'),
        wpBlur: shell?.style.getPropertyValue('--wallpaper-blur'),
        veil: shell?.style.getPropertyValue('--wallpaper-veil'),
      }
    })
    expect(cssVars).toEqual({
      opacity: '70%',
      backdrop: 'blur(18px) saturate(1.16)',
      wpBlur: '9px',
      veil: '42%',
    })

    // Wait past debounce window and verify state persistence
    await expect.poll(async () => {
      return await page.evaluate(async () => {
        const api = (globalThis as unknown as { agentui: AgentUiApi }).agentui
        const st = await api.getState()
        return {
          themePreset: st.appearance.themePreset,
          wallpaperMode: st.appearance.wallpaperMode,
          surfaceOpacity: st.appearance.surfaceOpacity,
          glassBlur: st.appearance.glassBlur,
          wallpaperBlur: st.appearance.wallpaperBlur,
          wallpaperVeil: st.appearance.wallpaperVeil,
        }
      })
    }).toEqual({
      themePreset: 'catppuccin',
      wallpaperMode: 'preset',
      surfaceOpacity: 70,
      glassBlur: 18,
      wallpaperBlur: 9,
      wallpaperVeil: 42,
    })

    // Verify custom raster PNG wallpaper via IPC + UI image mount, and rejection of SVG
    const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2DcAAAAASUVORK5CYII='
    const uploadCheck = await page.evaluate(async (b64) => {
      const api = (globalThis as unknown as { agentui: AgentUiApi }).agentui
      let svgRejected = false
      try {
        await api.setCustomWallpaperData({ dataBase64: btoa('<svg></svg>'), mimeType: 'image/svg+xml', fileName: 'bad.svg' })
      } catch {
        svgRejected = true
      }
      const saved = await api.setCustomWallpaperData({ dataBase64: b64, mimeType: 'image/png', fileName: 'e2e.png' })
      return { svgRejected, savedExists: saved.exists }
    }, pngBase64)
    expect(uploadCheck).toEqual({ svgRejected: true, savedExists: true })

    // Clear wallpaper & reset appearance back to defaults cleanly
    await page.evaluate(async () => {
      const api = (globalThis as unknown as { agentui: AgentUiApi }).agentui
      await api.clearCustomWallpaper()
    })
    await page.locator('.settings-reset', { hasText: '恢复默认外观' }).click()
    await expect(page.locator('html')).toHaveAttribute('data-theme-preset', 'default')
    await expect(page.locator('.app-shell')).not.toHaveAttribute('data-wallpaper-active', 'true')

    await page.keyboard.press('Escape')
    await expect(page.locator('.settings-sidebar')).toHaveCount(0)
  })

  test('renders engine switcher at top of sidebar and hides unconnected engines', async () => {
    const { page } = ctx!

    // Bottom engine strip is removed
    await expect(page.locator('.sidebar-footer .engine-strip')).toHaveCount(0)

    const trigger = page.locator('.sidebar-engine-switcher .engine-switcher-trigger')
    await expect(trigger).toBeVisible()

    // Switcher sits above .sidebar-header
    const layoutOrder = await page.evaluate(() => {
      const doc = (globalThis as unknown as { document: { querySelector: (s: string) => { getBoundingClientRect: () => { top: number } } | null } }).document
      const switcherTop = doc.querySelector('.sidebar-engine-switcher')?.getBoundingClientRect().top ?? 0
      const headerTop = doc.querySelector('.sidebar-header')?.getBoundingClientRect().top ?? 0
      return { switcherTop, headerTop }
    })
    expect(layoutOrder.switcherTop).toBeLessThan(layoutOrder.headerTop)

    // Ready harnesses from main process
    const readyIds = await page.evaluate(async () => {
      const api = (globalThis as unknown as { agentui: AgentUiApi }).agentui
      const statuses = await api.discoverHarnesses(false)
      return Object.values(statuses)
        .filter((s) => s.ready)
        .map((s) => s.id)
    })

    await trigger.click()
    const menu = page.locator('#sidebar-engine-menu')
    await expect(menu).toBeVisible()

    const optionIds = await menu
      .locator('.engine-switcher-option')
      .evaluateAll((els) => els.map((el) => el.getAttribute('data-harness-id')))
    expect(optionIds).toEqual(readyIds)

    // Escape closes the dropdown without side effects
    await page.keyboard.press('Escape')
    await expect(menu).toHaveCount(0)

    // If at least 2 engines are connected, verify switching updates trigger and closes menu
    if (readyIds.length >= 2) {
      await trigger.click()
      const currentName = await trigger.locator('.engine-switcher-name').textContent()
      const altOption = menu.locator('.engine-switcher-option:not(.is-active)').first()
      const altName = await altOption.locator('.engine-switcher-option-name').textContent()
      await altOption.click()
      await expect(menu).toHaveCount(0)
      expect(altName).not.toBe(currentName)
      await expect(trigger.locator('.engine-switcher-name')).toHaveText(altName!)

      // Restore original E2E thread selection
      await page.locator('.thread-row', { hasText: 'E2E 初始会话' }).first().click()
    }
  })

  test('opens standalone browser window, exposes element picker, and delivers DOM annotation to Composer', async () => {
    const { app, page } = ctx!
    const windowCountBefore = app.windows().length
    await page.evaluate(async () => {
      const api = (globalThis as unknown as { agentui: AgentUiApi }).agentui
      await api.browserWindowShow()
    })

    await expect.poll(() => app.windows().some((win) => win.url().includes('browser.html'))).toBe(true)
    const browserWin = app.windows().find((w) => w.url().includes('browser.html'))
    expect(browserWin).toBeTruthy()
    await browserWin!.waitForLoadState('domcontentloaded')
    await expect(browserWin!.locator('input')).toBeVisible()
    await expect(browserWin!.locator('button', { hasText: '点选批注' })).toBeVisible()

    const shareRejected = await browserWin!.evaluate(async () => {
      const api = (globalThis as unknown as { agentui: AgentUiApi }).agentui
      try {
        await api.browserWinShare({ threadId: 'non-existent-thread', kind: 'link' })
        return false
      } catch {
        return true
      }
    })
    expect(shareRejected).toBe(true)

    // Deliver a structured DOM element annotation from the browser window to the active thread Composer
    await browserWin!.evaluate(async () => {
      const api = (globalThis as unknown as { agentui: AgentUiApi }).agentui
      await api.browserWinShareAnnotation({
        threadId: 'e2e-thread-1',
        note: '请修正该按钮圆角',
        element: {
          selector: '#submit-btn',
          tag: 'button',
          classes: ['primary'],
          text: '保存',
          rect: { x: 10, y: 20, width: 120, height: 36, viewportWidth: 1024, viewportHeight: 768 },
          url: 'http://localhost:5173/',
          title: 'Demo App',
        },
      })
    })
    await expect(page.locator('.composer-textarea')).toHaveValue(/#submit-btn/)
    await expect(page.locator('.composer-textarea')).toHaveValue(/请修正该按钮圆角/)

    await browserWin!.close()
    expect(ctx!.consoleErrors).toEqual([])
    expect(ctx!.pageErrors).toEqual([])
  })

  test('shows one search row and one permission entry at 1440x900', async () => {
    const { app, page } = ctx!
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0]!.setContentSize(1440, 900)
    })
    await page.locator('.sidebar .thread-label').first().click()
    const search = page.getByRole('button', { name: '搜索会话' })
    await expect(search).toBeVisible()
    const box = await search.boundingBox()
    expect(box && box.height < 48).toBe(true)
    await expect(page.getByRole('button', { name: '权限 写操作需审批，当前项目' })).toHaveCount(1)
    await expect(page.locator('.trust-quick')).toHaveCount(0)
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)
    expect(overflow).toBe(true)
  })

  test('opens five workflow panels from the home page without sending a prompt', async () => {
    const { page } = ctx!
    await page.getByRole('button', { name: '首页', exact: true }).click()
    const sections: Array<[string, string]> = [
      ['验证', '项目验证'],
      ['检查点', '回合检查点'],
      ['记忆', '项目记忆'],
      ['模板', '工作流模板'],
      ['对比', '多引擎对比'],
    ]
    for (const [label, title] of sections) {
      const opener = page.getByRole('button', { name: label, exact: true })
      await opener.click()
      const dialog = page.getByRole('dialog', { name: title })
      await expect(dialog).toBeVisible()
      await expect(page.locator('.modal-backdrop')).toHaveCount(1)
      // Each panel renders its own content and stays interactive without a page error.
      await expect(dialog.getByRole('button', { name: '关闭', exact: true })).toBeFocused()
      await page.keyboard.press('Escape')
      await expect(page.getByRole('dialog')).toHaveCount(0)
      // Closing returns focus to the opener, never BODY.
      const active = await page.evaluate(() => (document.activeElement as HTMLElement | null)?.textContent?.trim() ?? '')
      expect(active).toBe(label)
    }
    expect(ctx!.pageErrors).toEqual([])
  })

  test('does not overwrite a workspace file whose bytes changed after reading', async () => {
    const { page, projectDir } = ctx!
    const read = await page.evaluate(async (cwd) => {
      const api = (globalThis as unknown as { agentui: AgentUiApi }).agentui
      return api.readWorkspaceFile(cwd, 'src/index.ts')
    }, projectDir)
    writeFileSync(join(projectDir, 'src', 'index.ts'), `${read.content}external\n`, 'utf8')
    const write = await page.evaluate(async (input) => {
      const api = (globalThis as unknown as { agentui: AgentUiApi }).agentui
      return api.writeWorkspaceFile(input.cwd, 'src/index.ts', `${input.content}local\n`, input.revision ?? '')
    }, { cwd: projectDir, content: read.content, revision: read.revision ?? '' })
    expect(write.ok).toBe(false)
    if (!write.ok) expect(write.code).toBe('conflict')
  })
})
