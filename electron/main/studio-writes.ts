/**
 * Shared write protection for checkpoint restore, restore-undo and comparison adoption (round 4, W1–W5).
 *
 * Every write to a user's working tree goes through one transaction:
 *   1. pre-flight the whole group (path guard, exact current bytes, source bytes) — any problem is
 *      reported before the first write;
 *   2. back up every file that will be touched and verify the backup by digest;
 *   3. apply step by step with same-directory atomic replacement, verifying each result and
 *      persisting an operation journal after every transition;
 *   4. on a mid-way failure roll the applied steps back, never overwriting a file that changed again
 *      after our write, and keep the journal and backups for recovery after a restart.
 *
 * No reset, clean, commit or other repository-wide Git command is used anywhere in this module.
 */
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve, win32 } from 'node:path'
import type { FileEntryType, FileVersion } from '@shared/checkpoint-plan'
import { MISSING_VERSION, failedVersion, isCaptured, sameVersion } from '@shared/checkpoint-plan'
import type { WriteStepOutcome, WriteStepStatus } from '@shared/studio-contract'
import { isPathInside } from './process-utils'

export const MAX_OBJECT_BYTES = 1024 * 1024
/** Upper bound for the source bytes kept in one checkpoint; paths beyond it are listed, not captured. */
export const MAX_CHECKPOINT_BYTES = 128 * 1024 * 1024

export function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

export const objectKey = (rel: string): string => sha256(Buffer.from(rel, 'utf8'))

export function versionOfBytes(buf: Buffer, type: FileEntryType = 'file'): FileVersion {
  return { presence: buf.length === 0 ? 'empty' : 'bytes', bytes: buf.length, sha256: sha256(buf), type }
}

/** Read the real state of a path without following links. Never throws. */
export function readVersion(abs: string): FileVersion {
  let st
  try {
    st = lstatSync(abs)
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? MISSING_VERSION : failedVersion('read-failed')
  }
  if (st.isSymbolicLink()) return failedVersion('unsupported', 'symlink')
  if (st.isDirectory()) return failedVersion('unsupported', 'directory')
  if (!st.isFile()) return failedVersion('unsupported', 'other')
  try {
    return versionOfBytes(readFileSync(abs))
  } catch {
    return failedVersion('read-failed', 'file', st.size)
  }
}

export function looksBinary(buf: Buffer): boolean {
  return buf.subarray(0, Math.min(buf.length, 8_192)).includes(0)
}

const SENSITIVE_NAME =
  /(^|\/)(\.env(\.[^/]+)?|\.envrc|\.npmrc|\.netrc|\.htpasswd|\.git-credentials|credentials(\.json)?|secrets?\.(json|ya?ml|toml)|id_(rsa|dsa|ecdsa|ed25519)|[^/]*\.(pem|key|p12|pfx|keystore|kdbx)|service-account[^/]*\.json)$/i
