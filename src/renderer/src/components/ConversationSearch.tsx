import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { ArrowDown, ArrowUp, CornerDownLeft, Search, X } from 'lucide-react'
import type { TimelineItem } from '@shared/types'
import '../session-manager.css'

export interface ConversationSearchProps {
  items: readonly TimelineItem[]
  onJump: (timelineIndex: number) => void
  onClose: () => void
}

type SearchRole = 'user' | 'assistant' | 'notice'

interface ConversationSearchHit {
  timelineIndex: number
  itemId: string
  role: SearchRole
  timestamp: number
  snippet: string
  matchCount: number
}

const ROLE_LABELS: Record<SearchRole, string> = {
  user: '用户',
  assistant: '助手',
  notice: '通知',
}

function extractSearchText(item: TimelineItem): string {
  if (item.role === 'user') return item.text
  if (item.role === 'notice') {
    return [item.text, item.details].filter(Boolean).join('\n')
  }
  if (item.role === 'assistant') {
    const text = item.parts.flatMap((part) => (part.type === 'text' ? [part.text] : []))
    if (item.errorMessage) text.push(item.errorMessage)
    return text.join('\n')
  }
  return ''
}

function countOccurrences(text: string, term: string): number {
  let count = 0
  let from = 0
  while (from <= text.length - term.length) {
    const index = text.indexOf(term, from)
    if (index < 0) break
    count += 1
    from = index + Math.max(1, term.length)
  }
  return count
}

function buildSnippet(text: string, terms: readonly string[]): string {
  const normalized = text.replace(/\s+/g, ' ').trim()
  if (!normalized) return ''
  const lower = normalized.toLocaleLowerCase()
  let firstMatch = -1
  for (const term of terms) {
    const index = lower.indexOf(term)
    if (index >= 0 && (firstMatch < 0 || index < firstMatch)) firstMatch = index
  }
  if (firstMatch < 0) return normalized.slice(0, 180)
  const start = Math.max(0, firstMatch - 64)
  const end = Math.min(normalized.length, Math.max(start + 180, firstMatch + 96))
  return `${start > 0 ? '…' : ''}${normalized.slice(start, end)}${end < normalized.length ? '…' : ''}`
}

function HighlightedText({ text, terms }: { text: string; terms: readonly string[] }) {
  if (terms.length === 0) return <>{text}</>
  const escaped = terms
    .filter(Boolean)
    .sort((a, b) => b.length - a.length)
    .map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  if (escaped.length === 0) return <>{text}</>
  const parts = text.split(new RegExp(`(${escaped.join('|')})`, 'gi'))
  return (
    <>
      {parts.map((part, index) =>
        index % 2 === 1 ? (
          <mark key={index} className="conversation-search-highlight">
            {part}
          </mark>
        ) : (
          <span key={index}>{part}</span>
        ),
      )}
    </>
  )
}

function formatMatchTime(timestamp: number): string {
  return new Date(timestamp).toLocaleTimeString('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
  })
}

