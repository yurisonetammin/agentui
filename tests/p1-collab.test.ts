import { describe, expect, it } from 'vitest'
import { buildAgentHub } from '../src/shared/agent-hub'
import { buildSessionExcerpt, expandSessionMentions, filterSessionMentions } from '../src/shared/session-mention'
import type { TimelineItem, ToolCallItem } from '../src/shared/types'

const tool = (patch: Partial<ToolCallItem> = {}): ToolCallItem => ({
  id: 'tool-1',
  name: 'Task',
  argsText: '',
  args: { subagent_type: 'explore', description: '查找调用点', prompt: '找出引用' },
  status: 'success',
  output: '在 App.tsx',
  isError: false,
  ...patch,
})

describe('session mentions and agent hub', () => {
  it('filters sessions and expands a mention into bounded context', () => {
    const threads = [
      { id: 'current', title: '当前', harness: 'pi' },
      { id: 'other', title: '支付改造', harness: 'omp' },
      { id: 'old', title: '旧任务', harness: 'pi', archived: true },
    ]
    expect(filterSessionMentions(threads, '支付', 'current').map((thread) => thread.id)).toEqual(['other'])
    const items: TimelineItem[] = [
      { id: 'u', role: 'user', text: '请改支付', timestamp: 1 },
      {
        id: 'a',
        role: 'assistant',
        parts: [{ type: 'text', text: '已定位结账函数' }],
        toolCalls: {},
        streaming: false,
        timestamp: 2,
      },
    ]
    expect(buildSessionExcerpt(items)).toContain('已定位结账函数')
    const expanded = expandSessionMentions('参考 @session:other', (id) => (
      id === 'other' ? { title: '支付改造', excerpt: buildSessionExcerpt(items) } : null
    ))
    expect(expanded).toContain('<session-context title="支付改造">')
    expect(expanded).toContain('请改支付')
    expect(expandSessionMentions('参考 @session:missing', () => null)).toBe('参考 @session:missing')
  })

  it('collects delegated agents without duplicating tool ids', () => {
    const assistant: TimelineItem = {
      id: 'a1',
      role: 'assistant',
      parts: [{ type: 'tool', toolCallId: 'tool-1' }],
      toolCalls: { 'tool-1': tool(), 'tool-2': tool({ id: 'tool-1', name: 'read' }) },
      streaming: false,
      timestamp: 3,
    }
    const hub = buildAgentHub(
      { id: 'main', title: '主任务', harness: 'pi', status: 'idle', modelId: 'gpt' },
      [assistant],
      1200,
    )
    expect(hub.tokens).toBe(1200)
    expect(hub.children).toHaveLength(1)
    expect(hub.children[0]).toMatchObject({ role: 'explore', output: '在 App.tsx', status: 'success' })
  })
})