const SENSITIVE_DIR = /(^|\/)(\.ssh|\.gnupg|\.aws|\.azure|\.kube)(\/|$)/i
const SENSITIVE_EXCEPTION = /(^|\/)\.env\.(example|sample|template|defaults?)$/i
const SECRET_LINE =
  /(api[_-]?key|secret|token|password|passwd|private[_-]?key|access[_-]?key|client[_-]?secret|auth[_-]?token)\s*[:=]\s*["']?[^\s"']{8,}/i

/**
 * Why a path cannot be kept as a restorable object, or null when it can.
 * Names that look like credentials or private keys are never copied; small text files with two or
 * more credential-style assignments are not copied either. This is a name/shape check, not a proof.
 */
export function unsupportedReason(rel: string, buf: Buffer | null): string | null {
  const normalized = rel.replace(/\\/g, '/')
  if (!SENSITIVE_EXCEPTION.test(normalized) && (SENSITIVE_DIR.test(normalized) || SENSITIVE_NAME.test(normalized))) {
    return '敏感配置或凭证文件，未纳入'
  }
  if (!buf) return null
  if (buf.length > MAX_OBJECT_BYTES) return `超过 ${MAX_OBJECT_BYTES / 1024 / 1024}MB，未纳入`
  if (looksBinary(buf)) return '二进制文件，未纳入'
  if (buf.length <= 64 * 1024) {
    const hits = buf.toString('utf8').split(/\r?\n/).filter((line) => SECRET_LINE.test(line)).length
    if (hits >= 2) return '疑似含凭证的内容，未纳入'
  }
  return null
}

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i

/** Reject path shapes that Windows would silently alias or that escape the root. Returns a reason or null. */
export function validateRelativePath(rel: string): string | null {
  if (typeof rel !== 'string' || !rel) return '路径为空'
  if (rel.includes('\0')) return '路径含非法字符'
  if (rel.length > 1_000) return '路径过长'
  const normalized = rel.replace(/\\/g, '/')
  if (normalized.startsWith('/') || isAbsolute(rel) || win32.isAbsolute(rel)) return '不能使用绝对路径'
  if (/^[a-zA-Z]:/.test(normalized)) return '路径不能带盘符'
  for (const segment of normalized.split('/')) {
    if (!segment || segment === '.' || segment === '..') return '路径含空段、. 或 ..'
    if (/[<>:"|?*\u0000-\u001f]/.test(segment)) return '路径含 Windows 不允许的字符'
    if (/[. ]$/.test(segment)) return '路径段以点或空格结尾，会被当成另一个名字'
    if (WINDOWS_RESERVED.test(segment)) return '路径段是 Windows 保留设备名'
  }
  return null
}

export type GuardResult = { ok: true; abs: string } | { ok: false; reason: string }

/**
 * Resolves a repository-relative path and verifies every existing level between the root and the
 * target: real directories only (no symbolic link or directory junction), exact name casing, no
 * file/directory clash, and a real path that stays inside the root. A target that does not exist
 * yet is checked against its nearest existing parent.
 */
export class PathGuard {
  private readonly listings = new Map<string, string[]>()
  private readonly realRoot: string | null

  constructor(private readonly root: string) {
    try {
      this.realRoot = realpathSync.native(root)
    } catch {
      this.realRoot = null
    }
  }

  private names(dir: string): string[] {
    let names = this.listings.get(dir)
    if (!names) {
      try {
        names = readdirSync(dir)
      } catch {
        names = []
      }
      this.listings.set(dir, names)
    }
    return names
  }

  check(rel: string): GuardResult {
    const invalid = validateRelativePath(rel)
    if (invalid) return { ok: false, reason: invalid }
    if (!this.realRoot) return { ok: false, reason: '目标根目录不存在' }
    const abs = resolve(this.root, rel)
    if (!isPathInside(this.root, abs)) return { ok: false, reason: '路径越界' }
    const segments = rel.replace(/\\/g, '/').split('/')
    let current = this.root
    for (let index = 0; index < segments.length; index += 1) {
      const segment = segments[index]
      const isLast = index === segments.length - 1
      const names = this.names(current)
      if (!names.includes(segment)) {
        const alias = names.find((name) => name.toLowerCase() === segment.toLowerCase())
        if (alias) return { ok: false, reason: `大小写别名冲突：磁盘上是「${alias}」` }
        // Nothing exists from here on; the nearest existing parent must be a real directory.
        try {
          if (!statSync(current).isDirectory()) return { ok: false, reason: '最近的已存在父级不是目录' }
          if (!isPathInside(this.realRoot, realpathSync.native(current))) return { ok: false, reason: '真实路径越界' }
        } catch {
          return { ok: false, reason: '无法确认父目录的真实路径' }
        }
        return { ok: true, abs }
      }
      const next = join(current, segment)
      let st
      try {
        st = lstatSync(next)
      } catch {
        return { ok: false, reason: `无法访问 ${segment}` }
      }
      if (st.isSymbolicLink()) return { ok: false, reason: '父目录或目标是符号链接或目录联接，没有写入' }
      if (!isLast) {
        if (!st.isDirectory()) return { ok: false, reason: `${segment} 不是目录` }
        current = next
        continue
      }
      if (st.isDirectory()) return { ok: false, reason: '目标是目录，不能当成文件写' }
      if (!st.isFile()) return { ok: false, reason: '目标不是普通文件' }
      try {
        if (!isPathInside(this.realRoot, realpathSync.native(next))) return { ok: false, reason: '真实路径越界' }
      } catch {
        return { ok: false, reason: '无法确认目标文件的真实路径' }
      }
      return { ok: true, abs }
    }
    return { ok: true, abs }
  }
}

/** Directories below `root` that do not exist yet for `abs`, nearest first. */
function missingDirectories(root: string, abs: string): string[] {
  const missing: string[] = []
  let dir = dirname(abs)
  while (isPathInside(root, dir) && dir !== root && !existsSync(dir)) {
    missing.unshift(dir)
    dir = dirname(dir)
  }
  return missing
}

/** Replace a file by writing next to it and renaming over it. A replacement that fails leaves no temporary file behind. */
function atomicWrite(abs: string, bytes: Buffer): string[] {
  const created = missingDirectories(dirname(abs), abs)
  if (created.length) mkdirSync(dirname(abs), { recursive: true })
  const tmp = join(dirname(abs), `.${basename(abs)}.agentui-${randomUUID().slice(0, 8)}.tmp`)
  const fd = openSync(tmp, 'w')
  try {
    writeFileSync(fd, bytes)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  try {
    renameSync(tmp, abs)
  } catch (error) {
    rmSync(tmp, { force: true })
    throw error
  }
  return created
}

export type JournalStepStatus = 'pending' | 'applying' | 'done' | 'rolled-back' | 'rollback-failed' | 'not-run' | 'failed'

export interface OpJournalStep {
  path: string
  action: 'write' | 'delete'
  status: JournalStepStatus
  existedBefore: boolean
  beforeSha256: string | null
  afterSha256: string | null
  /** File name of the backup inside the operation folder; null when the target did not exist before. */
  backup: string | null
  detail: string | null
}

export interface OpJournal {
  formatVersion: 1
  id: string
  kind: 'restore' | 'adopt' | 'undo'
  root: string
  status: 'prepared' | 'applying' | 'done' | 'rolled-back' | 'needs-recovery' | 'failed' | 'kept' | 'undone'
  createdAt: number
  updatedAt: number
  createdDirs: string[]
  steps: OpJournalStep[]
  meta: Record<string, unknown>
  undoneBy: string | null
}

export interface WriteStep {
  path: string
  action: 'write' | 'delete'
  payload: Buffer | null
  /** Exact state the target must be in immediately before the step. */
  expect: FileVersion
}

export interface OpFaultHooks {
  beforeStep?: (index: number, step: WriteStep) => void
  afterStep?: (index: number, step: WriteStep) => void
  /** Test-only crash point: the file of this step is already replaced, the journal still says "applying". */
  crashAfterWrite?: (index: number, step: WriteStep) => void
}

/** Thrown by a fault hook to emulate a process that dies without running any recovery code. */
export class SimulatedCrashError extends Error {
  constructor(message = 'simulated crash') {
    super(message)
    this.name = 'SimulatedCrashError'
  }
}

export interface TransactionInput {
  root: string
  opDir: string
  kind: OpJournal['kind']
  /** Id of the operation; defaults to a new id. Equals the operation folder name when given. */
  id?: string
  meta?: Record<string, unknown>
  steps: WriteStep[]
  faults?: OpFaultHooks
  /** Reason the directory is read-only right now (a session running in it), or null. */
  busyReason?: string | null
}

export interface BlockedEntry {
  path: string
  reason: string
}

export type TransactionResult =
  | { ok: true; opId: string; journalFile: string; results: WriteStepOutcome[]; report: string[] }
  | {
      ok: false
      opId: string | null
      journalFile: string | null
      results: WriteStepOutcome[]
      blocked: BlockedEntry[]
      reason: string
      needsRecovery: boolean
      report: string[]
      /** True when the group was refused before the first write. */
      zeroWrites: boolean
    }

const JOURNAL = 'journal.json'

function saveJournal(opDir: string, journal: OpJournal): string {
  const file = join(opDir, JOURNAL)
  atomicWrite(file, Buffer.from(`${JSON.stringify(journal, null, 2)}\n`, 'utf8'))
  return file
}

export function readJournal(opDir: string): OpJournal | null {
  try {
    const parsed = JSON.parse(readFileSync(join(opDir, JOURNAL), 'utf8')) as OpJournal
    if (!parsed || parsed.formatVersion !== 1 || !Array.isArray(parsed.steps) || typeof parsed.root !== 'string') return null
    return parsed
  } catch {
    return null
  }
}

function outcomeOf(step: OpJournalStep): WriteStepOutcome {
  return { path: step.path, action: step.action, status: step.status as WriteStepStatus, ...(step.detail ? { detail: step.detail } : {}) }
}

const LABEL: Record<JournalStepStatus, string> = {
  pending: '未执行',
  applying: '执行中',
  done: '已成功',
  'rolled-back': '已回退',
  'rollback-failed': '无法回退',
  'not-run': '未执行',
  failed: '失败',
}

function reportOf(journal: OpJournal): string[] {
  return journal.steps.map((step) => `${step.path}：${LABEL[step.status]}${step.action === 'delete' ? '（删除）' : ''}${step.detail ? ` — ${step.detail}` : ''}`)
}

function stepWritten(step: OpJournalStep, current: FileVersion): boolean {
  if (step.action === 'delete') return current.presence === 'missing'
  return isCaptured(current) && current.sha256 === step.afterSha256
}

/** Roll one applied step back. A file that changed again after our write is left alone and reported. */
function rollbackStep(journal: OpJournal, index: number, opDir: string, root: string): void {
  const step = journal.steps[index]!
  const abs = resolve(root, step.path)
  const current = readVersion(abs)
  // A step whose replacement failed and whose file is still exactly as it was needs no rollback.
  if (step.status === 'failed' && isCapturedOrMissing(current) && current.sha256 === step.beforeSha256) {
    step.detail = `${step.detail ?? '写入失败'}；这个文件没有被改动，无需回退`
    return
  }
  if (!stepWritten(step, current)) {
    step.status = 'rollback-failed'
    step.detail = '写入之后文件又被改动，没有覆盖这次改动'
    return
  }
  try {
    if (step.existedBefore) {
      const backup = step.backup ? join(opDir, step.backup) : null
      if (!backup || !existsSync(backup)) throw new Error('备份文件缺失')
      const bytes = readFileSync(backup)
      if (sha256(bytes) !== step.beforeSha256) throw new Error('备份内容与写入前摘要不一致')
      atomicWrite(abs, bytes)
      if (readVersion(abs).sha256 !== step.beforeSha256) throw new Error('回退后读回的摘要不一致')
    } else {
      if (existsSync(abs)) rmSync(abs)
      if (existsSync(abs)) throw new Error('删除后文件仍然存在')
    }
    step.status = 'rolled-back'
    step.detail = null
  } catch (error) {
    step.status = 'rollback-failed'
    step.detail = `回退失败：${error instanceof Error ? error.message : String(error)}；备份保留在 ${opDir}`
  }
}

/** Steps that may have touched their file; the others were never applied. */
const TOUCHED: ReadonlyArray<OpJournalStep['status']> = ['done', 'applying', 'failed', 'rollback-failed']

function rollbackApplied(journal: OpJournal, opDir: string, root: string, throughIndex: number): void {
  for (let index = journal.steps.length - 1; index >= 0; index -= 1) {
    const step = journal.steps[index]!
    if (step.status === 'pending') {
      step.status = 'not-run'
      continue
    }
    if (index > throughIndex) continue
    // A step whose rollback failed is tried again: the handle may have been released since.
    if (!TOUCHED.includes(step.status)) continue
    rollbackStep(journal, index, opDir, root)
  }
  for (const dir of [...journal.createdDirs].reverse()) {
    try {
      if (existsSync(dir) && readdirSync(dir).length === 0) rmSync(dir, { recursive: true })
    } catch {
      /* a directory that cannot be removed is harmless */
    }
  }
  journal.status = journal.steps.some((step) => step.status === 'rollback-failed') ? 'needs-recovery' : 'rolled-back'
  journal.updatedAt = Date.now()
}

/**
 * Run one write transaction. See the module comment for the phases. The caller must hold the
 * per-root lock (`withRootLock`) for the whole duration.
 */
export function applyWriteTransaction(input: TransactionInput): TransactionResult {
  const { root, opDir, kind, steps } = input
  const guard = new PathGuard(root)

  // ── 1. whole-group pre-flight: nothing has been written yet ──
  const blocked: BlockedEntry[] = []
  if (input.busyReason) blocked.push({ path: '*', reason: input.busyReason })
  if (steps.length === 0) blocked.push({ path: '*', reason: '没有选中任何可处理的文件' })
  const seen = new Set<string>()
  const checked: Array<{ step: WriteStep; abs: string }> = []
  for (const step of steps) {
    const target = guard.check(step.path)
    if (!target.ok) {
      blocked.push({ path: step.path, reason: target.reason })
      continue
    }
    if (seen.has(step.path)) {
      blocked.push({ path: step.path, reason: '同一路径在计划里出现两次' })
      continue
    }
    seen.add(step.path)
    const current = readVersion(target.abs)
    if (!sameVersion(current, step.expect)) {
      blocked.push({ path: step.path, reason: '目标与预览时不一致，需要重新预览' })
      continue
    }
    if (step.action === 'write' && !step.payload) {
      blocked.push({ path: step.path, reason: '要写入的内容不可用' })
      continue
    }
    if (step.action === 'write' && existsSync(target.abs) && lstatSync(target.abs).isDirectory()) {
      blocked.push({ path: step.path, reason: '目标是目录，不能当成文件写' })
      continue
    }
    checked.push({ step, abs: target.abs })
  }
  if (blocked.length) {
    return {
      ok: false,
      opId: null,
      journalFile: null,
      results: steps.map((step) => ({ path: step.path, action: step.action, status: 'not-run' as const })),
      blocked,
      reason: `整组预检没有通过，${steps.length} 个路径一个都没有写入`,
      needsRecovery: false,
      report: blocked.map((item) => `${item.path}：${item.reason}`),
      zeroWrites: true,
    }
  }

  // ── 2. journal + verified backups (still no write to a target) ──
  mkdirSync(join(opDir, 'backup'), { recursive: true })
  const journal: OpJournal = {
    formatVersion: 1,
    id: input.id ?? randomUUID(),
    kind,
    root,
    status: 'prepared',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    createdDirs: [],
    meta: input.meta ?? {},
    undoneBy: null,
    steps: checked.map(({ step }) => ({
      path: step.path,
      action: step.action,
      status: 'pending',
      existedBefore: existsVersion(step.expect),
      beforeSha256: isCaptured(step.expect) ? step.expect.sha256 : null,
      afterSha256: step.action === 'write' && step.payload ? sha256(step.payload) : null,
      backup: null,
      detail: null,
    })),
  }
  let journalFile = join(opDir, JOURNAL)
  try {
    for (const entry of checked) {
      const record = journal.steps.find((item) => item.path === entry.step.path)!
      if (!record.existedBefore) continue
      const bytes = readFileSync(entry.abs)
      if (sha256(bytes) !== record.beforeSha256) throw new Error(`${entry.step.path} 的当前内容与预览不一致`)
      const name = `backup/${objectKey(entry.step.path)}`
      atomicWrite(join(opDir, name), bytes)
      if (sha256(readFileSync(join(opDir, name))) !== record.beforeSha256) throw new Error(`${entry.step.path} 的备份校验失败`)
      record.backup = name
    }
    journalFile = saveJournal(opDir, journal)
  } catch (error) {
    journal.status = 'failed'
    journal.updatedAt = Date.now()
    journalFile = saveJournal(opDir, journal)
    return {
      ok: false,
      opId: journal.id,
      journalFile,
      results: journal.steps.map(outcomeOf),
      blocked: [{ path: '*', reason: error instanceof Error ? error.message : String(error) }],
      reason: '备份阶段失败，目标文件一个都没有改动',
      needsRecovery: false,
      report: ['备份阶段失败，没有写入任何目标文件', error instanceof Error ? error.message : String(error)],
      zeroWrites: true,
    }
  }

  // ── 3. apply ──
  journal.status = 'applying'
  journal.updatedAt = Date.now()
  journalFile = saveJournal(opDir, journal)
  let failure = ''
  let failedPath = '*'
  try {
    for (let index = 0; index < checked.length; index += 1) {
      const { step, abs } = checked[index]!
      const record = journal.steps[index]!
      input.faults?.beforeStep?.(index, step)
      // Re-check right before writing: the file may have changed while earlier steps ran.
      if (!sameVersion(readVersion(abs), step.expect)) throw new Error(`${step.path} 在执行期间发生变化`)
      record.status = 'applying'
      journalFile = saveJournal(opDir, journal)
      let stepError: Error | null = null
      try {
        if (step.action === 'write') {
          journal.createdDirs.push(...atomicWrite(abs, step.payload!))
        } else if (existsSync(abs)) {
          rmSync(abs)
        }
        if (!stepWritten(record, readVersion(abs))) throw new Error('写入后读回的内容与预期不一致')
        input.faults?.crashAfterWrite?.(index, step)
        record.status = 'done'
      } catch (error) {
        if (error instanceof SimulatedCrashError) throw error
        record.status = 'failed'
        record.detail = error instanceof Error ? error.message : String(error)
        stepError = error instanceof Error ? error : new Error(String(error))
      }
      journalFile = saveJournal(opDir, journal)
      if (stepError) throw stepError
      input.faults?.afterStep?.(index, step)
    }
  } catch (error) {
    if (error instanceof SimulatedCrashError) throw error
    failure = error instanceof Error ? error.message : String(error)
    const touching = journal.steps.map((item) => item.status === 'applying' || item.status === 'failed').lastIndexOf(true)
    failedPath = touching >= 0 ? journal.steps[touching]!.path : '*'
  }

  if (failure) {
    const lastTouched = journal.steps.map((item) => TOUCHED.includes(item.status)).lastIndexOf(true)
    rollbackApplied(journal, opDir, root, lastTouched)
    journalFile = saveJournal(opDir, journal)
    return {
      ok: false,
      opId: journal.id,
      journalFile,
      results: journal.steps.map(outcomeOf),
      blocked: [{ path: failedPath, reason: failure }],
      reason: statusOf(journal) === 'needs-recovery' ? `${failure}；回退未全部完成，备份和操作清单保留在 ${opDir}` : `${failure}；已写入的步骤全部回退`,
      needsRecovery: statusOf(journal) === 'needs-recovery',
      report: reportOf(journal),
      zeroWrites: false,
    }
  }

  journal.status = 'done'
  journal.updatedAt = Date.now()
  journalFile = saveJournal(opDir, journal)
  return { ok: true, opId: journal.id, journalFile, results: journal.steps.map(outcomeOf), report: reportOf(journal) }
}

function existsVersion(version: FileVersion): boolean {
  return isCaptured(version)
}

/** The state of a path is known: either its bytes were read or it is known to be absent. */
function isCapturedOrMissing(version: FileVersion): boolean {
  return isCaptured(version) || version.presence === 'missing'
}

/** Finish an interrupted transaction after a restart: roll applied steps back, or keep the current disk state. */
export function recoverTransaction(input: { opDir: string; action: 'rollback' | 'keep' }): TransactionResult {
  const journal = readJournal(input.opDir)
  if (!journal) {
    return { ok: false, opId: null, journalFile: null, results: [], blocked: [{ path: '*', reason: '操作清单缺失或损坏' }], reason: '操作清单缺失或损坏，无法自动恢复', needsRecovery: true, report: ['操作清单缺失或损坏；备份目录保留，需要人工处理'], zeroWrites: true }
  }
  if (journal.status === 'done' || journal.status === 'rolled-back' || journal.status === 'undone' || journal.status === 'kept' || journal.status === 'failed') {
    return { ok: true, opId: journal.id, journalFile: join(input.opDir, JOURNAL), results: journal.steps.map(outcomeOf), report: [`操作已经结束（${journal.status}），无需恢复`] }
  }
  const lastTouched = journal.steps.map((step) => TOUCHED.includes(step.status)).lastIndexOf(true)
  if (input.action === 'keep') {
    for (const step of journal.steps) {
      if (step.status === 'applying') step.status = stepWritten(step, readVersion(resolve(journal.root, step.path))) ? 'done' : 'not-run'
      if (step.status === 'pending') step.status = 'not-run'
    }
    journal.status = 'kept'
    journal.updatedAt = Date.now()
  } else {
    rollbackApplied(journal, input.opDir, journal.root, lastTouched)
    journal.updatedAt = Date.now()
  }
  const file = saveJournal(input.opDir, journal)
  const results = journal.steps.map(outcomeOf)
  if (statusOf(journal) === 'needs-recovery') {
    return {
      ok: false,
      opId: journal.id,
      journalFile: file,
      results,
      blocked: [{ path: '*', reason: '部分步骤无法回退' }],
      reason: '部分步骤无法回退，备份保留',
      needsRecovery: true,
      report: reportOf(journal),
      zeroWrites: false,
    }
  }
  return { ok: true, opId: journal.id, journalFile: file, results, report: reportOf(journal) }
}

/** Status read through a function, so it is not narrowed by earlier assignments on the local object. */
function statusOf(journal: OpJournal): OpJournal['status'] {
  return journal.status
}

/** Inverse steps of a finished transaction, for "undo this restore". Each step expects the file exactly as the original operation left it. */
export function buildUndoSteps(journal: OpJournal, opDir: string): WriteStep[] {
  const steps: WriteStep[] = []
  for (const step of [...journal.steps].reverse()) {
    if (step.status !== 'done') continue
    const current = readVersion(resolve(journal.root, step.path))
    const expect: FileVersion = step.action === 'delete'
      ? MISSING_VERSION
      : { presence: current.presence === 'empty' ? 'empty' : 'bytes', bytes: current.bytes, sha256: step.afterSha256, type: 'file' }
    if (step.existedBefore) {
      const backup = step.backup ? join(opDir, step.backup) : null
      steps.push({ path: step.path, action: 'write', payload: backup && existsSync(backup) ? readFileSync(backup) : null, expect })
    } else {
      steps.push({ path: step.path, action: 'delete', payload: null, expect })
    }
  }
  return steps
}

// ── per-root serialisation ─────────────────────────────────────────────────

const rootLocks = new Map<string, Promise<void>>()

/** Operations on the same working tree run one after another; different trees never wait for each other. */
export async function withRootLock<T>(root: string, fn: () => Promise<T> | T): Promise<T> {
  const key = (process.platform === 'win32' ? resolve(root).toLowerCase() : resolve(root))
  const previous = rootLocks.get(key) ?? Promise.resolve()
  let release: () => void = () => undefined
  const turn = new Promise<void>((done) => {
    release = done
  })
  const chained = previous.then(() => turn)
  rootLocks.set(key, chained)
  await previous
  try {
    return await fn()
  } finally {
    release()
    if (rootLocks.get(key) === chained) rootLocks.delete(key)
  }
}

/** Number of roots currently serialised (used by tests to prove the lock table does not grow). */
export function rootLockCount(): number {
  return rootLocks.size
}
