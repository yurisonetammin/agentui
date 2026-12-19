export interface NavThread {
  id: string
  projectId: string
  archived?: boolean
  updatedAt?: number
}

export interface NavigationSnapshot {
  activeProjectId: string | null
  activeThreadId: string | null
  homeOpen: boolean
}

export interface NavProject {
  id: string
}

const MAX_OPEN_TABS = 24

export function selectPrimaryThread(
  threads: readonly NavThread[],
  threadId: string,
): NavigationSnapshot | null {
  const thread = threads.find((item) => item.id === threadId)
  if (!thread || thread.archived) return null
  return {
    activeProjectId: thread.projectId,
    activeThreadId: thread.id,
    homeOpen: false,
  }
}

export function openHomeNavigation(activeProjectId: string | null): NavigationSnapshot {
  return { activeProjectId, activeThreadId: null, homeOpen: true }
}

export function selectProjectNavigation(
  projectId: string,
  threads: readonly NavThread[],
  activeThreadId: string | null,
): NavigationSnapshot {
  const thread = activeThreadId ? threads.find((item) => item.id === activeThreadId) : undefined
  const keep = Boolean(thread && thread.projectId === projectId && !thread.archived)
  return {
    activeProjectId: projectId,
    activeThreadId: keep && thread ? thread.id : null,
    homeOpen: !keep,
  }
}

export function filterProjectTabs(
  openIds: readonly string[],
  threads: readonly NavThread[],
  projectId: string | null,
): string[] {
  if (!projectId) return []
  const byId = new Map(threads.map((thread) => [thread.id, thread]))
  const seen = new Set<string>()
  const out: string[] = []
  for (const id of openIds) {
    const thread = byId.get(id)
    if (!thread || thread.archived || thread.projectId !== projectId || seen.has(id)) continue
    seen.add(id)
    out.push(id)
    if (out.length >= MAX_OPEN_TABS) break
  }
  return out
}

export function fallbackAfterThreadDelete(
  threads: readonly NavThread[],
  deletedId: string,
  activeThreadId: string | null,
  activeProjectId: string | null,
): { activeThreadId: string | null; activeProjectId: string | null } {
  if (activeThreadId !== deletedId) {
    return { activeThreadId, activeProjectId }
  }
  const next = threads.find((thread) => thread.id !== deletedId && thread.projectId === activeProjectId && !thread.archived)
  return { activeProjectId, activeThreadId: next?.id ?? null }
}

export function fallbackAfterProjectRemove(
  projects: readonly NavProject[],
  threads: readonly NavThread[],
  removedProjectId: string,
  activeProjectId: string | null,
  activeThreadId: string | null,
): { activeProjectId: string | null; activeThreadId: string | null } {
  const remainingProjects = projects.filter((project) => project.id !== removedProjectId)
  let projectId = activeProjectId
  if (!projectId || projectId === removedProjectId || !remainingProjects.some((project) => project.id === projectId)) {
    projectId = remainingProjects[0]?.id ?? null
  }
  const thread = threads.find((item) => item.id === activeThreadId && item.projectId !== removedProjectId)
  const threadOk = Boolean(thread && projectId && thread.projectId === projectId && !thread.archived)
  return {
    activeProjectId: projectId,
    activeThreadId: threadOk && thread ? thread.id : null,
  }
}

export function continueThreadForProject<T extends NavThread>(threads: readonly T[], projectId: string | null): T | null {
  if (!projectId) return null
  const candidates = threads
    .filter((thread) => thread.projectId === projectId && !thread.archived)
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
  return candidates[0] ?? null
}
