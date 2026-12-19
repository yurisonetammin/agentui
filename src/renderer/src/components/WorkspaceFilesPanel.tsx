import { useEffect, useRef, useState } from 'react'
import {
  AtSign,
  Check,
  ChevronDown,
  ChevronRight,
  Code2,
  Copy,
  ExternalLink,
  FileCode2,
  Folder,
  FolderOpen,
  RefreshCw,
  RotateCcw,
  Save,
} from 'lucide-react'
import type { ExternalEditorId, ExternalEditorInfo, WorkspaceDirEntry, WorkspaceFileContent } from '@shared/types'
import type { WorkspaceFileWriteResult } from '@shared/file-edit'
import { decideOpenFile, fileEditKey, isCurrentRequest, isFileDirty } from '@shared/file-edit'
import { onBodySaved, replaceUnsavedBodies } from '../unsaved-bodies'
import { CodeMirrorEditor, type CodeMirrorEditorHandle, type CodeSelectionRange } from './CodeMirrorEditor'

interface WorkspaceFilesPanelProps {
  cwd: string
  onReferenceFile?: (relPath: string) => void
  onDirtyChange?: (dirty: boolean) => void
  onUnsavedChange?: (files: { cwd: string; path: string }[]) => void
}

interface Stash {
  draft: string
  baseline: string
  revision: string
}

interface ActiveSnapshot {
  cwd: string
  path: string | null
  dirty: boolean
  draft: string
  baseline: string
  revision: string
}

