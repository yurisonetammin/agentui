import { useEffect, useMemo, useRef, useState } from 'react'
import { Archive, Download, Pencil, Pin, Search, Tag, Trash2, X } from 'lucide-react'
import { HARNESS_LABELS, type ProjectEntry, type ThreadEntry } from '@shared/types'
import { relativeTime, statusDotClass, statusLabel } from '../workbench'
import '../session-manager.css'

type ThreadWithSessionMeta = ThreadEntry & {
  tags: string[]
  pinned: boolean
  archived: boolean
}

export type SessionThreadMetaPatch = Partial<
  Pick<ThreadWithSessionMeta, 'title' | 'tags' | 'pinned' | 'archived'>
>

export interface SessionManagerModalProps {
  threads: ThreadEntry[]
  projects: ProjectEntry[]
  activeThreadId: string | null
  onOpen: (threadId: string) => void
  onUpdateMeta: (threadId: string, patch: SessionThreadMetaPatch) => Promise<void> | void
  onDelete: (threadId: string) => Promise<void> | void
  onExport: (threadId: string, format?: 'markdown' | 'html') => Promise<void> | void
  onClose: () => void
}

type PinnedFilter = 'all' | 'pinned' | 'unpinned'
type ArchiveFilter = 'all' | 'active' | 'archived'
type Feedback = { kind: 'error' | 'success'; text: string }

function threadMeta(thread: ThreadEntry): ThreadWithSessionMeta {
  const value = thread as ThreadWithSessionMeta
  return {
    ...value,
    tags: Array.isArray(value.tags)
      ? Array.from(new Set(value.tags.filter((tag) => typeof tag === 'string').map((tag) => tag.trim()).filter(Boolean)))
      : [],
    pinned: value.pinned === true,
    archived: value.archived === true,
  }
}

function parseTags(value: string): string[] {
  return Array.from(
    new Set(
      value
        .split(/[,，]/)
        .map((tag) => tag.trim())
        .filter(Boolean),
    ),
  )
}

