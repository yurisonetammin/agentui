import { useEffect, useMemo, useState } from 'react'
import '../home.css'
import {
  AlertCircle,
  ArrowRight,
  CheckCircle2,
  ChevronRight,
  Clock3,
  Command,
  FileCode2,
  FolderGit2,
  FolderPlus,
  GitBranch,
  GitCompareArrows,
  LayoutDashboard,
  ListChecks,
  Loader2,
  MessageSquarePlus,
  Plus,
  Search,
  Settings2,
  Shield,
  ShieldAlert,
  Sparkles,
} from 'lucide-react'
import { buildTaskCenter } from '@shared/task-center'
import type { StudioSection } from './StudioPanels'
import {
  HARNESS_LABELS,
  type ExtensionUiRequest,
  type GitFileChange,
  type GitStatusSummary,
  type HarnessId,
  type ProjectEntry,
  type ThreadEntry,
  type ThreadRunStatus,
} from '@shared/types'

export interface HomeDashboardProps {
  projects: ProjectEntry[]
  threads: ThreadEntry[]
  activeProjectId: string | null
  pendingUiQueue: ExtensionUiRequest[]
  progress?: Record<string, string | null>
  gitStatus: GitStatusSummary | null
  onOpenProject: (projectId: string) => void
  onNewThread: (projectId: string, harness: HarnessId) => void
  onOpenThread: (threadId: string) => void
  onAddProject: () => void
  onOpenSettings: () => void
  onOpenPalette: () => void
  onOpenStudio?: (section: StudioSection) => void
  onStopThread?: (threadId: string) => void
  onRetryThread?: (threadId: string) => void
  usageState?: string | null
  timelines?: Readonly<Record<string, import('@shared/types').TimelineItem[] | undefined>>
  continueThread?: { id: string; title: string } | null
  usageSummary?: { totalTokens: number; costLabel: string; activeDays: number } | null
  linkedPr?: { number: number; title: string; url: string; state: string } | null
  onboarding?: { enginesReady: boolean; modelReady: boolean; hasProject: boolean; hasThread: boolean } | null
}

const RUNNING_STATUSES = new Set<ThreadRunStatus>(['starting', 'streaming', 'compacting'])
const RUNNING_LABELS: Partial<Record<ThreadRunStatus, string>> = {
  starting: '正在启动',
  streaming: '正在运行',
  compacting: '正在压缩上下文',
}
const REQUEST_LABELS: Record<ExtensionUiRequest['method'], string> = {
  select: '等待选择',
  confirm: '等待确认',
  input: '等待输入',
  editor: '等待编辑',
}

