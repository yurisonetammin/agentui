import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import type { TerminalExitEvent, TerminalOutputEvent } from '@shared/types'
import { killProcessTree, runProcess, safeChildEnvironment } from './process-utils'

/**
 * Zero-native embedded command runner.
 *
 * AGENTS.md forbids node-gyp native deps (no MSVC/Rust toolchain on the target
 * machine), so this is NOT a PTY: each user command is executed via an explicit
 * shell process (`cmd.exe /d /s /c` on Windows, `/bin/sh -c` elsewhere) with
 * `shell: false` on the Node spawn itself. Interactive programs that require a
 * real TTY are out of scope; a prebuilt-PTY upgrade path is documented in PLAN.md.
 */

const MAX_CONCURRENT_RUNS = 4
const MAX_COMMAND_LENGTH = 8_192
const MAX_RUN_MS = 10 * 60_000

interface TerminalRun {
  child: ChildProcess
  cwd: string
  command: string
  startedAt: number
  timer: NodeJS.Timeout
  stopping: boolean
  timedOut: boolean
}

export interface TerminalServiceCallbacks {
  onOutput: (event: TerminalOutputEvent) => void
  onExit: (event: TerminalExitEvent) => void
}

export class TerminalService {
  private readonly runs = new Map<string, TerminalRun>()
  private readonly listeners = new Set<TerminalServiceCallbacks>()

  constructor(private readonly callbacks: TerminalServiceCallbacks) {}

  listen(callbacks: TerminalServiceCallbacks): () => void {
    this.listeners.add(callbacks)
    return () => this.listeners.delete(callbacks)
  }

  private emitOutput(event: TerminalOutputEvent): void {
    this.callbacks.onOutput(event)
    for (const listener of this.listeners) listener.onOutput(event)
  }

  private emitExit(event: TerminalExitEvent): void {
    this.callbacks.onExit(event)
    for (const listener of this.listeners) listener.onExit(event)
  }

