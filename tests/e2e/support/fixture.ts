// Isolated Electron launcher for acceptance runs. Every instance gets its own temp directory with
// its own Git repositories, state file, Chromium user directory, HOME (so no real engine CLI is
// found), PATH (node, git and Windows system directories only) and receiver log.
//
// Two controllable local engines (tests/support/qa-engine.js) are registered through the
// PI_BINARY / PRIME_AGENT_BINARY overrides. No real or paid model is ever reachable from here.
//
// This file is plain erasable TypeScript with relative imports only so that it can be loaded by
// Playwright specs and standalone Node acceptance probes alike.
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { _electron as electron, type ElectronApplication, type Page } from '@playwright/test'

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
export const STUB_PI = join(REPO_ROOT, 'tests', 'support', 'qa-pi.cmd')
export const STUB_PRIME = join(REPO_ROOT, 'tests', 'support', 'qa-prime.cmd')
export const PROJECT_A = 'proj-a'
export const PROJECT_B = 'proj-b'

export type EngineAvailability = 'both' | 'pi' | 'prime' | 'none'

export interface SeededThread {
  id: string
  project: 'a' | 'b'
  title: string
  harness?: 'pi' | 'prime'
  archived?: boolean
  lastTurnEndedAt?: number
}

export interface QaLaunchOptions {
  /** Directory that contains package.json and out/. Defaults to the repository under test. */
  appDir?: string
  engines?: EngineAvailability
  /** Number of seeded Git projects. 0 gives the "no project" home state. */
  projects?: 0 | 1 | 2
  threads?: SeededThread[]
  /** Mutate the persisted state before the first launch (e.g. studio settings, layouts). */
  seed?: (state: Record<string, unknown>, dirs: { tempDir: string; repoA: string; repoB: string }) => void
  size?: { width: number; height: number }
  /** Extra environment for the Electron process. */
  env?: Record<string, string>
}

export interface QaApp {
  app: ElectronApplication
  page: Page
  tempDir: string
  repoA: string
  repoB: string
  statePath: string
  engineLog: string
  projectId: string
  secondProjectId: string
  threadIds: string[]
  consoleErrors: string[]
  pageErrors: string[]
  setSize(width: number, height: number): Promise<{ width: number; height: number }>
  receiver(): Array<Record<string, unknown>>
  close(): Promise<void>
}

function git(cwd: string, args: string[]) {
  execFileSync('git', ['-C', cwd, ...args], { stdio: 'ignore' })
}

export function createGitRepo(dir: string, files: Record<string, string> = { 'README.md': '# QA Repo\n', 'src/app.ts': 'export const value = 1\n' }) {
  mkdirSync(dir, { recursive: true })
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true })
    writeFileSync(join(dir, rel), body)
  }
  execFileSync('git', ['init', '-b', 'main', dir], { stdio: 'ignore' })
  git(dir, ['config', 'user.name', 'QA'])
  git(dir, ['config', 'user.email', 'qa@example.com'])
  git(dir, ['config', 'core.autocrlf', 'false'])
  git(dir, ['add', '.'])
  git(dir, ['commit', '-m', 'init'])
  return dir
}

function isolatedPath(): string {
  const dirs: string[] = []
  for (const key of ['Path', 'PATH']) {
    for (const entry of (process.env[key] ?? '').split(';')) {
      const clean = entry.trim().replace(/^"(.*)"$/, '$1')
      if (clean && !dirs.some((dir) => dir.toLowerCase() === clean.toLowerCase())) dirs.push(clean)
    }
  }
  const gitDir = dirs.find((dir) => existsSync(join(dir, 'git.exe')))
  const keep = [dirname(process.execPath), gitDir ?? '', join(process.env.SystemRoot ?? 'C:\\Windows', 'System32'), process.env.SystemRoot ?? 'C:\\Windows', join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'Wbem')]
  return keep.filter(Boolean).join(';')
}

