import { assessToolRequest, isReadOnlyCommand, type TrustPreset } from './tool-policy'
import { studioFailure } from './studio-contract'

export interface VerificationStep {
  id: string
  name: string
  command: string
}

export const MAX_VERIFICATION_STEPS = 12
export const MAX_STEP_NAME_LENGTH = 60
export const MAX_STEP_COMMAND_LENGTH = 2_000
export const MAX_STEP_ID_LENGTH = 64

export interface VerificationDecision {
  allowed: boolean
  reason: string
  level: 'safe' | 'write' | 'high'
}

/**
 * Validate and normalise the step list a user edited. Anything that cannot be stored exactly as
 * shown is refused with an actionable message — nothing is silently shortened, reordered or dropped.
 */
export function normalizeVerificationSteps(steps: readonly VerificationStep[] | unknown): VerificationStep[] {
  if (!Array.isArray(steps)) throw studioFailure('invalid-input', '验证步骤必须是列表')
  if (steps.length > MAX_VERIFICATION_STEPS) {
    throw studioFailure('invalid-input', `最多 ${MAX_VERIFICATION_STEPS} 个步骤，现在有 ${steps.length} 个，没有保存也没有截短`)
  }
  if (steps.length === 0) return []
  const ids = new Set<string>()
  return steps.map((step, index) => {
    if (!step || typeof step !== 'object') throw studioFailure('invalid-input', `第 ${index + 1} 步不是有效的步骤`)
    const raw = step as Record<string, unknown>
    const id = typeof raw.id === 'string' ? raw.id.trim() : ''
    const name = typeof raw.name === 'string' ? raw.name.trim() : ''
    // Outer whitespace and line endings carry no meaning for a command and are not stored; the
    // text between them is kept byte for byte, because shells treat inner spacing literally.
    const command = typeof raw.command === 'string' ? raw.command.replace(/\r\n/g, '\n').trim() : ''
    if (!id) throw studioFailure('invalid-input', `第 ${index + 1} 步缺少编号，没有保存`)
    if (id.length > MAX_STEP_ID_LENGTH) throw studioFailure('invalid-input', `第 ${index + 1} 步的编号超过 ${MAX_STEP_ID_LENGTH} 个字符，没有保存`)
    if (ids.has(id)) throw studioFailure('invalid-input', `步骤编号「${id}」重复，没有保存`)
    ids.add(id)
    if (!command.trim()) throw studioFailure('invalid-input', `「${name || `第 ${index + 1} 步`}」的命令不能为空，没有保存`)
    if (command.length > MAX_STEP_COMMAND_LENGTH) {
      throw studioFailure('invalid-input', `「${name || `第 ${index + 1} 步`}」的命令超过 ${MAX_STEP_COMMAND_LENGTH} 字，没有截短，也没有保存`)
    }
    if (name.length > MAX_STEP_NAME_LENGTH) {
      throw studioFailure('invalid-input', `第 ${index + 1} 步的名称超过 ${MAX_STEP_NAME_LENGTH} 字，没有截短，也没有保存`)
    }
    return { id, name: name || `验证 ${index + 1}`, command }
  })
}

/** Identity of a step group: directory, order, ids, names and commands, plus the trust preset it was approved under. */
export function fingerprintSteps(steps: readonly VerificationStep[], cwd: string, preset?: string): string {
  const head = `${resolveKey(cwd)}\n`
  const body = steps.map((step) => `${step.id}\t${step.name}\t${step.command}`).join('\n')
  return preset === undefined ? `${head}${body}` : `${head}${body}\n#preset=${preset}`
}

function resolveKey(cwd: string): string {
  const normalized = String(cwd).replace(/[\\/]+$/, '').replace(/\\/g, '/')
  const runtime = (globalThis as { process?: { platform?: unknown } }).process
  return typeof runtime === 'object' && runtime !== null && runtime.platform === 'win32' ? normalized.toLowerCase() : normalized
}

export function decideVerificationRun(input: {
  command: string
  preset: TrustPreset
  automatic: boolean
  acknowledgedHighRisk?: boolean
  /** The exact command the user confirmed in the per-command high-risk dialog. */
  acknowledgedCommand?: string | null
}): VerificationDecision {
  const command = input.command.trim()
  if (!command) return { allowed: false, reason: '命令不能为空', level: 'write' }
  const assessment = assessToolRequest({ title: command, command })
  if (input.preset === 'readonly' && !isReadOnlyCommand(command) && !assessment.readOnly) {
    return { allowed: false, reason: '只读项目拒绝会写入的验证命令。工作台直接执行它，不受 Agent 审批覆盖。', level: assessment.level }
  }
  if (assessment.level === 'high') {
    // Automatic runs never execute high-risk commands. A manual run needs a confirmation that
    // names this exact command; a generic "I understand" flag is not enough.
    const confirmed = !input.automatic && typeof input.acknowledgedCommand === 'string' && input.acknowledgedCommand.trim() === command && input.acknowledgedHighRisk === true
    if (!confirmed) {
      return {
        allowed: false,
        reason: input.automatic
          ? `高风险验证已停止：${assessment.reasons.join('、') || '命中高风险规则'}。自动验证不执行高风险命令。`
          : `高风险命令需要针对这条命令单独确认：${assessment.reasons.join('、') || '命中高风险规则'}`,
        level: 'high',
      }
    }
  }
  return { allowed: true, reason: input.automatic ? '已批准的自动验证' : '手动验证', level: assessment.level }
}
