export interface WorkflowTemplate {
  id: 'review' | 'bug' | 'feature' | 'release'
  title: string
  body: string
  variables: string[]
  suggestedEngines: string[]
}

export const WORKFLOW_TEMPLATES: readonly WorkflowTemplate[] = [
  {
    id: 'review',
    title: '代码审查',
    variables: ['范围', '关注点'],
    suggestedEngines: ['pi', 'omp'],
    body: '请审查 {{范围}}。重点看 {{关注点}}。先列出问题，再给出建议，不要直接改文件。',
  },
  {
    id: 'bug',
    title: 'Bug 排查',
    variables: ['现象', '复现'],
    suggestedEngines: ['pi', 'claude'],
    body: '现象：{{现象}}\n复现：{{复现}}\n请定位原因，给出最小修复，并说明如何验证。',
  },
  {
    id: 'feature',
    title: '需求开发',
    variables: ['需求', '约束'],
    suggestedEngines: ['omp', 'prime'],
    body: '需求：{{需求}}\n约束：{{约束}}\n先给出实现计划，确认后再改代码。',
  },
  {
    id: 'release',
    title: '发布检查',
    variables: ['版本', '范围'],
    suggestedEngines: ['pi'],
    body: '准备发布 {{版本}}，范围是 {{范围}}。检查类型、测试、变更说明和未提交文件。不要推送，也不要创建 PR。',
  },
]

export interface TemplateRender {
  text: string
  missing: string[]
}

export function renderWorkflowTemplate(template: WorkflowTemplate, values: Readonly<Record<string, string>>): TemplateRender {
  const missing = template.variables.filter((name) => !values[name]?.trim())
  let text = template.body
  for (const name of template.variables) {
    const value = values[name]?.trim() ?? ''
    text = text.split(`{{${name}}}`).join(value)
  }
  return { text, missing }
}
