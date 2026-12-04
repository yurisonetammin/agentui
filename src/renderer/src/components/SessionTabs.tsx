import { useEffect, useMemo, useRef, useState, type DragEvent, type KeyboardEvent } from 'react'
import { Columns2, Loader2, Plus, X } from 'lucide-react'
import { HARNESS_LABELS, type ThreadEntry } from '@shared/types'
import { statusLabel } from '../workbench'
import '../session-tabs.css'

export interface SessionTabsProps {
  threads: readonly ThreadEntry[]
  openThreadIds: readonly string[]
  activeThreadId: string | null
  onSelect: (threadId: string) => void
  onClose: (threadId: string) => void
  onNew: () => void
  onOpenInSplit: (threadId: string) => void
  onReorder: (orderedThreadIds: string[]) => void
  homeActive?: boolean
  onOpenHome?: () => void
}

const ENGINE_MARKS: Record<ThreadEntry['harness'], string> = {
  pi: 'π',
  omp: 'O',
  prime: 'P',
  claude: 'C',
  codex: 'Cx',
  acp: 'A',
  dsh: 'D',
}

const DRAG_MIME = 'application/x-agentui-session-tab'
const RUNNING_STATUSES = new Set<ThreadEntry['status']>(['starting', 'streaming', 'compacting'])

function displayTitle(thread: ThreadEntry): string {
  return thread.title.trim() || '未命名会话'
}

function hasSessionDrag(dataTransfer: DataTransfer): boolean {
  return Array.from(dataTransfer.types ?? []).includes(DRAG_MIME)
}