function formatRelativeTime(timestamp: number): string {
  const elapsed = Math.max(0, Date.now() - timestamp)
  const minutes = Math.floor(elapsed / 60_000)
  if (minutes < 1) return '刚刚'
  if (minutes < 60) return `${minutes} 分钟前`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} 小时前`
  const days = Math.floor(hours / 24)
  if (days < 7) return `${days} 天前`
  return new Intl.DateTimeFormat('zh-CN', { month: 'short', day: 'numeric' }).format(timestamp)
}

function gitFileLabel(change: GitFileChange): string {
  if (change.untracked) return '未跟踪'
  if (change.staged) return '已暂存'
  return '未暂存'
}

export function HomeDashboard({
  projects,
  threads,
  activeProjectId,
  pendingUiQueue,
  progress,
  gitStatus,
  onOpenProject,
  onNewThread,
  onOpenThread,
  onAddProject,
  onOpenSettings,
  onOpenPalette,
  onOpenStudio,
  onStopThread,
  onRetryThread,
  timelines,
  continueThread = null,
  usageSummary = null,
  usageState,
  linkedPr = null,
  onboarding = null,
}: HomeDashboardProps) {
  const activeProject = useMemo(
    () => projects.find((project) => project.id === activeProjectId) ?? null,
    [projects, activeProjectId],
  )
  const recentProjects = useMemo(() => {
    const activity = new Map(projects.map((project) => [project.id, project.addedAt]))
    for (const thread of threads) {
      activity.set(thread.projectId, Math.max(activity.get(thread.projectId) ?? 0, thread.updatedAt))
    }
    return [...projects].sort((a, b) => (activity.get(b.id) ?? 0) - (activity.get(a.id) ?? 0)).slice(0, 4)
  }, [projects, threads])
  const projectNameById = useMemo(() => new Map(projects.map((project) => [project.id, project.name])), [projects])
  const threadCountByProject = useMemo(() => {
    const counts = new Map<string, number>()
    for (const thread of threads) counts.set(thread.projectId, (counts.get(thread.projectId) ?? 0) + 1)
    return counts
  }, [threads])
  const [projectFilter, setProjectFilter] = useState('')
  const [engineFilter, setEngineFilter] = useState('')
  const [statusFilter, setStatusFilter] = useState('')
  const [expanded, setExpanded] = useState(false)
  const taskItems = useMemo(
    () => buildTaskCenter({ threads, projects, pending: pendingUiQueue, timelines })
      .filter((task) => task.kind !== 'completed' || task.outcome === 'success'),
    [threads, projects, pendingUiQueue, timelines],
  )
  const [now, setNow] = useState(Date.now)
  const hasLive = taskItems.some(item => item.kind === 'running' || item.kind === 'waiting')
  useEffect(() => {
    if (!hasLive) return
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [hasLive])
  const filtered = taskItems.filter((task) => (!projectFilter || task.projectId === projectFilter) &&
    (!engineFilter || task.harness === engineFilter) && (!statusFilter || task.kind === statusFilter))
  const recentThreads = useMemo(
    () => threads.filter((t) => !activeProject || t.projectId === activeProject.id).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 6),
    [threads, activeProject],
  )
  const newThreadTarget = activeProject ?? recentProjects[0] ?? null
  const changedFiles = gitStatus?.isRepo ? gitStatus.changes : []
  const stagedCount = changedFiles.filter((change) => change.staged).length
  const unstagedCount = changedFiles.filter((change) => !change.staged && !change.untracked).length
  const untrackedCount = changedFiles.filter((change) => change.untracked).length
  function startNewThread() {
    if (!newThreadTarget) return
    onNewThread(newThreadTarget.id, newThreadTarget.defaultHarness)
  }

  return (
    <main className="home-dashboard" aria-labelledby="home-welcome-title">
      <div className="home-dashboard-inner">
        <header className="home-titlebar">
          <div>
            <h1 id="home-welcome-title">
              {projects.length === 0 ? '打开项目' : recentThreads.length === 0 ? '创建第一个任务' : '继续工作'}
            </h1>
            <p title={activeProject?.path}>
              {projects.length === 0
                ? '先打开本地目录，或去设置里连接引擎。'
                : activeProject
                  ? `${activeProject.name}${gitStatus == null ? '' : gitStatus.isRepo ? ` · ${gitStatus.branch ?? '无分支'}` : ' · 不是 Git 仓库，对话仍可使用'}`
                  : '选择一个项目后即可开始。'}
            </p>
          </div>
          <div className="home-hero-actions">
            <button type="button" className="home-button home-button-primary" onClick={projects.length === 0 ? onAddProject : startNewThread}>
              {projects.length === 0 ? '打开项目' : recentThreads.length === 0 ? '创建首个任务' : '新建会话'}
            </button>
            {continueThread && (
              <button type="button" className="home-button home-button-secondary" onClick={() => onOpenThread(continueThread.id)}>
                继续上次
              </button>
            )}
            {onboarding && !onboarding.enginesReady && (
              <button type="button" className="home-button home-button-secondary" onClick={onOpenSettings}>连接引擎</button>
            )}
          </div>
        </header>
        {onOpenStudio && activeProject && (
          <div className="home-hero-actions" style={{ marginBottom: 12 }}>
            <button type="button" className="home-button home-button-secondary" onClick={() => onOpenStudio('verify')}><Shield size={14} aria-hidden="true" /> 验证</button>
            <button type="button" className="home-button home-button-secondary" onClick={() => onOpenStudio('checkpoint')}><Clock3 size={14} aria-hidden="true" /> 检查点</button>
            <button type="button" className="home-button home-button-secondary" onClick={() => onOpenStudio('memory')}><FileCode2 size={14} aria-hidden="true" /> 记忆</button>
            <button type="button" className="home-button home-button-secondary" onClick={() => onOpenStudio('template')}><ListChecks size={14} aria-hidden="true" /> 模板</button>
            <button type="button" className="home-button home-button-secondary" disabled={gitStatus != null && !gitStatus.isRepo} title={gitStatus != null && !gitStatus.isRepo ? '不是 Git 仓库，不能对比' : '同一任务的两个方案'} onClick={() => onOpenStudio('compare')}><GitCompareArrows size={14} aria-hidden="true" /> 对比</button>
          </div>
        )}
        <div className="home-content-grid">
          <div className="home-main-column">
            {taskItems.length > 0 && <section className="home-panel home-tasks-panel" aria-labelledby="home-tasks-title">
              <header className="home-panel-header">
                <div className="home-panel-heading">
                  <span className="home-section-icon"><ListChecks size={18} aria-hidden="true" /></span>
                  <h2 id="home-tasks-title">任务中心</h2>
                </div>
                <span className="home-count-badge">{filtered.length}</span>
              </header>
              <div className="home-task-filters">
                <select aria-label="筛选项目" value={projectFilter} onChange={(e) => setProjectFilter(e.target.value)}>
                  <option value="">全部项目</option>
                  {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                </select>
                <select aria-label="筛选引擎" value={engineFilter} onChange={(e) => setEngineFilter(e.target.value)}>
                  <option value="">全部引擎</option>
                  {Object.entries(HARNESS_LABELS).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
                </select>
                <select aria-label="筛选状态" value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)}>
                  <option value="">全部状态</option>
                  <option value="waiting">待处理</option><option value="running">运行中</option>
                  <option value="interrupted">已中断</option><option value="completed">已结束</option>
                </select>
              </div>
              {(projectFilter || engineFilter || statusFilter) && <button type="button" className="btn-small" onClick={() => {
                setProjectFilter('')
                setEngineFilter('')
                setStatusFilter('')
                setExpanded(false)
              }}>清空筛选</button>}
              <div className="home-task-list">
                {!filtered.length && <p>没有符合条件的任务</p>}
                {filtered.slice(0, expanded ? undefined : 8).map((task) => {
                  const requests = pendingUiQueue.filter((r) => !r.dismissed && r.threadId === task.threadId)
                  const request = requests[0]
                  const active = task.kind === 'running' || task.kind === 'waiting'
                  const status = task.kind === 'waiting' ? (request ? REQUEST_LABELS[request.method] : '待处理')
                    : task.kind === 'running' ? RUNNING_LABELS[task.status] : task.kind === 'completed' ? '已结束' : '已中断'
                  const start = threads.find(t => t.id === task.threadId)?.taskStartedAt
                  const detail = request?.message || request?.title || (active && progress?.[task.threadId]) || task.detail
                  return <div key={task.threadId} className="home-task-row">
                    <button type="button" className={`home-task-item is-${task.kind}`}
                      onClick={() => onOpenThread(task.threadId)} title={`${task.title} · ${detail}`}>
                      <span className="home-task-icon">{task.kind === 'running' ? <Loader2 size={16} className="home-spin" />
                        : task.kind === 'completed' ? <CheckCircle2 size={16} /> : <AlertCircle size={16} />}</span>
                      <span className="home-task-copy">
                        <span className="home-task-title">{task.title}</span>
                        <span className="home-task-detail">{detail}</span>
                        <span className="home-task-meta">
                          <span>{task.projectName}</span><span>{HARNESS_LABELS[task.harness]}</span><span>{status}</span>
                          {requests.length > 0 && <span>{requests.length} 项请求</span>}
                          {active && start ? <span>已用 {Math.max(0, Math.floor((now - start) / 1000))} 秒</span>
                            : <span>{formatRelativeTime(task.updatedAt)}更新</span>}
                        </span>
                      </span>
                      {requests.some((r) => r.risk?.level === 'high') && <span className="home-risk-badge"><ShieldAlert size={12} />高风险</span>}
                      <ChevronRight size={15} className="home-task-arrow" />
                    </button>
                    {active && onStopThread && <button type="button" className="btn-small" onClick={() => onStopThread(task.threadId)}>停止</button>}
                    {task.kind === 'interrupted' && onRetryThread && <button type="button" className="btn-small" onClick={() => onRetryThread(task.threadId)}>重试</button>}
                  </div>
                })}
                {filtered.length > 8 && <button type="button" className="btn-small" onClick={() => setExpanded(!expanded)}>{expanded ? '收起' : '查看全部'}</button>}
              </div>
            </section>}
            {projects.length > 0 && <section className="home-panel" aria-labelledby="home-recent-threads-title">
              <header className="home-panel-header">
                <div className="home-panel-heading">
                  <span className="home-section-icon"><MessageSquarePlus size={18} aria-hidden="true" /></span>
                  <div>
                    <h2 id="home-recent-threads-title">最近会话</h2>
                    <p>快速回到上一次的工作上下文</p>
                  </div>
                </div>
                <span className="home-count-badge">{recentThreads.length}</span>
              </header>
              {recentThreads.length > 0 ? (
                <div className="home-thread-list">
                  {recentThreads.map((thread) => {
                    const running = RUNNING_STATUSES.has(thread.status)
                    return (
                      <button
                        type="button"
                        key={thread.id}
                        className="home-thread-item"
                        onClick={() => onOpenThread(thread.id)}
                        title={`${thread.title} · ${HARNESS_LABELS[thread.harness]}`}
                      >
                        <span className={`home-thread-status is-${thread.status}`} aria-hidden="true">
                          {running ? <Loader2 size={14} className="home-spin" /> : <span />}
                        </span>
                        <span className="home-thread-copy">
                          <span className="home-thread-title">{thread.title}</span>
                          <span className="home-thread-meta">
                            <span>{projectNameById.get(thread.projectId) ?? '未知项目'}</span>
                            <span>{HARNESS_LABELS[thread.harness]}</span>
                            {thread.worktreeBranch && <span className="home-branch">{thread.worktreeBranch}</span>}
                          </span>
                        </span>
                        <time className="home-thread-time" dateTime={new Date(thread.updatedAt).toISOString()}>
                          {formatRelativeTime(thread.updatedAt)}
                        </time>
                        <ChevronRight size={15} className="home-task-arrow" aria-hidden="true" />
                      </button>
                    )
                  })}
                </div>
              ) : (
                <div className="home-empty-state">
                  <span className="home-empty-icon"><MessageSquarePlus size={24} aria-hidden="true" /></span>
                  <h3>还没有会话</h3>
                  <p>新建一个会话，让 Agent 帮你完成编码、调试或代码审阅。</p>
                  <button type="button" className="home-button home-button-secondary" disabled={!newThreadTarget} onClick={startNewThread}>
                    <Plus size={15} aria-hidden="true" />新建会话
                  </button>
                </div>
              )}
            </section>}
          </div>
          <aside className="home-side-column" aria-label="项目与工作区">
            {projects.length > 0 && <section className="home-panel" aria-labelledby="home-projects-title">
              <header className="home-panel-header">
                <div className="home-panel-heading">
                  <span className="home-section-icon"><FolderGit2 size={18} aria-hidden="true" /></span>
                  <div>
                    <h2 id="home-projects-title">最近项目</h2>
                    <p>按最近活动排序</p>
                  </div>
                </div>
                {projects.length > 0 && <button type="button" className="home-icon-button" onClick={onAddProject} aria-label="添加项目" title="添加项目">
                  <FolderPlus size={16} aria-hidden="true" />
                </button>}
              </header>
                <div className="home-project-list">
                  {recentProjects.map((project) => (
                    <article key={project.id} className={`home-project-item${activeProjectId === project.id ? ' is-active' : ''}`}>
                      <button type="button" className="home-project-open" onClick={() => onOpenProject(project.id)} title={project.path}>
                        <span className="home-project-icon"><FolderGit2 size={18} aria-hidden="true" /></span>
                        <span className="home-project-copy">
                          <span className="home-project-name">
                            <strong>{project.name}</strong>
                            {activeProjectId === project.id && <span className="home-current-badge">当前</span>}
                          </span>
                          <span className="home-project-path">{project.path}</span>
                          <span className="home-project-meta">
                            <span>{threadCountByProject.get(project.id) ?? 0} 个会话</span>
                            <span>{HARNESS_LABELS[project.defaultHarness]}</span>
                          </span>
                        </span>
                      </button>
                      <button
                        type="button"
                        className="home-project-new"
                        onClick={() => onNewThread(project.id, project.defaultHarness)}
                        aria-label={`在 ${project.name} 中新建会话`}
                        title={`使用 ${HARNESS_LABELS[project.defaultHarness]} 新建会话`}
                      >
                        <Plus size={15} aria-hidden="true" />
                      </button>
                    </article>
                  ))}
                </div>
            </section>}
            {projects.length > 0 && <section className="home-panel" aria-labelledby="home-git-title">
              <header className="home-panel-header">
                <div className="home-panel-heading">
                  <span className="home-section-icon"><GitCompareArrows size={18} aria-hidden="true" /></span>
                  <div>
                    <h2 id="home-git-title">Git 变更</h2>
                    <p>当前工作区状态</p>
                  </div>
                </div>
              </header>
              {!gitStatus ? (
                <div className="home-inline-empty">
                  <GitBranch size={17} aria-hidden="true" />
                  <span>选择项目后查看 Git 变更摘要。</span>
                </div>
              ) : !gitStatus.isRepo ? (
                <div className="home-inline-empty">
                  <FolderGit2 size={17} aria-hidden="true" />
                  <span>不是 Git 仓库，对话仍可使用</span>
                </div>
              ) : gitStatus.error ? (
                <div className="home-inline-empty is-error" role="status">
                  <AlertCircle size={17} aria-hidden="true" />
                  <span>{gitStatus.error}</span>
                </div>
              ) : (
                <div className="home-git-content">
                  <div className="home-git-branch">
                    <GitBranch size={15} aria-hidden="true" />
                    <strong title={gitStatus.branch ?? undefined}>{gitStatus.branch ?? '游离 HEAD'}</strong>
                    {gitStatus.ahead > 0 && <span className="home-git-sync">↑ {gitStatus.ahead}</span>}
                    {gitStatus.behind > 0 && <span className="home-git-sync is-behind">↓ {gitStatus.behind}</span>}
                    {gitStatus.hasUpstream === false && <span className="home-git-upstream">无上游</span>}
                  </div>
                  <div className="home-git-counts">
                    <span><strong>{stagedCount}</strong>已暂存</span>
                    <span><strong>{unstagedCount}</strong>未暂存</span>
                    <span><strong>{untrackedCount}</strong>未跟踪</span>
                  </div>
                  {changedFiles.length > 0 ? (
                    <>
                      <ul className="home-git-files">
                        {changedFiles.slice(0, 4).map((change, index) => (
                          <li key={`${change.path}-${index}`}>
                            <FileCode2 size={13} aria-hidden="true" />
                            <span title={change.path}>{change.path}</span>
                            <small className={change.untracked ? 'is-untracked' : change.staged ? 'is-staged' : ''}>
                              {gitFileLabel(change)}
                            </small>
                          </li>
                        ))}
                      </ul>
                      {changedFiles.length > 4 && <p className="home-git-more">另有 {changedFiles.length - 4} 个文件发生变更</p>}
                    </>
                  ) : (
                    <div className="home-inline-empty is-success">
                      <CheckCircle2 size={17} aria-hidden="true" />
                      <span>工作区干净，没有未提交变更。</span>
                    </div>
                  )}
                </div>
              )}
            </section>}

            {activeProject && <section className="home-panel" aria-label="用量与关联 PR">
                {usageState ? <span role="status">{usageState}</span> : <div className="home-usage-row">
                  <span><strong>{usageSummary ? usageSummary.totalTokens.toLocaleString() : '未提供'}</strong> Token</span>
                  <span><strong>{usageSummary?.costLabel || '未提供'}</strong> 费用{usageSummary?.costLabel === '0' ? '（真实为零）' : ''}</span>
                  <span><strong>{usageSummary ? usageSummary.activeDays : '未提供'}</strong> 活跃天</span>
                </div>}
                {linkedPr && (
                  <a className="home-pr-link" href={linkedPr.url} target="_blank" rel="noreferrer">
                    <GitBranch size={14} aria-hidden="true" />
                    <span>#{linkedPr.number} {linkedPr.title}</span>
                    <small>{linkedPr.state}</small>
                  </a>
                )}
              </section>}
            <section className="home-panel" aria-labelledby="home-quick-title">
              <header className="home-panel-header">
                <div className="home-panel-heading">
                  <span className="home-section-icon"><Command size={18} aria-hidden="true" /></span>
                  <div>
                    <h2 id="home-quick-title">快捷操作</h2>
                    <p>常用入口一步直达</p>
                  </div>
                </div>
              </header>
              <div className="home-quick-grid">
                {projects.length > 0 && <button type="button" className="home-quick-action" onClick={onAddProject}>
                  <span className="home-quick-icon"><FolderPlus size={17} aria-hidden="true" /></span>
                  <span><strong>添加项目</strong><small>导入本地工作区</small></span>
                </button>}
                {newThreadTarget && <button type="button" className="home-quick-action" onClick={startNewThread}>
                  <span className="home-quick-icon"><MessageSquarePlus size={17} aria-hidden="true" /></span>
                  <span><strong>新建会话</strong><small>{newThreadTarget ? HARNESS_LABELS[newThreadTarget.defaultHarness] : '请先添加项目'}</small></span>
                </button>}
                <button type="button" className="home-quick-action" onClick={onOpenPalette}>
                  <span className="home-quick-icon"><Search size={17} aria-hidden="true" /></span>
                  <span><strong>命令面板</strong><small>搜索会话与功能</small></span>
                  <kbd>Ctrl K</kbd>
                </button>
                <button type="button" className="home-quick-action" onClick={onOpenSettings}>
                  <span className="home-quick-icon"><Settings2 size={17} aria-hidden="true" /></span>
                  <span><strong>设置</strong><small>引擎、外观与权限</small></span>
                  <kbd>Ctrl ,</kbd>
                </button>
              </div>
            </section>
          </aside>
        </div>
      </div>
    </main>
  )
}