export async function launchQaApp(options: QaLaunchOptions = {}): Promise<QaApp> {
  const appDir = options.appDir ?? REPO_ROOT
  const require = createRequire(join(REPO_ROOT, 'package.json'))
  const electronExecutable = require('electron') as string

  const tempDir = mkdtempSync(join(tmpdir(), 'agentui-r4-e2e-'))
  const repoA = join(tempDir, 'repo-a')
  const repoB = join(tempDir, 'repo-b')
  const projectCount = options.projects ?? 1
  if (projectCount >= 1) createGitRepo(repoA)
  if (projectCount >= 2) createGitRepo(repoB, { 'README.md': '# QA Repo B\n', 'src/app.ts': 'export const value = 2\n' })
  const home = join(tempDir, 'home')
  for (const dir of [home, join(home, 'AppData', 'Roaming'), join(home, 'AppData', 'Local'), join(tempDir, 'tmp')]) {
    mkdirSync(dir, { recursive: true })
  }
  const engineLog = join(tempDir, 'engine-receiver.jsonl')

  const now = Date.now()
  const projects = projectCount === 0 ? [] : [
    { id: PROJECT_A, name: 'repo-a', path: repoA, addedAt: now, defaultHarness: 'pi', trustPreset: 'approval' },
    ...(projectCount >= 2 ? [{ id: PROJECT_B, name: 'repo-b', path: repoB, addedAt: now, defaultHarness: 'pi', trustPreset: 'approval' }] : []),
  ]
  const threads = (options.threads ?? []).map((thread, index) => ({
    id: thread.id,
    projectId: thread.project === 'b' ? PROJECT_B : PROJECT_A,
    title: thread.title,
    harness: thread.harness ?? 'pi',
    cwd: thread.project === 'b' ? repoB : repoA,
    thinkingLevel: 'medium',
    createdAt: now - 1000 * (threadsTotal(options.threads) - index),
    updatedAt: now - 1000 * (threadsTotal(options.threads) - index),
    status: 'idle',
    archived: thread.archived === true,
    ...(thread.lastTurnEndedAt ? { lastTurnEndedAt: thread.lastTurnEndedAt } : {}),
  }))
  const state: Record<string, unknown> = {
    projects,
    threads,
    activeHarness: 'pi',
    activeProjectId: projectCount === 0 ? null : PROJECT_A,
    activeThreadId: threads[0]?.id ?? null,
  }
  options.seed?.(state, { tempDir, repoA, repoB })
  const statePath = join(tempDir, 'state.json')
  writeFileSync(statePath, JSON.stringify(state, null, 2))

  const engines = options.engines ?? 'both'
  const userDataDir = join(tempDir, 'user-data')
  mkdirSync(userDataDir, { recursive: true })
  const path = isolatedPath()
  const env: Record<string, string> = {
    ...(options.env ?? {}),
    AGENTUI_STATE_PATH: statePath,
    AGENTUI_QA_ENGINE_LOG: engineLog,
    Path: path,
    PATH: path,
    SystemRoot: process.env.SystemRoot ?? 'C:\\Windows',
    WINDIR: process.env.WINDIR ?? 'C:\\Windows',
    ComSpec: process.env.ComSpec ?? 'C:\\Windows\\System32\\cmd.exe',
    PATHEXT: process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD',
    TEMP: join(tempDir, 'tmp'),
    TMP: join(tempDir, 'tmp'),
    USERPROFILE: home,
    HOME: home,
    APPDATA: join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: join(home, 'AppData', 'Local'),
    PI_CODING_AGENT_DIR: join(home, '.pi', 'agent'),
    PRIME_AGENT_CODING_AGENT_DIR: join(home, '.prime', 'agent'),
    PI_BINARY: engines === 'both' || engines === 'pi' ? STUB_PI : join(tempDir, 'missing', 'pi.cmd'),
    PRIME_AGENT_BINARY: engines === 'both' || engines === 'prime' ? STUB_PRIME : join(tempDir, 'missing', 'prime-agent.cmd'),
    OMP_BINARY: join(tempDir, 'missing', 'omp.cmd'),
    CLAUDE_BINARY: join(tempDir, 'missing', 'claude.cmd'),
    CODEX_BINARY: join(tempDir, 'missing', 'codex.cmd'),
    ACP_BINARY: join(tempDir, 'missing', 'gemini.cmd'),
    DSH_BINARY: join(tempDir, 'missing', 'dsh.cmd'),
    NO_COLOR: '1',
  }
  delete env.ELECTRON_RENDERER_URL
  delete env.ELECTRON_RUN_AS_NODE
  delete env.NODE_OPTIONS

  let app: ElectronApplication
  try {
    const packaged = options.appDir ? undefined : process.env.AGENTUI_E2E_EXECUTABLE?.trim()
    app = await electron.launch({
      executablePath: packaged || electronExecutable,
      args: [...(packaged ? [] : [appDir]), `--user-data-dir=${userDataDir}`],
      env,
    })
  } catch (error) {
    rmSync(tempDir, { recursive: true, force: true })
    throw error
  }
  if (!options.appDir && process.env.AGENTUI_E2E_EXECUTABLE) {
    const running = await app.evaluate(({ app }) => ({ path: process.execPath, packaged: app.isPackaged, version: app.getVersion() }))
    if (!running.packaged || resolve(running.path).toLowerCase() !== resolve(process.env.AGENTUI_E2E_EXECUTABLE).toLowerCase() ||
        running.version !== JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')).version) {
      await app.close()
      throw new Error('The packaged executable or version differs from the candidate')
    }
    console.log('[packaged]', running.version, running.path)
  }
  const page = await app.firstWindow()
  const consoleErrors: string[] = []
  const pageErrors: string[] = []
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text())
  })
  page.on('pageerror', (error) => {
    pageErrors.push(error.message)
  })
  await page.waitForLoadState('domcontentloaded')
  await page.waitForSelector('.app-shell', { timeout: 30_000 })
  if (threads.length) await page.locator('.thread-row').first().waitFor({ state: 'attached', timeout: 20_000 })
  if (options.size) await app.evaluate(({ BrowserWindow }, size) => {
    BrowserWindow.getAllWindows()[0]!.setContentSize(size.width, size.height)
  }, options.size)

  const setSize = async (width: number, height: number) => {
    await app.evaluate(({ BrowserWindow }, size) => {
      BrowserWindow.getAllWindows()[0]!.setContentSize(size.width, size.height)
    }, { width, height })
    await page.waitForFunction(([w, h]) => window.innerWidth === w && window.innerHeight === h, [width, height], { timeout: 10_000 }).catch(() => undefined)
    return page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }))
  }

  return {
    app,
    page,
    tempDir,
    repoA,
    repoB,
    statePath,
    engineLog,
    projectId: PROJECT_A,
    secondProjectId: PROJECT_B,
    threadIds: threads.map((thread) => thread.id),
    consoleErrors,
    pageErrors,
    setSize,
    receiver: () => {
      if (!existsSync(engineLog)) return []
      return readFileSync(engineLog, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>)
    },
    close: async () => {
      await app.close().catch(() => undefined)
      rmSync(tempDir, { recursive: true, force: true })
    },
  }
}

function threadsTotal(threads?: SeededThread[]) {
  return threads?.length ?? 0
}

/** Build a throw-away app directory that holds a copy of a build (used to run the untouched baseline). */
export function materializeAppDir(targetDir: string, buildDir: string): string {
  mkdirSync(targetDir, { recursive: true })
  cpSync(buildDir, join(targetDir, 'out'), { recursive: true })
  copyFile(join(REPO_ROOT, 'package.json'), join(targetDir, 'package.json'))
  const modules = join(targetDir, 'node_modules')
  if (!existsSync(modules)) symlinkSync(join(REPO_ROOT, 'node_modules'), modules, 'junction')
  return targetDir
}

function copyFile(from: string, to: string) {
  writeFileSync(to, readFileSync(from))
}

export function listFiles(dir: string): string[] {
  const out: string[] = []
  const walk = (current: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const abs = join(current, entry.name)
      if (entry.isDirectory()) walk(abs)
      else out.push(abs)
    }
  }
  if (existsSync(dir)) walk(dir)
  return out
}