export function SessionTabs({
  threads,
  openThreadIds,
  activeThreadId,
  onSelect,
  onClose,
  onNew,
  onOpenInSplit,
  onReorder,
  homeActive = false,
  onOpenHome,
}: SessionTabsProps) {
  const threadById = useMemo(() => new Map(threads.map((thread) => [thread.id, thread])), [threads])
  const orderedThreads = useMemo(() => {
    const seen = new Set<string>()
    const result: ThreadEntry[] = []
    for (const threadId of openThreadIds) {
      if (seen.has(threadId)) continue
      seen.add(threadId)
      const thread = threadById.get(threadId)
      if (thread) result.push(thread)
    }
    return result
  }, [openThreadIds, threadById])
  const [draggedThreadId, setDraggedThreadId] = useState<string | null>(null)
  const [dropTarget, setDropTarget] = useState<{ threadId: string; position: 'before' | 'after' } | null>(null)
  const tabRefs = useRef(new Map<string, HTMLButtonElement>())

  useEffect(() => {
    if (!activeThreadId) return
    tabRefs.current.get(activeThreadId)?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
  }, [activeThreadId, orderedThreads])

  function resetDrag() {
    setDraggedThreadId(null)
    setDropTarget(null)
  }

  function commitOrder(orderedIds: string[]) {
    const currentIds = orderedThreads.map((thread) => thread.id)
    if (orderedIds.length === currentIds.length && orderedIds.every((id, index) => id === currentIds[index])) return
    onReorder(orderedIds)
  }

  function moveThread(sourceId: string, targetId: string, position: 'before' | 'after') {
    if (sourceId === targetId) return
    const orderedIds = orderedThreads.map((thread) => thread.id)
    const sourceIndex = orderedIds.indexOf(sourceId)
    if (sourceIndex < 0 || !orderedIds.includes(targetId)) return
    orderedIds.splice(sourceIndex, 1)
    const targetIndex = orderedIds.indexOf(targetId)
    orderedIds.splice(targetIndex + (position === 'after' ? 1 : 0), 0, sourceId)
    commitOrder(orderedIds)
  }

  function moveThreadToEnd(sourceId: string) {
    const orderedIds = orderedThreads.map((thread) => thread.id)
    const sourceIndex = orderedIds.indexOf(sourceId)
    if (sourceIndex < 0 || sourceIndex === orderedIds.length - 1) return
    orderedIds.splice(sourceIndex, 1)
    orderedIds.push(sourceId)
    commitOrder(orderedIds)
  }

  function dropPosition(event: DragEvent<HTMLElement>): 'before' | 'after' {
    const rect = event.currentTarget.getBoundingClientRect()
    return rect.width > 0 && event.clientX >= rect.left + rect.width / 2 ? 'after' : 'before'
  }

  function handleDragStart(event: DragEvent<HTMLButtonElement>, threadId: string) {
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.setData(DRAG_MIME, threadId)
    event.dataTransfer.setData('text/plain', threadId)
    setDraggedThreadId(threadId)
    setDropTarget(null)
  }

  function handleTabDragOver(event: DragEvent<HTMLDivElement>, threadId: string) {
    if (!draggedThreadId && !hasSessionDrag(event.dataTransfer)) return
    event.preventDefault()
    event.stopPropagation()
    event.dataTransfer.dropEffect = 'move'
    if (draggedThreadId === threadId) {
      setDropTarget(null)
      return
    }
    const position = dropPosition(event)
    setDropTarget((current) => current?.threadId === threadId && current.position === position ? current : { threadId, position })
  }

  function handleTabDrop(event: DragEvent<HTMLDivElement>, threadId: string) {
    const sourceId = draggedThreadId || event.dataTransfer.getData(DRAG_MIME) || event.dataTransfer.getData('text/plain')
    if (!sourceId) return
    event.preventDefault()
    event.stopPropagation()
    moveThread(sourceId, threadId, dropPosition(event))
    resetDrag()
  }

  function handleListDragOver(event: DragEvent<HTMLDivElement>) {
    if (!draggedThreadId && !hasSessionDrag(event.dataTransfer)) return
    event.preventDefault()
    event.dataTransfer.dropEffect = 'move'
    setDropTarget(null)
  }

  function handleListDrop(event: DragEvent<HTMLDivElement>) {
    const sourceId = draggedThreadId || event.dataTransfer.getData(DRAG_MIME) || event.dataTransfer.getData('text/plain')
    if (!sourceId) return
    event.preventDefault()
    moveThreadToEnd(sourceId)
    resetDrag()
  }

  function handleTabKeyDown(event: KeyboardEvent<HTMLButtonElement>, threadId: string) {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight' && event.key !== 'Home' && event.key !== 'End') return
    event.preventDefault()
    event.stopPropagation()
    const orderedIds = orderedThreads.map((thread) => thread.id)
    const currentIndex = orderedIds.indexOf(threadId)
    if (currentIndex < 0) return

    if (event.altKey && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
      const targetIndex = event.key === 'ArrowLeft' ? currentIndex - 1 : currentIndex + 1
      if (targetIndex < 0 || targetIndex >= orderedIds.length) return
      ;[orderedIds[currentIndex], orderedIds[targetIndex]] = [orderedIds[targetIndex], orderedIds[currentIndex]]
      commitOrder(orderedIds)
      window.requestAnimationFrame(() => tabRefs.current.get(threadId)?.focus())
      return
    }

    const targetIndex = event.key === 'Home'
      ? 0
      : event.key === 'End'
        ? orderedIds.length - 1
        : event.key === 'ArrowLeft'
          ? Math.max(0, currentIndex - 1)
          : Math.min(orderedIds.length - 1, currentIndex + 1)
    const targetId = orderedIds[targetIndex]
    if (!targetId || targetId === threadId) return
    tabRefs.current.get(targetId)?.focus()
    onSelect(targetId)
  }

  return (
    <div className="session-tabs">
      <div className="session-tabs-scroll">
        <div className="session-tabs-list" onDragOver={handleListDragOver} onDrop={handleListDrop}>
          {onOpenHome && (
            <button
              type="button"
              className={`session-tab-home${homeActive ? ' is-active' : ''}`}
              aria-pressed={homeActive}
              onClick={onOpenHome}
            >
              首页
            </button>
          )}
          <div className="session-tabs-tablist" role="tablist" aria-label="已打开的会话" aria-orientation="horizontal">
            {orderedThreads.map((thread) => {
              const title = displayTitle(thread)
              const status = statusLabel(thread.status)
              const isActive = thread.id === activeThreadId
              const isRunning = RUNNING_STATUSES.has(thread.status)
              const className = [
                'session-tab',
                isActive ? 'is-active' : '',
                draggedThreadId === thread.id ? 'is-dragging' : '',
                dropTarget?.threadId === thread.id ? `is-drop-${dropTarget.position}` : '',
              ].filter(Boolean).join(' ')

              return (
                <div
                  key={thread.id}
                  className={className}
                  role="presentation"
                  data-thread-id={thread.id}
                  onDragOver={(event) => handleTabDragOver(event, thread.id)}
                  onDrop={(event) => handleTabDrop(event, thread.id)}
                  onDragLeave={(event) => {
                    const nextTarget = event.relatedTarget
                    if (!(nextTarget instanceof Node) || !event.currentTarget.contains(nextTarget)) {
                      setDropTarget((current) => current?.threadId === thread.id ? null : current)
                    }
                  }}
                >
                  <button
                    ref={(node) => {
                      if (node) tabRefs.current.set(thread.id, node)
                      else tabRefs.current.delete(thread.id)
                    }}
                    type="button"
                    role="tab"
                    aria-selected={isActive}
                    aria-label={`${isActive ? '当前会话' : '切换到会话'}：${title}（${HARNESS_LABELS[thread.harness]}，${status}）`}
                    aria-keyshortcuts="ArrowLeft ArrowRight Alt+ArrowLeft Alt+ArrowRight Home End"
                    className="session-tab-button"
                    data-thread-id={thread.id}
                    title={`${title}\n${HARNESS_LABELS[thread.harness]} · ${status}\n中键关闭 · Alt + 左右方向键排序`}
                    tabIndex={0}
                    draggable
                    onClick={() => onSelect(thread.id)}
                    onMouseDown={(event) => {
                      if (event.button === 1) event.preventDefault()
                    }}
                    onAuxClick={(event) => {
                      if (event.button !== 1) return
                      event.preventDefault()
                      event.stopPropagation()
                      onClose(thread.id)
                    }}
                    onKeyDown={(event) => handleTabKeyDown(event, thread.id)}
                    onDragStart={(event) => handleDragStart(event, thread.id)}
                    onDragEnd={resetDrag}
                  >
                    <span className={`session-tab-engine session-tab-engine-${thread.harness}`} aria-hidden="true">
                      {ENGINE_MARKS[thread.harness]}
                    </span>
                    <span className="session-tab-copy">
                      <span className="session-tab-title">{title}</span>
                      <span className={`session-tab-status is-${thread.status}`}>
                        {isRunning ? (
                          <Loader2 size={10} className="session-tab-spinner" aria-hidden="true" />
                        ) : (
                          <span className="session-tab-status-dot" aria-hidden="true" />
                        )}
                        <span className="session-tab-status-label">{status}</span>
                      </span>
                    </span>
                  </button>
                  <div className="session-tab-actions">
                    <button
                      type="button"
                      className="session-tab-action session-tab-split"
                      title="在分屏打开"
                      aria-label={`在分屏打开会话 ${title}`}
                      onClick={(event) => {
                        event.stopPropagation()
                        onOpenInSplit(thread.id)
                      }}
                    >
                      <Columns2 size={12} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="session-tab-action session-tab-close"
                      title="关闭会话"
                      aria-label={`关闭会话 ${title}`}
                      onClick={(event) => {
                        event.stopPropagation()
                        onClose(thread.id)
                      }}
                    >
                      <X size={13} aria-hidden="true" />
                    </button>
                  </div>
                </div>
              )
            })}
          </div>
          {orderedThreads.length === 0 && <span className="session-tabs-empty">暂无打开的会话</span>}
          <button type="button" className="session-tab-new" title="新建会话" aria-label="新建会话" onClick={onNew}>
            <Plus size={14} aria-hidden="true" />
            <span className="session-tab-new-label">新建会话</span>
          </button>
        </div>
      </div>
    </div>
  )
}