export function ConversationSearch({ items, onJump, onClose }: ConversationSearchProps) {
  const [query, setQuery] = useState('')
  const [selectedIndex, setSelectedIndex] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const listId = useId()

  const terms = useMemo(
    () => Array.from(new Set(query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean))),
    [query],
  )

  const hits = useMemo<ConversationSearchHit[]>(() => {
    if (terms.length === 0) return []
    const matches: ConversationSearchHit[] = []
    items.forEach((item, timelineIndex) => {
      if (item.role === 'change-summary') return
      const text = extractSearchText(item).replace(/\s+/g, ' ').trim()
      if (!text) return
      const lower = text.toLocaleLowerCase()
      const matchCount = terms.reduce((total, term) => total + countOccurrences(lower, term), 0)
      if (matchCount === 0) return
      matches.push({
        timelineIndex,
        itemId: item.id,
        role: item.role,
        timestamp: item.timestamp,
        snippet: buildSnippet(text, terms),
        matchCount,
      })
    })
    return matches
  }, [items, terms])

  const totalMatches = hits.reduce((total, hit) => total + hit.matchCount, 0)
  const activeIndex = Math.min(selectedIndex, Math.max(0, hits.length - 1))

  useEffect(() => {
    inputRef.current?.focus()
    inputRef.current?.select()
  }, [])

  useEffect(() => {
    setSelectedIndex(0)
  }, [query])

  useEffect(() => {
    listRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' })
  }, [activeIndex, query])

  useEffect(() => {
    function handleEscape(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.isComposing) return
      event.preventDefault()
      event.stopImmediatePropagation()
      onClose()
    }
    window.addEventListener('keydown', handleEscape, true)
    return () => window.removeEventListener('keydown', handleEscape, true)
  }, [onClose])

  function jumpTo(hit: ConversationSearchHit) {
    onJump(hit.timelineIndex)
    onClose()
  }

  function moveSelection(delta: number) {
    if (hits.length === 0) return
    setSelectedIndex((activeIndex + delta + hits.length) % hits.length)
  }

  return (
    <div
      className="conversation-search-backdrop"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <section
        className="conversation-search floating-card"
        role="dialog"
        aria-modal="true"
        aria-label="会话内检索"
      >
        <div className="conversation-search-input-row">
          <Search size={17} aria-hidden="true" />
          <input
            ref={inputRef}
            autoFocus
            type="search"
            role="combobox"
            aria-label="搜索当前会话"
            aria-controls={listId}
            aria-expanded={hits.length > 0}
            aria-activedescendant={hits[activeIndex] ? `${listId}-${activeIndex}` : undefined}
            placeholder="搜索当前会话…"
            spellCheck={false}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return
              if (event.key === 'ArrowDown') {
                event.preventDefault()
                moveSelection(1)
              } else if (event.key === 'ArrowUp') {
                event.preventDefault()
                moveSelection(-1)
              } else if (event.key === 'Enter' && hits[activeIndex]) {
                event.preventDefault()
                jumpTo(hits[activeIndex])
              }
            }}
          />
          <button type="button" className="icon-btn" aria-label="关闭会话内检索" onClick={onClose}>
            <X size={15} />
          </button>
        </div>

        <div className="conversation-search-summary" aria-live="polite">
          {terms.length === 0
            ? '输入关键词，在当前会话中查找'
            : `${totalMatches} 处命中 · ${hits.length} 条消息`}
        </div>

        <div
          ref={listRef}
          id={listId}
          className="conversation-search-results"
          role="listbox"
          aria-label="会话内搜索结果"
        >
          {hits.map((hit, index) => (
            <button
              key={`${hit.itemId}-${hit.timelineIndex}`}
              id={`${listId}-${index}`}
              type="button"
              role="option"
              aria-selected={index === activeIndex}
              tabIndex={-1}
              className="conversation-search-result"
              onClick={() => jumpTo(hit)}
            >
              <span className={`conversation-search-role is-${hit.role}`}>
                {ROLE_LABELS[hit.role]}
              </span>
              <span className="conversation-search-copy">
                <span className="conversation-search-snippet">
                  <HighlightedText text={hit.snippet} terms={terms} />
                </span>
                <small>{formatMatchTime(hit.timestamp)}</small>
              </span>
              <span className="conversation-search-count">{hit.matchCount} 处</span>
            </button>
          ))}
          {terms.length === 0 && (
            <p className="conversation-search-empty">支持搜索用户消息、助手回复和系统通知。</p>
          )}
          {terms.length > 0 && hits.length === 0 && (
            <p className="conversation-search-empty">
              没有找到“{query.trim()}”。试试更短的关键词或另一种表述。
            </p>
          )}
        </div>

        <footer className="conversation-search-footer">
          <span><ArrowUp size={12} /><ArrowDown size={12} /> 切换</span>
          <span><CornerDownLeft size={12} /> 跳转</span>
          <span><kbd>Esc</kbd> 关闭</span>
        </footer>
      </section>
    </div>
  )
}
