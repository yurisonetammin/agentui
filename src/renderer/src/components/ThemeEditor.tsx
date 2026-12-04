import { useEffect, useRef, useState, type CSSProperties } from 'react'
import { Check, Copy, Download, Plus, Save, Trash2, Upload } from 'lucide-react'
import type { AppearanceSettings } from '@shared/settings'
import {
  customThemeFromJson,
  customThemeToJson,
  deriveCustomThemeCssVars,
  MAX_CUSTOM_THEME_JSON_BYTES,
  normalizeCustomTheme,
  type CustomThemeDefinition,
  type CustomThemeSeeds,
} from '@shared/custom-theme'
import { errorText, Segments } from './SettingsControls'
import '../theme-editor.css'

export interface ThemeEditorProps {
  themes: CustomThemeDefinition[]
  activeThemeId: string | null
  resolvedTheme: 'light' | 'dark'
  onPreview: (patch: Partial<AppearanceSettings>) => void
  onSave: (patch: Partial<AppearanceSettings>) => Promise<void>
}

type CustomThemeAppearancePatch = Partial<AppearanceSettings> & {
  customThemes?: CustomThemeDefinition[]
  activeCustomThemeId?: string | null
}

const SEED_FIELDS: readonly { key: keyof CustomThemeSeeds; label: string }[] = [
  { key: 'app', label: '应用背景' },
  { key: 'surface', label: '面板背景' },
  { key: 'text', label: '主要文字' },
  { key: 'accent', label: '强调色' },
  { key: 'success', label: '成功色' },
  { key: 'warning', label: '警告色' },
  { key: 'error', label: '错误色' },
]

const DEFAULT_SEEDS: Record<'dark' | 'light', CustomThemeSeeds> = {
  dark: {
    app: '#18191b',
    surface: '#1e1f21',
    text: '#edecea',
    accent: '#a7deca',
    success: '#34d399',
    warning: '#fbbf24',
    error: '#f87171',
  },
  light: {
    app: '#faf9f7',
    surface: '#f0efec',
    text: '#252726',
    accent: '#236247',
    success: '#246946',
    warning: '#805510',
    error: '#a8313d',
  },
}

function cloneTheme(theme: CustomThemeDefinition): CustomThemeDefinition {
  return { ...theme, seeds: { ...theme.seeds } }
}

function makeThemeId(): string {
  if (globalThis.crypto?.randomUUID) return `custom-${globalThis.crypto.randomUUID()}`
  return `custom-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

function uniqueThemeId(base: string, themes: CustomThemeDefinition[]): string {
  const stem = base.slice(0, 120)
  if (!themes.some((theme) => theme.id === stem)) return stem
  let suffix = 2
  while (themes.some((theme) => theme.id === `${stem}-${suffix}`)) suffix += 1
  return `${stem}-${suffix}`
}

function colorInputValue(color: string): string {
  if (/^#[0-9a-f]{3}$/i.test(color)) {
    return `#${color.slice(1).split('').map((char) => char + char).join('')}`.toLowerCase()
  }
  return color.toLowerCase()
}

