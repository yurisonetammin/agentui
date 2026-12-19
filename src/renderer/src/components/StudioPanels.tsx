import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { errorText } from './SettingsControls'
import { WORKFLOW_TEMPLATES, renderWorkflowTemplate } from '@shared/workflow-templates'
import { isMemoryKind, memoryPreview, type MemoryKind, type ProjectMemory } from '@shared/project-memory'
import { decideVerificationRun } from '@shared/verification'
import { describeDirtyBaseline } from '@shared/compare-plan'
import type { HarnessId, ModelCatalogResult, SendReceipt, ThinkingLevel } from '@shared/types'
import type {
  AdoptOutcome,
  AdoptPreview,
  CheckpointCaptureOutcome,
  CheckpointDetailView,
  CheckpointListView,
  CleanupPreview,
  CompareLanesView,
  ComparePreviewView,
  MemoryUpdateView,
  MemoryView,
  PendingOpView,
  RetentionPolicyView,
  RestorePreview,
  RestoreTextPreview,
  RunStepsOutcome,
  VerificationEvent,
  VerificationResultView,
  VerificationRunningView,
  VerificationSnapshot,
} from '@shared/studio-contract'
import type { CompareRecord } from '@shared/compare-plan'

export type StudioSection = 'verify' | 'memory' | 'template' | 'checkpoint' | 'compare'

const SECTION_TITLES: Record<StudioSection, string> = {
  verify: '项目验证',
  memory: '项目记忆',
  template: '工作流模板',
  checkpoint: '回合检查点',
  compare: '多引擎对比',
}

const REFRESH_EVENTS: VerificationEvent['type'][] = ['started', 'finished', 'step', 'config']

function asProjectMemories(records: readonly MemoryView[]): ProjectMemory[] {
  return records.filter((record) => isMemoryKind(record.kind)).map((record) => ({ ...record, kind: record.kind as MemoryKind, source: record.source ?? '未提供' }))
}

function focusable(root: HTMLElement | null): HTMLElement[] {
  if (!root) return []
  return Array.from(root.querySelectorAll<HTMLElement>(
    'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
  )).filter((element) => element.offsetParent !== null || element === document.activeElement)
}

function formatTime(at: number | null | undefined): string {
  if (!at) return '未提供'
  return new Date(at).toLocaleString('zh-CN', { hour12: false })
}

