import { createHash } from 'node:crypto'
import { closeSync, openSync, readFileSync, readSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, extname, join, resolve } from 'node:path'
import type { WorkspaceFileWriteResult } from '@shared/file-edit'
import type { WorkspaceDirEntry, WorkspaceFileContent } from '@shared/types'
import { isPathInside, isRealPathInside } from './process-utils'

const HIDDEN_DIRS = new Set([
  '.git',
  'node_modules',
  'out',
  'dist',
  'build',
  '.next',
  '.nuxt',
  '.cache',
  'target',
  '__pycache__',
  '.venv',
  'venv',
  '.workbuddy',
])

const MAX_READ_BYTES = 512 * 1024
const MAX_WRITE_BYTES = 2 * 1024 * 1024
const MAX_DIR_ENTRIES = 2_000

const LANGUAGE_BY_EXT: Record<string, string> = {
  '.ts': 'typescript',
  '.tsx': 'typescript',
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.js': 'javascript',
  '.jsx': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.json': 'json',
  '.jsonc': 'json',
  '.md': 'markdown',
  '.markdown': 'markdown',
  '.css': 'css',
  '.scss': 'scss',
  '.less': 'less',
  '.html': 'xml',
  '.htm': 'xml',
  '.xml': 'xml',
  '.svg': 'xml',
  '.vue': 'xml',
  '.yaml': 'yaml',
  '.yml': 'yaml',
  '.toml': 'ini',
  '.ini': 'ini',
  '.sh': 'bash',
  '.bash': 'bash',
  '.zsh': 'bash',
  '.ps1': 'powershell',
  '.bat': 'dos',
  '.cmd': 'dos',
  '.py': 'python',
  '.rs': 'rust',
  '.go': 'go',
  '.java': 'java',
  '.kt': 'kotlin',
  '.c': 'c',
  '.h': 'c',
  '.cpp': 'cpp',
  '.cc': 'cpp',
  '.hpp': 'cpp',
  '.cs': 'csharp',
  '.rb': 'ruby',
  '.php': 'php',
  '.sql': 'sql',
  '.swift': 'swift',
  '.lua': 'lua',
  '.r': 'r',
  '.dockerfile': 'dockerfile',
  '.gitignore': 'bash',
  '.env': 'bash',
}

function detectLanguage(filePath: string): string | undefined {
  const name = filePath.toLowerCase()
  if (name.endsWith('dockerfile')) return 'dockerfile'
  if (name.endsWith('makefile')) return 'makefile'
  return LANGUAGE_BY_EXT[extname(name)]
}

function looksBinary(buf: Buffer): boolean {
  const sample = buf.subarray(0, Math.min(buf.length, 8_192))
  for (const byte of sample) {
    if (byte === 0) return true
  }
  return false
}

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

const REVISION_PATTERN = /^[a-f0-9]{64}$/

function writeFailure(
  code: Extract<WorkspaceFileWriteResult, { ok: false }>['code'],
  message: string,
  extra: Partial<Extract<WorkspaceFileWriteResult, { ok: false }>> = {},
): WorkspaceFileWriteResult {
  return { ok: false, code, message, ...extra }
}

export class WorkspaceBrowserService {
  private writeTails = new Map<string, Promise<unknown>>()

  private resolveInside(cwd: string, relPath: string): string {
    const root = resolve(cwd)
    const abs = resolve(root, relPath)
    if (!isPathInside(root, abs) || !isRealPathInside(root, abs)) {
      throw new Error('路径越界：仅允许访问工作区内的文件')
    }
    return abs
  }

  listDir(cwd: string, relPath = ''): WorkspaceDirEntry[] {
    if (!cwd) return []
    const abs = this.resolveInside(cwd, relPath || '.')
    const st = statSync(abs)
    if (!st.isDirectory()) throw new Error(`不是目录: ${relPath}`)
    const entries = readdirSync(abs, { withFileTypes: true })
    const out: WorkspaceDirEntry[] = []
    for (const entry of entries) {
      if (out.length >= MAX_DIR_ENTRIES) break
      if (entry.isDirectory() && HIDDEN_DIRS.has(entry.name)) continue
      if (entry.name.startsWith('.') && entry.name !== '.github' && entry.isDirectory()) continue
      const rel = relPath ? `${relPath}/${entry.name}` : entry.name
      let sizeBytes: number | undefined
      if (entry.isFile()) {
        try {
          sizeBytes = statSync(join(abs, entry.name)).size
        } catch {
          sizeBytes = undefined
        }
      }
      out.push({ name: entry.name, path: rel, isDirectory: entry.isDirectory(), sizeBytes })
    }
    out.sort((a, b) => {
      if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1
      return a.name.localeCompare(b.name, 'zh-CN')
    })
    return out
  }

