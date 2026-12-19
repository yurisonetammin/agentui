import { useEffect, useRef } from 'react'
import { AppWindow, ArrowLeft, ChevronDown, ChevronRight, Columns2, Command, ExternalLink, Files, GitBranch, GitCompareArrows, GitFork, GitPullRequest, Globe, Minimize2, MoreHorizontal, Terminal } from 'lucide-react'
import type { LinkedPullRequest } from '@shared/git-pr'
import type { TurnNavEntry } from '@shared/turn-navigator'
import { localCitations, presentContextUsage } from '@shared/context-detail'
import { TURN_OUTCOME_LABELS, HARNESS_LABELS, type ContextUsageInfo, type HarnessId, type ThreadEntry } from '@shared/types'
import brandIcon from '../assets/brand-icon.png'
import { statusDotClass, statusLabel } from '../workbench'
import type { WorkspacePanelTab } from './DiffPanel'
import { TurnNavigator } from './TurnNavigator'

export const WORKSPACE_TOOLS = [
  { tab: 'changes', label: '变更', icon: GitCompareArrows },
  { tab: 'files', label: '文件', icon: Files },
  { tab: 'terminal', label: '终端', icon: Terminal },
  { tab: 'browser', label: '浏览器', icon: Globe },
] as const

interface Props {
  thread: ThreadEntry | null
  projectName?: string | null
  branchName?: string | null
  harness: HarnessId
  ready: boolean
  cwd: string | null
  context: (ContextUsageInfo & { receivedAt?: number }) | undefined
  lastReferences?: { text: string; imageCount: number }
  composerText?: string
  statusText: string | null | undefined
  activeTool: WorkspacePanelTab | null
  terminalDocked: boolean
  linkedPr?: LinkedPullRequest | null
  turns?: readonly TurnNavEntry[]
  splitOpen?: boolean
  canSplit?: boolean
  onToggleSplit?: () => void
  onJumpToTurn?: (timelineIndex: number) => void
  onOpenTurnDiff?: (summaryId: string) => void
  onToggleTool: (tab: WorkspacePanelTab) => void
  onOpenPalette: () => void
  onOpenBrowserWindow: () => void
  onFork: () => void
  onCompact: () => void
  onCloseSettings?: () => void
  pendingCount?: number
  changeCount?: number
  focusMode?: boolean
  onExitFocus?: () => void
  onOpenApprovals?: () => void
}