export function StudioPanels({
  section,
  projectId,
  projectPath,
  harnesses,
  onClose,
  catalogs,
  onOpenThread,
  onDraft,
  onCreateThread,
  onSeedDraft,
  onSendPrompt,
}: {
  section: StudioSection
  projectId: string
  projectPath: string
  harnesses: HarnessId[]
  onClose: () => void
  catalogs: Partial<Record<HarnessId, ModelCatalogResult>>
  onOpenThread: (id: string) => void
  onDraft: (text: string, engine?: HarnessId) => void
  onCreateThread: (cwd: string, harness: HarnessId, options?: { thinkingLevel?: ThinkingLevel; modelId?: string; modelProvider?: string }) => Promise<string>
  onSeedDraft?: (threadId: string, text: string) => void
  onSendPrompt?: (threadId: string, message: string) => Promise<SendReceipt>
}) {
  const dialogRef = useRef<HTMLElement>(null)
  const closeRef = useRef<HTMLButtonElement>(null)
  const openerRef = useRef<HTMLElement | null>(null)
  const [message, setMessage] = useState<{ text: string; tone: 'ok' | 'error' } | null>(null)
  const note = useCallback((text: string, tone: 'ok' | 'error' = 'ok') => setMessage({ text, tone }), [])

  // The element that opened the dialog gets focus back when it closes (never BODY).
  useEffect(() => {
    openerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const timer = window.setTimeout(() => closeRef.current?.focus(), 0)
    return () => {
      window.clearTimeout(timer)
      const opener = openerRef.current
      if (opener && document.contains(opener) && typeof opener.focus === 'function') opener.focus()
    }
  }, [])

  useEffect(() => { setMessage(null) }, [section, projectId])

  // ── verification ────────────────────────────────────────────────────────
  const [verify, setVerify] = useState<VerificationSnapshot | null>(null)
  const [steps, setSteps] = useState<{ id: string; name: string; command: string }[]>([])
  const [verifyBusy, setVerifyBusy] = useState(false)
  const [verifyDirty, setVerifyDirty] = useState(false)

  const verifySeq = useRef(0)
  const dirtySteps = useRef(false)
  dirtySteps.current = verifyDirty

  // ── memory ──────────────────────────────────────────────────────────────
  const [memories, setMemories] = useState<MemoryView[]>([])
  const [enabledIds, setEnabledIds] = useState<string[]>([])
  const [selectedMemoryIds, setSelectedMemoryIds] = useState<string[]>([])
  const [memoryBusy, setMemoryBusy] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [body, setBody] = useState('')
  const [kind, setKind] = useState<MemoryKind>('convention')
  const [source, setSource] = useState('手动')
  const [memoryLoadError, setMemoryLoadError] = useState<string | null>(null)

  // ── template ────────────────────────────────────────────────────────────
  const [templateId, setTemplateId] = useState(WORKFLOW_TEMPLATES[0]!.id)
  const [templateBodies, setTemplateBodies] = useState<Record<string, string>>({})
  const [templateSaved, setTemplateSaved] = useState<Record<string, string>>({})
  const [valuesByTemplate, setValuesByTemplate] = useState<Record<string, Record<string, string>>>({})
  const [finalByTemplate, setFinalByTemplate] = useState<Record<string, string>>({})
  const [templateEngine, setTemplateEngine] = useState<HarnessId | ''>('')
  const [templateIncludeMemory, setTemplateIncludeMemory] = useState(false)
  const [templateMemoryChoice, setTemplateMemoryChoice] = useState<string[]>([])
  const [templateMemoryTouched, setTemplateMemoryTouched] = useState(false)
  const [templateMemorySel, setTemplateMemorySel] = useState<MemoryView[]>([])

  // ── checkpoint ──────────────────────────────────────────────────────────
  const [checkpointPolicy, setCheckpointPolicy] = useState<RetentionPolicyView | null>(null)
  const [checkpointList, setCheckpointList] = useState<CheckpointListView[]>([])
  const [checkpointDetail, setCheckpointDetail] = useState<CheckpointDetailView | null>(null)
  const [checkpointPolicyBusy, setCheckpointPolicyBusy] = useState(false)
  const [pickedFiles, setPickedFiles] = useState<Record<string, string[]>>({})
  const [restorePreview, setRestorePreview] = useState<RestorePreview | null>(null)
  const textRequest = useRef(0)
  const [diffText, setDiffText] = useState<RestoreTextPreview | null>(null)
  const [lastRestore, setLastRestore] = useState<Record<string, string>>({})
  const [confirmDeletes, setConfirmDeletes] = useState<string[]>([])
  const [pendingOps, setPendingOps] = useState<PendingOpView[]>([])

  // ── compare ─────────────────────────────────────────────────────────────
  const [task, setTask] = useState('')
  const [engines, setEngines] = useState<[string, string]>([harnesses[0] ?? 'pi', harnesses[1] ?? 'omp'])
  const [models, setModels] = useState<Record<number, string>>({})
  const [selectedChecks, setSelectedChecks] = useState<string[]>([])
  const [laneBusy, setLaneBusy] = useState<string[]>([])
  const [laneThinking, setLaneThinking] = useState<[ThinkingLevel, ThinkingLevel]>(['off', 'off'])
  const [preview, setPreview] = useState<ComparePreviewView | null>(null)
  const [dirtyNote, setDirtyNote] = useState('')
  const [comparisons, setComparisons] = useState<CompareRecord[]>([])
  const [laneView, setLaneView] = useState<CompareLanesView | null>(null)
  const [adoptPlan, setAdoptPlan] = useState<(AdoptPreview & { engine: string }) | null>(null)
  const [adoptDeletes, setAdoptDeletes] = useState<string[]>([])
  const [cleanupPlan, setCleanupPlan] = useState<CleanupPreview | null>(null)
  const [starting, setStarting] = useState(false)
  const startingRef = useRef(false)
  const planSeq = useRef(0)
  const [planning, setPlanning] = useState(false)
  const [writing, setWriting] = useState(false)
  const pendingWrite = useRef(false)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  const readyKey = harnesses.join(',')
  useEffect(() => {
    if (harnesses.length < 2) return
    setEngines((current) => {
      const first = (harnesses as string[]).includes(current[0]) ? current[0] : harnesses[0]!
      const fallback = harnesses.find((id) => id !== first) ?? current[1]
      const second = current[1] !== first && (harnesses as string[]).includes(current[1]) ? current[1] : fallback
      return first === current[0] && second === current[1] ? current : [first, second]
    })
  }, [readyKey, harnesses])
  useEffect(() => {
    setTemplateEngine((current) => current && !harnesses.includes(current) ? '' : current)
  }, [harnesses])

  // Refresh the visible panel; failures stay local and never blank the whole page.
  const refreshVerify = useCallback(async () => {
    const seq = ++verifySeq.current
    try {
      const snapshot = await window.agentui.studioVerification(projectId)
      if (seq !== verifySeq.current || !mounted.current) return
      setVerify(snapshot)
      if (!dirtySteps.current) setSteps(snapshot.config.steps.map(({ id, name, command }) => ({ id, name, command })))
    } catch (error) {
      note(errorText(error), 'error')
    }
  }, [projectId, note])

  const refreshMemories = useCallback(async (): Promise<{ records: MemoryView[]; enabledIds: string[] } | null> => {
    try {
      const view = await window.agentui.studioMemories(projectId)
      setMemories(view.records)
      setEnabledIds(view.enabledIds)
      setSelectedMemoryIds((prev) => {
        // Only enabled records can stay selected; a disabled/removed one is dropped immediately.
        const valid = prev.filter((id) => view.enabledIds.includes(id))
        return valid
      })
      setMemoryLoadError(null)
      return view
    } catch (error) {
      const text = errorText(error)
      setMemoryLoadError(text)
      note(text, 'error')
      return null
    }
  }, [projectId, note])

  const refreshCheckpoints = useCallback(async () => {
    try {
      const [policy, list, ops] = await Promise.all([
        window.agentui.studioCheckpointPolicy(projectId),
        window.agentui.studioListCheckpoints(projectId),
        window.agentui.studioPendingOps(projectId),
      ])
      setCheckpointPolicy(policy)
      setCheckpointList(list)
      setPendingOps(ops)
    } catch (error) {
      note(errorText(error), 'error')
    }
  }, [projectId, note])

  const refreshComparisons = useCallback(async () => {
    try {
      setComparisons(await window.agentui.studioComparisons(projectId))
    } catch (error) {
      note(errorText(error), 'error')
    }
  }, [projectId, note])

  useEffect(() => {
    if (section === 'verify' || section === 'template' || section === 'compare') void refreshVerify()
    if (section === 'checkpoint') void refreshCheckpoints()
    if (section === 'compare') void refreshComparisons()
    if (section === 'memory') void refreshMemories()
  }, [section, projectId, refreshVerify, refreshCheckpoints, refreshComparisons, refreshMemories])

  // Verification live events: update the list/running without reopening or switching panels.
  useEffect(() => {
    if (section !== 'verify') return
    return window.agentui.onStudioVerificationEvent((event) => {
      if (!REFRESH_EVENTS.includes(event.type)) return
      if (event.type === 'config') {
        if (event.projectId === projectId) void refreshVerify()
        return
      }
      if (event.type === 'started') {
        if (event.projectId !== projectId) return
        ++verifySeq.current
        setVerify((current) => current ? {
          ...current,
          running: [...current.running.filter((run) => run.runId !== event.runId), {
            runId: event.runId, stepId: event.stepId, name: event.name, command: event.command, startedAt: event.startedAt,
          }],
        } : current)
        return
      }
      if (event.type === 'finished') {
        if (event.result.projectId !== projectId) return
        ++verifySeq.current
        setMessage((current) => current?.text.startsWith('已开始运行') ? {
          text: `${event.result.name} · ${event.result.summary}`, tone: event.result.status === 'passed' ? 'ok' : 'error',
        } : current)
        setVerify((current) => current ? {
          ...current,
          running: current.running.filter((run) => run.runId !== event.result.id),
          results: [event.result, ...current.results.filter((row) => row.id !== event.result.id)].slice(0, 200),
        } : current)
        return
      }
      if (event.type === 'step') {
        // Group progress: refresh the summary and running rows so queue state stays truthful.
        void refreshVerify()
      }
    })
  }, [section, projectId, refreshVerify])

  // Template: saved body + variables for the chosen template only, isolated by id.
  useEffect(() => {
    if (section !== 'template') return
    let cancelled = false
    const current = WORKFLOW_TEMPLATES.find((item) => item.id === templateId) ?? WORKFLOW_TEMPLATES[0]!
    void Promise.all([
      window.agentui.studioTemplateBody(current.id),
      window.agentui.studioTemplateVariables(current.id),
    ]).then(([saved, vars]) => {
      if (cancelled) return
      setTemplateBodies((prev) => ({ ...prev, [current.id]: prev[current.id] ?? saved ?? current.body }))
      setTemplateSaved((prev) => ({ ...prev, [current.id]: saved ?? '' }))
      setValuesByTemplate((prev) => ({ ...prev, [current.id]: prev[current.id] ?? vars }))
    }).catch((error: unknown) => { if (!cancelled) note(errorText(error), 'error') })
    return () => { cancelled = true }
  }, [section, templateId, projectId, note])

  // Cold-open template panel: read memories of the project so the first checkbox choice is real.
  useEffect(() => {
    if (section !== 'template') return
    let cancelled = false
    void window.agentui.studioMemories(projectId).then((view) => {
      if (cancelled) return
      const usable = view.records.filter((record) => !record.candidate && view.enabledIds.includes(record.id))
      setTemplateMemorySel(usable)
      setTemplateMemoryTouched(false)
      setTemplateMemoryChoice((prev) => {
        const valid = prev.filter((id) => usable.some((record) => record.id === id))
        return valid.length ? valid : usable.map((record) => record.id)
      })
    }).catch((error: unknown) => { if (!cancelled) note(errorText(error), 'error') })
    return () => { cancelled = true }
  }, [section, projectId, note])

  const template = WORKFLOW_TEMPLATES.find((item) => item.id === templateId) ?? WORKFLOW_TEMPLATES[0]!
  const templateBody = templateBodies[template.id] ?? template.body
  const templateValues = valuesByTemplate[template.id] ?? {}
  const rendered = useMemo(() => renderWorkflowTemplate({ ...template, body: templateBody || template.body }, templateValues), [template, templateBody, templateValues])
  const finalPreview = finalByTemplate[template.id] ?? rendered.text

  const closeDialog = () => {
    if (pendingWrite.current || startingRef.current || verifyBusy || memoryBusy || checkpointPolicyBusy) return
    if (section === 'verify' && verifyDirty && !window.confirm('验证步骤尚未保存。放弃这些修改并关闭？')) return
    if (section === 'memory' && body.trim() && !window.confirm('记忆正文尚未保存。放弃修改并关闭？')) return
    if (section === 'template' && WORKFLOW_TEMPLATES.some(item =>
      templateBodies[item.id] !== undefined && templateBodies[item.id] !== (templateSaved[item.id] || item.body))) {
      if (!window.confirm('这份模板正文还没保存，确定关闭并放弃修改？')) return
    }
    onClose()
  }

  const closeDialogRef = useRef(closeDialog)
  closeDialogRef.current = closeDialog

  // Document-level Escape / Tab cycling: a disabled control (e.g. while saving) can move focus to
  // BODY, and the dialog must still close and keep keyboard focus inside itself.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        closeDialogRef.current()
        return
      }
      if (event.key !== 'Tab') return
      const items = focusable(dialogRef.current)
      if (!items.length) return
      const first = items[0]!
      const last = items[items.length - 1]!
      const active = document.activeElement
      if (!dialogRef.current || !active || !dialogRef.current.contains(active)) {
        event.preventDefault()
        ;(event.shiftKey ? last : first).focus()
        return
      }
      if (event.shiftKey && active === first) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && active === last) {
        event.preventDefault()
        first.focus()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [])

  // ── verification handlers ───────────────────────────────────────────────
  async function runVerifyAction(action: () => Promise<void>) {
    if (verifyBusy) return
    setVerifyBusy(true)
    try {
      await action()
    } catch (error) {
      note(errorText(error), 'error')
    } finally {
      setVerifyBusy(false)
    }
  }

  function updateStep(id: string, patch: Partial<{ name: string; command: string }>) {
    setVerifyDirty(true)
    setSteps((prev) => prev.map((step) => (step.id === id ? { ...step, ...patch } : step)))
  }

  function moveStep(index: number, delta: number) {
    setSteps((prev) => {
      const target = index + delta
      if (target < 0 || target >= prev.length) return prev
      const next = [...prev]
      const [item] = next.splice(index, 1)
      next.splice(target, 0, item!)
      return next
    })
    setVerifyDirty(true)
  }

  async function runOne(step: { id: string; name: string; command: string }) {
    const decision = decideVerificationRun({ command: step.command, automatic: false, preset: verify?.config.preset === 'readonly' ? 'readonly' : 'approval' })
    const high = decision.level === 'high'
    if (high && !window.confirm(['仅确认本次高风险命令？', projectPath, step.command, decision.reason].join('\n'))) return
    const outcome = await window.agentui.studioRunVerification({
      projectId, cwd: projectPath, stepId: step.id, expectedCommand: step.command,
      acknowledgedHighRisk: high, acknowledgedCommand: high ? step.command : null,
    })
    note(outcome.started ? '已开始运行「' + step.name + '」' : (outcome.reason || '没有运行'), outcome.started ? 'ok' : 'error')
  }

  async function saveSteps(enabled: boolean, approve: boolean): Promise<VerificationSnapshot | null> {
    const snapshot = await window.agentui.studioSaveVerification(projectId, steps, enabled, approve, projectPath)
    ++verifySeq.current
    setVerify(snapshot)
    setVerifyDirty(false)
    setSteps(snapshot.config.steps.map((step) => ({ id: step.id, name: step.name, command: step.command })))
    return snapshot
  }

  // ── memory handlers ─────────────────────────────────────────────────────
  async function runMemoryAction(action: () => Promise<void>) {
    if (memoryBusy) return
    setMemoryBusy(true)
    try {
      await action()
    } catch (error) {
      note(errorText(error), 'error')
    } finally {
      setMemoryBusy(false)
    }
  }

  function applyMemoryUpdate(update: MemoryUpdateView) {
    setMemories((prev) => prev.map((row) => (row.id === update.record.id ? update.record : row)))
    setEnabledIds(update.enabledIds)
    setSelectedMemoryIds((prev) => prev.filter((id) => update.enabledIds.includes(id)))
  }

  const checkedMemory = useMemo(
    () => memories.filter((item) => enabledIds.includes(item.id) && !item.candidate && selectedMemoryIds.includes(item.id)),
    [memories, enabledIds, selectedMemoryIds],
  )

  // ── template handlers ───────────────────────────────────────────────────
  function setTemplateValue(name: string, value: string) {
    setValuesByTemplate((prev) => ({ ...prev, [template.id]: { ...(prev[template.id] ?? {}), [name]: value } }))
    setFinalByTemplate((prev) => {
      const next = { ...prev }
      delete next[template.id]
      return next
    })
  }

  function chooseTemplateEngine(engine: string) {
    setTemplateEngine(engine as HarnessId | '')
    setFinalByTemplate((prev) => {
      const next = { ...prev }
      delete next[template.id]
      return next
    })
  }

  const checks = (verify?.config.steps ?? []).filter((step) => selectedChecks.includes(step.id))
  const validationPlan = checks.length ? `\n\n计划验证（仅列出名称，由用户单独运行）：${checks.map((step) => step.name).join('、')}` : ''
  const planControls = <fieldset className="studio-checks">
    <legend>{section === 'compare' ? '两路共用的验证计划' : '验证计划'}</legend>
    {!verify?.config.steps.length && <span>这个项目还没有保存验证步骤，可以先准备普通草稿。</span>}
    {verify?.config.steps.map((step) => <label key={step.id}>
      <input type="checkbox" checked={selectedChecks.includes(step.id)} onChange={(event) => {
        setSelectedChecks(event.target.checked ? [...selectedChecks, step.id] : selectedChecks.filter(id => id !== step.id))
        setPreview(null)
      }} />{step.name} · <code>{step.command}</code>
    </label>)}
    {checks.length > 0 && <>
      <p>草稿只附步骤名。下面的按钮独立运行项目目录里的已保存命令，方案工作树不会执行。</p>
      <button type="button" className="btn-small" disabled={verifyBusy} onClick={() => void runVerifyAction(async () => {
        if (!verify || !window.confirm(['只在以下目录运行勾选的命令？', projectPath, ...checks.map(step => step.command)].join('\n'))) return
        const result = await window.agentui.studioRunSavedSteps({
          projectId, cwd: projectPath, selectedIds: checks.map(step => step.id),
          commands: verify.config.steps.map(({ id, command }) => ({ id, command })),
        })
        note(result.reason || result.steps.map(step => `${step.name} · ${step.status}`).join('，'), result.ok ? 'ok' : 'error')
      })}>运行勾选的验证步骤</button>
    </>}
  </fieldset>

  function insertTemplateDraft() {
    if (rendered.missing.length > 0) {
      note(`还缺：${rendered.missing.join('、')}`, 'error')
      return
    }
    const chosen = templateMemorySel.filter((record) => enabledIds.includes(record.id) || templateMemoryChoice.includes(record.id))
    // Re-read the effective set before inserting: a memory disabled while the template was open is never carried.
    void window.agentui.studioMemories(projectId).then((view) => {
      const active = view.records.filter((record) => !record.candidate && view.enabledIds.includes(record.id) && templateMemoryChoice.includes(record.id))
      const memory = templateIncludeMemory && active.length ? memoryPreview(asProjectMemories(active)).text : ''
      if (templateIncludeMemory && (active.length !== chosen.length || active.some(record => !chosen.some(item => item.id === record.id && item.body === record.body)))) {
        note('选择的记忆已变更或停用，请重新核对后再插入', 'error')
        setTemplateMemorySel(view.records.filter(record => !record.candidate && view.enabledIds.includes(record.id)))
        setTemplateMemoryChoice(active.map(record => record.id))
        return
      }
      const text = memory ? `${finalPreview}\n\n${memory}` : finalPreview
      if (!text.trim()) {
        note('没有可放入草稿的内容', 'error')
        return
      }
      if (!mounted.current) return
      if (templateEngine && !harnesses.includes(templateEngine)) {
        note('目标引擎已不可用，请重新选择', 'error')
        return
      }
      onDraft(text + validationPlan, templateEngine || undefined)
      onClose()
    }).catch((error: unknown) => note(errorText(error), 'error'))
  }

  // ── checkpoint handlers ─────────────────────────────────────────────────
  function viewCheckpointFile(id: string, path: string) {
    const request = ++textRequest.current
    const plan = planSeq.current
    void window.agentui.studioCheckpointEntryPreview(id, projectId, path).then(value => {
      if (request === textRequest.current && plan === planSeq.current) setDiffText(value)
    }).catch(error => {
      if (request === textRequest.current && plan === planSeq.current) note(errorText(error), 'error')
    })
  }

  async function openCheckpoint(id: string) {
    const seq = ++planSeq.current
    setPlanning(false)
    setDiffText(null)
    try {
      const detail = await window.agentui.studioCheckpointDetail(id, projectId)
      if (seq !== planSeq.current) return
      setCheckpointDetail(detail)
      setRestorePreview(null)
      setConfirmDeletes([])
      setPickedFiles((prev) => ({ ...prev, [id]: prev[id] ?? detail.files.map((file) => file.path) }))
    } catch (error) {
      note(errorText(error), 'error')
    }
  }

  async function writeOnce(action: () => Promise<void>) {
    if (pendingWrite.current || planning) return
    pendingWrite.current = true
    setWriting(true)
    try { await action() } catch (error) { note(errorText(error), 'error') }
    finally { pendingWrite.current = false; setWriting(false) }
  }

  async function previewRestore(id: string, allowed: string[] = []) {
    const seq = ++planSeq.current
    setPlanning(true)
    setDiffText(null)
    const selected = pickedFiles[id] ?? checkpointDetail?.files.map((file) => file.path) ?? []
    try {
      const plan = await window.agentui.studioPreviewRestore({ projectId, id, selected, confirmDeletes: allowed })
      if (seq !== planSeq.current) return
      setRestorePreview(plan)
      setConfirmDeletes(allowed.filter(path => plan.deletes.includes(path)))
      note(plan.readOnlyReason ? `只能查看：${plan.readOnlyReason}` : `将恢复 ${plan.counts.restore} 个、删除 ${plan.counts.delete} 个、跳过 ${plan.counts.none} 个、冲突 ${plan.counts.blocked} 个。`, plan.readOnlyReason ? 'error' : 'ok')
    } catch (error) {
      if (seq === planSeq.current) { setRestorePreview(null); note(errorText(error), 'error') }
    } finally {
      if (seq === planSeq.current) setPlanning(false)
    }
  }

  async function executeRestore() {
    if (!restorePreview) return
    const selected = pickedFiles[restorePreview.id] ?? []
    try {
      const outcome = await window.agentui.studioRestoreCheckpoint({ projectId, id: restorePreview.id, selected, token: restorePreview.token, confirmDeletes })
      if (outcome.ok && outcome.opId) setLastRestore(prev => ({ ...prev, [restorePreview.id]: outcome.opId! }))
      note(outcome.ok ? `已恢复 ${outcome.results.filter((row) => row.status === 'done').length} 个文件` : (outcome.reason || '恢复没有完成'), outcome.ok ? 'ok' : 'error')
      setRestorePreview(null)
      await refreshCheckpoints()
    } catch (error) {
      note(errorText(error), 'error')
      await refreshCheckpoints()
    }
  }

  // ── compare handlers ────────────────────────────────────────────────────
  async function previewBaseline() {
    try {
      const next = await window.agentui.studioPreviewComparison({ projectId, cwd: projectPath, task: task + validationPlan, engines })
      setPreview(next)
      setDirtyNote(describeDirtyBaseline(next.dirtyPaths))
      note(`基线已锁定为 ${next.baseline.slice(0, 8)}。确认后才会创建工作树。`)
    } catch (error) {
      note(errorText(error), 'error')
    }
  }

  async function startComparison(mode: 'draft' | 'run') {
    if (startingRef.current || !preview || !task.trim()) return
    if (engines[0] === engines[1] || !engines.every(engine => harnesses.includes(engine as HarnessId))) {
      setPreview(null)
      note('引擎状态已变化，请重新预览', 'error')
      return
    }
    if (engines.some((engine, i) => models[i] && !catalogs[engine as HarnessId]?.models.some(m => JSON.stringify([m.provider, m.id]) === models[i]))) {
      note('所选模型已不可用，请重新选择', 'error')
      return
    }
    if (mode === 'run' && !onSendPrompt) return
    if (mode === 'run' && !window.confirm(`启动运行会把同一任务发给 ${engines[0]} 和 ${engines[1]}。请确认这两个引擎可以接收任务。`)) return
    startingRef.current = true
    setStarting(true)
    try {
      const record = await window.agentui.studioStartComparison({
        projectId, cwd: projectPath, task: task + validationPlan, engines, baseline: preview.baseline, previewToken: preview.token,
      })
      setDirtyNote(describeDirtyBaseline(record.dirtyPaths))
      const createdThreads: { lane: typeof record.worktrees[number]; threadId: string }[] = []
      for (const lane of record.worktrees) {
        if (!lane.path) continue
        const index = record.engines.indexOf(lane.engine)
        const engine = lane.engine as HarnessId
        const model = catalogs[engine]?.models.find(m => JSON.stringify([m.provider, m.id]) === models[index])
        const threadId = await onCreateThread(lane.path, engine, {
          thinkingLevel: laneThinking[index === 1 ? 1 : 0],
          modelProvider: model?.provider, modelId: model?.id,
        })
        await window.agentui.studioAttachComparison(record.id, lane.engine, threadId)
        createdThreads.push({ lane, threadId })
      }
      if (mode === 'draft') {
        for (const item of createdThreads) onSeedDraft?.(item.threadId, task + validationPlan)
        note('只准备了草稿，没有发送任务。采用前主工作区不会被改写。')
      } else {
        const results = await Promise.allSettled(createdThreads.map((item) => onSendPrompt!(item.threadId, task + validationPlan)))
        const failed = results.flatMap((result, index) => result.status === 'rejected'
          ? [`${createdThreads[index]?.lane.engine}：${errorText(result.reason)}`] : [])
        if (failed.length) note('以下方案没有送达，请单独重试。' + failed.join('，'), 'error')
        else note('两路都已被要求接收同一任务。采用前主工作区不会被改写。')
      }
      setPreview(null)
      await refreshComparisons()
    } catch (error) {
      note(errorText(error), 'error')
    } finally {
      startingRef.current = false
      setStarting(false)
    }
  }

  async function viewLanes(id: string) {
    try {
      setLaneView(await window.agentui.studioCompareLanes(id))
      setAdoptPlan(null)
      setCleanupPlan(null)
    } catch (error) {
      note(errorText(error), 'error')
    }
  }

  async function planAdoptionFor(comparisonId: string, engine: string, allowed: string[] = []) {
    const seq = ++planSeq.current
    setPlanning(true)
    try {
      const plan = await window.agentui.studioPlanAdoption({ projectId, comparisonId, engine, confirmDeletes: allowed })
      if (seq !== planSeq.current) return
      setAdoptPlan({ ...plan, engine })
      setAdoptDeletes(allowed.filter(path => plan.deletes.includes(path)))
      note(plan.readOnlyReason ? `不能采用：${plan.readOnlyReason}` : `计划写入 ${plan.counts.write} 个、删除 ${plan.counts.delete} 个、冲突 ${plan.counts.blocked} 个。`, plan.readOnlyReason ? 'error' : 'ok')
    } catch (error) {
      if (seq === planSeq.current) { setAdoptPlan(null); note(errorText(error), 'error') }
    } finally {
      if (seq === planSeq.current) setPlanning(false)
    }
  }

  async function controlLane(id: string, action: 'stop' | 'retry') {
    if (!laneView || laneBusy.includes(id)) return
    setLaneBusy((ids) => [...ids, id])
    try {
      if (action === 'stop') await window.agentui.terminateTask(id)
      else await window.agentui.retryLastPrompt(id)
      note(action === 'stop' ? '该路进程已停止' : '已向该路重发上一条请求')
      await viewLanes(laneView.id)
    } catch (error) {
      note(errorText(error), 'error')
    } finally {
      setLaneBusy((ids) => ids.filter(item => item !== id))
    }
  }

  async function adoptNow() {
    if (!adoptPlan) return
    try {
      const outcome: AdoptOutcome = await window.agentui.studioAdoptComparison({
        projectId, comparisonId: adoptPlan.comparisonId, engine: adoptPlan.engine, token: adoptPlan.token, confirmDeletes: adoptDeletes,
      })
      note(outcome.ok
        ? `已采用 ${adoptPlan.engine}${outcome.verification === 'started' ? '，目标目录已开始重新验证' : outcome.verification === 'pending-authorization' ? '，目标验证待重新授权' : '，目标尚未配置验证'}`
        : (outcome.reason || '没有采用'), outcome.ok ? 'ok' : 'error')
      if (outcome.ok) setAdoptPlan(null)
      await refreshComparisons()
      if (laneView) await viewLanes(laneView.id)
    } catch (error) {
      note(errorText(error), 'error')
      await refreshComparisons()
    }
  }

  return (
    <div className="modal-backdrop" onClick={closeDialog}>
      <section
        className="agent-hub"
        role="dialog"
        aria-modal="true"
        aria-label={SECTION_TITLES[section]}
        ref={dialogRef}
        onClick={(event) => event.stopPropagation()}
      >
        <p>项目目录 {projectPath}</p>
        <header className="agent-hub-header">
          <h2>{SECTION_TITLES[section]}</h2>
          <button type="button" className="btn-small" ref={closeRef} onClick={closeDialog}>关闭</button>
        </header>
        {message && <p className={message.tone === 'error' ? 'msg-notice error' : 'msg-notice'} role="status">{message.text}</p>}

        {section === 'verify' && (
          <div>
            <p>命令由工作台直接执行。Agent 审批管不到这些命令。默认只手动运行。</p>
            {!verify && <p>正在读取验证配置…</p>}
            {verify && (
              <p>
                自动验证：{verify.config.enabled ? '已启用' : '未启用'}
                {verify.config.approvalCurrent ? '（授权有效）' : '（需要重新确认）'}
                {verify.config.approvalNote ? ` · ${verify.config.approvalNote}` : ''}
                {verifyDirty ? ' · 有未保存修改' : ' · 已保存'}
              </p>
            )}
            <fieldset disabled={verifyBusy} style={{ padding: 0, margin: 0, minWidth: 0, border: 'none' }}>
            {steps.map((step, index) => (
              <div key={step.id} style={{ display: 'grid', gap: 4, marginBottom: 8 }}>
                <input value={step.name} aria-label={`步骤名称 ${index + 1}`} onChange={(event) => updateStep(step.id, { name: event.target.value })} />
                <input value={step.command} aria-label={`步骤命令 ${index + 1}`} onChange={(event) => updateStep(step.id, { command: event.target.value })} />
                <div>
                  <button type="button" className="btn-small" aria-label={`上移步骤 ${index + 1}`} disabled={index === 0} onClick={() => moveStep(index, -1)}>上移</button>
                  <button type="button" className="btn-small" aria-label={`下移步骤 ${index + 1}`} disabled={index === steps.length - 1} onClick={() => moveStep(index, 1)}>下移</button>
                  <button type="button" className="btn-small" aria-label={`删除步骤 ${index + 1}`} onClick={() => { setSteps((prev) => prev.filter((item) => item.id !== step.id)); setVerifyDirty(true) }}>删除</button>
                  <button type="button" className="btn-small" disabled={verifyBusy || verifyDirty} title={verifyDirty ? '先保存再运行' : undefined} onClick={() => void runVerifyAction(() => runOne(step))}>运行此步</button>
                </div>
              </div>
            ))}
            <button type="button" className="btn-small" onClick={() => { setSteps((prev) => [...prev, { id: `step-${Date.now()}`, name: '检查', command: '' }]); setVerifyDirty(true) }}>添加步骤</button>
            </fieldset>
            <button type="button" className="btn-small" disabled={verifyBusy} onClick={() => void runVerifyAction(async () => {
              const saved = await saveSteps(verify?.config.enabled === true, false)
              note(saved ? `已保存 ${steps.length} 个步骤` : '没有保存')
            })}>保存</button>
            <button type="button" className="btn-small" disabled={verifyBusy} onClick={() => void runVerifyAction(async () => {
              await saveSteps(true, true)
              note('已确认自动验证。配置再变需要重新确认。')
            })}>启用自动并确认</button>
            {verify?.config.enabled && <button type="button" className="btn-small" disabled={verifyBusy} onClick={() => void runVerifyAction(async () => {
              await saveSteps(false, false)
              note('已停用自动验证')
            })}>停用自动验证</button>}
            <button type="button" className="btn-small" disabled={verifyBusy || steps.length === 0} onClick={() => void runVerifyAction(async () => {
              await saveSteps(verify?.config.enabled === true, false)
              const outcome = await window.agentui.studioRunSavedSteps({ projectId, cwd: projectPath, commands: steps.map((step) => ({ id: step.id, command: step.command })) })
              note(outcome.ok ? '已按保存的顺序跑完' : (outcome.reason || '没有跑完'), outcome.ok ? 'ok' : 'error')
              await refreshVerify()
            })}>保存并按顺序运行</button>
            {verify && verify.running.length > 0 && (
              <ul aria-label="正在运行的步骤">
                {verify.running.map((run: VerificationRunningView) => (
                  <li key={run.runId}>{run.name}（{run.command}）进行中 <button type="button" className="btn-small" onClick={() => {
                    void window.agentui.studioCancelVerification(run.runId).then(result => {
                      if (!result.cancelled) note(result.reason || '运行已结束', 'error')
                    }).catch(error => note(errorText(error), 'error'))
                  }}>停止</button></li>
                ))}
              </ul>
            )}
            <ul aria-label="验证结果">
              {(verify?.results ?? []).map((item: VerificationResultView) => (
                <li key={item.id}>
                  <strong>{item.status === 'passed' ? '通过' : item.status === 'running' || item.status === 'queued' ? '运行中' : item.status === 'cancelled' ? '已取消' : item.status === 'rejected' ? '已拒绝' : item.status}</strong>
                  {' · '}{item.name}：{item.summary}
                  {' · '}版本：{item.freshness === 'current' ? '当前有效' : item.freshness === 'stale' ? '基于之前的版本' : '无法核验'}
                  {item.durationMs ? ` · 耗时 ${item.durationMs}ms` : ''}
                  {item.freshness !== 'current' && item.status === 'passed' && <span>（不是当前版本的通过）</span>}
                  <details><summary>查看命令与输出</summary>
                    <p>{item.cwd} · {formatTime(item.finishedAt)} · 退出码 {item.exitCode ?? '未提供'} · {item.threadId || '手动'} · {item.turnId || '无回合'}</p>
                    <pre>{item.command}{'\n'}{item.output}{item.outputTruncated ? '\n输出已截断' : ''}</pre>
                  </details>
                  {item.status !== 'passed' && steps.some(step => step.id === item.stepId && step.command === item.command) &&
                    <button type="button" className="btn-small" disabled={verifyDirty || verifyBusy} onClick={() => void runVerifyAction(() => runOne(steps.find(step => step.id === item.stepId)!))}>重试此步</button>}
                  {item.status !== 'passed' && <button type="button" className="btn-small" onClick={() => onDraft(`验证「${item.name}」没有通过：${item.summary}\n命令：${item.command}`)}>把失败摘要放进草稿</button>}
                </li>
              ))}
            </ul>
          </div>
        )}

        {section === 'memory' && (
          <div>
            {memoryLoadError && <p className="msg-notice error">读取记忆失败：{memoryLoadError} <button type="button" className="btn-small" onClick={() => void refreshMemories()}>重试</button></p>}
            <select aria-label="记忆类型" value={kind} onChange={(event) => setKind(event.target.value as MemoryKind)}>
              <option value="architecture">架构</option>
              <option value="convention">约定</option>
              <option value="decision">决策</option>
              <option value="todo">待办</option>
            </select>
            <label>来源<input aria-label="记忆来源" value={source} onChange={(event) => setSource(event.target.value)} /></label>
            <textarea aria-label="记忆正文" value={body} onChange={(event) => setBody(event.target.value)} />
            <button type="button" className="btn-small" disabled={memoryBusy} onClick={() => void runMemoryAction(async () => {
              if (editingId) {
                const update = await window.agentui.studioUpdateMemory(editingId, { projectId, body, kind })
                applyMemoryUpdate(update)
                setEditingId(null)
                setBody('')
                note('已保存修改')
              } else {
                await window.agentui.studioAddMemory({ projectId, kind, body, source: source.trim() || '手动' })
                await refreshMemories()
                setBody('')
                note('已保存')
              }
            })}>{editingId ? '保存修改' : '保存'}</button>
            <button type="button" className="btn-small" disabled={memoryBusy} onClick={() => void runMemoryAction(async () => {
              const added = await window.agentui.studioSuggestMemories({ projectId, texts: [body], source: source.trim() || '候选' })
              await refreshMemories()
              if (added.added.length && !added.skippedTooLong) setBody('')
              note(`已记为 ${added.added.length} 条候选，跳过重复 ${added.duplicates} 条、超长 ${added.skippedTooLong} 条。确认启用后才会进入预览。`, added.added.length ? 'ok' : 'error')
            })}>记为候选</button>
            <p>只会追加下方主动勾选的内容，停用项和候选不会插入。</p>
            {checkedMemory.length > 0 && <pre aria-label="记忆插入预览">{memoryPreview(asProjectMemories(checkedMemory)).text}</pre>}
            <button type="button" className="btn-small" disabled={memoryBusy} onClick={() => void runMemoryAction(async () => {
              if (!checkedMemory.length) { note('没有勾选可插入的记忆，没有追加空行', 'error'); return }
              const fresh = await window.agentui.studioMemories(projectId)
              if (!mounted.current) return
              const active = fresh.records.filter(r => !r.candidate && fresh.enabledIds.includes(r.id) && selectedMemoryIds.includes(r.id))
              if (active.length !== checkedMemory.length || active.some(r => !checkedMemory.some(old => old.id === r.id && old.body === r.body))) {
                await refreshMemories()
                note('记忆已变更或停用，请重新核对后再插入', 'error')
                return
              }
              const previewText = memoryPreview(asProjectMemories(active)).text
              if (!previewText.trim()) { note('没有勾选可插入的记忆，没有追加空行', 'error'); return }
              onDraft(previewText)
              onClose()
            })}>插入勾选的记忆</button>
            <button type="button" className="btn-small" disabled={memoryBusy} onClick={() => {
              if (!window.confirm('清空当前项目的全部记忆？这不会改其他项目。')) return
              void runMemoryAction(async () => {
                const result = await window.agentui.studioClearMemories(projectId)
                await refreshMemories()
                note(`已清空当前项目的 ${result.removed} 条记忆`)
              })
            }}>清空当前项目</button>
            <ul aria-label="项目记忆列表">
              {memories.map((item) => (
                <li key={item.id}>
                  <label>
                    <input
                      type="checkbox"
                      disabled={item.candidate || !enabledIds.includes(item.id)}
                      checked={!item.candidate && enabledIds.includes(item.id) && selectedMemoryIds.includes(item.id)}
                      onChange={() => setSelectedMemoryIds((prev) => prev.includes(item.id) ? prev.filter((id) => id !== item.id) : [...prev, item.id])}
                    />
                    {item.candidate ? '候选' : item.enabled ? '启用' : '停用'} · {item.kind} · {item.body}
                  </label>
                  <span> 来源：{item.source || '未提供'} · 更新：{formatTime(item.updatedAt)}</span>
                  {item.candidate && <button type="button" className="btn-small" disabled={memoryBusy} onClick={() => void runMemoryAction(async () => {
                    const update = await window.agentui.studioUpdateMemory(item.id, { projectId, enabled: true })
                    applyMemoryUpdate(update)
                    note('已批准为启用记忆')
                  })}>批准</button>}
                  <button type="button" className="btn-small" onClick={() => { setBody(item.body); if (isMemoryKind(item.kind)) setKind(item.kind); setEditingId(item.id) }}>编辑</button>
                  {!item.candidate && <button type="button" className="btn-small" disabled={memoryBusy} onClick={() => void runMemoryAction(async () => {
                    const update = await window.agentui.studioUpdateMemory(item.id, { projectId, enabled: !item.enabled })
                    applyMemoryUpdate(update)
                  })}>{item.enabled ? '停用' : '启用'}</button>}
                  <button type="button" className="btn-small" disabled={memoryBusy} onClick={() => {
                    if (!window.confirm('删除这条记忆？只影响当前项目。')) return
                    void runMemoryAction(async () => {
                      await window.agentui.studioDeleteMemory(item.id, projectId)
                      await refreshMemories()
                    })
                  }}>{item.candidate ? '拒绝候选' : '删除'}</button>
                </li>
              ))}
            </ul>
          </div>
        )}

        {section === 'template' && (
          <div>
            <p>建议引擎 {template.suggestedEngines.join('、')}。当前就绪：{harnesses.join('、') || '没有'}。目标目录 {projectPath}。放入草稿不会发送，也不会创建工作树。</p>
            <select aria-label="模板" value={templateId} onChange={(event) => setTemplateId(event.target.value as typeof templateId)}>
              {WORKFLOW_TEMPLATES.map((item) => <option key={item.id} value={item.id}>{item.title}</option>)}
            </select>
            <label>目标引擎
              <select aria-label="目标引擎" value={templateEngine} onChange={(event) => chooseTemplateEngine(event.target.value)}>
                <option value="">仅填入草稿（不指定引擎）</option>
                {harnesses.map((id) => <option key={id} value={id}>{id}</option>)}
              </select>
            </label>
            {template.variables.map((name) => (
              <label key={`${template.id}:${name}`}>{name}
                <input aria-label={name} value={templateValues[name] ?? ''} onChange={(event) => setTemplateValue(name, event.target.value)} />
              </label>
            ))}
            {rendered.missing.length > 0 && <p>还缺：{rendered.missing.join('、')}</p>}
            <label>模板正文<textarea aria-label="模板正文" value={templateBody} onChange={(event) => {
              const value = event.target.value
              setTemplateBodies((prev) => ({ ...prev, [template.id]: value }))
              setFinalByTemplate((prev) => { const next = { ...prev }; delete next[template.id]; return next })
            }} /></label>
            {planControls}
            <label>最终预览（可编辑）<textarea aria-label="最终预览" value={finalPreview} onChange={(event) => setFinalByTemplate((prev) => ({ ...prev, [template.id]: event.target.value }))} /></label>
            <button type="button" className="btn-small" onClick={() => void window.agentui.studioSaveTemplateBody(template.id, templateBody).then((saved) => {
              setTemplateSaved((prev) => ({ ...prev, [template.id]: saved }))
              return window.agentui.studioSaveTemplateVariables(template.id, templateValues)
            }).then(() => note('已保存这份模板的正文和变量，默认正文还在')).catch((error: unknown) => note(errorText(error), 'error'))}>保存模板</button>
            <button type="button" className="btn-small" onClick={() => void window.agentui.studioResetTemplateBody(template.id).then(() => {
              setTemplateBodies((prev) => ({ ...prev, [template.id]: template.body }))
              setTemplateSaved((prev) => ({ ...prev, [template.id]: '' }))
              setValuesByTemplate((prev) => ({ ...prev, [template.id]: {} }))
              setFinalByTemplate((prev) => { const next = { ...prev }; delete next[template.id]; return next })
              note('已恢复默认模板')
            }).catch((error: unknown) => note(errorText(error), 'error'))}>恢复默认</button>
            <label><input type="checkbox" checked={templateIncludeMemory} onChange={(event) => setTemplateIncludeMemory(event.target.checked)} />附上已启用的项目记忆</label>
            {templateIncludeMemory && (
              <div>
                {templateMemorySel.length === 0 && <p>这个项目还没有已启用的记忆。</p>}
                {templateMemorySel.map((record) => (
                  <label key={record.id}>
                    <input type="checkbox" checked={templateMemoryChoice.includes(record.id)} onChange={() => {
                      setTemplateMemoryTouched(true)
                      setTemplateMemoryChoice((prev) => prev.includes(record.id) ? prev.filter((id) => id !== record.id) : [...prev, record.id])
                    }} />
                    {record.body}
                  </label>
                ))}
                {templateMemorySel.length > 0 && !templateMemoryTouched && <p>已默认勾选全部启用记忆，可逐条调整。</p>}
              </div>
            )}
            <button type="button" className="btn-small" disabled={rendered.missing.length > 0} onClick={insertTemplateDraft}>放入草稿</button>
            <button type="button" className="btn-small" onClick={closeDialog}>取消</button>
          </div>
        )}

        {section === 'checkpoint' && (
          <div>
            <p>检查点保存在应用状态目录的 checkpoints 里，不写入会话日志。恢复不会使用 reset --hard 或 clean。超过 1MB、二进制和忽略项不会写入。</p>
            <label>
              <input
                type="checkbox"
                aria-label="保留源码副本"
                disabled={checkpointPolicyBusy || !checkpointPolicy}
                checked={checkpointPolicy?.keepSource === true}
                onChange={(event) => {
                  const next = event.target.checked
                  setCheckpointPolicyBusy(true)
                  void window.agentui.studioSetCheckpointSource(projectId, next).then((policy) => {
                    setCheckpointPolicy(policy)
                    note(`保存位置：${policy.location}。${policy.keepSource ? '已开启源码留存。' : '已关闭源码留存，新的手动和自动检查点都不会复制源码。'}`)
                  }).catch((error: unknown) => note(errorText(error), 'error')).finally(() => setCheckpointPolicyBusy(false))
                }}
              />
              保留源码副本{checkpointPolicy ? `（当前：${checkpointPolicy.keepSource ? '开启' : '关闭'}）` : '（读取中）'}
            </label>
            {checkpointPolicy && <p>保存位置：{checkpointPolicy.location} · 已存 {checkpointPolicy.checkpoints} 份 / {checkpointPolicy.bytesOnDisk} 字节</p>}
            <button type="button" className="btn-small" onClick={() => void window.agentui.studioCaptureCheckpoint({ projectId, cwd: projectPath }).then((result: CheckpointCaptureOutcome) => {
              note(result.ok ? `已保存当前工作区快照（${result.stats.captured}/${result.stats.total} 个文件）` : result.reason, result.ok ? 'ok' : 'error')
            }).catch((error: unknown) => note(errorText(error), 'error')).finally(() => void refreshCheckpoints())}>保存当前检查点</button>
            <button type="button" className="btn-small" onClick={() => void window.agentui.studioPruneCheckpoints(projectId, 30).then((result) => {
              note(`已清理 ${result.removed} 份旧回合检查点，留下 ${result.kept} 份。手动快照不动。`)
              return refreshCheckpoints()
            }).catch((error: unknown) => note(errorText(error), 'error'))}>只保留最近 30 份回合检查点</button>
            {pendingOps.length > 0 && (
              <div>
                <h3>待恢复的操作</h3>
                <ul>{pendingOps.map((op) => (
                  <li key={op.opId}>{op.kind} · {op.status} · {op.steps.filter((step) => step.status === 'done').length}/{op.steps.length} 步已完成
                    <button type="button" className="btn-small" onClick={() => void window.agentui.studioRecoverOp({ projectId, opId: op.opId, action: 'rollback' }).then((outcome) => { note(outcome.ok ? '已回滚这次操作' : (outcome.reason || '回滚没有完成'), outcome.ok ? 'ok' : 'error'); return refreshCheckpoints() }).catch((error: unknown) => note(errorText(error), 'error'))}>回滚</button>
                    <button type="button" className="btn-small" onClick={() => void window.agentui.studioRecoverOp({ projectId, opId: op.opId, action: 'keep' }).then(() => { note('已保留已写入的部分'); return refreshCheckpoints() }).catch((error: unknown) => note(errorText(error), 'error'))}>保留已写入</button>
                  </li>
                ))}</ul>
              </div>
            )}
            <ul aria-label="检查点列表">
              {checkpointList.map((item) => (
                <li key={item.id}>
                  <button type="button" className="btn-small" onClick={() => void openCheckpoint(item.id)}>
                    {item.baseline === 'manual' ? '手动快照' : item.baseline === 'worktree' ? '回合检查点' : '只能查看'} · {formatTime(item.createdAt)} · {item.fileCount} 个文件{item.skippedCount ? ` · ${item.skippedCount} 个跳过` : ''}{item.restorable ? '' : ' · 不可恢复'}{item.interrupted ? ' · 上次中断' : ''}
                  </button>
                  {!item.restorable && item.reason ? <span> {item.reason}</span> : null}
                </li>
              ))}
            </ul>
            {checkpointDetail && (
              <div>
                <h3>{checkpointDetail.id.slice(0, 8)} · {checkpointDetail.baseline === 'manual' ? '手动快照' : checkpointDetail.baseline === 'worktree' ? '回合检查点' : '旧记录（只读）'}</h3>
                <p>目录 {checkpointDetail.cwd} · 会话 {checkpointDetail.threadId || '未提供'} · 回合 {checkpointDetail.turnId || '未提供'} · 基线提交 {checkpointDetail.head ? checkpointDetail.head.slice(0, 8) : '未提供'} · 分支 {checkpointDetail.branch || '未提供'}</p>
                <p>开始 {formatTime(checkpointDetail.createdAt)} · 结束 {formatTime(checkpointDetail.endedAt)} · 审阅 {checkpointDetail.review} · 验证 {checkpointDetail.verification}</p>
                {checkpointDetail.notRecoverableReason && <p className="msg-notice error">只能查看：{checkpointDetail.notRecoverableReason}</p>}
                <ul>
                  {checkpointDetail.files.map((file) => {
                    const selected = (pickedFiles[checkpointDetail.id] ?? checkpointDetail.files.map((row) => row.path)).includes(file.path)
                    return (
                      <li key={file.path}>
                        <label>
                          <input type="checkbox" checked={selected} onChange={() => {
                            ++planSeq.current
                            setRestorePreview(null)
                            setConfirmDeletes([])
                            setPlanning(false)
                            setPickedFiles((prev) => {
                            const current = prev[checkpointDetail.id] ?? checkpointDetail.files.map((row) => row.path)
                            return { ...prev, [checkpointDetail.id]: current.includes(file.path) ? current.filter((path) => path !== file.path) : [...current, file.path] }
                          }) }} />
                          {file.path} · {file.kind}{file.skipped ? ` · 跳过：${file.skipped}` : ''}
                        </label>
                        {!file.skipped && !restorePreview && <button type="button" className="btn-small"
                          onClick={() => viewCheckpointFile(checkpointDetail.id, file.path)}>查看历史内容</button>}
                        {!restorePreview && diffText?.path === file.path && <div className="studio-bytes">
                          <div>基线<pre>{diffText.before ?? '缺失或未留存'}</pre></div>
                          {checkpointDetail.baseline === 'worktree' && <div>回合结束<pre>{diffText.after ?? '缺失或未留存'}</pre></div>}
                          <div>当前内容<pre>{diffText.current ?? '缺失或不支持预览'}</pre></div>
                          {diffText.truncated && <small>内容预览已截断</small>}
                        </div>}
                      </li>
                    )
                  })}
                </ul>
                <button type="button" className="btn-small" disabled={Boolean(checkpointDetail.notRecoverableReason)} onClick={() => void previewRestore(checkpointDetail.id)}>检查恢复差异</button>
                <button type="button" className="btn-small" disabled={planning || writing} onClick={() => void writeOnce(() => window.agentui.studioUndoCheckpoint({ projectId, id: checkpointDetail.id, opId: lastRestore[checkpointDetail.id] }).then((outcome) => {
                  note(outcome.ok ? '已撤销这次恢复' : (outcome.reason || '没有撤销'), outcome.ok ? 'ok' : 'error')
                  return refreshCheckpoints()
                }))}>撤销恢复</button>
                {restorePreview && restorePreview.id === checkpointDetail.id && (
                  <div>
                    <p>将写入 {restorePreview.entries.filter((entry) => entry.action === 'restore' || entry.action === 'delete').length} 个文件，冲突/跳过 {restorePreview.entries.filter((entry) => entry.action === 'blocked' || entry.action === 'none').length} 个。</p>
                    <ul>{restorePreview.entries.map((entry) => (
                      <li key={entry.path}>
                        {entry.path} · {entry.action === 'restore' ? '恢复' : entry.action === 'delete' ? '删除' : entry.action === 'none' ? '无需改动' : '冲突'}{entry.reason ? `：${entry.reason}` : ''}
                        <button type="button" className="btn-small" onClick={() => viewCheckpointFile(restorePreview.id, entry.path)}>查看内容差异</button>
                        {diffText?.path === entry.path && <div className="studio-bytes">
                          <div>当前内容<pre>{diffText.current ?? '缺失或不支持预览'}</pre></div>
                          {checkpointDetail.baseline === 'worktree' && <div>回合结束<pre>{diffText.after ?? '缺失或未留存'}</pre></div>}
                          <div>恢复后<pre>{diffText.before ?? '缺失或不支持预览'}</pre></div>
                          {diffText.truncated && <small>仅预览部分内容，恢复使用完整文件</small>}
                        </div>}
                        {restorePreview.deletes.includes(entry.path) && (
                          <label><input type="checkbox" checked={confirmDeletes.includes(entry.path)} disabled={planning || writing} onChange={(event) => void previewRestore(restorePreview.id, event.target.checked ? [...confirmDeletes, entry.path] : confirmDeletes.filter(path => path !== entry.path))} />确认删除这个新增文件</label>
                        )}
                      </li>
                    ))}</ul>
                    <button type="button" className="btn-small" disabled={writing || planning || Boolean(restorePreview.readOnlyReason) || restorePreview.counts.blocked > 0} onClick={() => void writeOnce(executeRestore)}>确认并执行恢复</button>
                    <button type="button" className="btn-small" onClick={() => { ++planSeq.current; setPlanning(false); setRestorePreview(null); setConfirmDeletes([]) }}>取消恢复</button>
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {section === 'compare' && (
          <div>
            <textarea aria-label="对比任务" value={task} onChange={(event) => { setTask(event.target.value); setPreview(null) }} placeholder="两个引擎要做的同一件事" />
            <p>{dirtyNote || '点开始之前不会创建工作树，也不会发模型请求。'}</p>
            <p>只有两个不同的已就绪引擎才能开始。启动时由两个引擎各自运行同一任务。</p>
            {preview && <p>锁定基线 {preview.baseline} · 分支 {preview.branch || '未提供'} · 目录 {preview.cwd} · 两路目录 {preview.laneDirs.join('、') || '确认后创建'}</p>}
            {planControls}
            {([0, 1] as const).map((index) => (
              <div key={index}>
                <label>{index === 0 ? '引擎甲' : '引擎乙'}
                  <select aria-label={index === 0 ? '引擎甲' : '引擎乙'} value={engines[index]} onChange={(event) => {
                    const next: [string, string] = index === 0 ? [event.target.value, engines[1]] : [engines[0], event.target.value]
                    setEngines(next)
                    setModels((prev) => ({ ...prev, [index]: '' }))
                    setPreview(null)
                  }}>
                    {harnesses.map((id) => <option key={id} value={id}>{id}</option>)}
                  </select>
                </label>
                <label>模型{index === 0 ? '甲' : '乙'}
                  <select value={models[index] ?? ''} aria-label={`模型${index === 0 ? '甲' : '乙'}`}
                    onChange={(e) => setModels({ ...models, [index]: e.target.value })}>
                    <option value="">使用引擎默认模型</option>
                    {catalogs[engines[index] as HarnessId]?.models.map(m => <option key={JSON.stringify([m.provider, m.id])}
                      value={JSON.stringify([m.provider, m.id])}>{m.provider} / {m.name || m.id}</option>)}
                  </select>
                  {!catalogs[engines[index] as HarnessId]?.models.length && <small>引擎未提供模型列表，将使用默认配置。</small>}
                </label>
                <label>思考档位{index === 0 ? '甲' : '乙'}
                  <select aria-label={`思考档位${index === 0 ? '甲' : '乙'}`} value={laneThinking[index]} onChange={(event) => {
                    const value = event.target.value as ThinkingLevel
                    setLaneThinking(index === 0 ? [value, laneThinking[1]] : [laneThinking[0], value])
                  }}>
                    <option value="off">off</option>
                    <option value="low">low</option>
                    <option value="medium">medium</option>
                    <option value="high">high</option>
                  </select>
                </label>
              </div>
            ))}
            <button type="button" className="btn-small" disabled={!task.trim() || harnesses.length < 2 || engines[0] === engines[1]} onClick={() => void previewBaseline()}>预览基线</button>
            <button type="button" className="btn-small" disabled={!preview || !task.trim() || starting} onClick={() => void startComparison('draft')}>只准备草稿</button>
            <button type="button" className="btn-small" disabled={!preview || !task.trim() || starting || !onSendPrompt || harnesses.length < 2 || engines[0] === engines[1]} title={harnesses.length < 2 ? '需要两个已就绪引擎' : undefined} onClick={() => void startComparison('run')}>启动运行</button>
            <ul aria-label="对比历史">
              {comparisons.map((item) => (
                <li key={item.id}>
                  {item.task} · {(item.worktrees ?? []).map((lane) => lane.engine).join(' / ') || '还没有工作树'} · {item.adopted ? `已采用 ${item.adopted}` : '未采用'} · {item.phase}
                  {item.phaseNote ? ` · ${item.phaseNote}` : ''}
                  <button type="button" className="btn-small" onClick={() => void viewLanes(item.id)}>查看差异</button>
                  <button type="button" className="btn-small" onClick={() => void window.agentui.studioCleanupPreview(item.id).then((plan) => { setCleanupPlan(plan); note(plan.blocked ? `有 ${plan.blocked} 路暂不能清理，请看影响预览` : '已生成清理影响预览') }).catch((error: unknown) => note(errorText(error), 'error'))}>清理预览</button>
                </li>
              ))}
            </ul>
            {cleanupPlan && (
              <div>
                <h3>清理影响（确认后执行）</h3>
                <ul>{cleanupPlan.items.map((item) => (
                  <li key={`${item.engine}:${item.path}`}>{item.engine} · {item.path} · {item.reason ? `不清理：${item.reason}` : item.impact}</li>
                ))}</ul>
                <button type="button" className="btn-small" disabled={cleanupPlan.blocked === cleanupPlan.items.length} onClick={() => void window.agentui.studioCleanupComparison(cleanupPlan.comparisonId, cleanupPlan.token).then((outcome) => {
                  note(outcome.ok ? `已清理 ${outcome.removed.length} 个工作树` : (outcome.reason || '没有清理'), outcome.ok ? 'ok' : 'error')
                  setCleanupPlan(null)
                  return refreshComparisons()
                }).catch((error: unknown) => note(errorText(error), 'error'))}>确认清理</button>
                <button type="button" className="btn-small" onClick={() => setCleanupPlan(null)}>取消</button>
              </div>
            )}
            {laneView && (
              <div className="home-content-grid">
                <p>基线 {laneView.baseline.slice(0, 8)}。下面是相对共同基线的完整差异，没有新的模型请求。费用和 Token 未提供。</p>
                <button type="button" className="btn-small" onClick={() => void viewLanes(laneView.id)}>刷新两路进度</button>
                <div className="studio-lanes">{laneView.lanes.map((lane) => (
                  <section key={lane.engine}>
                    <h3>{lane.engine} · {lane.status}{lane.pendingCount ? ` · ${lane.pendingCount} 个待审批` : ''}</h3>
                    <p>目录 {lane.path || '未创建'} · 分支 {lane.branch || '未提供'} · 会话 {lane.threadId || '未提供'}</p>
                    {lane.threadId && lane.status !== 'missing' && <>
                      <button type="button" className="btn-small" onClick={() => { onClose(); onOpenThread(lane.threadId!) }}>
                        {lane.pendingCount ? '前往处理审批' : '打开会话追问'}
                      </button>
                      {['waiting_ui', 'starting', 'streaming', 'compacting'].includes(lane.status) || lane.pendingCount
                        ? <button type="button" className="btn-small" disabled={laneBusy.includes(lane.threadId)} onClick={() => void controlLane(lane.threadId!, 'stop')}>停止此路</button>
                        : <button type="button" className="btn-small" disabled={laneBusy.includes(lane.threadId)} onClick={() => void controlLane(lane.threadId!, 'retry')}>重试此路</button>}
                    </>}
                    {lane.note && <p>{lane.note}</p>}
                    <p>{lane.changes.length ? lane.changes.map((change) => `${change.kind === 'delete' ? '删除 ' : change.kind === 'rename' ? `改名 ${change.oldPath ?? ''} → ` : ''}${change.path} +${change.added ?? '未提供'} -${change.removed ?? '未提供'}${change.untracked ? '（未跟踪）' : ''}`).join('、') : '相对基线没有未提交文件'}</p>
                    {lane.patch && <pre style={{ maxHeight: 240, overflow: 'auto', whiteSpace: 'pre-wrap' }}>{lane.patch}{lane.patchTruncated ? '\n…（差异过长，已截断显示）' : ''}</pre>}
                    <button type="button" className="btn-small" disabled={!lane.path || !lane.threadId} onClick={() => void planAdoptionFor(laneView.id, lane.engine)}>检查采用计划</button>
                  </section>
                ))}</div>
              </div>
            )}
            {adoptPlan && (
              <div>
                <h3>采用 {adoptPlan.engine} 的方案（确认具体计划）</h3>
                <p>目标目录 {adoptPlan.cwd} · 方案 {adoptPlan.lanePath}</p>
                {adoptPlan.readOnlyReason && <p className="msg-notice error">不能采用：{adoptPlan.readOnlyReason}</p>}
                <ul>
                  {adoptPlan.entries.map((entry) => (
                    <li key={`${entry.kind}:${entry.path}:${entry.oldPath ?? ''}`}>
                      {entry.kind === 'delete' ? '删除' : entry.kind === 'add' ? '新增' : entry.kind === 'rename' ? `改名 ${entry.oldPath ?? ''} → ` : '修改'} {entry.path} · {entry.action}{entry.reason ? `：${entry.reason}` : ''}
                      {adoptPlan.deletes.includes(entry.path) && (
                        <label><input type="checkbox" checked={adoptDeletes.includes(entry.path)} disabled={planning || writing} onChange={(event) => void planAdoptionFor(adoptPlan.comparisonId, adoptPlan.engine, event.target.checked ? [...adoptDeletes, entry.path] : adoptDeletes.filter(path => path !== entry.path))} />确认删除目标里的这个文件</label>
                      )}
                    </li>
                  ))}
                </ul>
                <button type="button" className="btn-small" disabled={writing || planning || Boolean(adoptPlan.readOnlyReason) || adoptPlan.empty || adoptPlan.counts.blocked > 0} onClick={() => void writeOnce(adoptNow)}>确认采用选中的方案</button>
                <button type="button" className="btn-small" onClick={() => { ++planSeq.current; setPlanning(false); setAdoptPlan(null); setAdoptDeletes([]) }}>取消</button>
              </div>
            )}
          </div>
        )}
      </section>
    </div>
  )
}
