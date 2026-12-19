/** Horizontal layout for the workbench. Preferences stay intact; only the live allocation changes. */

export const NARROW_BREAKPOINT = 1100
export const MIN_PRIMARY_PANE = 280
export const MIN_SPLIT_PANE = 260
export const SPLIT_DIVIDER = 6
export const MIN_SPLIT_PAIR = MIN_PRIMARY_PANE + SPLIT_DIVIDER + MIN_SPLIT_PANE
export const COLLAPSED_SIDEBAR_WIDTH = 72

export interface WorkbenchMeasureInput {
  /** Width of the area that contains the sidebar and the work surface. */
  containerWidth: number
  sidebarWidth: number
  sidebarCollapsed: boolean
  panelOpen: boolean
  panelWidth: number
  /** Narrow layouts float the tool panel, so it does not consume a column. */
  panelOverlays: boolean
  splitRequested: boolean
  splitRatio: number
}

export interface WorkbenchMeasure {
  narrow: boolean
  contentWidth: number
  splitActive: boolean
  reviewMode: boolean
  panelConsumesWidth: boolean
  primaryWidth: number
  splitWidth: number
  dividerWidth: number
  /** Ratio used for this frame. The stored preference is left unchanged. */
  appliedRatio: number
}

export function isNarrowContainer(width: number): boolean {
  return width < NARROW_BREAKPOINT
}

/** Two sessions need this much of the main column. A docked review panel already shrinks that column. */
export function sessionPaneNeedsReview(sessionPaneWidth: number): boolean {
  return sessionPaneWidth > 0 && sessionPaneWidth < MIN_SPLIT_PAIR
}

export function measureWorkbench(input: WorkbenchMeasureInput): WorkbenchMeasure {
  const narrow = isNarrowContainer(input.containerWidth)
  const sidebar = input.sidebarCollapsed
    ? COLLAPSED_SIDEBAR_WIDTH
    : Math.max(0, input.sidebarWidth)
  const panelConsumesWidth = input.panelOpen && !input.panelOverlays && !narrow
  const panelWidth = panelConsumesWidth ? Math.max(0, input.panelWidth) : 0
  const contentWidth = Math.max(0, input.containerWidth - sidebar - panelWidth)
  const splitActive = input.splitRequested && contentWidth >= MIN_SPLIT_PAIR
  const reviewMode = input.splitRequested && !splitActive
  let appliedRatio = clampRatio(input.splitRatio)
  let primaryWidth = contentWidth
  let splitWidth = 0
  let dividerWidth = 0
  if (splitActive) {
    dividerWidth = SPLIT_DIVIDER
    const available = contentWidth - dividerWidth
    const minRatio = MIN_PRIMARY_PANE / available
    const maxRatio = (available - MIN_SPLIT_PANE) / available
    appliedRatio = Math.min(maxRatio, Math.max(minRatio, appliedRatio))
    primaryWidth = Math.floor(available * appliedRatio)
    splitWidth = available - primaryWidth
    if (primaryWidth < MIN_PRIMARY_PANE) {
      primaryWidth = MIN_PRIMARY_PANE
      splitWidth = available - primaryWidth
    }
    if (splitWidth < MIN_SPLIT_PANE) {
      splitWidth = MIN_SPLIT_PANE
      primaryWidth = available - splitWidth
    }
  }
  return {
    narrow,
    contentWidth,
    splitActive,
    reviewMode,
    panelConsumesWidth,
    primaryWidth,
    splitWidth,
    dividerWidth,
    appliedRatio,
  }
}

function clampRatio(value: number): number {
  if (!Number.isFinite(value)) return 0.5
  return Math.min(0.7, Math.max(0.3, value))
}
