export const PROJECT_LAYOUT_STORAGE_KEY = 'agentui.project-layouts.v1'

export const WORKSPACE_PANEL_TABS = ['changes', 'files', 'terminal', 'browser', 'worktrees'] as const
export type WorkspacePanelTabId = (typeof WORKSPACE_PANEL_TABS)[number]

export interface ProjectWorkspaceLayout {
  sidebarWidth: number
  sidebarCollapsed: boolean
  focusMode: boolean
  splitRatio: number
  openThreadIds: string[]
  panelOpen: boolean
  panelWidth: number
  panelTab: WorkspacePanelTabId
  terminalDocked: boolean
}

export const DEFAULT_PROJECT_LAYOUT: ProjectWorkspaceLayout = {
  sidebarWidth: 260,
  sidebarCollapsed: false,
  focusMode: false,
  splitRatio: 0.5,
  openThreadIds: [],
  panelOpen: false,
  panelWidth: 390,
  panelTab: 'changes',
  terminalDocked: false,
}

const MIN_SIDEBAR = 200
const MAX_SIDEBAR = 420
const MIN_PANEL = 320
const MAX_PANEL = 680
const MAX_OPEN_TABS = 24

function clamp(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.round(value)))
}

function isPanelTab(value: unknown): value is WorkspacePanelTabId {
  return typeof value === 'string' && (WORKSPACE_PANEL_TABS as readonly string[]).includes(value)
}

export function layoutStorageKey(projectId: string | null | undefined): string {
  return projectId && projectId.trim() ? projectId : '__global__'
}

export function normalizeProjectLayout(value: unknown): ProjectWorkspaceLayout {
  const raw = value && typeof value === 'object' ? value as Partial<ProjectWorkspaceLayout> : {}
  const openThreadIds = Array.isArray(raw.openThreadIds)
    ? raw.openThreadIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0).slice(0, MAX_OPEN_TABS)
    : []
  const splitRatio = typeof raw.splitRatio === 'number' && Number.isFinite(raw.splitRatio)
    ? Math.min(0.7, Math.max(0.3, raw.splitRatio))
    : DEFAULT_PROJECT_LAYOUT.splitRatio
  return {
    sidebarWidth: clamp(raw.sidebarWidth, MIN_SIDEBAR, MAX_SIDEBAR, DEFAULT_PROJECT_LAYOUT.sidebarWidth),
    sidebarCollapsed: raw.sidebarCollapsed === true,
    focusMode: raw.focusMode === true,
    splitRatio,
    openThreadIds,
    panelOpen: raw.panelOpen === true,
    panelWidth: clamp(raw.panelWidth, MIN_PANEL, MAX_PANEL, DEFAULT_PROJECT_LAYOUT.panelWidth),
    panelTab: isPanelTab(raw.panelTab) ? raw.panelTab : 'changes',
    terminalDocked: raw.terminalDocked === true,
  }
}

export function readProjectLayouts(raw: string | null | undefined): Record<string, ProjectWorkspaceLayout> {
  if (!raw) return {}
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const layouts: Record<string, ProjectWorkspaceLayout> = {}
    for (const [key, value] of Object.entries(parsed)) {
      if (!key || key.length > 160) continue
      layouts[key] = normalizeProjectLayout(value)
    }
    return layouts
  } catch {
    return {}
  }
}

export function serializeProjectLayouts(layouts: Record<string, ProjectWorkspaceLayout>): string {
  const clean: Record<string, ProjectWorkspaceLayout> = {}
  for (const [key, value] of Object.entries(layouts)) {
    if (!key || key.length > 160) continue
    clean[key] = normalizeProjectLayout(value)
  }
  return JSON.stringify(clean)
}

export interface LayoutStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

export function loadProjectLayout(projectId: string | null | undefined, storage: LayoutStorage): ProjectWorkspaceLayout {
  try {
    const layouts = readProjectLayouts(storage.getItem(PROJECT_LAYOUT_STORAGE_KEY))
    return layouts[layoutStorageKey(projectId)] ?? { ...DEFAULT_PROJECT_LAYOUT, openThreadIds: [] }
  } catch {
    return { ...DEFAULT_PROJECT_LAYOUT, openThreadIds: [] }
  }
}

export function saveProjectLayout(
  projectId: string | null | undefined,
  layout: ProjectWorkspaceLayout,
  storage: LayoutStorage,
): void {
  const layouts = readProjectLayouts(storage.getItem(PROJECT_LAYOUT_STORAGE_KEY))
  layouts[layoutStorageKey(projectId)] = normalizeProjectLayout(layout)
  storage.setItem(PROJECT_LAYOUT_STORAGE_KEY, serializeProjectLayouts(layouts))
}

export function removeProjectLayout(projectId: string, storage: LayoutStorage): void {
  const layouts = readProjectLayouts(storage.getItem(PROJECT_LAYOUT_STORAGE_KEY))
  delete layouts[layoutStorageKey(projectId)]
  storage.setItem(PROJECT_LAYOUT_STORAGE_KEY, serializeProjectLayouts(layouts))
}
