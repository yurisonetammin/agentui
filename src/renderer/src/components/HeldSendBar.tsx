import { RefreshCw, RotateCcw } from 'lucide-react'
import type { HeldSend } from '@shared/composer-drafts'

interface HeldSendBarProps {
  /** Snapshots that did not reach the engine, for the composer they belong to. */
  items: readonly HeldSend[]
  /** Ids of the items whose re-send is running right now. */
  busyIds: readonly string[]
  onRetry: (item: HeldSend) => void
  onRestore: (item: HeldSend) => void
}

/**
 * "Not sent" list above a composer. Two distinct actions per snapshot: send the same snapshot to
 * the same target once more, or put it back into the draft. Neither touches what is being typed.
 */
export function HeldSendBar({ items, busyIds, onRetry, onRestore }: HeldSendBarProps) {
  if (items.length === 0) return null
  return (
    <div className="held-sends" role="region" aria-label="未发出的消息">
      {items.map((item) => {
        const busy = busyIds.includes(item.id)
        const label = item.capture.text.trim() ? (item.capture.text.trim().length > 40 ? `${item.capture.text.trim().slice(0, 40)}…` : item.capture.text.trim()) : '仅图片的消息'
        return (
          <div key={item.id} className="held-send" data-held-id={item.id} data-attempts={item.attempts}>
            <div className="held-send-summary">
              <span className="held-send-label">未发出</span>
              <span className="held-send-text" title={item.capture.text}>{label}</span>
              {item.capture.images.length > 0 && <span className="held-send-images">{item.capture.images.length} 张图片</span>}
              {item.capture.behavior && <span className="held-send-kind">{item.capture.behavior === 'steer' ? '插入当前回合' : '跟 进'}</span>}
            </div>
            {item.lastError && <div className="held-send-error" title={item.lastError}>原因：{item.lastError.length > 120 ? `${item.lastError.slice(0, 120)}…` : item.lastError}</div>}
            {item.attempts > 0 && <div className="held-send-attempts">已重新发送 {item.attempts} 次，都没有送达</div>}
            <div className="held-send-actions">
              <button type="button" className="btn-small held-retry" disabled={busy} aria-label={`重新发送「${label}」`} onClick={() => onRetry(item)}>
                <RefreshCw size={13} className={busy ? 'spin' : undefined} aria-hidden="true" />
                {busy ? '正在重新发送' : '重新发送'}
              </button>
              <button type="button" className="btn-small held-restore" disabled={busy} aria-label={`把「${label}」恢复到草稿`} onClick={() => onRestore(item)}>
                <RotateCcw size={13} aria-hidden="true" />
                恢复到草稿
              </button>
            </div>
          </div>
        )
      })}
    </div>
  )
}
