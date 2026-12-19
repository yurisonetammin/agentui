import { useEffect, useRef, useState } from 'react'
import { AlertCircle, Bot, Check, ChevronRight, ChevronsUpDown, Columns2, Focus, FolderGit2, FolderPlus, GitBranch, GitFork, History, Keyboard, ListTree, Loader2, PanelLeft, Pin, Plus, RefreshCw, Search, Settings, Shield, ShieldAlert, ShieldCheck, Trash2 } from 'lucide-react'
import { TURN_OUTCOME_LABELS } from '@shared/types'
import { getConnectedHarnesses, relativeTime, statusDotClass, statusLabel } from '../workbench'
import {
  HARNESS_LABELS,
  type CliSessionSummary,
  type ExtensionUiRequest,
  type HarnessId,
  type HarnessStatus,
  type ProjectEntry,
  type ThreadEntry,
} from '@shared/types'
import { TRUST_PRESET_LABELS, type TrustPreset } from '@shared/tool-policy'

function trustIcon(preset: TrustPreset) {
  if (preset === 'readonly') return <ShieldCheck size={13} color="var(--success)" />
  if (preset === 'auto') return <ShieldAlert size={13} color="var(--warning)" />
  return <Shield size={13} />
}

const ENGINE_MARKS: Record<HarnessId, string> = { pi: 'π', omp: 'O', prime: 'P', claude: 'C', codex: 'Cx', acp: 'A', dsh: 'D' }

