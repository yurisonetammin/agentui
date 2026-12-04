import { useMemo } from 'react'
import '../home.css'
import {
  Activity,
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
  ShieldAlert,
  Sparkles,
} from 'lucide-react'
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
  gitStatus: GitStatusSummary | null
  onOpenProject: (projectId: string) => void
  onNewThread: (projectId: string, harness: HarnessId) => void
  onOpenThread: (threadId: string) => void
  onAddProject: () => void
  onOpenSettings: () => void
  onOpenPalette: () => void
  continueThread?: { id: string; title: string } | null
  usageSummary?: { totalTokens: number; costLabel: string; activeDays: number } | null
  linkedPr?: { number: number; title: string; url: string; state: string } | null
  onboarding?: { enginesReady: boolean; modelReady: boolean; hasProject: boolean; hasThread: boolean } | null
}

interface WaitingTask {
  id: string
  thread: ThreadEntry | null
  requests: ExtensionUiRequest[]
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
  gitStatus,
  onOpenProject,
  onNewThread,
  onOpenThread,
  onAddProject,
  onOpenSettings,
  onOpenPalette,
  continueThread = null,
  usageSummary = null,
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
  const runningThreads = useMemo(
    () => threads.filter((thread) => RUNNING_STATUSES.has(thread.status)).sort((a, b) => b.updatedAt - a.updatedAt),
    [threads],
  )
  const waitingTasks = useMemo(() => {
    const requestsByThread = new Map<string, ExtensionUiRequest[]>()
    for (const request of pendingUiQueue) {
      if (request.dismissed) continue
      const requests = requestsByThread.get(request.threadId) ?? []
      requests.push(request)
      requestsByThread.set(request.threadId, requests)
    }
    const tasks: WaitingTask[] = []
    for (const thread of threads) {
      if (thread.status !== 'waiting_ui' && !requestsByThread.has(thread.id)) continue
      tasks.push({ id: thread.id, thread, requests: requestsByThread.get(thread.id) ?? [] })
      requestsByThread.delete(thread.id)
    }
    for (const [threadId, requests] of requestsByThread) {
      tasks.push({ id: threadId, thread: null, requests })
    }
    return tasks.sort((a, b) => (b.thread?.updatedAt ?? 0) - (a.thread?.updatedAt ?? 0))
  }, [threads, pendingUiQueue])
  const recentThreads = useMemo(
    () => [...threads].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 6),
    [threads],
  )
  const newThreadTarget = activeProject ?? recentProjects[0] ?? null
  const changedFiles = gitStatus?.isRepo ? gitStatus.changes : []
  const stagedCount = changedFiles.filter((change) => change.staged).length
  const unstagedCount = changedFiles.filter((change) => !change.staged && !change.untracked).length
  const untrackedCount = changedFiles.filter((change) => change.untracked).length
  const pendingRequestCount = waitingTasks.reduce((total, task) => total + task.requests.length, 0)
  const highRiskCount = waitingTasks.reduce(
    (total, task) => total + task.requests.filter((request) => request.risk?.level === 'high').length,
    0,
  )

  function startNewThread() {
    if (!newThreadTarget) return
    onNewThread(newThreadTarget.id, newThreadTarget.defaultHarness)
  }

  return (
    <main className="home-dashboard" aria-labelledby="home-welcome-title">
      <div className="home-dashboard-inner">
        <section className="home-hero" aria-labelledby="home-welcome-title">
          <div className="home-hero-glow" aria-hidden="true" />
          <div className="home-hero-copy">
            <div className="home-eyebrow">
              <span className="home-eyebrow-icon"><LayoutDashboard size={14} aria-hidden="true" /></span>
              <span>AgentUI · 首页 / 任务中心</span>
            </div>
            <h1 id="home-welcome-title">欢迎回来，<span>继续推进你的项目。</span></h1>
            <p>在一个工作台里掌握任务、会话与代码变更。</p>
            <div className="home-hero-actions">
              <button type="button" className="home-button home-button-primary" onClick={projects.length === 0 ? onAddProject : startNewThread}>
                {projects.length === 0 ? <FolderPlus size={16} aria-hidden="true" /> : <Plus size={16} aria-hidden="true" />}
                {projects.length === 0 ? '添加第一个项目' : '新建会话'}
                <ArrowRight size={15} aria-hidden="true" />
              </button>
              {continueThread && (
                <button type="button" className="home-button home-button-secondary" onClick={() => onOpenThread(continueThread.id)}>
                  <Clock3 size={15} aria-hidden="true" />
                  <span>继续「{continueThread.title}」</span>
                </button>
              )}
              <button type="button" className="home-button home-button-secondary" onClick={onOpenPalette}>
                <Search size={15} aria-hidden="true" />
                <span>命令面板</span>
                <kbd>Ctrl K</kbd>
              </button>
            </div>
          </div>
          <div className="home-hero-project">
            <span className="home-hero-project-label">当前项目</span>
            {activeProject ? (
              <button type="button" className="home-current-project" onClick={() => onOpenProject(activeProject.id)}>
                <span className="home-current-project-icon"><FolderGit2 size={21} aria-hidden="true" /></span>
                <span className="home-current-project-copy">
                  <strong>{activeProject.name}</strong>
                  <span title={activeProject.path}>{activeProject.path}</span>
                </span>
                <ChevronRight size={16} aria-hidden="true" />
              </button>
            ) : (
              <div className="home-current-project is-empty">
                <span className="home-current-project-icon"><FolderGit2 size={21} aria-hidden="true" /></span>
                <span className="home-current-project-copy">
                  <strong>尚未选择项目</strong>
                  <span>添加或打开项目后即可开始会话</span>
                </span>
              </div>
            )}
            <div className="home-hero-project-foot">
              <Sparkles size={13} aria-hidden="true" />
              <span>{activeProject ? `默认引擎 · ${HARNESS_LABELS[activeProject.defaultHarness]}` : '你的工作区概览会显示在这里'}</span>
            </div>
          </div>
        </section>

        {onboarding && !(onboarding.enginesReady && onboarding.modelReady && onboarding.hasProject && onboarding.hasThread) && (
          <section className="home-onboarding" aria-label="新用户引导">
            {([
              ['检测引擎', onboarding.enginesReady],
              ['配置模型', onboarding.modelReady],
              ['打开项目', onboarding.hasProject],
              ['发起任务', onboarding.hasThread],
            ] as Array<[string, boolean]>).map(([label, done], index) => (
              <span key={String(label)} className={done ? 'is-done' : ''}>
                <strong>{index + 1}</strong>
                {label}
                {done ? <CheckCircle2 size={13} aria-label="已完成" /> : null}
              </span>
            ))}
          </section>
        )}

        <section className="home-overview" aria-label="工作区概览">
          <article className="home-stat">
            <span className="home-stat-icon"><FolderGit2 size={17} aria-hidden="true" /></span>
            <div><strong>{projects.length}</strong><span>项目</span></div>
            <small>{activeProject ? `当前 · ${activeProject.name}` : '添加项目开始工作'}</small>
          </article>
          <article className="home-stat is-running">
            <span className="home-stat-icon"><Activity size={17} aria-hidden="true" /></span>
            <div><strong>{runningThreads.length}</strong><span>运行中</span></div>
            <small>{runningThreads.length > 0 ? '任务正在后台执行' : '所有任务均已空闲'}</small>
          </article>
          <article className="home-stat is-waiting">
            <span className="home-stat-icon"><ListChecks size={17} aria-hidden="true" /></span>
            <div><strong>{waitingTasks.length}</strong><span>待审批</span></div>
            <small>{highRiskCount > 0 ? `${highRiskCount} 项高风险请求` : pendingRequestCount > 0 ? `${pendingRequestCount} 项请求等待处理` : '没有待处理审批'}</small>
          </article>
          <article className="home-stat is-git">
            <span className="home-stat-icon"><GitCompareArrows size={17} aria-hidden="true" /></span>
            <div><strong>{changedFiles.length}</strong><span>Git 变更</span></div>
            <small>{gitStatus?.isRepo ? gitStatus.branch ?? '游离 HEAD' : '尚未选择 Git 仓库'}</small>
          </article>
        </section>

        <div className="home-content-grid">
          <div className="home-main-column">
            <section className="home-panel home-tasks-panel" aria-labelledby="home-tasks-title">
              <header className="home-panel-header">
                <div className="home-panel-heading">
                  <span className="home-section-icon"><ListChecks size={18} aria-hidden="true" /></span>
                  <div>
                    <h2 id="home-tasks-title">任务中心</h2>
                    <p>集中处理运行中的会话与审批请求</p>
                  </div>
                </div>
                <span className="home-count-badge">{runningThreads.length + waitingTasks.length}</span>
              </header>

              <div className="home-task-groups">
                <section className="home-task-group" aria-labelledby="home-waiting-title">
                  <div className="home-group-heading">
                    <h3 id="home-waiting-title"><AlertCircle size={14} aria-hidden="true" />待审批 / 待输入</h3>
                    <span>{waitingTasks.length}</span>
                  </div>
                  {waitingTasks.length > 0 ? (
                    <div className="home-task-list">
                      {waitingTasks.map((task) => {
                        const request = task.requests[0]
                        const projectName = task.thread ? projectNameById.get(task.thread.projectId) : undefined
                        const highRisk = task.requests.some((item) => item.risk?.level === 'high')
                        return (
                          <button
                            type="button"
                            key={task.id}
                            className="home-task-item is-waiting"
                            disabled={!task.thread}
                            onClick={() => task.thread && onOpenThread(task.thread.id)}
                            title={task.thread ? `打开「${task.thread.title}」处理请求` : '对应会话已不可用'}
                          >
                            <span className="home-task-icon"><AlertCircle size={16} aria-hidden="true" /></span>
                            <span className="home-task-copy">
                              <span className="home-task-title">{task.thread?.title ?? request?.title ?? '待处理请求'}</span>
                              <span className="home-task-detail">{request?.message || request?.title || '等待界面响应'}</span>
                              <span className="home-task-meta">
                                {projectName && <span>{projectName}</span>}
                                {task.thread && <span>{HARNESS_LABELS[task.thread.harness]}</span>}
                                <span>{request ? REQUEST_LABELS[request.method] : '等待处理'}</span>
                                {task.requests.length > 1 && <span>{task.requests.length} 项请求</span>}
                              </span>
                            </span>
                            {highRisk && <span className="home-risk-badge"><ShieldAlert size={12} aria-hidden="true" />高风险</span>}
                            <ChevronRight size={15} className="home-task-arrow" aria-hidden="true" />
                          </button>
                        )
                      })}
                    </div>
                  ) : (
                    <div className="home-inline-empty is-success">
                      <CheckCircle2 size={17} aria-hidden="true" />
                      <span>暂无待审批任务，所有请求都已处理。</span>
                    </div>
                  )}
                </section>

                <section className="home-task-group" aria-labelledby="home-running-title">
                  <div className="home-group-heading">
                    <h3 id="home-running-title"><Activity size={14} aria-hidden="true" />运行中</h3>
                    <span>{runningThreads.length}</span>
                  </div>
                  {runningThreads.length > 0 ? (
                    <div className="home-task-list">
                      {runningThreads.map((thread) => (
                        <button
                          type="button"
                          key={thread.id}
                          className="home-task-item is-running"
                          onClick={() => onOpenThread(thread.id)}
                          title={`打开「${thread.title}」查看运行状态`}
                        >
                          <span className="home-task-icon"><Loader2 size={16} className="home-spin" aria-hidden="true" /></span>
                          <span className="home-task-copy">
                            <span className="home-task-title">{thread.title}</span>
                            <span className="home-task-detail">{RUNNING_LABELS[thread.status] ?? '任务正在执行'}</span>
                            <span className="home-task-meta">
                              <span>{projectNameById.get(thread.projectId) ?? '未知项目'}</span>
                              <span>{HARNESS_LABELS[thread.harness]}</span>
                              {thread.worktreeBranch && <span>{thread.worktreeBranch}</span>}
                            </span>
                          </span>
                          <ChevronRight size={15} className="home-task-arrow" aria-hidden="true" />
                        </button>
                      ))}
                    </div>
                  ) : (
                    <div className="home-inline-empty">
                      <Clock3 size={17} aria-hidden="true" />
                      <span>当前没有运行中的任务。</span>
                    </div>
                  )}
                </section>
              </div>
            </section>
            <section className="home-panel" aria-labelledby="home-recent-threads-title">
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
            </section>
          </div>
          <aside className="home-side-column" aria-label="项目与工作区">
            <section className="home-panel" aria-labelledby="home-projects-title">
              <header className="home-panel-header">
                <div className="home-panel-heading">
                  <span className="home-section-icon"><FolderGit2 size={18} aria-hidden="true" /></span>
                  <div>
                    <h2 id="home-projects-title">最近项目</h2>
                    <p>按最近活动排序</p>
                  </div>
                </div>
                <button type="button" className="home-icon-button" onClick={onAddProject} aria-label="添加项目" title="添加项目">
                  <FolderPlus size={16} aria-hidden="true" />
                </button>
              </header>
              {recentProjects.length > 0 ? (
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
              ) : (
                <div className="home-empty-state is-compact">
                  <span className="home-empty-icon"><FolderPlus size={23} aria-hidden="true" /></span>
                  <h3>添加你的第一个项目</h3>
                  <p>导入本地代码仓库，开始集中管理会话与变更。</p>
                  <button type="button" className="home-button home-button-primary" onClick={onAddProject}>
                    <FolderPlus size={15} aria-hidden="true" />添加项目
                  </button>
                </div>
              )}
            </section>
            <section className="home-panel" aria-labelledby="home-git-title">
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
              ) : gitStatus.error ? (
                <div className="home-inline-empty is-error" role="status">
                  <AlertCircle size={17} aria-hidden="true" />
                  <span>{gitStatus.error}</span>
                </div>
              ) : !gitStatus.isRepo ? (
                <div className="home-inline-empty">
                  <FolderGit2 size={17} aria-hidden="true" />
                  <span>当前目录不是 Git 仓库。</span>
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
            </section>

            {(usageSummary || linkedPr) && (
              <section className="home-panel" aria-label="用量与关联 PR">
                {usageSummary && (
                  <div className="home-usage-row">
                    <span><strong>{usageSummary.totalTokens.toLocaleString()}</strong> Token</span>
                    <span><strong>{usageSummary.costLabel}</strong> 费用</span>
                    <span><strong>{usageSummary.activeDays}</strong> 活跃天</span>
                  </div>
                )}
                {linkedPr && (
                  <a className="home-pr-link" href={linkedPr.url} target="_blank" rel="noreferrer">
                    <GitBranch size={14} aria-hidden="true" />
                    <span>#{linkedPr.number} {linkedPr.title}</span>
                    <small>{linkedPr.state}</small>
                  </a>
                )}
              </section>
            )}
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
                <button type="button" className="home-quick-action" onClick={onAddProject}>
                  <span className="home-quick-icon"><FolderPlus size={17} aria-hidden="true" /></span>
                  <span><strong>添加项目</strong><small>导入本地工作区</small></span>
                </button>
                <button type="button" className="home-quick-action" disabled={!newThreadTarget} onClick={startNewThread}>
                  <span className="home-quick-icon"><MessageSquarePlus size={17} aria-hidden="true" /></span>
                  <span><strong>新建会话</strong><small>{newThreadTarget ? HARNESS_LABELS[newThreadTarget.defaultHarness] : '请先添加项目'}</small></span>
                </button>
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
