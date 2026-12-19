/**
 * Shared fixtures of the round-4 formal tests.
 *
 * Everything here works on temporary Git repositories and a temporary state directory only. Turns are
 * driven through the real RuntimeManager with the production turn hooks (electron/main/turn-hooks.ts)
 * and the controllable local engines in tests/support/qa-*.cmd; no real (paid) engine is ever used.
 */
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { HarnessDiscoveryService } from '../../electron/main/discovery'
import { GitService } from '../../electron/main/git/git-service'
import { RuntimeManager } from '../../electron/main/rpc/manager'
import { StateStore } from '../../electron/main/store'
import { StudioService, type StudioOptions } from '../../electron/main/studio-service'
import { objectKey } from '../../electron/main/studio-writes'
import { TerminalService } from '../../electron/main/terminal-service'
import { createTurnHooks, TurnLog, type TurnHookRecord, type TurnHooks } from '../../electron/main/turn-hooks'
import type { HarnessStatus, ThreadEntry } from '../../src/shared/types'
import type { TrustPreset } from '../../src/shared/tool-policy'

export const QA_PI = resolve(process.cwd(), 'tests', 'support', 'qa-pi.cmd')
export const QA_PRIME = resolve(process.cwd(), 'tests', 'support', 'qa-prime.cmd')
export const PROJECT = 'p'
export const THREAD = 't1'

export const sha256 = (data: Buffer | string): string => createHash('sha256').update(data).digest('hex')
export const shortSha = (data: Buffer | string): string => sha256(data).slice(0, 12)

