import { useEffect, useRef } from 'react'
import { FileCode2, MessagesSquare, Terminal } from 'lucide-react'
import type { SlashCommandDescriptor, WorkspaceFileEntry } from '@shared/types'
import type { SessionMentionCandidate } from '@shared/session-mention'

const SOURCE_LABELS: Record<SlashCommandDescriptor['source'], string> = {
  builtin: '工作台',
  skill: 'Skill',
  prompt: '模板',
  extension: '扩展',
}

export function ComposerAutocomplete({
  kind,
  query,
  files,
  commands,
  sessions = [],
  selectedIndex,
  loading = false,
  onSelectFile,
  onSelectCommand,
  onSelectSession,
  onHoverIndex,
}: {
  kind: 'file' | 'slash' | 'session'
  query: string
  files: WorkspaceFileEntry[]
  commands: SlashCommandDescriptor[]
  sessions?: SessionMentionCandidate[]
  selectedIndex: number
  loading?: boolean
  onSelectFile: (entry: WorkspaceFileEntry) => void
  onSelectCommand: (cmd: SlashCommandDescriptor) => void
  onSelectSession?: (session: SessionMentionCandidate) => void
  onHoverIndex: (idx: number) => void
}) {
  const listRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    const el = listRef.current?.querySelector(`[data-ac-index="${selectedIndex}"]`)
    if (el && 'scrollIntoView' in el) {
      el.scrollIntoView({ block: 'nearest' })
    }
  }, [selectedIndex])

  const count = kind === 'file' ? files.length : kind === 'session' ? sessions.length : commands.length
  const heading = kind === 'file'
    ? `引用工作区文件 ${query ? `· "${query}"` : ''}`
    : kind === 'session'
      ? `引用会话 ${query ? `· ${query}` : '· 输入 @session'}`
      : `斜杠命令 ${query ? `· /${query}` : ''}`

  return (
    <div className="autocomplete-popover" role="listbox">
      <div className="autocomplete-header">
        <span>{heading}</span>
        <span className="autocomplete-hint">↑↓ 选择 · Tab / Enter 确认 · Esc 关闭</span>
      </div>

      <div className="autocomplete-list" ref={listRef}>
        {loading && count === 0 ? (
          <div className="autocomplete-empty">正在扫描工作区文件...</div>
        ) : count === 0 ? (
          <div className="autocomplete-empty">
            {kind === 'file' ? '未找到匹配的工作区文件' : kind === 'session' ? '未找到可引用的会话' : '未找到匹配的命令'}
          </div>
        ) : kind === 'session' ? (
          sessions.map((session, idx) => (
            <button
              key={session.id}
              type="button"
              data-ac-index={idx}
              className={`autocomplete-item ${idx === selectedIndex ? 'active' : ''}`}
              onMouseEnter={() => onHoverIndex(idx)}
              onMouseDown={(e) => {
                e.preventDefault()
                onSelectSession?.(session)
              }}
            >
              <MessagesSquare size={13} color="var(--accent)" style={{ flexShrink: 0 }} />
              <span className="ac-primary">{session.title || '未命名会话'}</span>
              <span className="ac-secondary">{session.harness}</span>
            </button>
          ))
        ) : kind === 'file' ? (
          files.map((entry, idx) => {
            const slashPos = entry.path.lastIndexOf('/')
            const dir = slashPos === -1 ? '' : entry.path.slice(0, slashPos)
            return (
              <button
                key={entry.path}
                type="button"
                data-ac-index={idx}
                className={`autocomplete-item ${idx === selectedIndex ? 'active' : ''}`}
                onMouseEnter={() => onHoverIndex(idx)}
                onMouseDown={(e) => {
                  e.preventDefault()
                  onSelectFile(entry)
                }}
              >
                <FileCode2 size={13} color="var(--accent)" style={{ flexShrink: 0 }} />
                <span className="ac-primary">{entry.name}</span>
                {dir && <span className="ac-secondary">{dir}</span>}
              </button>
            )
          })
        ) : (
          commands.map((cmd, idx) => (
            <button
              key={`${cmd.source}:${cmd.name}`}
              type="button"
              data-ac-index={idx}
              className={`autocomplete-item ${idx === selectedIndex ? 'active' : ''}`}
              onMouseEnter={() => onHoverIndex(idx)}
              onMouseDown={(e) => {
                e.preventDefault()
                onSelectCommand(cmd)
              }}
            >
              <Terminal size={13} color="var(--omp-color)" style={{ flexShrink: 0 }} />
              <span className="ac-primary">/{cmd.name}</span>
              {cmd.argsHint && <span className="ac-args">{cmd.argsHint}</span>}
              {cmd.description && <span className="ac-secondary">{cmd.description}</span>}
              <span className={`ac-source source-${cmd.source}`}>{SOURCE_LABELS[cmd.source]}</span>
            </button>
          ))
        )}
      </div>
    </div>
  )
}
