import { extractSubagentInfo } from './subagent'
import type { ThreadEntry, TimelineItem, ToolCallItem } from './types'

export interface AgentHubChild {
  id: string
  role: string
  description: string
  prompt?: string
  output: string
  model?: string
  status: ToolCallItem['status']
  durationMs?: number
}

export interface AgentHubSnapshot {
  threadId: string
  title: string
  harness: ThreadEntry['harness']
  model: string | null
  status: ThreadEntry['status']
  tokens: number | null
  children: AgentHubChild[]
}

export function buildAgentHub(
  thread: Pick<ThreadEntry, 'id' | 'title' | 'harness' | 'status' | 'modelId'>,
  items: readonly TimelineItem[],
  tokens: number | null = null,
): AgentHubSnapshot {
  const children: AgentHubChild[] = []
  const seen = new Set<string>()
  for (const item of items) {
    if (item.role !== 'assistant') continue
    for (const tool of Object.values(item.toolCalls)) {
      const info = extractSubagentInfo(tool)
      if (!info || seen.has(tool.id)) continue
      seen.add(tool.id)
      children.push({
        id: tool.id,
        role: info.role,
        description: info.description,
        prompt: info.prompt,
        output: tool.output,
        model: info.model,
        status: info.status,
        durationMs: info.durationMs,
      })
    }
  }
  return {
    threadId: thread.id,
    title: thread.title,
    harness: thread.harness,
    model: thread.modelId ?? null,
    status: thread.status,
    tokens,
    children,
  }
}