function exportFileName(name: string): string {
  const safe = name.trim().replace(/[\\/:*?"<>|]+/g, '-').slice(0, 60)
  return `${safe || 'custom-theme'}.agentui-theme.json`
}

export function ThemeEditor({
  themes,
  activeThemeId,
  resolvedTheme,
  onPreview,
  onSave,
}: ThemeEditorProps) {
  const [workingThemes, setWorkingThemes] = useState(() => themes.map(cloneTheme))
  const [selectedId, setSelectedId] = useState<string | null>(
    () => themes.find((theme) => theme.id === activeThemeId)?.id ?? themes[0]?.id ?? null,
  )
  const [busy, setBusy] = useState(false)
  const [deleteArmed, setDeleteArmed] = useState(false)
  const [feedback, setFeedback] = useState<{ kind: 'success' | 'error'; text: string } | null>(null)
  const importInputRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    setWorkingThemes((current) => {
      const sameIds = current.length === themes.length && current.every((theme, index) => theme.id === themes[index]?.id)
      return sameIds ? current : themes.map(cloneTheme)
    })
  }, [themes])

  useEffect(() => {
    if (selectedId && workingThemes.some((theme) => theme.id === selectedId)) return
    setSelectedId(
      workingThemes.find((theme) => theme.id === activeThemeId)?.id ?? workingThemes[0]?.id ?? null,
    )
  }, [activeThemeId, selectedId, workingThemes])

  useEffect(() => setDeleteArmed(false), [selectedId])

  const selectedTheme = workingThemes.find((theme) => theme.id === selectedId) ?? null
  const previewStyle = selectedTheme
    ? (deriveCustomThemeCssVars(
        { ...selectedTheme, name: selectedTheme.name.trim() || '未命名主题' },
        resolvedTheme,
      ) as CSSProperties)
    : undefined

  function previewThemes(
    nextThemes: CustomThemeDefinition[],
    extra: Omit<CustomThemeAppearancePatch, 'customThemes'> = {},
  ) {
    const patch: CustomThemeAppearancePatch = { ...extra, customThemes: nextThemes }
    setWorkingThemes(nextThemes)
    onPreview(patch as Partial<AppearanceSettings>)
  }

  function updateSelected(patch: Partial<CustomThemeDefinition>) {
    if (!selectedTheme) return
    const nextTheme: CustomThemeDefinition = {
      ...selectedTheme,
      ...patch,
      seeds: patch.seeds ? { ...selectedTheme.seeds, ...patch.seeds } : selectedTheme.seeds,
    }
    setFeedback(null)
    if (typeof nextTheme.name === 'string' && !nextTheme.name.trim()) {
      setWorkingThemes(
        workingThemes.some((theme) => theme.id === nextTheme.id)
          ? workingThemes.map((theme) => (theme.id === nextTheme.id ? nextTheme : theme))
          : [...workingThemes, nextTheme],
      )
      return
    }
    previewThemes(
      workingThemes.some((theme) => theme.id === nextTheme.id)
        ? workingThemes.map((theme) => (theme.id === nextTheme.id ? nextTheme : theme))
        : [...workingThemes, nextTheme],
    )
  }

  function addTheme(copySelected: boolean) {
    const now = Date.now()
    const source = copySelected ? selectedTheme : null
    const theme: CustomThemeDefinition = {
      id: uniqueThemeId(makeThemeId(), workingThemes),
      name: source ? `${source.name.slice(0, 72)} 副本` : `自定义主题 ${workingThemes.length + 1}`,
      kind: source?.kind ?? resolvedTheme,
      seeds: { ...(source?.seeds ?? DEFAULT_SEEDS[resolvedTheme]) },
      createdAt: now,
      updatedAt: now,
    }
    setSelectedId(theme.id)
    setFeedback({ kind: 'success', text: copySelected ? '已创建主题副本。' : '已创建自定义主题。' })
    previewThemes([...workingThemes, theme])
  }

  function deleteSelected() {
    if (!selectedTheme) return
    const nextThemes = workingThemes.filter((theme) => theme.id !== selectedTheme.id)
    const extra: Omit<CustomThemeAppearancePatch, 'customThemes'> = {}
    if (activeThemeId === selectedTheme.id) {
      extra.activeCustomThemeId = null
      extra.themePreset = 'default'
    }
    setSelectedId(nextThemes[0]?.id ?? null)
    setDeleteArmed(false)
    setFeedback({ kind: 'success', text: '已删除主题。' })
    previewThemes(nextThemes, extra)
  }

  async function saveThemes() {
    setBusy(true)
    setFeedback(null)
    try {
      const now = Date.now()
      const nextThemes = workingThemes.map((theme) =>
        theme.id === selectedId ? { ...theme, name: theme.name.trim(), updatedAt: now } : theme,
      )
      const normalizedThemes: CustomThemeDefinition[] = []
      for (const theme of nextThemes) {
        const normalized = normalizeCustomTheme(theme)
        if (!normalized) throw new Error('请检查主题名称、ID 与种子颜色后再保存。')
        normalizedThemes.push(normalized)
      }
      setWorkingThemes(normalizedThemes)
      await onSave({ customThemes: normalizedThemes } as Partial<AppearanceSettings>)
      setFeedback({ kind: 'success', text: '自定义主题已保存。' })
    } catch (error) {
      setFeedback({ kind: 'error', text: errorText(error) })
    } finally {
      setBusy(false)
    }
  }

  async function activateSelected() {
    if (!selectedTheme) return
    setBusy(true)
    setFeedback(null)
    try {
      await onSave({
        activeCustomThemeId: selectedTheme.id,
        themePreset: 'default',
      } as Partial<AppearanceSettings>)
      setFeedback({ kind: 'success', text: `已激活「${selectedTheme.name}」。` })
    } catch (error) {
      setFeedback({ kind: 'error', text: errorText(error) })
    } finally {
      setBusy(false)
    }
  }

  async function importTheme(file: File) {
    setBusy(true)
    setFeedback(null)
    try {
      if (file.size > MAX_CUSTOM_THEME_JSON_BYTES) {
        throw new Error(`主题 JSON 不能超过 ${MAX_CUSTOM_THEME_JSON_BYTES / 1024} KB。`)
      }
      const imported = customThemeFromJson(await file.text())
      const theme = { ...imported, id: uniqueThemeId(imported.id, workingThemes) }
      setSelectedId(theme.id)
      setFeedback({ kind: 'success', text: `已导入「${theme.name}」。` })
      previewThemes([...workingThemes, theme])
    } catch (error) {
      setFeedback({ kind: 'error', text: errorText(error) })
    } finally {
      setBusy(false)
    }
  }

  function exportSelected() {
    if (!selectedTheme) return
    try {
      const blob = new Blob([customThemeToJson(selectedTheme)], { type: 'application/json' })
      const url = URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = exportFileName(selectedTheme.name)
      anchor.click()
      URL.revokeObjectURL(url)
      setFeedback({ kind: 'success', text: '主题 JSON 已导出。' })
    } catch (error) {
      setFeedback({ kind: 'error', text: errorText(error) })
    }
  }

  return (
    <section className="settings-card appearance-card-section theme-editor" aria-labelledby="theme-editor-title">
      <div className="appearance-subblock-head theme-editor-heading">
        <div className="settings-row-copy">
          <div id="theme-editor-title">自定义主题</div>
          <p>用 7 个种子色生成完整的深/浅色界面，编辑时实时预览。</p>
        </div>
        <div className="settings-actions">
          <button type="button" className="btn-small" disabled={busy} onClick={() => addTheme(false)}>
            <Plus size={13} />
            新建主题
          </button>
          <button type="button" className="btn-small" disabled={busy} onClick={() => importInputRef.current?.click()}>
            <Upload size={13} />
            导入 JSON
          </button>
          <input
            ref={importInputRef}
            type="file"
            accept=".json,application/json"
            hidden
            onChange={(event) => {
              const file = event.target.files?.[0]
              event.target.value = ''
              if (file) void importTheme(file)
            }}
          />
        </div>
      </div>

      {feedback && (
        <p
          className={`settings-feedback ${feedback.kind === 'error' ? 'is-error' : 'is-success'}`}
          role={feedback.kind === 'error' ? 'alert' : 'status'}
        >
          {feedback.text}
        </p>
      )}

      <div className="theme-editor-layout">
        <div className="theme-editor-list-panel">
          <div className="theme-editor-list-title">
            <span>主题列表</span>
            <span className="ext-badge">{workingThemes.length}</span>
          </div>
          <div className="theme-editor-list" role="group" aria-label="自定义主题列表">
            {workingThemes.map((theme) => {
              const active = theme.id === activeThemeId
              const selected = theme.id === selectedId
              return (
                <button
                  key={theme.id}
                  type="button"
                  className="theme-editor-list-item"
                  data-theme-id={theme.id}
                  aria-pressed={selected}
                  disabled={busy}
                  onClick={() => setSelectedId(theme.id)}
                >
                  <span className="theme-editor-item-head">
                    <span className="theme-editor-item-name">{theme.name || '未命名主题'}</span>
                    {active && <Check size={13} aria-label="当前激活" />}
                  </span>
                  <span className="theme-editor-swatches" aria-hidden="true">
                    {SEED_FIELDS.map(({ key }) => (
                      <span key={key} style={{ backgroundColor: theme.seeds[key] }} />
                    ))}
                  </span>
                  <span className="theme-editor-item-meta">
                    <span>{theme.kind === 'dark' ? '深色' : '浅色'}</span>
                    <span>{active ? '已激活' : selected ? '编辑中' : '自定义'}</span>
                  </span>
                </button>
              )
            })}
          </div>
          {workingThemes.length === 0 && (
            <div className="theme-editor-list-empty">还没有主题，新建或导入一个开始吧。</div>
          )}
        </div>

        {selectedTheme ? (
          <div className="theme-editor-detail">
            <div className="theme-editor-detail-head">
              <div>
                <h2>编辑主题</h2>
                <p>颜色会按当前{resolvedTheme === 'dark' ? '深色' : '浅色'}模式自动推导层级与代码高亮。</p>
              </div>
              <div className="settings-actions">
                <button type="button" className="btn-small" disabled={busy} onClick={() => addTheme(true)}>
                  <Copy size={13} />
                  复制
                </button>
                <button
                  type="button"
                  className={`btn-small${deleteArmed ? ' is-danger' : ''}`}
                  disabled={busy}
                  onClick={() => (deleteArmed ? deleteSelected() : setDeleteArmed(true))}
                >
                  <Trash2 size={13} />
                  {deleteArmed ? '确认删除' : '删除'}
                </button>
                {deleteArmed && (
                  <button type="button" className="btn-small" disabled={busy} onClick={() => setDeleteArmed(false)}>
                    取消
                  </button>
                )}
                <button type="button" className="btn-small" disabled={busy} onClick={exportSelected}>
                  <Download size={13} />
                  导出
                </button>
              </div>
            </div>

            <fieldset className="theme-editor-fields" disabled={busy}>
              <div className="theme-editor-form-grid">
                <label className="theme-editor-field theme-editor-name-field">
                  <span>主题名称</span>
                  <input
                    type="text"
                    className="text-input"
                    value={selectedTheme.name}
                    maxLength={80}
                    onChange={(event) => updateSelected({ name: event.target.value })}
                  />
                </label>
                <div className="theme-editor-field">
                  <span id="theme-editor-kind-label">主题类型</span>
                  <Segments
                    labelId="theme-editor-kind-label"
                    value={selectedTheme.kind}
                    onChange={(kind) => updateSelected({ kind })}
                    options={[
                      { value: 'dark', label: '深色' },
                      { value: 'light', label: '浅色' },
                    ]}
                  />
                </div>
              </div>

              <div className="theme-editor-seed-grid">
                {SEED_FIELDS.map(({ key, label }) => (
                  <label key={key} className="theme-editor-color-field">
                    <span>{label}</span>
                    <span className="theme-editor-color-control">
                      <input
                        type="color"
                        value={colorInputValue(selectedTheme.seeds[key])}
                        aria-label={`${label}种子色`}
                        onChange={(event) =>
                          updateSelected({ seeds: { ...selectedTheme.seeds, [key]: event.target.value } })
                        }
                      />
                      <code>{selectedTheme.seeds[key]}</code>
                    </span>
                  </label>
                ))}
              </div>
            </fieldset>

            <div className="theme-editor-preview" style={previewStyle} aria-label="自定义主题实时预览">
              <div className="theme-editor-preview-bar">
                <span className="theme-editor-preview-dots" aria-hidden="true"><span /><span /><span /></span>
                <span>{selectedTheme.name || '未命名主题'}</span>
                <span>{resolvedTheme === 'dark' ? 'Dark' : 'Light'}</span>
              </div>
              <div className="theme-editor-preview-body">
                <div className="theme-editor-preview-sidebar" aria-hidden="true">
                  <span className="is-active" /><span /><span />
                </div>
                <div className="theme-editor-preview-main">
                  <div className="theme-editor-preview-bubble">自定义主题实时预览</div>
                  <pre className="theme-editor-preview-code"><code><span className="is-keyword">const</span> theme = <span className="is-string">'agentui'</span>{'\n'}<span className="is-fn">render</span>(theme)</code></pre>
                  <div className="theme-editor-preview-composer">
                    <span>描述你想完成的任务…</span>
                    <span className="theme-editor-preview-send" aria-hidden="true" />
                  </div>
                </div>
              </div>
            </div>

            <div className="theme-editor-footer">
              <p>所有改动都会实时预览，点击保存写入外观设置。</p>
              <div className="settings-actions">
                <button
                  type="button"
                  className="btn-small"
                  disabled={busy || selectedTheme.id === activeThemeId}
                  onClick={() => void activateSelected()}
                >
                  {selectedTheme.id === activeThemeId && <Check size={13} />}
                  {selectedTheme.id === activeThemeId ? '当前已激活' : '激活主题'}
                </button>
                <button type="button" className="btn-primary" disabled={busy} onClick={() => void saveThemes()}>
                  <Save size={13} />
                  保存主题
                </button>
              </div>
            </div>
          </div>
        ) : (
          <div className="theme-editor-empty">
            <p>创建自定义主题后，可在这里调整名称、类型与种子颜色。</p>
            <button type="button" className="btn-primary" disabled={busy} onClick={() => addTheme(false)}>
              <Plus size={13} />
              新建主题
            </button>
          </div>
        )}
      </div>
    </section>
  )
}