export function git(repo: string, args: string[], options: { ignoreExit?: boolean } = {}): string {
  try {
    return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (error) {
    if (options.ignoreExit) return String((error as { stdout?: Buffer }).stdout ?? '')
    throw error
  }
}

export function scratch(prefix: string): string {
  return mkdtempSync(join(tmpdir(), `agentui-r4-${prefix}-`))
}

export function put(repo: string, rel: string, body: string | Buffer): void {
  mkdirSync(resolve(repo, rel, '..'), { recursive: true })
  writeFileSync(join(repo, rel), body)
}

export function read(repo: string, rel: string): Buffer {
  return readFileSync(join(repo, rel))
}

export function text(repo: string, rel: string): string {
  return read(repo, rel).toString('utf8')
}

export function exists(repo: string, rel: string): boolean {
  return existsSync(join(repo, rel))
}

/** A fresh temporary Git repository with one commit that contains `files`. */
export function createGitRepo(files: Record<string, string> = { 'README.md': '1\n' }): string {
  const dir = scratch('repo')
  execFileSync('git', ['init', '-b', 'main', dir], { stdio: 'ignore' })
  git(dir, ['config', 'user.name', 'R4'])
  git(dir, ['config', 'user.email', 'r4@example.com'])
  git(dir, ['config', 'core.autocrlf', 'false'])
  for (const [rel, body] of Object.entries(files)) put(dir, rel, body)
  git(dir, ['add', '.'])
  git(dir, ['commit', '-m', 'init'])
  return dir
}

/** Everything that must not change when a refused operation leaves the tree alone. */
export interface TreeState {
  head: string
  branch: string
  indexEntries: string
  cachedDiff: string
  files: Record<string, string>
}

export function treeState(repo: string): TreeState {
  const entries = git(repo, ['ls-files', '--stage', '-z'], { ignoreExit: true })
  const cachedDiff = execFileSync('git', ['-C', repo, 'diff', '--cached', '--binary'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  const tracked = git(repo, ['ls-files', '-z']).split('\0').filter(Boolean)
  const untracked = git(repo, ['ls-files', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean)
  const files: Record<string, string> = {}
  for (const rel of [...new Set([...tracked, ...untracked])].sort()) {
    const abs = join(repo, rel)
    files[rel] = existsSync(abs) ? `file:${sha256(readFileSync(abs))}` : 'missing'
  }
  return { head: git(repo, ['rev-parse', 'HEAD']).trim(), branch: git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']).trim(), indexEntries: entries, cachedDiff, files }
}

export function treeDigest(state: TreeState): string {
  return sha256(`${state.head}\n${state.branch}\n${state.indexEntries}\n${state.cachedDiff}\n${JSON.stringify(state.files)}`)
}

/** Paths whose bytes or existence differ between two states. */
export function changedPaths(before: TreeState, after: TreeState): string[] {
  return [...new Set([...Object.keys(before.files), ...Object.keys(after.files)])].filter((rel) => before.files[rel] !== after.files[rel])
}

/** A harmless command that appends one line per start to `startsFile`; used to count real process starts. */
export function counterCommand(startsFile: string, step = 1): string {
  const script = `${startsFile}.step${step}.cmd`
  writeFileSync(script, `@echo x>> "${startsFile}"\r\n`)
  return script
}

export function countLines(file: string): number {
  return existsSync(file) ? readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).length : 0
}

export async function waitFor<T>(probe: () => T | Promise<T> | undefined | null | false, label: string, timeoutMs = 15_000): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await probe()
    if (value) return value as NonNullable<T>
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise((done) => setTimeout(done, 40))
  }
}

export interface OpenStudio {
  svc: StudioService
  terminal: TerminalService
  git: GitService
  /** Every launch the verification asked for: cwd and command, whether or not the launcher ran it. */
  launches: Array<{ cwd: string; command: string; ran: boolean; at: number }>
  setTrust: (preset: TrustPreset) => void
}

export interface OpenStudioOptions extends Omit<StudioOptions, 'faults'> {
  faults?: StudioOptions['faults']
  trust?: TrustPreset
  /** Launcher stand-in: return a refusal reason for a command that must not be executed for real. */
  launcherStandin?: (command: string) => string | null
}

/** A StudioService on a temporary state directory with the real TerminalService and GitService. */
export function openStudio(stateDir: string, options: OpenStudioOptions = {}): OpenStudio {
  let trust: TrustPreset = options.trust ?? 'approval'
  const launches: OpenStudio['launches'] = []
  const terminal = new TerminalService({ onOutput: () => undefined, onExit: () => undefined })
  const realStart = terminal.start.bind(terminal)
  terminal.start = (cwd: string, command: string, timeoutMs?: number): string => {
    const refusal = options.launcherStandin?.(command) ?? null
    const entry = { cwd, command, ran: refusal === null, at: Date.now() }
    launches.push(entry)
    if (refusal !== null) throw new Error(refusal)
    return realStart(cwd, command, timeoutMs)
  }
  const { launcherStandin: _standin, trust: _trust, ...studioOptions } = options
  const svc = new StudioService(join(stateDir, 'state.json'), terminal, new GitService(), () => trust, studioOptions)
  return { svc, terminal, git: new GitService(), launches, setTrust: (preset) => { trust = preset } }
}

export interface OpenManager {
  manager: RuntimeManager
  store: StateStore
  hooks: TurnHooks
  discovery: HarnessDiscoveryService
  /** Resolves when one more turn end was recorded by the production hooks. */
  nextTurnEnd: (previous: number) => Promise<{ turnId: string; outcome: string }>
  stop: () => Promise<void>
}

/** The real RuntimeManager wired exactly like electron/main/index.ts (turn hooks → Studio). */
export async function openManager(input: { repo: string; svc: StudioService; stateDir: string; harness?: 'pi' | 'prime'; threadId?: string; cwd?: string }): Promise<OpenManager> {
  const store = new StateStore(join(input.stateDir, 'store.json'))
  const harness = input.harness ?? 'pi'
  const threadId = input.threadId ?? THREAD
  const now = Date.now()
  store.mutate((draft) => {
    if (!draft.projects.some((project) => project.id === PROJECT)) {
      draft.projects.push({ id: PROJECT, name: 'r4', path: input.repo, addedAt: now, defaultHarness: harness, trustPreset: 'approval' })
    }
    draft.threads.push({ id: threadId, projectId: PROJECT, title: 'QA', harness, cwd: input.cwd ?? input.repo, thinkingLevel: 'off', createdAt: now, updatedAt: now, status: 'idle' } as ThreadEntry)
  })
  const discovery = new HarnessDiscoveryService()
  for (const [id, name, path, version] of [['pi', 'Pi', QA_PI, '1.2.0'], ['prime', 'Prime Agent', QA_PRIME, '0.8.1']] as const) {
    discovery.applyProbe({ id, name, path, version, ready: true, agentDir: input.stateDir, sessionRoot: join(input.stateDir, 'sessions') } as HarnessStatus)
  }
  const hooks = createTurnHooks(input.svc, { log: new TurnLog(join(input.stateDir, 'turn-log.ndjson')) })
  const manager = new RuntimeManager(store, discovery, {
    onThreadEvent: () => undefined,
    onThreadStatus: () => undefined,
    onExtensionUiRequest: () => undefined,
    onTurnStarted: hooks.onTurnStarted,
    onTurnPromptReleased: hooks.onTurnPromptReleased,
    onTurnAbandoned: hooks.onTurnAbandoned,
    onTurnFinished: hooks.onTurnFinished,
  }, new GitService())
  const nextTurnEnd = (previous: number) =>
    waitFor(() => {
      const ended = hooks.records().filter((record) => record.event === 'turn-ended')
      return ended.length > previous ? { turnId: ended[ended.length - 1]!.turnId, outcome: ended[ended.length - 1]!.outcome! } : null
    }, 'turn end')
  return {
    manager,
    store,
    hooks,
    discovery,
    nextTurnEnd,
    stop: async () => {
      await manager.stopThread(threadId).catch(() => undefined)
    },
  }
}

export const endedTurns = (hooks: TurnHooks) => hooks.records().filter((record) => record.event === 'turn-ended').length

/** The hook decision (started or skipped, with the reason) the main process took for one turn. */
export function decisionForOf(app: OpenManager, turnId: string): Promise<TurnHookRecord> {
  return waitFor(
    () => app.hooks.records().find((record) => record.turnId === turnId && (record.event === 'verification-started' || record.event === 'verification-skipped')),
    `verification decision of turn ${turnId}`,
  )
}

/** Resolves when no verification run is active and the result count reached `count`. */
export function resultsSettled(svc: StudioService, count: number, projectId = PROJECT) {
  return waitFor(async () => {
    const snapshot = await svc.verification(projectId)
    return snapshot.running.length === 0 && snapshot.results.length >= count ? snapshot : null
  }, `${count} verification results`, 20_000) as Promise<Awaited<ReturnType<StudioService['verification']>>>
}

/** Path of the stored before-bytes object of one file of a checkpoint. */
export function objectPath(stateDir: string, checkpointId: string, rel: string): string {
  return join(stateDir, 'checkpoints', checkpointId, 'before', objectKey(rel))
}

export function checkpointIds(stateDir: string, projectId = PROJECT): string[] {
  // The id is a UUID; folders are listed newest first by mtime-independent name order here.
  const root = join(stateDir, 'checkpoints')
  return existsSync(root) ? readdirSync(root).filter((name) => /^[0-9a-f-]{36}$/.test(name)) : []
}

/** A detached PowerShell process that holds a handle on a file. `rw` lets others read and write but blocks delete/rename; `none` blocks reads too. */
function spawnLocker(path: string, ready: string, share: 'none' | 'rw'): ChildProcess {
  const quote = (value: string) => value.replace(/'/g, "''")
  const fileShare = share === 'none' ? 'None' : 'ReadWrite'
  const script = `$f=[System.IO.File]::Open('${quote(path)}','Open','ReadWrite',[System.IO.FileShare]::${fileShare}); Set-Content -Path '${quote(ready)}' -Value 'locked'; try { Start-Sleep -Seconds 180 } finally { $f.Close() }`
  return spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { stdio: 'ignore', windowsHide: true, detached: false })
}

/** True when the file can be renamed (and renamed back); false while an OS handle blocks replacement. */
const isReplaceable = (path: string): boolean => {
  const probe = `${path}.rename-probe`
  try {
    renameSync(path, probe)
    renameSync(probe, path)
    return true
  } catch {
    try {
      renameSync(probe, path)
    } catch {
      /* nothing was moved */
    }
    return false
  }
}

export interface FileLock {
  locked: boolean
  release: () => Promise<void>
}

function heldFile(path: string, ready: string, child: ReturnType<typeof spawnLocker>): FileLock {
  return {
    locked: !isReplaceable(path),
    async release() {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
        child.kill()
        await exited
      }
      rmSync(ready, { force: true })
      if (!isReplaceable(path)) throw new Error(`Lock not released: ${path}`)
    },
  }
}

/** Hold an OS handle on a file so that replacing it fails with a real sharing violation. */
export async function lockFile(path: string, share: 'none' | 'rw' = 'none'): Promise<FileLock> {
  const ready = `${path}.lock-ready`
  const child = spawnLocker(path, ready, share)
  await waitFor(() => existsSync(ready), 'file lock', 12_000)
  return heldFile(path, ready, child)
}

/** Same lock taken from inside a synchronous fault hook; blocks until the handle is held. */
export function lockFileSync(path: string, share: 'none' | 'rw' = 'rw'): FileLock {
  const ready = `${path}.lock-ready`
  rmSync(ready, { force: true })
  const child = spawnLocker(path, ready, share)
  const deadline = Date.now() + 12_000
  const sleeper = new Int32Array(new SharedArrayBuffer(4))
  while (!existsSync(ready)) {
    if (Date.now() > deadline) {
      child.kill()
      throw new Error(`could not lock ${path} in time`)
    }
    Atomics.wait(sleeper, 0, 0, 25)
  }
  return heldFile(path, ready, child)
}

export interface KillDriverResult {
  exitCode: number | null
  signal: string | null
  stdout: string
  /** Written by the driver right before it killed itself: proves the process died after the first write. */
  killPoint: { at: number; pid: number; index: number } | null
}

/**
 * Run the StudioService in a separate Node process that kills itself after the first file of the
 * restore was replaced and before the journal could record it (tests/support/kill-driver.ts).
 */
export async function runKillDriver(stateDir: string, checkpointId: string, selected: string[], confirmDeletes: string[] = []): Promise<KillDriverResult> {
  const { build } = await import('esbuild')
  const outfile = join(stateDir, `kill-driver.${process.pid}.cjs`)
  await build({ entryPoints: [resolve(process.cwd(), 'tests', 'support', 'kill-driver.ts')], bundle: true, platform: 'node', format: 'cjs', outfile, alias: { '@shared': resolve(process.cwd(), 'src', 'shared') }, logLevel: 'silent' })
  const result = spawnSync(process.execPath, [outfile, stateDir, checkpointId, JSON.stringify(selected), JSON.stringify(confirmDeletes), 'kill'], { encoding: 'utf8', timeout: 90_000 })
  const killPointFile = join(stateDir, 'kill-point.json')
  const killPoint = existsSync(killPointFile) ? (JSON.parse(readFileSync(killPointFile, 'utf8')) as KillDriverResult['killPoint']) : null
  return { exitCode: result.status, signal: result.signal, stdout: result.stdout, killPoint }
}

/** Copy a whole directory tree (used to duplicate a state directory for a "restart" comparison). */
export function copyTree(from: string, to: string): void {
  mkdirSync(to, { recursive: true })
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const source = join(from, entry.name)
    const target = join(to, entry.name)
    if (entry.isDirectory()) copyTree(source, target)
    else copyFileSyncSafe(source, target)
  }
}

function copyFileSyncSafe(from: string, to: string): void {
  const body = readFileSync(from)
  const tmp = `${to}.copy-${process.pid}`
  writeFileSync(tmp, body)
  renameSync(tmp, to)
}