  start(cwd: string, command: string, timeoutMs = MAX_RUN_MS): string {
    const trimmed = command.trim()
    if (!trimmed) throw new Error('命令不能为空')
    if (trimmed.length > MAX_COMMAND_LENGTH) throw new Error('命令过长')
    const abs = resolve(cwd)
    if (!existsSync(abs) || !statSync(abs).isDirectory()) {
      throw new Error(`工作目录不存在: ${abs}`)
    }
    if (this.runs.size >= MAX_CONCURRENT_RUNS) {
      throw new Error(`同时运行的命令已达上限 (${MAX_CONCURRENT_RUNS})，请先停止部分命令`)
    }

    const runId = randomUUID()
    const shellFile =
      process.platform === 'win32' ? process.env.ComSpec || 'cmd.exe' : '/bin/sh'
    // cmd.exe only understands its own quoting. Node would escape inner double quotes with
    // backslashes (which cmd treats as literal characters), so the command line is passed verbatim
    // and wrapped in one outer pair of quotes that `/s` strips: `cmd /d /s /c "…command…"`.
    const shellArgs =
      process.platform === 'win32' ? ['/d', '/s', '/c', `"${trimmed}"`] : ['-c', trimmed]

    this.emitOutput({ runId, stream: 'system', text: `$ ${trimmed}\n` })

    const startedAt = Date.now()
    const child = spawn(shellFile, shellArgs, {
      cwd: abs,
      env: safeChildEnvironment(),
      shell: false,
      // See above: the Windows command line is quoted here, not by Node.
      windowsVerbatimArguments: process.platform === 'win32',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    const limit = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : MAX_RUN_MS
    const timer = setTimeout(() => {
      const run = this.runs.get(runId)
      if (!run || run.stopping || run.child.exitCode !== null) return
      run.timedOut = true
      const label = limit === MAX_RUN_MS ? '10 分钟' : `${limit} 毫秒`
      this.emitOutput({ runId, stream: 'system', text: `\n[命令超过 ${label}，正在终止]\n` })
      void this.stop(runId)
    }, limit)
    timer.unref()

    const run: TerminalRun = { child, cwd: abs, command: trimmed, startedAt, timer, stopping: false, timedOut: false }
    this.runs.set(runId, run)

    const outDecoder = new StringDecoder('utf8')
    const errDecoder = new StringDecoder('utf8')
    child.stdout?.on('data', (chunk: Buffer) => {
      this.emitOutput({ runId, stream: 'stdout', text: outDecoder.write(chunk) })
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      this.emitOutput({ runId, stream: 'stderr', text: errDecoder.write(chunk) })
    })
    child.once('error', (err) => {
      this.emitOutput({ runId, stream: 'system', text: `\n[启动失败: ${err.message}]\n` })
      this.finish(runId, null, null)
    })
    child.once('close', (code, signal) => {
      this.finish(runId, code, signal)
    })

    return runId
  }

  async stop(runId: string): Promise<void> {
    const run = this.runs.get(runId)
    if (!run || run.stopping) return
    run.stopping = true
    clearTimeout(run.timer)
    const pid = run.child.pid
    if (!pid) {
      run.child.kill()
      return
    }
    if (process.platform !== 'win32') {
      await killProcessTree(pid)
      return
    }
    // taskkill /T may terminate a waiting command before cmd.exe. That wakes the
    // shell and allows the next "&" command to run. Stop the shell first.
    if (run.child.exitCode !== null) return
    if (!run.child.kill('SIGKILL')) {
      await killProcessTree(pid)
      return
    }

    // Only numeric values from our own child and clock enter this query. Windows
    // retains ParentProcessId after exit. Bound creation times to this shell's
    // lifetime so a recycled PID cannot select a newer process tree.
    const system = resolve(process.env.SystemRoot || 'C:/Windows', 'System32')
    const query = [
      "$ErrorActionPreference = 'Stop'",
      `$start = [DateTimeOffset]::FromUnixTimeMilliseconds(${run.startedAt}).UtcDateTime`,
      `$end = [DateTimeOffset]::FromUnixTimeMilliseconds(${Date.now() + 1}).UtcDateTime`,
      `Get-CimInstance Win32_Process -Filter "ParentProcessId=${pid}" | ForEach-Object {`,
      '  $p = Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue',
      '  if ($p -and $p.StartTime.ToUniversalTime() -ge $start -and $p.StartTime.ToUniversalTime() -le $end) {',
      '    $null = $p.Handle',
      '    if (!$p.HasExited) { & "$env:SystemRoot/System32/taskkill.exe" /PID $p.Id /T /F }',
      '  }',
      '}',
    ].join('\n')
    const result = await runProcess(resolve(system, 'WindowsPowerShell/v1.0/powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-Command', query], { cwd: system, timeoutMs: 8000, resolveHarnessShim: false }).catch(() => null)
    if (!result || result.code !== 0 || result.timedOut) {
      this.emitOutput({ runId, stream: 'system', text: '\n[命令解释器已停止，无法确认所有子进程均已退出]\n' })
    }
  }

  async stopAll(): Promise<void> {
    await Promise.allSettled([...this.runs.keys()].map((id) => this.stop(id)))
  }

  private finish(runId: string, code: number | null, signal: NodeJS.Signals | null): void {
    const run = this.runs.get(runId)
    if (!run) return
    this.runs.delete(runId)
    clearTimeout(run.timer)
    const exit: TerminalExitEvent = {
      runId,
      code,
      signal: signal ?? null,
      timedOut: run.timedOut,
      // A timeout also stops the process; it is reported as timed out, not as cancelled.
      cancelled: run.stopping && !run.timedOut,
    }
    if (run.timedOut) this.emitOutput({ runId, stream: 'system', text: '\n[超时命令已自动终止，已收到进程退出事件]\n' })
    this.emitExit(exit)
  }
}