function sameTags(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((tag, index) => tag === right[index])
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function SessionManagerModal({
  threads,
  projects,
  activeThreadId,
  onOpen,
  onUpdateMeta,
  onDelete,
  onExport,
  onClose,
}: SessionManagerModalProps) {
  const [query, setQuery] = useState('')
  const [projectFilter, setProjectFilter] = useState('all')
  const [tagFilter, setTagFilter] = useState('all')
  const [pinnedFilter, setPinnedFilter] = useState<PinnedFilter>('all')
  const [archiveFilter, setArchiveFilter] = useState<ArchiveFilter>('all')
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set())
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  const [editingTitleId, setEditingTitleId] = useState<string | null>(null)
  const [titleDraft, setTitleDraft] = useState('')
  const [now, setNow] = useState(Date.now())
  const searchRef = useRef<HTMLInputElement>(null)
  const dialogRef = useRef<HTMLElement>(null)
  const selectAllRef = useRef<HTMLInputElement>(null)
  const busyRef = useRef(false)

  const projectById = useMemo(() => new Map(projects.map((project) => [project.id, project])), [projects])

  const allTags = useMemo(
    () => Array.from(new Set(threads.flatMap((thread) => threadMeta(thread).tags))).sort((a, b) => a.localeCompare(b)),
    [threads],
  )

  const filteredThreads = useMemo(() => {
    const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean)
    return threads
      .filter((thread) => {
        const meta = threadMeta(thread)
        const project = projectById.get(thread.projectId)
        if (projectFilter === '__missing__' ? Boolean(project) : projectFilter !== 'all' && thread.projectId !== projectFilter) {
          return false
        }
        if (tagFilter !== 'all' && !meta.tags.includes(tagFilter)) return false
        if (pinnedFilter === 'pinned' && !meta.pinned) return false
        if (pinnedFilter === 'unpinned' && meta.pinned) return false
        if (archiveFilter === 'active' && meta.archived) return false
        if (archiveFilter === 'archived' && !meta.archived) return false
        if (terms.length === 0) return true
        const haystack = [
          thread.title,
          project?.name ?? '',
          project?.path ?? '',
          HARNESS_LABELS[thread.harness],
          ...meta.tags,
        ]
          .join(' ')
          .toLocaleLowerCase()
        return terms.every((term) => haystack.includes(term))
      })
      .sort((left, right) => {
        const pinOrder = Number(threadMeta(right).pinned) - Number(threadMeta(left).pinned)
        return pinOrder || right.updatedAt - left.updatedAt
      })
  }, [threads, projectById, query, projectFilter, tagFilter, pinnedFilter, archiveFilter])

  const selectedThreads = useMemo(
    () => threads.filter((thread) => selectedIds.has(thread.id)),
    [threads, selectedIds],
  )
  const allVisibleSelected =
    filteredThreads.length > 0 && filteredThreads.every((thread) => selectedIds.has(thread.id))
  const someVisibleSelected = filteredThreads.some((thread) => selectedIds.has(thread.id))
  const allSelectedPinned =
    selectedThreads.length > 0 && selectedThreads.every((thread) => threadMeta(thread).pinned)
  const allSelectedArchived =
    selectedThreads.length > 0 && selectedThreads.every((thread) => threadMeta(thread).archived)
  const hasFilters =
    query.trim() !== '' || projectFilter !== 'all' || tagFilter !== 'all' || pinnedFilter !== 'all' || archiveFilter !== 'all'
  const hasMissingProject = threads.some((thread) => !projectById.has(thread.projectId))
  const isBusy = busyKey !== null

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000)
    return () => window.clearInterval(timer)
  }, [])

  useEffect(() => {
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
    searchRef.current?.focus()
    return () => previousFocus?.focus()
  }, [])

  useEffect(() => {
    setSelectedIds((previous) => {
      const validIds = new Set(threads.map((thread) => thread.id))
      const next = new Set(Array.from(previous).filter((id) => validIds.has(id)))
      return next.size === previous.size ? previous : next
    })
  }, [threads])

  useEffect(() => {
    if (selectAllRef.current) selectAllRef.current.indeterminate = someVisibleSelected && !allVisibleSelected
  }, [someVisibleSelected, allVisibleSelected])

  useEffect(() => {
    if (tagFilter !== 'all' && !allTags.includes(tagFilter)) setTagFilter('all')
  }, [allTags, tagFilter])

  useEffect(() => {
    if (projectFilter !== 'all' && projectFilter !== '__missing__' && !projectById.has(projectFilter)) {
      setProjectFilter('all')
    }
  }, [projectById, projectFilter])

  useEffect(() => {
    function handleDialogKeys(event: KeyboardEvent) {
      if (event.key === 'Escape' && !event.isComposing) {
        event.preventDefault()
        event.stopImmediatePropagation()
        onClose()
        return
      }
      if (event.key !== 'Tab') return
      const dialog = dialogRef.current
      if (!dialog) return
      const focusable = Array.from(
        dialog.querySelectorAll<HTMLElement>(
          'button:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ),
      ).filter((element) => element.getClientRects().length > 0)
      if (focusable.length === 0) return
      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      if (!dialog.contains(document.activeElement)) {
        event.preventDefault()
        first.focus()
      } else if (event.shiftKey && document.activeElement === first) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault()
        first.focus()
      }
    }
    window.addEventListener('keydown', handleDialogKeys, true)
    return () => window.removeEventListener('keydown', handleDialogKeys, true)
  }, [onClose])

  function clearFilters() {
    setQuery('')
    setProjectFilter('all')
    setTagFilter('all')
    setPinnedFilter('all')
    setArchiveFilter('all')
  }

  function toggleSelected(threadId: string) {
    setSelectedIds((previous) => {
      const next = new Set(previous)
      if (next.has(threadId)) next.delete(threadId)
      else next.add(threadId)
      return next
    })
  }

  function toggleAllVisible() {
    setSelectedIds((previous) => {
      const next = new Set(previous)
      for (const thread of filteredThreads) {
        if (allVisibleSelected) next.delete(thread.id)
        else next.add(thread.id)
      }
      return next
    })
  }

  async function runBatch(
    key: string,
    label: string,
    targets: readonly ThreadEntry[],
    action: (thread: ThreadEntry) => Promise<void> | void,
  ) {
    if (busyRef.current || targets.length === 0) return
    busyRef.current = true
    setBusyKey(key)
    setFeedback(null)
    const failures: string[] = []
    let completed = 0
    for (const thread of targets) {
      try {
        await action(thread)
        completed += 1
      } catch (error) {
        failures.push(`“${thread.title}”：${errorText(error)}`)
      }
    }
    busyRef.current = false
    setBusyKey(null)
    if (failures.length > 0) {
      setFeedback({
        kind: 'error',
        text: `${label}：${completed} 项成功，${failures.length} 项失败。${failures.join('；')}`,
      })
    } else {
      setFeedback({ kind: 'success', text: `${label}：${completed} 项已完成。` })
    }
  }

  function updateSingle(thread: ThreadEntry, patch: SessionThreadMetaPatch, key: string, label: string) {
    return runBatch(key, label, [thread], (target) => onUpdateMeta(target.id, patch))
  }

  function startTitleEdit(thread: ThreadEntry) {
    setEditingTitleId(thread.id)
    setTitleDraft(thread.title)
  }

  function commitTitleEdit(thread: ThreadEntry) {
    const title = titleDraft.trim()
    setEditingTitleId(null)
    if (title && title !== thread.title) void updateSingle(thread, { title }, `title:${thread.id}`, '重命名')
  }

  function commitTags(thread: ThreadEntry, value: string) {
    const current = threadMeta(thread).tags
    const next = parseTags(value)
    if (!sameTags(current, next)) void updateSingle(thread, { tags: next }, `tags:${thread.id}`, '更新标签')
  }

  function openThread(threadId: string) {
    onOpen(threadId)
    onClose()
  }

  function requestDelete(targets: readonly ThreadEntry[], key: string) {
    if (targets.length === 0) return
    const confirmed = targets.length === 1
      ? window.confirm(`确定删除会话“${targets[0].title}”吗？此操作不可撤销。`)
      : window.confirm(`确定删除选中的 ${targets.length} 个会话吗？此操作不可撤销。`)
    if (!confirmed) return
    void runBatch(key, '删除', targets, async (thread) => {
      await onDelete(thread.id)
      setSelectedIds((previous) => {
        const next = new Set(previous)
        next.delete(thread.id)
        return next
      })
    })
  }

  return (
    <div
      className="session-manager-backdrop"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <section
        ref={dialogRef}
        className="session-manager-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="session-manager-title"
      >
        <header className="session-manager-header">
          <div>
            <h2 id="session-manager-title">会话管理</h2>
            <p>搜索、整理和批量管理当前工作区的会话。</p>
          </div>
          <button type="button" className="icon-btn" aria-label="关闭会话管理" onClick={onClose}>
            <X size={16} />
          </button>
        </header>

        <div className="session-manager-filters">
          <label className="session-manager-search">
            <Search size={15} aria-hidden="true" />
            <input
              ref={searchRef}
              type="search"
              aria-label="搜索会话"
              placeholder="搜索标题、项目、引擎或标签…"
              spellCheck={false}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          </label>
          <label className="session-manager-filter">
            <span>项目</span>
            <select value={projectFilter} onChange={(event) => setProjectFilter(event.target.value)}>
              <option value="all">全部项目</option>
              {projects.map((project) => (
                <option key={project.id} value={project.id}>{project.name}</option>
              ))}
              {hasMissingProject && <option value="__missing__">未知项目</option>}
            </select>
          </label>
          <label className="session-manager-filter">
            <span>标签</span>
            <select
              value={tagFilter}
              disabled={allTags.length === 0}
              onChange={(event) => setTagFilter(event.target.value)}
            >
              <option value="all">全部标签</option>
              {allTags.map((tag) => (
                <option key={tag} value={tag}>{tag}</option>
              ))}
            </select>
          </label>
          <label className="session-manager-filter">
            <span>置顶</span>
            <select
              value={pinnedFilter}
              onChange={(event) => setPinnedFilter(event.target.value as PinnedFilter)}
            >
              <option value="all">全部</option>
              <option value="pinned">仅置顶</option>
              <option value="unpinned">仅未置顶</option>
            </select>
          </label>
          <label className="session-manager-filter">
            <span>归档</span>
            <select
              value={archiveFilter}
              onChange={(event) => setArchiveFilter(event.target.value as ArchiveFilter)}
            >
              <option value="all">全部</option>
              <option value="active">仅活跃</option>
              <option value="archived">仅归档</option>
            </select>
          </label>
          {hasFilters && (
            <button type="button" className="session-manager-clear" onClick={clearFilters}>
              清除筛选
            </button>
          )}
        </div>

        {feedback && (
          <div className={`session-manager-feedback is-${feedback.kind}`} role={feedback.kind === 'error' ? 'alert' : 'status'}>
            <span>{feedback.text}</span>
            <button type="button" className="icon-btn" aria-label="关闭操作提示" onClick={() => setFeedback(null)}>
              <X size={13} />
            </button>
          </div>
        )}

        {selectedThreads.length > 0 && (
          <div className="session-manager-batch" aria-label="批量操作">
            <strong>已选 {selectedThreads.length} 项</strong>
            <button
              type="button"
              disabled={isBusy}
              onClick={() => void runBatch(
                'batch-pin',
                allSelectedPinned ? '取消置顶' : '置顶',
                selectedThreads,
                (thread) => onUpdateMeta(thread.id, { pinned: !allSelectedPinned }),
              )}
            >
              <Pin size={13} />
              {allSelectedPinned ? '取消置顶' : '批量置顶'}
            </button>
            <button
              type="button"
              disabled={isBusy}
              onClick={() => void runBatch(
                'batch-archive',
                allSelectedArchived ? '取消归档' : '归档',
                selectedThreads,
                (thread) => onUpdateMeta(thread.id, { archived: !allSelectedArchived }),
              )}
            >
              <Archive size={13} />
              {allSelectedArchived ? '取消归档' : '批量归档'}
            </button>
            <button
              type="button"
              disabled={isBusy}
              onClick={() => void runBatch('batch-export', '导出', selectedThreads, (thread) => onExport(thread.id))}
            >
              <Download size={13} />
              批量导出
            </button>
            <button
              type="button"
              className="is-danger"
              disabled={isBusy}
              onClick={() => requestDelete(selectedThreads, 'batch-delete')}
            >
              <Trash2 size={13} />
              批量删除
            </button>
            <button type="button" className="session-manager-selection-clear" disabled={isBusy} onClick={() => setSelectedIds(new Set())}>
              取消选择
            </button>
          </div>
        )}

        <div className="session-manager-list-heading">
          <label>
            <input
              ref={selectAllRef}
              type="checkbox"
              aria-label="选择当前筛选结果"
              checked={allVisibleSelected}
              disabled={filteredThreads.length === 0 || isBusy}
              onChange={toggleAllVisible}
            />
            全选当前结果
          </label>
          <span>{filteredThreads.length} / {threads.length} 个会话</span>
        </div>

        <div className="session-manager-list" role="list" aria-label="会话列表">
          {filteredThreads.map((thread) => {
            const meta = threadMeta(thread)
            const project = projectById.get(thread.projectId)
            const selected = selectedIds.has(thread.id)
            const isActive = thread.id === activeThreadId
            const isEditingTitle = editingTitleId === thread.id
            const tagKey = meta.tags.join('\u0001')
            return (
              <article
                key={thread.id}
                className={`session-manager-row${selected ? ' is-selected' : ''}${isActive ? ' is-active' : ''}${meta.archived ? ' is-archived' : ''}`}
                role="listitem"
                data-thread-id={thread.id}
              >
                <input
                  type="checkbox"
                  className="session-manager-checkbox"
                  aria-label={`选择会话“${thread.title}”`}
                  checked={selected}
                  disabled={isBusy}
                  onChange={() => toggleSelected(thread.id)}
                />
                <div className="session-manager-row-main">
                  <div className="session-manager-title-line">
                    {isEditingTitle ? (
                      <input
                        type="text"
                        className="session-manager-title-input"
                        aria-label="会话标题"
                        autoFocus
                        value={titleDraft}
                        onChange={(event) => setTitleDraft(event.target.value)}
                        onBlur={() => commitTitleEdit(thread)}
                        onKeyDown={(event) => {
                          if (event.nativeEvent.isComposing) return
                          if (event.key === 'Enter') {
                            event.preventDefault()
                            event.currentTarget.blur()
                          }
                        }}
                      />
                    ) : (
                      <button type="button" className="session-manager-title" onClick={() => openThread(thread.id)}>
                        {thread.title}
                      </button>
                    )}
                    {isActive && <span className="session-manager-badge is-current">当前</span>}
                    {meta.pinned && <span className="session-manager-badge"><Pin size={10} />置顶</span>}
                    {meta.archived && <span className="session-manager-badge is-archived">已归档</span>}
                    <button
                      type="button"
                      className="icon-btn session-manager-edit-title"
                      aria-label={`重命名会话“${thread.title}”`}
                      title="重命名"
                      disabled={isBusy || isEditingTitle}
                      onClick={() => startTitleEdit(thread)}
                    >
                      <Pencil size={12} />
                    </button>
                  </div>
                  <div className="session-manager-meta">
                    <span className="session-manager-project" title={project?.path ?? thread.projectId}>
                      {project?.name ?? '未知项目'}
                    </span>
                    <span className={`harness-tag tag-${thread.harness}`}>{HARNESS_LABELS[thread.harness]}</span>
                    <span className="session-manager-runtime">
                      <span className={`dot ${statusDotClass(thread.status)}`} />
                      {statusLabel(thread.status)}
                    </span>
                    <time dateTime={new Date(thread.updatedAt).toISOString()} title={new Date(thread.updatedAt).toLocaleString()}>
                      {relativeTime(thread.updatedAt, now)}
                    </time>
                  </div>
                  <label className="session-manager-tag-editor">
                    <Tag size={12} aria-hidden="true" />
                    <input
                      key={`${thread.id}:${tagKey}`}
                      type="text"
                      defaultValue={meta.tags.join(', ')}
                      aria-label={`编辑会话“${thread.title}”的标签，逗号分隔`}
                      placeholder="标签，用逗号分隔"
                      disabled={isBusy}
                      onBlur={(event) => commitTags(thread, event.currentTarget.value)}
                      onKeyDown={(event) => {
                        if (event.nativeEvent.isComposing || event.key !== 'Enter') return
                        event.preventDefault()
                        event.currentTarget.blur()
                      }}
                    />
                  </label>
                </div>
                <div className="session-manager-actions">
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label={`${meta.pinned ? '取消置顶' : '置顶'}会话“${thread.title}”`}
                    aria-pressed={meta.pinned}
                    title={meta.pinned ? '取消置顶' : '置顶'}
                    disabled={isBusy}
                    onClick={() => void updateSingle(thread, { pinned: !meta.pinned }, `pin:${thread.id}`, meta.pinned ? '取消置顶' : '置顶')}
                  >
                    <Pin size={13} />
                  </button>
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label={`${meta.archived ? '取消归档' : '归档'}会话“${thread.title}”`}
                    aria-pressed={meta.archived}
                    title={meta.archived ? '取消归档' : '归档'}
                    disabled={isBusy}
                    onClick={() => void updateSingle(thread, { archived: !meta.archived }, `archive:${thread.id}`, meta.archived ? '取消归档' : '归档')}
                  >
                    <Archive size={13} />
                  </button>
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label={`导出会话“${thread.title}”为 Markdown`}
                    title="导出 Markdown"
                    disabled={isBusy}
                    onClick={() => void runBatch(`export:${thread.id}`, '导出', [thread], (target) => onExport(target.id, 'markdown'))}
                  >
                    <Download size={13} />
                  </button>
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label={`导出会话“${thread.title}”为 HTML`}
                    title="导出 HTML"
                    disabled={isBusy}
                    onClick={() => void runBatch(`html:${thread.id}`, '导出', [thread], (target) => onExport(target.id, 'html'))}
                  >
                    HTML
                  </button>
                  <button
                    type="button"
                    className="icon-btn is-danger"
                    aria-label={`删除会话“${thread.title}”`}
                    title="删除"
                    disabled={isBusy}
                    onClick={() => requestDelete([thread], `delete:${thread.id}`)}
                  >
                    <Trash2 size={13} />
                  </button>
                  <button type="button" className="session-manager-open" disabled={isBusy} onClick={() => openThread(thread.id)}>
                    打开
                  </button>
                </div>
              </article>
            )
          })}
          {filteredThreads.length === 0 && (
            <div className="session-manager-empty">
              <p>{threads.length === 0 ? '还没有会话。新建会话后会显示在这里。' : '没有符合筛选条件的会话。'}</p>
              {hasFilters && <button type="button" className="session-manager-clear" onClick={clearFilters}>清除筛选</button>}
            </div>
          )}
        </div>

        <footer className="session-manager-footer">
          <span><Tag size={12} /> 标签使用逗号分隔，失焦或按 Enter 保存。</span>
          <span>批量操作会逐条保存。</span>
        </footer>
      </section>
    </div>
  )
}
