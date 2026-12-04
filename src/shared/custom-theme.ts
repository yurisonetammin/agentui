export type CustomThemeKind = 'dark' | 'light'

export interface CustomThemeSeeds {
  app: string
  surface: string
  text: string
  accent: string
  success: string
  warning: string
  error: string
}

export interface CustomThemeDefinition {
  id: string
  name: string
  kind: CustomThemeKind
  seeds: CustomThemeSeeds
  createdAt: number
  updatedAt: number
}

export const MAX_CUSTOM_THEME_JSON_BYTES = 64 * 1024

const MAX_ID_LENGTH = 128
const MAX_NAME_LENGTH = 80
const SEED_KEYS = ['app', 'surface', 'text', 'accent', 'success', 'warning', 'error'] as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizedText(value: unknown, maxLength: number): string | null {
  if (typeof value !== 'string') return null
  const text = value.trim()
  return text.length > 0 && text.length <= maxLength ? text : null
}

function isSeedColor(value: unknown): value is string {
  return typeof value === 'string' && /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(value.trim())
}

function isTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

const MAX_CUSTOM_THEMES = 24

/** Strict list parse: any invalid entry or duplicate id rejects the whole list. */
export function normalizeCustomThemeList(value: unknown, limit = MAX_CUSTOM_THEMES): CustomThemeDefinition[] | null {
  if (!Array.isArray(value) || value.length > limit) return null
  const themes: CustomThemeDefinition[] = []
  const seen = new Set<string>()
  for (const item of value) {
    const theme = normalizeCustomTheme(item)
    if (!theme || seen.has(theme.id)) return null
    seen.add(theme.id)
    themes.push(theme)
  }
  return themes
}

/** Load path: skip broken entries instead of dropping the whole appearance blob. */
export function coerceCustomThemeList(value: unknown, limit = MAX_CUSTOM_THEMES): CustomThemeDefinition[] {
  if (!Array.isArray(value)) return []
  const themes: CustomThemeDefinition[] = []
  const seen = new Set<string>()
  for (const item of value.slice(0, limit)) {
    const theme = normalizeCustomTheme(item)
    if (!theme || seen.has(theme.id)) continue
    seen.add(theme.id)
    themes.push(theme)
  }
  return themes
}

export function normalizeCustomTheme(value: unknown): CustomThemeDefinition | null {
  if (!isRecord(value)) return null

  const id = normalizedText(value.id, MAX_ID_LENGTH)
  const name = normalizedText(value.name, MAX_NAME_LENGTH)
  const kind = value.kind
  const rawSeeds = value.seeds
  if (!id || !name || (kind !== 'dark' && kind !== 'light') || !isRecord(rawSeeds)) return null
  if (!isTimestamp(value.createdAt) || !isTimestamp(value.updatedAt)) return null

  const seeds = {} as CustomThemeSeeds
  for (const key of SEED_KEYS) {
    const color = rawSeeds[key]
    if (!isSeedColor(color)) return null
    seeds[key] = color.trim()
  }

  return {
    id,
    name,
    kind,
    seeds,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
  }
}

export function customThemeToJson(theme: CustomThemeDefinition): string {
  const normalized = normalizeCustomTheme(theme)
  if (!normalized) throw new Error('Invalid custom theme')
  return JSON.stringify(normalized, null, 2)
}

export function customThemeFromJson(text: string): CustomThemeDefinition {
  if (typeof text !== 'string') throw new Error('Custom theme JSON must be a string')
  if (text.length > MAX_CUSTOM_THEME_JSON_BYTES) {
    throw new Error(`Custom theme JSON exceeds ${MAX_CUSTOM_THEME_JSON_BYTES} bytes`)
  }
  if (new TextEncoder().encode(text).byteLength > MAX_CUSTOM_THEME_JSON_BYTES) {
    throw new Error(`Custom theme JSON exceeds ${MAX_CUSTOM_THEME_JSON_BYTES} bytes`)
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/, ''))
  } catch {
    throw new Error('Invalid custom theme JSON')
  }

  const theme = normalizeCustomTheme(parsed)
  if (!theme) throw new Error('Invalid custom theme JSON')
  return theme
}

function mix(first: string, second: string, firstPercent: number): string {
  return `color-mix(in srgb, ${first} ${firstPercent}%, ${second})`
}

function hexToRgb(hex: string): [number, number, number] {
  const value = hex.replace('#', '')
  const full = value.length === 3 ? value.split('').map((char) => char + char).join('') : value
  return [
    Number.parseInt(full.slice(0, 2), 16),
    Number.parseInt(full.slice(2, 4), 16),
    Number.parseInt(full.slice(4, 6), 16),
  ]
}

function relativeLuminance(hex: string): number {
  const [r, g, b] = hexToRgb(hex).map((channel) => {
    const normalized = channel / 255
    return normalized <= 0.04045 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

function contrastRatio(first: string, second: string): number {
  const a = relativeLuminance(first)
  const b = relativeLuminance(second)
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
}

function readableInk(background: string): string {
  return contrastRatio(background, '#ffffff') >= contrastRatio(background, '#000000')
    ? '#ffffff'
    : '#000000'
}

export function deriveCustomThemeCssVars(
  theme: CustomThemeDefinition,
  mode: 'dark' | 'light',
): Record<string, string> {
  const normalized = normalizeCustomTheme(theme)
  if (!normalized) throw new Error('Invalid custom theme')
  if (mode !== 'dark' && mode !== 'light') throw new Error('Invalid custom theme mode')

  const { app, surface, text, accent, success, warning, error } = normalized.seeds
  const dark = mode === 'dark'

  return {
    '--bg-root': app,
    '--bg-panel': surface,
    '--bg-elevated': mix(surface, text, dark ? 93 : 96),
    '--bg-hover': mix(surface, text, dark ? 88 : 92),
    '--bg-active': mix(surface, accent, dark ? 80 : 86),
    '--bg-code': mix(app, dark ? '#000000' : '#ffffff', dark ? 86 : 96),
    '--border': mix(surface, text, dark ? 85 : 88),
    '--border-strong': mix(surface, text, dark ? 72 : 75),
    '--text-primary': text,
    '--text-secondary': mix(text, app, dark ? 82 : 88),
    '--text-muted': mix(text, app, dark ? 62 : 70),
    '--accent': accent,
    '--accent-ink': readableInk(accent),
    '--accent-soft': mix(surface, accent, dark ? 82 : 86),
    '--pi-color': mix(accent, text, dark ? 70 : 82),
    '--pi-soft': mix(surface, accent, dark ? 85 : 88),
    '--omp-color': success,
    '--omp-soft': mix(surface, success, dark ? 85 : 88),
    '--prime-color': warning,
    '--prime-soft': mix(surface, warning, dark ? 85 : 88),
    '--success': success,
    '--warning': warning,
    '--danger': error,
    '--diff-add-bg': mix(app, success, dark ? 86 : 90),
    '--diff-add-text': mix(success, text, dark ? 85 : 92),
    '--diff-del-bg': mix(app, error, dark ? 86 : 90),
    '--diff-del-text': mix(error, text, dark ? 85 : 92),
    '--cm-keyword': accent,
    '--cm-string': success,
    '--cm-comment': mix(text, app, dark ? 58 : 68),
    '--cm-number': warning,
    '--cm-fn': mix(accent, text, dark ? 72 : 84),
    '--cm-type': mix(accent, success, dark ? 55 : 65),
    '--cm-tag': mix(error, accent, dark ? 78 : 86),
    '--cm-prop': mix(accent, warning, dark ? 65 : 75),
  }
}