export function Sidebar({
  harnesses,
  activeHarness,
  projects,
  threads,
  activeProjectId,
  activeThreadId,
  splitThreadId,
  pendingUiQueue,
  cliSessions,
  onSelectHarness,
  onRefreshHarnesses,
  onOpenShortcuts,
  onOpenSettings,
  onOpenEngineSettings,
  onOpenPalette,
  onStartDraft,
  onAddProject,
  onRemoveProject,
  onOpenTrust,
  onNewThread,
  onSelectThread,
  onOpenInSplit,
  onDeleteThread,
  onRenameThread,
  onResumeCliSession,
  onRefreshCliSessions,
  rail = false,
  activeBranch = null,
  onToggleRail,
  onOpenSessionManager,
  onOpenAgentHub,
  onToggleFocus,
  focusMode = false,
}: {
  harnesses: Record<HarnessId, HarnessStatus>
  activeHarness: HarnessId
  projects: ProjectEntry[]
  threads: ThreadEntry[]
  activeProjectId: string | null
  activeThreadId: string | null
  splitThreadId?: string | null
  pendingUiQueue?: readonly ExtensionUiRequest[]
  cliSessions: CliSessionSummary[]
  onSelectHarness: (id: HarnessId) => void
  onRefreshHarnesses: () => void
  onOpenShortcuts: () => void
  onOpenSettings: () => void
  onOpenEngineSettings?: () => void
  onOpenPalette: () => void
  onStartDraft: () => void
  onAddProject: () => void
  onRemoveProject: (id: string) => void
  onOpenTrust: (projectId: string) => void
  onNewThread: (projectId: string, harness: HarnessId) => void
  onSelectThread: (threadId: string) => void
  onOpenInSplit?: (threadId: string) => void
  onDeleteThread: (threadId: string) => void
  onRenameThread: (threadId: string, title: string) => void
  onResumeCliSession: (session: CliSessionSummary) => void
  onRefreshCliSessions: () => void
  rail?: boolean
  activeBranch?: string | null
  onToggleRail?: () => void
  onOpenSessionManager?: () => void
  onOpenAgentHub?: () => void
  onToggleFocus?: () => void
  focusMode?: boolean
}) {
  const [showCliSessions, setShowCliSessions] = useState(false)
  const [collapsedProjects, setCollapsedProjects] = useState<Record<string, boolean>>({})
  const [now, setNow] = useState(Date.now)
  const [editingThreadId, setEditingThreadId] = useState<string | null>(null)
  const [editingTitle, setEditingTitle] = useState('')
  const [switcherOpen, setSwitcherOpen] = useState(false)
  const [railList, setRailList] = useState(false)
  const railButtonRef = useRef<HTMLButtonElement>(null)
  const [railQuery, setRailQuery] = useState('')
  const moreRef = useRef<HTMLDetailsElement>(null)
  useEffect(() => { if (moreRef.current) moreRef.current.open = false }, [focusMode, rail, activeProjectId])
  const cancelRenameRef = useRef(false)
  const switcherRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (!switcherOpen) return
    function onPointerDown(e: PointerEvent) {
      if (switcherRef.current && e.target instanceof Node && !switcherRef.current.contains(e.target)) {
        setSwitcherOpen(false)
      }
    }
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape' && !e.isComposing) {
        e.preventDefault()
        e.stopPropagation()
        setSwitcherOpen(false)
        triggerRef.current?.focus()
      }
    }
    document.addEventListener('pointerdown', onPointerDown)
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      window.removeEventListener('keydown', onKeyDown, true)
    }
  }, [switcherOpen])

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000)
    return () => window.clearInterval(timer)
  }, [])

  useEffect(() => {
    if (activeThreadId && activeProjectId) {
      setCollapsedProjects((prev) => prev[activeProjectId] ? { ...prev, [activeProjectId]: false } : prev)
    }
  }, [activeThreadId, activeProjectId])

  function startRename(thread: ThreadEntry) {
    cancelRenameRef.current = false
    setEditingThreadId(thread.id)
    setEditingTitle(thread.title)
  }

  function commitRename(thread: ThreadEntry) {
    if (cancelRenameRef.current) {
      cancelRenameRef.current = false
      setEditingThreadId(null)
      return
    }
    const trimmed = editingTitle.trim()
    setEditingThreadId(null)
    if (trimmed && trimmed !== thread.title) {
      onRenameThread(thread.id, trimmed)
    }
  }

  const pendingByThread = new Map<string, number>()
    for (const req of pendingUiQueue ?? []) {
    if (req.dismissed) continue
    pendingByThread.set(req.threadId, (pendingByThread.get(req.threadId) ?? 0) + 1)
  }
  const pendingRequestCount = [...pendingByThread.values()].reduce((sum, count) => sum + count, 0)
  const projectNameById = new Map(projects.map((p) => [p.id, p.name]))
  const waitingThreads = threads.filter(
    (t) => t.status === 'waiting_ui' || (pendingByThread.get(t.id) ?? 0) > 0,
  )
  const runningThreads = threads.filter(
    (t) =>
      !waitingThreads.some((w) => w.id === t.id) &&
      (t.status === 'streaming' || t.status === 'starting' || t.status === 'compacting'),
  )
  const hasLiveStatus = waitingThreads.length > 0 || runningThreads.length > 0
  const connectedHarnesses = getConnectedHarnesses(harnesses)
  const activeStatus = harnesses[activeHarness]
  const activeTitle =
    connectedHarnesses.length === 0 && !activeStatus?.ready
      ? '暂无已连接引擎'
      : HARNESS_LABELS[activeHarness]
  const activeSub = activeStatus?.ready
    ? `${activeStatus.version ?? '就绪'}${connectedHarnesses.length > 1 ? ` · ${connectedHarnesses.length} 个可用` : ''}`
    : connectedHarnesses.length > 0
      ? `未连接 · ${connectedHarnesses.length} 个可用`
      : '未连接'

  return (
    <aside className={`sidebar${rail ? ' is-rail' : ''}`}>
      {rail && (
        <div className="rail-thread-picker">
          <button type="button" ref={railButtonRef} className="rail-thread-button" aria-expanded={railList} aria-controls="rail-thread-list" onClick={() => setRailList((open) => !open)}>会话</button>
          {railList && (
            <div
              id="rail-thread-list"
              className="rail-thread-popover"
              role="dialog"
              aria-label="会话列表"
              onKeyDown={(event) => {
                if (event.key === 'Escape') {
                  event.preventDefault()
                  event.stopPropagation()
                  // Focus the opener synchronously so activeElement is never left on BODY.
                  railButtonRef.current?.focus()
                  setRailList(false)
                }
              }}
            >
              <input
                autoFocus
                aria-label="搜索会话"
                placeholder="搜索会话"
                value={railQuery}
                onChange={(event) => setRailQuery(event.target.value)}
              />
              <ul role="listbox" aria-label="匹配的会话">
                {threads.filter((thread) => !thread.archived && (!railQuery.trim() || thread.title.includes(railQuery.trim()) || (projectNameById.get(thread.projectId) ?? '').includes(railQuery.trim()))).map((thread) => (
                  <li key={thread.id}>
                    <button type="button" role="option" aria-selected={thread.id === activeThreadId} title={thread.title} onClick={() => {
                      onSelectThread(thread.id)
                      setRailList(false)
                      // Focus the selected conversation's own control in the rail, or the opener when it is not rendered.
                      requestAnimationFrame(() => {
                        const target = document.querySelector<HTMLElement>(`.thread-row[aria-current="true"]`) ?? railButtonRef.current
                        target?.focus()
                      })
                    }}>
                      <span className="rail-thread-title">{thread.title}</span>
                      <span className="rail-thread-meta">{projectNameById.get(thread.projectId) ?? '未知项目'}{(pendingByThread.get(thread.id) ?? 0) > 0 ? ` · ${pendingByThread.get(thread.id)} 项待处理` : ''}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
      <div className="sidebar-engine-switcher" ref={switcherRef}>
        <button
          ref={triggerRef}
          type="button"
          className={`engine-switcher-trigger${switcherOpen ? ' is-open' : ''}`}
          aria-haspopup="listbox"
          aria-expanded={switcherOpen}
          aria-controls="sidebar-engine-menu"
          aria-label="切换引擎"
          title={activeStatus?.path ? `${HARNESS_LABELS[activeHarness]} · ${activeStatus.path}` : activeTitle}
          onClick={() => setSwitcherOpen((open) => !open)}
        >
          <span className="engine-switcher-mark">
            <span className={`engine-mark tag-${activeHarness}`}>{ENGINE_MARKS[activeHarness]}</span>
            <span className={`dot ${activeStatus?.ready ? 'dot-ready' : 'dot-idle'}`} />
          </span>
          <span className="engine-switcher-meta">
            <span className="engine-switcher-name">{activeTitle}</span>
            <span className="engine-switcher-sub">{activeSub}</span>
          </span>
          <ChevronsUpDown size={14} className="engine-switcher-chevron" />
        </button>

        {switcherOpen && (
          <div
            id="sidebar-engine-menu"
            className="engine-switcher-menu floating-card"
            role="listbox"
            aria-label="已连接的引擎"
          >
            <div className="engine-switcher-menu-head">
              <span>切换引擎（{connectedHarnesses.length}）</span>
              <button
                type="button"
                className="icon-btn"
                title="重新探测引擎"
                aria-label="重新探测引擎"
                onClick={onRefreshHarnesses}
              >
                <RefreshCw size={12} />
              </button>
            </div>
            {connectedHarnesses.length > 0 ? (
              <div className="engine-switcher-list">
                {connectedHarnesses.map((status) => {
                  const isActive = activeHarness === status.id
                  return (
                    <button
                      key={status.id}
                      type="button"
                      role="option"
                      aria-selected={isActive}
                      data-harness-id={status.id}
                      className={`engine-switcher-option${isActive ? ' is-active' : ''}`}
                      title={status.path ?? HARNESS_LABELS[status.id]}
                      onClick={() => {
                        onSelectHarness(status.id)
                        setSwitcherOpen(false)
                      }}
                    >
                      <span className={`engine-mark tag-${status.id}`}>{ENGINE_MARKS[status.id]}</span>
                      <span className="engine-switcher-option-copy">
                        <span className="engine-switcher-option-name">{HARNESS_LABELS[status.id]}</span>
                        <span className="engine-switcher-option-ver">{status.version ?? '就绪'}</span>
                      </span>
                      <span className="dot dot-ready" />
                      {isActive && <Check size={14} className="engine-switcher-check" />}
                    </button>
                  )
                })}
              </div>
            ) : (
              <div className="engine-switcher-empty">
                <span>暂无已连接的引擎</span>
                <button
                  type="button"
                  className="btn-small"
                  onClick={() => {
                    setSwitcherOpen(false)
                    ;(onOpenEngineSettings ?? onOpenSettings)()
                  }}
                >
                  前往引擎设置
                </button>
              </div>
            )}
            <div className="engine-switcher-menu-foot">
              <button
                type="button"
                className="engine-switcher-manage"
                onClick={() => {
                  setSwitcherOpen(false)
                  ;(onOpenEngineSettings ?? onOpenSettings)()
                }}
              >
                <Settings size={12} />
                <span>管理引擎与路径…</span>
              </button>
            </div>
          </div>
        )}
      </div>

      <div className="sidebar-header">
        <button type="button" className="sidebar-search" onClick={onOpenPalette}>
          <Search size={14} /><span>搜索会话</span><kbd>Ctrl K</kbd>
        </button>
      </div>
      <div className="sidebar-nav">
        <button type="button" className="sidebar-nav-btn" onClick={onStartDraft}><Plus size={15} />新建会话</button>
        {onToggleRail && (
          <button type="button" className="icon-btn" title={rail ? '展开侧栏' : '收起侧栏'} aria-label={rail ? '展开侧栏' : '收起侧栏'} onClick={onToggleRail}>
            <PanelLeft size={16} />
          </button>
        )}
        <details className="sidebar-more" ref={moreRef} onKeyDown={(event) => { if (event.key === 'Escape') { event.preventDefault(); if (moreRef.current) moreRef.current.open = false } }}>
          <summary>更多</summary>
          <div className="sidebar-more-menu floating-card" onClick={() => { if (moreRef.current) moreRef.current.open = false }}>
            {onOpenSessionManager && <button type="button" onClick={onOpenSessionManager}><ListTree size={14} />会话管理</button>}
            {onOpenAgentHub && <button type="button" onClick={onOpenAgentHub}><Bot size={14} />Agent Hub</button>}
            {onToggleFocus && <button type="button" onClick={onToggleFocus}><Focus size={14} />{focusMode ? '退出专注模式' : '专注模式'}</button>}
            <button type="button" onClick={onOpenShortcuts}><Keyboard size={14} />快捷键</button>
          </div>
        </details>
      </div>

      {hasLiveStatus && (
        <section className="sidebar-live-bar" aria-label="后台任务与待审批状态">
          <div className="sidebar-live-summary">
            {waitingThreads.length > 0 && (
              <span className="sidebar-live-pill is-waiting">
                <AlertCircle size={12} />
                待审批 {pendingRequestCount}
              </span>
            )}
            {runningThreads.length > 0 && (
              <span className="sidebar-live-pill is-running">
                <Loader2 size={12} className="spin" />
                任务 {runningThreads.length}
              </span>
            )}
          </div>
          <div className="sidebar-live-list">
            {waitingThreads.map((t) => (
              <button
                key={`wait-${t.id}`}
                type="button"
                className={`sidebar-live-item is-waiting${activeThreadId === t.id ? ' active' : ''}`}
                title={`点击跳转到「${t.title}」处理审批`}
                onClick={() => {
                  setCollapsedProjects((prev) => ({ ...prev, [t.projectId]: false }))
                  onSelectThread(t.id)
                }}
              >
                <span className="dot dot-waiting" />
                <span className="sidebar-live-title">{t.title}</span>
                <span className="sidebar-live-project">{projectNameById.get(t.projectId) ?? ''}</span>
              </button>
            ))}
            {runningThreads.map((t) => (
              <button
                key={`run-${t.id}`}
                type="button"
                className={`sidebar-live-item is-running${activeThreadId === t.id ? ' active' : ''}`}
                title={`点击查看运行中的会话「${t.title}」`}
                onClick={() => {
                  setCollapsedProjects((prev) => ({ ...prev, [t.projectId]: false }))
                  onSelectThread(t.id)
                }}
              >
                <span className="dot dot-streaming" />
                <span className="sidebar-live-title">{t.title}</span>
                <span className="sidebar-live-project">{projectNameById.get(t.projectId) ?? ''}</span>
              </button>
            ))}
          </div>
        </section>
      )}

      <div className="sidebar-scroll">
        <div className="sidebar-section-header">
          <span>项目与会话</span>
          <button type="button" className="btn-small" onClick={onAddProject}>
            <FolderPlus size={12} />
            <span className="sidebar-add-label">添加项目</span>
          </button>
        </div>

        {projects.map((project) => {
          const projectThreads = threads
            .filter((t) => t.projectId === project.id && !t.archived)
            .sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || b.updatedAt - a.updatedAt)
          const expanded = !collapsedProjects[project.id]

          return (
            <div key={project.id} className="project-card">
              <div className={`project-row ${activeProjectId === project.id ? 'active' : ''}`}>
                <button type="button" className="project-name" title={project.path} aria-expanded={expanded}
                  aria-controls={`threads-${project.id}`}
                  onClick={() => setCollapsedProjects((prev) => ({ ...prev, [project.id]: expanded }))}>
                  <ChevronRight size={13} className={expanded ? 'project-chevron expanded' : 'project-chevron'} />
                  <FolderGit2 size={14} />
                  <span className="project-label" style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{project.name}</span>
                  {activeProjectId === project.id && activeBranch && (
                    <span className="project-branch" title={activeBranch}><GitBranch size={11} /><span>{activeBranch}</span></span>
                  )}
                </button>
                <div className="project-actions">
                  <button
                    type="button"
                    className="icon-btn"
                    title={`权限预设：${TRUST_PRESET_LABELS[project.trustPreset ?? 'approval']}（点击配置）`}
                    onClick={() => onOpenTrust(project.id)}
                  >
                    {trustIcon(project.trustPreset ?? 'approval')}
                  </button>
                  <button
                    type="button"
                    className="icon-btn"
                    title={`用 ${HARNESS_LABELS[activeHarness]} 新建对话`}
                    onClick={() => {
                      setCollapsedProjects((prev) => ({ ...prev, [project.id]: false }))
                      onNewThread(project.id, activeHarness)
                    }}
                  >
                    <Plus size={14} />
                  </button>
                  <button
                    type="button"
                    className="icon-btn"
                    title="移除项目"
                    aria-label={`移除项目 ${project.name}`}
                    onClick={() => {
                      if (window.confirm(`移除「${project.name}」会停止该项目里正在运行的任务，并从工作台列表拿掉。项目目录本身不会删除。`)) {
                        onRemoveProject(project.id)
                      }
                    }}
                  >
                    <Trash2 size={13} />
                  </button>
                </div>
              </div>

              <div className="thread-list" id={`threads-${project.id}`} hidden={!expanded}>
                {projectThreads.map((t) => {
                  const isEditing = editingThreadId === t.id
                  return (
                    <div
                      key={t.id}
                      className={`thread-row is-${t.status}${activeThreadId === t.id ? ' active' : ''}${t.pinned ? ' is-pinned' : ''}`}
                      onClick={() => {
                        if (!isEditing) onSelectThread(t.id)
                      }}
                      onDoubleClick={(e) => {
                        e.stopPropagation()
                        startRename(t)
                      }}
                      title={`${t.title} · ${HARNESS_LABELS[t.harness]} · ${statusLabel(t.status)}${t.lastTurnOutcome ? ` · 上一轮${TURN_OUTCOME_LABELS[t.lastTurnOutcome.outcome]}` : ''}${t.worktreeBranch ? ` · ${t.worktreeBranch}` : ''}\n双击重命名`}
                      role="button"
                      tabIndex={0}
                      aria-current={activeThreadId === t.id ? 'true' : undefined}
                      onKeyDown={(e) => {
                        if (e.target === e.currentTarget && !isEditing && (e.key === 'Enter' || e.key === ' ')) {
                          e.preventDefault()
                          onSelectThread(t.id)
                        }
                      }}
                    >
                      <div className="thread-main">
                        <div className="thread-title">
                          <span className={`dot ${statusDotClass(t.status)}`} />
                          {isEditing ? (
                            <input
                              type="text"
                              className="inline-rename-input"
                              autoFocus
                              value={editingTitle}
                              onClick={(e) => e.stopPropagation()}
                              onChange={(e) => setEditingTitle(e.target.value)}
                              onKeyDown={(e) => {
                                e.stopPropagation()
                                if (e.key === 'Enter') {
                                  e.preventDefault()
                                  commitRename(t)
                                } else if (e.key === 'Escape') {
                                  e.preventDefault()
                                  cancelRenameRef.current = true
                                  setEditingThreadId(null)
                                }
                              }}
                              onBlur={() => commitRename(t)}
                            />
                          ) : (
                            <span className="thread-label" style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{t.title}</span>
                          )}
                        </div>
                        {!isEditing && (
                          <div className="thread-subtitle">
                            {t.pinned && <Pin size={10} aria-label="已置顶" />}
                            <span>{HARNESS_LABELS[t.harness]}</span>
                            {t.worktreeBranch && <span className="thread-branch">{t.worktreeBranch}</span>}
                            <time dateTime={new Date(t.updatedAt).toISOString()}>{relativeTime(t.updatedAt, now)}</time>
                          </div>
                        )}
                      </div>
                      {t.parentThreadId && <span className="fork-tag" title="分叉会话" aria-label="分叉会话"><GitFork size={11} /></span>}
                      {splitThreadId === t.id && <span className="split-tag" title="正在右侧分屏显示">分屏</span>}
                      {onOpenInSplit && t.id !== activeThreadId && (
                        <button
                          type="button"
                          className="icon-btn thread-split-btn"
                          title="在右侧分屏打开"
                          aria-label={`在右侧分屏打开 ${t.title}`}
                          onClick={(e) => {
                            e.stopPropagation()
                            onOpenInSplit(t.id)
                          }}
                        >
                          <Columns2 size={12} />
                        </button>
                      )}
                      <button
                        type="button"
                        className="icon-btn thread-remove"
                        title="删除对话"
                        aria-label={`删除会话 ${t.title}`}
                        onClick={(e) => {
                          e.stopPropagation()
                          const running = t.status === 'streaming' || t.status === 'starting' || t.status === 'compacting' || t.status === 'waiting_ui'
                          const prompt = running
                            ? `删除「${t.title}」会停止其中正在运行或等待处理的任务。确定删除？`
                            : `删除会话「${t.title}」？不会删除磁盘上的项目文件。`
                          if (window.confirm(prompt)) onDeleteThread(t.id)
                        }}
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                  )
                })}
              </div>
            </div>
          )
        })}

        <div style={{ marginTop: 14, borderTop: '1px solid var(--border)', paddingTop: 10 }}>
          <div className="sidebar-section-header">
            <button
              type="button"
              style={{ display: 'flex', alignItems: 'center', gap: 5, color: 'inherit', fontWeight: 600 }}
              onClick={() => {
                const next = !showCliSessions
                setShowCliSessions(next)
                if (next) onRefreshCliSessions()
              }}
            >
              <History size={12} />
              <span>CLI 历史会话 ({cliSessions.length})</span>
            </button>
            {showCliSessions && (
              <button type="button" className="icon-btn" onClick={onRefreshCliSessions} title="刷新">
                <RefreshCw size={12} />
              </button>
            )}
          </div>
          {showCliSessions && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              {cliSessions.slice(0, 12).map((s) => (
                <button
                  key={s.sessionPath}
                  type="button"
                  className="thread-row"
                  title={`${s.cwd}\n${s.sessionPath}`}
                  onClick={() => onResumeCliSession(s)}
                >
                  <div className="thread-main">
                    <div className="thread-title">{s.title}</div>
                    <div className="thread-sub">
                      <span className={`harness-tag tag-${s.harness}`}>
                        {s.harness === 'prime' ? 'Prime' : HARNESS_LABELS[s.harness]}
                      </span>
                      <span className="branch-tag">{s.cwd || 'unknown cwd'}</span>
                    </div>
                  </div>
                </button>
              ))}
              {cliSessions.length === 0 && (
                <div style={{ padding: '4px 8px', color: 'var(--text-muted)', fontSize: 12.5 }}>
                  暂未扫描到历史 `.jsonl` 会话。
                </div>
              )}
            </div>
          )}
        </div>
      </div>
      <footer className="sidebar-footer">
        <div className="sidebar-footer-actions">
          <button type="button" className="icon-btn" title="设置 (Ctrl+,)" aria-label="设置" onClick={onOpenSettings}><Settings size={15} /></button>
          <button type="button" className="icon-btn" title="重新探测引擎" aria-label="重新探测引擎" onClick={onRefreshHarnesses}><RefreshCw size={14} /></button>
          <button type="button" className="icon-btn" title="快捷键 (Ctrl+/)" aria-label="快捷键" onClick={onOpenShortcuts}><Keyboard size={16} /></button>
        </div>
      </footer>
    </aside>
  )
}