function formatBytes(bytes?: number): string {
  if (bytes === undefined) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export function WorkspaceFilesPanel({ cwd, onReferenceFile, onDirtyChange, onUnsavedChange }: WorkspaceFilesPanelProps) {
  const [treeCache, setTreeCache] = useState<Record<string, WorkspaceDirEntry[]>>({})
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const [loadingDir, setLoadingDir] = useState<string | null>(null)
  const [selectedPath, setSelectedPath] = useState<string | null>(null)
  const [file, setFile] = useState<WorkspaceFileContent | null>(null)
  const [draftContent, setDraftContent] = useState('')
  const [selectionRange, setSelectionRange] = useState<CodeSelectionRange | null>(null)
  const [loadingFile, setLoadingFile] = useState(false)
  const [saving, setSaving] = useState(false)
  const [saveFeedback, setSaveFeedback] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const [editors, setEditors] = useState<ExternalEditorInfo[]>([])
  const [pendingPath, setPendingPath] = useState<string | null>(null)
  const [conflict, setConflict] = useState<{ message: string; disk: string; revision: string } | null>(null)
  const [showCompare, setShowCompare] = useState(false)

  const stashRef = useRef(new Map<string, Stash>())
  const snapshotRef = useRef<ActiveSnapshot>({ cwd: '', path: null, dirty: false, draft: '', baseline: '', revision: '' })
  const cwdRef = useRef(cwd)
  const cwdGen = useRef(0)
  const openSeq = useRef(0)
  const dirSeq = useRef(new Map<string, number>())
  const saveSeq = useRef(0)
  const saveChain = useRef(Promise.resolve())
  const draftRef = useRef('')
  const fileRef = useRef<WorkspaceFileContent | null>(null)
  const editorRef = useRef<CodeMirrorEditorHandle>(null)

  const dirty = isFileDirty(file && !file.binary && !file.truncated
    ? { baseline: file.content, draft: draftContent, binary: false, truncated: false }
    : null)
  draftRef.current = draftContent
  fileRef.current = file
  cwdRef.current = cwd
  if (snapshotRef.current.cwd === cwd) {
    snapshotRef.current = {
      cwd,
      path: selectedPath,
      dirty,
      draft: draftContent,
      baseline: file?.content ?? '',
      revision: file?.revision ?? '',
    }
  }

  function publishUnsaved(extra?: { cwd: string; path: string; draft: string; revision: string }) {
    const files: { cwd: string; path: string }[] = []
    const stored: { cwd: string; path: string; draft: string; revision: string }[] = []
    for (const [key, stash] of stashRef.current) {
      if (stash.draft === stash.baseline || (extra && fileEditKey(extra.cwd, extra.path) === key)) continue
      const sep = key.indexOf('::')
      if (sep < 0) continue
      const item = { cwd: key.slice(0, sep), path: key.slice(sep + 2), draft: stash.draft, revision: stash.revision }
      files.push({ cwd: item.cwd, path: item.path })
      stored.push(item)
    }
    if (extra && !files.some((file) => file.cwd === extra.cwd && file.path === extra.path)) {
      files.push({ cwd: extra.cwd, path: extra.path })
      stored.push(extra)
    }
    replaceUnsavedBodies(stored)
    onUnsavedChange?.(files)
  }

  useEffect(() => {
    if (snapshotRef.current.cwd !== cwd) return
    onDirtyChange?.(dirty)
    if (dirty && cwd && file) publishUnsaved({ cwd, path: file.path, draft: draftContent, revision: file.revision ?? '' })
    else publishUnsaved()
  }, [dirty, cwd, file?.path, draftContent, file?.revision])

  function reconcileStash(root: string, path: string, submitted: string, expected: string, revision: string) {
    const key = fileEditKey(root, path)
    const stash = stashRef.current.get(key)
    if (stash?.revision !== expected) return
    if (stash.draft === submitted) stashRef.current.delete(key)
    else stashRef.current.set(key, { ...stash, baseline: submitted, revision })
  }

  function publishCurrent() {
    const current = fileRef.current
    publishUnsaved(current && current.content !== draftRef.current
      ? { cwd: cwdRef.current, path: current.path, draft: draftRef.current, revision: current.revision ?? '' }
      : undefined)
  }

  useEffect(() => onBodySaved((body, result) => {
    reconcileStash(body.cwd, body.path, body.draft, body.revision, result.revision)
    const current = fileRef.current
    if (current && current.revision === body.revision &&
        fileEditKey(cwdRef.current, current.path) === fileEditKey(body.cwd, body.path)) {
      fileRef.current = { ...current, content: body.draft, revision: result.revision, sizeBytes: result.sizeBytes }
      setFile(fileRef.current)
      rememberActive()
      setConflict(null)
    }
    publishCurrent()
  }), [onUnsavedChange])

  useEffect(() => {
    const onLeave = (event: BeforeUnloadEvent) => {
      if (!snapshotRef.current.dirty && stashRef.current.size === 0) return
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', onLeave)
    return () => window.removeEventListener('beforeunload', onLeave)
  }, [])

  useEffect(() => {
    void window.agentui.listExternalEditors().then(setEditors).catch(() => undefined)
  }, [])

  async function loadDir(relPath: string, gen = cwdGen.current, root = cwdRef.current) {
    if (!root) return
    const seq = (dirSeq.current.get(`${gen}:${relPath}`) ?? 0) + 1
    dirSeq.current.set(`${gen}:${relPath}`, seq)
    setLoadingDir(relPath)
    setError(null)
    try {
      const entries = await window.agentui.listWorkspaceDir(root, relPath)
      if (!isCurrentRequest(seq, dirSeq.current.get(`${gen}:${relPath}`) ?? 0) || gen !== cwdGen.current) return
      setTreeCache((prev) => ({ ...prev, [relPath]: entries }))
    } catch (err) {
      if (gen !== cwdGen.current || seq !== dirSeq.current.get(`${gen}:${relPath}`)) return
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (gen === cwdGen.current && seq === dirSeq.current.get(`${gen}:${relPath}`)) setLoadingDir((cur) => (cur === relPath ? null : cur))
    }
  }

  async function refreshAllDirs() {
    const gen = cwdGen.current
    const openDirs = ['', ...Object.keys(expanded).filter((key) => expanded[key])]
    for (const dir of openDirs) await loadDir(dir, gen, cwdRef.current)
  }

  useEffect(() => {
    const prev = snapshotRef.current
    if (prev.cwd && prev.cwd !== cwd && prev.path && prev.dirty) {
      stashRef.current.set(fileEditKey(prev.cwd, prev.path), {
        draft: prev.draft,
        baseline: prev.baseline,
        revision: prev.revision,
      })
    }
    cwdGen.current += 1
    openSeq.current += 1
    setLoadingFile(false)
    setSaving(false)
    snapshotRef.current = { cwd, path: null, dirty: false, draft: '', baseline: '', revision: '' }
    setTreeCache({})
    setExpanded({})
    setSelectedPath(null)
    setFile(null)
    setDraftContent('')
    setSelectionRange(null)
    setSaveFeedback(null)
    setError(null)
    setPendingPath(null)
    setConflict(null)
    setShowCompare(false)
    if (cwd) void loadDir('', cwdGen.current, cwd)
    publishUnsaved()
  }, [cwd])

  function rememberActive(nextDraft = draftRef.current) {
    const current = fileRef.current
    if (!cwdRef.current || !current) return
    if (nextDraft === current.content) {
      stashRef.current.delete(fileEditKey(cwdRef.current, current.path))
      return
    }
    stashRef.current.set(fileEditKey(cwdRef.current, current.path), {
      draft: nextDraft,
      baseline: current.content,
      revision: current.revision ?? '',
    })
  }

  async function loadFile(relPath: string, mode: 'restore' | 'disk' = 'restore') {
    const root = cwdRef.current
    const gen = cwdGen.current
    const seq = ++openSeq.current
    setSaving(false)
    setFile(null)
    setDraftContent('')
    setSelectedPath(relPath)
    setLoadingFile(true)
    setError(null)
    setSaveFeedback(null)
    setSelectionRange(null)
    setConflict(null)
    setShowCompare(false)
    try {
      const content = await window.agentui.readWorkspaceFile(root, relPath)
      if (!isCurrentRequest(seq, openSeq.current) || gen !== cwdGen.current) return
      const key = fileEditKey(root, relPath)
      const stashed = stashRef.current.get(key)
      const restoreDraft = mode === 'restore' && stashed && stashed.draft !== stashed.baseline
      if (restoreDraft && stashed && stashed.revision !== (content.revision ?? '')) {
        setFile({ ...content, content: stashed.baseline, revision: stashed.revision })
        setDraftContent(stashed.draft)
        setConflict({
          message: '磁盘上的文件在编辑期间变了。草稿还在，保存前需要先处理差异。',
          disk: content.binary ? '' : content.content,
          revision: content.revision ?? '',
        })
      } else if (restoreDraft && stashed) {
        setFile({ ...content, content: stashed.baseline, revision: content.revision ?? stashed.revision })
        setDraftContent(stashed.draft)
      } else {
        stashRef.current.delete(key)
        setFile(content)
        setDraftContent(content.content)
      }
    } catch (err) {
      if (!isCurrentRequest(seq, openSeq.current)) return
      setError(err instanceof Error ? err.message : String(err))
      setFile(null)
      setDraftContent('')
    } finally {
      if (isCurrentRequest(seq, openSeq.current)) setLoadingFile(false)
    }
  }

  function openFile(relPath: string) {
    if (!cwdRef.current) return
    const action = decideOpenFile(selectedPath, relPath, dirty)
    if (action === 'focus') {
      editorRef.current?.focus()
      return
    }
    if (action === 'confirm-switch') {
      rememberActive()
      setPendingPath(relPath)
      return
    }
    void loadFile(relPath)
  }

  async function saveSnapshot(expectedRevision: string, submitted: string): Promise<WorkspaceFileWriteResult | null> {
    const current = fileRef.current
    const root = cwdRef.current
    if (!root || !current || current.binary || current.truncated) return null
    const generation = openSeq.current
    const save = ++saveSeq.current
    const isCurrent = () => generation === openSeq.current && save === saveSeq.current &&
      cwdRef.current === root && fileRef.current?.path === current.path
    setSaving(true)
    setError(null)
    setSaveFeedback(null)
    try {
      const res = await window.agentui.writeWorkspaceFile(root, current.path, submitted, expectedRevision)
      if (!isCurrent()) {
        if (res.ok) {
          reconcileStash(root, current.path, submitted, expectedRevision, res.revision)
          publishCurrent()
        }
        return res
      }
      if (!res.ok) {
        if (res.code === 'conflict') {
          setConflict({
            message: res.message,
            disk: res.diskContent ?? '',
            revision: res.revision ?? '',
          })
          setShowCompare(false)
        } else {
          setError(res.message)
        }
        return res
      }
      const latest = draftRef.current
      const nextFile = { ...current, content: submitted, sizeBytes: res.sizeBytes, revision: res.revision }
      fileRef.current = nextFile
      setFile(nextFile)
      if (latest === submitted) stashRef.current.delete(fileEditKey(root, current.path))
      else rememberActive(latest)
      setConflict(null)
      setShowCompare(false)
      setSaveFeedback('已保存')
      window.setTimeout(() => { if (isCurrent()) setSaveFeedback(null) }, 2000)
      return res
    } catch (err) {
      if (isCurrent()) setError(err instanceof Error ? err.message : String(err))
      return null
    } finally {
      if (isCurrent()) setSaving(false)
    }
  }

  function handleSave(revisionOverride?: string) {
    const root = cwdRef.current
    const current = fileRef.current
    const submitted = draftRef.current
    const expected = revisionOverride ?? current?.revision ?? ''
    const generation = openSeq.current
    const run = saveChain.current.then(() => {
      if (!root || !current) return null
      const stillHere = generation === openSeq.current && cwdRef.current === root && fileRef.current?.path === current.path
      if (!stillHere) {
        return window.agentui.writeWorkspaceFile(root, current.path, submitted, expected).then((res) => {
          if (res.ok) {
            reconcileStash(root, current.path, submitted, expected, res.revision)
            publishCurrent()
          }
          return res
        })
      }
      return saveSnapshot(expected, submitted)
    })
    saveChain.current = run.then(() => undefined, () => undefined)
    return run
  }

  async function confirmSwitch(choice: 'save' | 'discard' | 'cancel') {
    const next = pendingPath
    setPendingPath(null)
    if (!next || choice === 'cancel') return
    if (choice === 'save') {
      const generation = openSeq.current
      const submitted = draftRef.current
      const saved = await handleSave()
      if (!saved?.ok || generation !== openSeq.current || draftRef.current !== submitted) return
    } else if (fileRef.current) {
      stashRef.current.delete(fileEditKey(cwdRef.current, fileRef.current.path))
    }
    await loadFile(next)
  }

  async function handleOpenExternal(editor?: ExternalEditorId) {
    if (!cwd || !file) return
    setError(null)
    try {
      await window.agentui.openInExternalEditor(cwd, file.path, selectionRange?.startLine, editor)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  function handleReference() {
    if (!file || !onReferenceFile) return
    if (selectionRange) {
      const tag = selectionRange.startLine === selectionRange.endLine
        ? `${file.path}#L${selectionRange.startLine}`
        : `${file.path}#L${selectionRange.startLine}-L${selectionRange.endLine}`
      onReferenceFile(tag)
    } else {
      onReferenceFile(file.path)
    }
  }

  function renderEntries(parentRel: string, depth: number) {
    const list = treeCache[parentRel]
    if (!list) return null
    return list.map((entry) => {
      if (entry.isDirectory) {
        const isOpen = Boolean(expanded[entry.path])
        return (
          <div key={entry.path}>
            <button type="button" className="ws-tree-row" style={{ paddingLeft: 8 + depth * 14 }}
              onClick={() => {
                const next = !expanded[entry.path]
                setExpanded((prev) => ({ ...prev, [entry.path]: next }))
                if (next && !treeCache[entry.path]) void loadDir(entry.path)
              }} title={entry.path}>
              {isOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
              {isOpen ? <FolderOpen size={13} /> : <Folder size={13} />}
              <span className="ws-tree-name">{entry.name}</span>
            </button>
            {isOpen && renderEntries(entry.path, depth + 1)}
          </div>
        )
      }
      return (
        <button key={entry.path} type="button" className={`ws-tree-row ${selectedPath === entry.path ? 'active' : ''}`}
          style={{ paddingLeft: 22 + depth * 14 }} onClick={() => openFile(entry.path)} title={entry.path}>
          <FileCode2 size={13} />
          <span className="ws-tree-name">{entry.name}</span>
          {entry.sizeBytes !== undefined && <span className="ws-tree-size">{formatBytes(entry.sizeBytes)}</span>}
        </button>
      )
    })
  }

  const rootEntries = treeCache['']
  const availableIdes = editors.filter((item) => item.id !== 'explorer' && item.available)
  const explorerLabel = editors.find((item) => item.id === 'explorer')?.label ?? '资源管理器'
  const editable = Boolean(file && !file.binary && !file.truncated)

  return (
    <div className="ws-files-panel">
      <div className="ws-files-toolbar">
        <span className="ws-files-title" title={cwd}>工作区文件</span>
        <div className="ws-files-actions">
          <button type="button" className="icon-btn" title="刷新目录" aria-label="刷新目录" onClick={() => void refreshAllDirs()}>
            <RefreshCw size={12} className={loadingDir !== null ? 'spin' : undefined} />
          </button>
        </div>
      </div>
      {error && <div className="msg-notice error" style={{ margin: '6px 8px 0' }}>{error}</div>}
      {pendingPath && (
        <div className="ws-choice" role="dialog" aria-label="未保存的修改">
          <p>「{file?.path}」有未保存的修改。保存、放弃，或取消并留在当前文件。</p>
          <div>
            <button type="button" className="btn-small btn-primary" onClick={() => void confirmSwitch('save')}>保存并切换</button>
            <button type="button" className="btn-small" onClick={() => void confirmSwitch('discard')}>放弃修改</button>
            <button type="button" className="btn-small" onClick={() => void confirmSwitch('cancel')}>取消</button>
          </div>
        </div>
      )}
      <div className="ws-files-split">
        <div className="ws-tree">
          {!cwd && <div className="ws-empty">请先选择一个项目。</div>}
          {cwd && !rootEntries && loadingDir === '' && <div className="ws-empty">读取目录中…</div>}
          {cwd && rootEntries && rootEntries.length === 0 && <div className="ws-empty">目录为空</div>}
          {cwd && rootEntries && renderEntries('', 0)}
        </div>
        <div className="ws-preview">
          {!selectedPath && <div className="ws-empty">点击文件使用 CodeMirror 6 查看或轻度编辑（Ctrl+S 保存）。再次点击当前文件会保持草稿、选区和撤销记录。</div>}
          {selectedPath && loadingFile && <div className="ws-empty">读取文件…</div>}
          {selectedPath && !loadingFile && file && (
            <>
              <div className="ws-preview-head">
                <span className="ws-preview-path" title={file.path}>
                  {file.path}
                  {dirty && <span className="ws-dirty-badge" title="有未保存的修改">● 未保存</span>}
                  {saveFeedback && <span className="ws-saved-badge">{saveFeedback}</span>}
                </span>
                <div className="ws-preview-actions">
                  <span className="ws-tree-size">{formatBytes(file.sizeBytes)}</span>
                  {editable && (
                    <>
                      <button type="button" className="btn-small" disabled={!dirty || saving} title="保存修改 (Ctrl+S)" onClick={() => void handleSave()}>
                        <Save size={11} />{saving ? '保存中…' : '保存'}
                      </button>
                      <button type="button" className="icon-btn" title="重新加载磁盘版本" aria-label="重新加载"
                        onClick={() => {
                          if (dirty && !window.confirm(`重新加载会丢失「${file.path}」里尚未保存的修改。`)) return
                          stashRef.current.delete(fileEditKey(cwd, file.path))
                          void loadFile(file.path, 'disk')
                        }}>
                        <RefreshCw size={12} />
                      </button>
                      {dirty && (
                        <button type="button" className="icon-btn" title="放弃未保存的修改" aria-label="放弃修改"
                          onClick={() => {
                            if (!window.confirm(`放弃「${file.path}」中尚未保存的修改？`)) return
                            setDraftContent(file.content)
                            stashRef.current.delete(fileEditKey(cwd, file.path))
                          }}>
                          <RotateCcw size={12} />
                        </button>
                      )}
                    </>
                  )}
                  {onReferenceFile && (
                    <button type="button" className="btn-small" onClick={handleReference}
                      title={selectionRange ? `引用选中行 @${file.path}` : '插入 @路径 引用到输入框'}>
                      <AtSign size={11} />
                      {selectionRange
                        ? selectionRange.startLine === selectionRange.endLine
                          ? `引用 L${selectionRange.startLine}`
                          : `引用 L${selectionRange.startLine}-${selectionRange.endLine}`
                        : '引用'}
                    </button>
                  )}
                  {availableIdes.length > 0 ? availableIdes.map((ide) => (
                    <button key={ide.id} type="button" className="btn-small" onClick={() => void handleOpenExternal(ide.id)}
                      title={`在 ${ide.label} 中打开`}>
                      <Code2 size={11} />{ide.label}
                    </button>
                  )) : (
                    <button type="button" className="btn-small" title={`在${explorerLabel}中显示`} onClick={() => void handleOpenExternal('explorer')}>
                      <ExternalLink size={11} />{explorerLabel}
                    </button>
                  )}
                  {availableIdes.length > 0 && (
                    <button type="button" className="icon-btn" title={`在${explorerLabel}中显示`} aria-label={`在${explorerLabel}中显示`}
                      onClick={() => void handleOpenExternal('explorer')}>
                      <ExternalLink size={12} />
                    </button>
                  )}
                  {!file.binary && (
                    <button type="button" className="icon-btn" title="复制全文" aria-label="复制全文" onClick={() => {
                      void navigator.clipboard.writeText(draftContent)
                      setCopied(true)
                      setTimeout(() => setCopied(false), 1500)
                    }}>
                      {copied ? <Check size={12} /> : <Copy size={12} />}
                    </button>
                  )}
                </div>
              </div>
              {conflict && (
                <div className="ws-choice" role="status">
                  <p>{conflict.message}</p>
                  <div>
                    <button type="button" className="btn-small" onClick={() => setShowCompare((open) => !open)}>{showCompare ? '隐藏差异' : '比较差异'}</button>
                    <button type="button" className="btn-small" onClick={() => { setConflict(null); setShowCompare(false) }}>保留草稿</button>
                    <button type="button" className="btn-small" onClick={() => {
                      if (!window.confirm('重新加载会用磁盘内容替换当前草稿。')) return
                      setDraftContent(conflict.disk)
                      setFile((prev) => prev ? { ...prev, content: conflict.disk, revision: conflict.revision } : prev)
                      stashRef.current.delete(fileEditKey(cwd, file.path))
                      setConflict(null)
                      setShowCompare(false)
                    }}>重新加载磁盘版本</button>
                    <button type="button" className="btn-small" onClick={() => {
                      if (!window.confirm('用当前草稿覆盖刚刚比较过的磁盘版本？如果磁盘再次变化，会重新确认。')) return
                      void handleSave(conflict.revision)
                    }}>用草稿覆盖</button>
                  </div>
                  {showCompare && (
                    <div className="ws-compare">
                      <pre><strong>本地草稿</strong>{'\n'}{draftContent}</pre>
                      <pre><strong>磁盘版本</strong>{'\n'}{conflict.disk || '（无文本内容）'}</pre>
                    </div>
                  )}
                </div>
              )}
              {file.binary ? <div className="ws-empty">二进制文件，不支持文本预览与编辑。</div> : (
                <>
                  {file.truncated && <div className="msg-notice info" style={{ margin: '6px 8px 0' }}>文件大于 512 KB，仅展示前 512 KB，且不会覆盖磁盘。</div>}
                  <div className="ws-cm-wrap">
                    <CodeMirrorEditor ref={editorRef} filePath={file.path} language={file.language} value={draftContent}
                      readOnly={file.truncated} onChange={setDraftContent} onSave={() => void handleSave()} onSelectionChange={setSelectionRange} />
                  </div>
                </>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  )
}
