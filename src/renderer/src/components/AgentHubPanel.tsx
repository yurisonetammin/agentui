import { Bot, X } from 'lucide-react'
import { HARNESS_LABELS } from '@shared/types'
import type { AgentHubChild, AgentHubSnapshot } from '@shared/agent-hub'
import { statusLabel } from '../workbench'

export function AgentHubPanel({
  snapshot,
  onOpenChild,
  onClose,
}: {
  snapshot: AgentHubSnapshot | null
  onOpenChild: (child: AgentHubChild) => void
  onClose: () => void
}) {
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <section className="agent-hub" role="dialog" aria-labelledby="agent-hub-title" onClick={(event) => event.stopPropagation()}>
        <header className="agent-hub-header">
          <div>
            <h2 id="agent-hub-title">Agent Hub</h2>
            <p>当前会话的主 Agent 与已委派的子 Agent。</p>
          </div>
          <button type="button" className="icon-btn" aria-label="关闭 Agent Hub" onClick={onClose}><X size={16} /></button>
        </header>
        {!snapshot ? (
          <p className="agent-hub-empty">打开一个会话后，这里会显示主 Agent 和子 Agent。</p>
        ) : (
          <div className="agent-hub-list">
            <article className="agent-hub-card is-main">
              <Bot size={16} aria-hidden="true" />
              <div>
                <strong>{snapshot.title || '未命名会话'}</strong>
                <span>{HARNESS_LABELS[snapshot.harness]}{snapshot.model ? ` · ${snapshot.model}` : ''} · {statusLabel(snapshot.status)}</span>
              </div>
              <em>{snapshot.tokens === null ? 'Token 未提供' : `${snapshot.tokens.toLocaleString()} tokens`}</em>
            </article>
            {snapshot.children.length === 0 ? (
              <p className="agent-hub-empty">这次会话还没有子 Agent。委派 Task / Agent 后会出现在这里。</p>
            ) : snapshot.children.map((child) => (
              <button type="button" key={child.id} className={`agent-hub-card is-${child.status}`} onClick={() => onOpenChild(child)}>
                <Bot size={15} aria-hidden="true" />
                <div>
                  <strong>{child.role}</strong>
                  <span>{child.description}</span>
                </div>
                <em>{child.status === 'running' ? '执行中' : child.status === 'error' ? '失败' : '完成'}</em>
              </button>
            ))}
          </div>
        )}
      </section>
    </div>
  )
}
