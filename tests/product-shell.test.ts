import { describe, expect, it } from 'vitest'
import { normalizeCustomThemeList } from '../src/shared/custom-theme'
import { exportTimeline } from '../src/shared/session-export'
import { normalizeThreadTags } from '../src/shared/session-meta'
import { DEFAULT_APPEARANCE, normalizeAppearance } from '../src/shared/settings'
import {
  loadProjectLayout,
  normalizeProjectLayout,
  saveProjectLayout,
  type LayoutStorage,
} from '../src/shared/workspace-layout'
import type { TimelineItem } from '../src/shared/types'

const theme = {
  id: 'theme-midnight',
  name: ' 午夜青 ',
  kind: 'dark' as const,
  seeds: {
    app: '#18191b',
    surface: '#1e1f21',
    text: '#edecea',
    accent: '#a7deca',
    success: '#34d399',
    warning: '#fbbf24',
    error: '#f87171',
  },
  createdAt: 10,
  updatedAt: 11,
}

describe('appearance density, type and custom themes', () => {
  it('keeps density, ui font, corners and a valid custom theme', () => {
    const normalized = normalizeAppearance({
      uiFontSize: 15,
      density: 'compact',
      cornerStyle: 'sharp',
      customThemes: [theme],
      activeCustomThemeId: 'theme-midnight',
    })
    expect(normalized.uiFontSize).toBe(15)
    expect(normalized.density).toBe('compact')
    expect(normalized.cornerStyle).toBe('sharp')
    expect(normalized.customThemes).toEqual([{ ...theme, name: '午夜青' }])
    expect(normalized.activeCustomThemeId).toBe('theme-midnight')
    expect(normalizeCustomThemeList([theme, { ...theme, id: 'theme-midnight' }])).toBeNull()
  })

  it('falls back when older appearance blobs omit the new fields', () => {
    expect(normalizeAppearance({ theme: 'dark' })).toMatchObject({
      theme: 'dark',
      uiFontSize: DEFAULT_APPEARANCE.uiFontSize,
      density: 'comfortable',
      cornerStyle: 'rounded',
      customThemes: [],
      activeCustomThemeId: null,
    })
  })
})

describe('project workspace layout', () => {
  it('clamps layout values and round-trips them per project', () => {
    const memory = new Map<string, string>()
    const storage: LayoutStorage = {
      getItem: (key) => memory.get(key) ?? null,
      setItem: (key, value) => { memory.set(key, value) },
    }
    const layout = normalizeProjectLayout({
      sidebarWidth: 12,
      splitRatio: 0.95,
      panelTab: 'nope',
      openThreadIds: ['a', '', 'b', 3],
      panelOpen: true,
    })
    expect(layout.sidebarWidth).toBe(200)
    expect(layout.splitRatio).toBe(0.7)
    expect(layout.panelTab).toBe('changes')
    expect(layout.openThreadIds).toEqual(['a', 'b'])
    expect(layout.panelOpen).toBe(true)

    saveProjectLayout('project-1', { ...layout, sidebarWidth: 320, focusMode: true }, storage)
    expect(loadProjectLayout('project-1', storage)).toMatchObject({ sidebarWidth: 320, focusMode: true, panelOpen: true })
    expect(loadProjectLayout('other', storage).sidebarWidth).toBe(260)
  })
})

describe('session meta and export', () => {
  it('normalizes tags and exports escaped html', () => {
    expect(normalizeThreadTags([' 设计 ', '设计', '', 'a'.repeat(40), 1])).toEqual(['设计', 'a'.repeat(24)])
    const items: TimelineItem[] = [
      { id: 'u1', role: 'user', text: '修复 <script>', timestamp: 1_700_000_000_000 },
      {
        id: 'a1',
        role: 'assistant',
        parts: [{ type: 'text', text: '已处理' }],
        toolCalls: {},
        streaming: false,
        timestamp: 1_700_000_000_000,
      },
    ]
    const html = exportTimeline({ title: '评审', harness: 'Pi', projectName: 'agentui', items }, 'html')
    expect(html).toContain('&lt;script&gt;')
    expect(html).not.toContain('<script>')
    const markdown = exportTimeline({ title: '评审', harness: 'Pi', items }, 'markdown')
    expect(markdown).toContain('# 评审')
    expect(markdown).toContain('已处理')
  })
})