  readFile(cwd: string, relPath: string): WorkspaceFileContent {
    if (!relPath) throw new Error('缺少文件路径')
    const abs = this.resolveInside(cwd, relPath)
    const st = statSync(abs)
    if (!st.isFile()) throw new Error(`不是文件: ${relPath}`)
    const sizeBytes = st.size
    const truncated = sizeBytes > MAX_READ_BYTES
    const fd = openSync(abs, 'r')
    let buf: Buffer
    try {
      const want = Math.min(sizeBytes, MAX_READ_BYTES)
      buf = Buffer.alloc(want)
      const got = readSync(fd, buf, 0, want, 0)
      buf = buf.subarray(0, got)
    } finally {
      closeSync(fd)
    }
    const revision = !truncated && buf.length === sizeBytes ? sha256(buf) : null
    if (looksBinary(buf)) {
      return { path: relPath, content: '', sizeBytes, truncated: false, binary: true, revision }
    }
    return {
      path: relPath,
      content: buf.toString('utf8'),
      sizeBytes,
      truncated,
      binary: false,
      language: detectLanguage(relPath),
      revision,
    }
  }

  /**
   * Saves only when `expectedRevision` still matches the bytes on disk.
   * Writes for one absolute path are serialized. A concurrent external writer
   * can still land between the hash check and the rename; that window is not lockable without a native file lock.
   */
  writeFile(cwd: string, relPath: string, content: string, expectedRevision?: string): Promise<WorkspaceFileWriteResult> {
    if (!cwd || !relPath) {
      return Promise.resolve(writeFailure('missing', '缺少文件路径'))
    }
    const root = resolve(cwd)
    const abs = resolve(root, relPath)
    if (!isPathInside(root, abs)) {
      return Promise.resolve(writeFailure('out-of-bounds', '路径越界：仅允许访问工作区内的文件', { path: relPath }))
    }
    let exists = true
    try { statSync(abs) } catch { exists = false }
    if (!exists) return Promise.resolve(writeFailure('missing', '文件已不存在或无法读取', { path: relPath }))
    if (!isRealPathInside(root, abs)) {
      return Promise.resolve(writeFailure('out-of-bounds', '路径越界：仅允许访问工作区内的文件', { path: relPath }))
    }
    return this.enqueue(abs, () => this.writeFileNow(abs, relPath, content, expectedRevision))
  }

  private enqueue<T>(key: string, task: () => T): Promise<T> {
    const prev = this.writeTails.get(key) ?? Promise.resolve()
    const run = prev.then(() => task(), () => task())
    const settled = run.then(() => undefined, () => undefined)
    this.writeTails.set(key, settled)
    void settled.then(() => {
      if (this.writeTails.get(key) === settled) this.writeTails.delete(key)
    })
    return run
  }

  private writeFileNow(abs: string, relPath: string, content: string, expectedRevision?: string): WorkspaceFileWriteResult {
    let st: ReturnType<typeof statSync>
    try {
      st = statSync(abs)
    } catch {
      return writeFailure('missing', '文件已不存在或无法读取', { path: relPath })
    }
    if (!st.isFile()) return writeFailure('not-editable', `只能保存已存在的普通文件: ${relPath}`, { path: relPath })
    if (st.size > MAX_READ_BYTES) {
      return writeFailure('not-editable', '文件超过 512 KB，工作台不会用截断内容覆盖磁盘', { path: relPath, truncated: true })
    }
    let disk: Buffer
    try {
      disk = readFileSync(abs)
    } catch {
      return writeFailure('missing', '文件已不存在或无法读取', { path: relPath })
    }
    if (looksBinary(disk)) {
      return writeFailure('not-editable', '二进制文件不可编辑', { path: relPath, binary: true, revision: sha256(disk) })
    }
    const revision = sha256(disk)
    if (!expectedRevision || !REVISION_PATTERN.test(expectedRevision)) {
      return writeFailure('revision-required', '保存必须携带读取时的版本', { path: relPath, revision })
    }
    const buf = Buffer.from(content, 'utf8')
    if (buf.byteLength > MAX_WRITE_BYTES) {
      return writeFailure('too-large', `文件内容超过保存上限（${Math.round(MAX_WRITE_BYTES / 1024 / 1024)} MB）`, { path: relPath, revision })
    }
    if (revision !== expectedRevision) {
      return writeFailure('conflict', '磁盘上的文件已经变化，未覆盖', {
        path: relPath,
        revision,
        diskContent: disk.toString('utf8'),
      })
    }
    const tmp = join(dirname(abs), `.agentui-edit-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.tmp`)
    try {
      writeFileSync(tmp, buf)
      renameSync(tmp, abs)
    } catch (err) {
      try { unlinkSync(tmp) } catch { /* ignore */ }
      return writeFailure('write-failed', err instanceof Error ? err.message : '写入失败', { path: relPath, revision })
    }
    return { ok: true, path: relPath, sizeBytes: buf.byteLength, revision: sha256(buf) }
  }
}