import { useEffect, useRef, useState } from 'react'
import { Send, X } from 'lucide-react'

export function QuickChat({
  projectName,
  onSend,
  onClose,
}: {
  projectName: string | null
  onSend: (text: string) => Promise<void>
  onClose: () => void
}) {
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    inputRef.current?.focus()
  }, [])

  async function submit() {
    const message = text.trim()
    if (!message || busy) return
    setBusy(true)
    setError(null)
    try {
      await onSend(message)
      setText('')
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="quick-chat" role="dialog" aria-label="Quick Chat">
      <header>
        <strong>Quick Chat</strong>
        <span>{projectName ? `后台任务 · ${projectName}` : '先选择项目'}</span>
        <button type="button" className="icon-btn" aria-label="关闭 Quick Chat" onClick={onClose}><X size={14} /></button>
      </header>
      <textarea
        ref={inputRef}
        value={text}
        placeholder="描述要在后台完成的任务，当前会话保持不动"
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return
          if (event.key === 'Enter' && !event.shiftKey) {
            event.preventDefault()
            void submit()
          }
          if (event.key === 'Escape') {
            event.preventDefault()
            onClose()
          }
        }}
      />
      {error && <p role="alert">{error}</p>}
      <footer>
        <span>Ctrl Shift Space</span>
        <button type="button" className="btn-small" disabled={busy || !text.trim() || !projectName} onClick={() => void submit()}>
          <Send size={13} /> {busy ? '发送中' : '后台发送'}
        </button>
      </footer>
    </section>
  )
}