export function WorkbenchHeader({
  thread, projectName, branchName, harness, ready, cwd, context, lastReferences, composerText, statusText, activeTool, terminalDocked,
  linkedPr, turns, splitOpen, canSplit, onToggleSplit, onJumpToTurn, onOpenTurnDiff,
  onToggleTool, onOpenPalette, onOpenBrowserWindow, onFork, onCompact, onCloseSettings,
  pendingCount = 0, changeCount = 0, focusMode = false, onExitFocus, onOpenApprovals,
}: Props) {
  const detailsRef = useRef<HTMLDetailsElement>(null)
  const toolsRef = useRef<HTMLDetailsElement>(null)
  const status = statusText || (thread ? statusLabel(thread.status) : ready ? '引擎就绪' : '引擎未就绪')
  const branch = branchName || thread?.worktreeBranch || null

  useEffect(() => {
    function closeOutside(event: PointerEvent) {
      for (const menu of [detailsRef.current, toolsRef.current]) {
        if (menu?.open && event.target instanceof Node && !menu.contains(event.target)) menu.open = false
      }
    }
    document.addEventListener('pointerdown', closeOutside)
    return () => document.removeEventListener('pointerdown', closeOutside)
  }, [])

  function closeThen(action: () => void) {
    if (detailsRef.current) detailsRef.current.open = false
    if (toolsRef.current) toolsRef.current.open = false
    action()
  }

  return (
    <header className="topbar">
      <div className="workbench-brand">
        <img src={brandIcon} alt="" className="brand-icon" />
        <span className="brand-word">AgentUI</span>
      </div>
      {onCloseSettings ? <div className="topbar-left settings-title">
        <button type="button" className="icon-btn" onClick={onCloseSettings} title="返回工作台 (Esc)" aria-label="返回工作台">
          <ArrowLeft size={16} />
        </button>
        <span className="topbar-title">设置</span>
      </div> : <div className="topbar-left">
        <nav className="workbench-crumb" aria-label="当前位置">
          <span className="crumb-project" title={cwd ?? projectName ?? undefined}>{projectName || '未选择项目'}</span>
          {branch && <span className="crumb-branch" title={branch}><GitBranch size={12} />{branch}</span>}
          {!thread && <span className="crumb-session">首页</span>}
        </nav>
        <details ref={detailsRef} className="title-menu" onKeyDown={(event) => {
          if (event.key === 'Escape' && event.currentTarget.open) {
            event.stopPropagation()
            event.currentTarget.open = false
            event.currentTarget.querySelector('summary')?.focus()
          }
        }}>
          <summary title="会话详情" aria-label="会话详情">
            <span className="crumb-more">详情</span>
            <ChevronDown size={13} />
          </summary>
          <div className="title-card floating-card">
            <dl>
              <dt>工作目录</dt><dd className="title-card-path">{cwd ?? '请选择项目'}</dd>
              {thread?.worktreeBranch && <><dt>分支</dt><dd>{thread.worktreeBranch}</dd></>}
              <dt>模型</dt><dd>{thread?.modelId ?? '默认模型'}</dd>
              <dt>上下文</dt>
              <dd>{(() => {
                const presented = presentContextUsage(context)
                const ratio = `${presented.usedLabel} / ${presented.limitLabel}`
                const remain = presented.remainingLabel === '未提供' ? '' : `，剩余 ${presented.remainingLabel}`
                return presented.percent === null ? `${ratio}${remain}` : `${ratio}（${presented.percent}%）${remain}`
              })()}
                {presentContextUsage(context).percent !== null && <progress aria-label="上下文使用比例" value={presentContextUsage(context).percent ?? 0} max={100} style={{ width: '100%' }} />}
                {context?.receivedAt && <small>引擎上报于 {new Date(context.receivedAt).toLocaleTimeString()}</small>}
                <small style={{ display: 'block', color: 'var(--text-muted)' }}>{presentContextUsage(context).note}</small></dd>
              {lastReferences && <><dt>上一条用户消息</dt><dd>{localCitations(lastReferences.text).join('、') || '无文件引用'} · 图片 {lastReferences.imageCount} 张（不代表模型已读取）</dd></>}
              <dt>草稿引用</dt><dd>{localCitations(composerText ?? '').join('、') || '没有。输入框里的路径不能当作已读取。'}</dd>
              <dt>状态</dt><dd>{status}</dd>
              {thread?.lastTurnOutcome && <><dt>上一轮</dt><dd>{TURN_OUTCOME_LABELS[thread.lastTurnOutcome.outcome]} {thread.lastTurnOutcome.reason}</dd></>}
            </dl>
            {thread && <div className="title-card-actions">
              <button type="button" className="btn-small" onClick={() => closeThen(onFork)}><GitFork size={13} /> 分叉 / 对比</button>
              <button type="button" className="btn-small" onClick={() => closeThen(onCompact)}><Minimize2 size={13} /> 压缩上下文</button>
            </div>}
          </div>
        </details>
        <span className={`harness-tag tag-${harness}`}>{HARNESS_LABELS[harness]}</span>
        <span className={`dot ${thread ? statusDotClass(thread.status) : ready ? 'dot-ready' : 'dot-idle'}`} title={status} role="img" aria-label={status} />
        {linkedPr && (
          <a
            className={`header-pr-badge pr-state-${linkedPr.state.toLowerCase()}`}
            href={linkedPr.url}
            target="_blank"
            rel="noreferrer"
            title={`${linkedPr.title} (${linkedPr.state})`}
          >
            <GitPullRequest size={12} />
            <span>PR #{linkedPr.number}</span>
            <span className="header-pr-state">{linkedPr.state}</span>
            <ExternalLink size={11} />
          </a>
        )}
      </div>}
      <div className="topbar-right">
        {!onCloseSettings && (
          <button type="button" className="topbar-count" aria-label={`待审批 ${pendingCount}`} onClick={onOpenApprovals}>
            待审批 {pendingCount}
          </button>
        )}
        {!onCloseSettings && (
          <button type="button" className="topbar-count" aria-label={`变更 ${changeCount}`} onClick={() => onToggleTool('changes')}>
            变更 {changeCount}
          </button>
        )}
        {focusMode && onExitFocus && (
          <button type="button" className="btn-small" onClick={onExitFocus}>退出专注模式</button>
        )}
        {!onCloseSettings && turns && turns.length > 0 && onJumpToTurn && (
          <TurnNavigator turns={turns} onJumpToTurn={onJumpToTurn} onOpenTurnDiff={onOpenTurnDiff} />
        )}
        <button type="button" className="icon-btn palette-trigger" title="命令面板 (Ctrl+K)" aria-label="命令面板" onClick={onOpenPalette}>
          <Command size={15} />
        </button>
        {!onCloseSettings && <details ref={toolsRef} className="title-menu tool-overflow">
          <summary className="icon-btn" title="工作区工具" aria-label="工作区工具">
            <MoreHorizontal size={16} />
          </summary>
          <div className="title-card floating-card tool-overflow-menu">
            {WORKSPACE_TOOLS.map(({ tab, label, icon: Icon }) => (
              <button key={tab} type="button" aria-pressed={activeTool === tab || (tab === 'changes' && activeTool === 'worktrees') || (tab === 'terminal' && terminalDocked)}
                onClick={() => closeThen(() => onToggleTool(tab))}>
                <Icon size={15} /> {label}
              </button>
            ))}
            {onToggleSplit && (
              <button type="button" disabled={!splitOpen && !canSplit} onClick={() => closeThen(onToggleSplit)}>
                <Columns2 size={15} /> {splitOpen ? '关闭分屏' : '分屏'}
              </button>
            )}
            <button type="button" onClick={() => closeThen(onOpenBrowserWindow)}><AppWindow size={15} /> 独立浏览器</button>
            {thread && <button type="button" onClick={() => closeThen(onFork)}><GitFork size={15} /> 分叉 / 对比</button>}
            {thread && <button type="button" onClick={() => closeThen(onCompact)}><Minimize2 size={15} /> 压缩上下文</button>}
          </div>
        </details>}
      </div>
    </header>
  )
}
