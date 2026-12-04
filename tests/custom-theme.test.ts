import { describe, expect, it } from 'vitest'
import {
  customThemeFromJson,
  customThemeToJson,
  deriveCustomThemeCssVars,
  MAX_CUSTOM_THEME_JSON_BYTES,
  normalizeCustomTheme,
  type CustomThemeDefinition,
} from '../src/shared/custom-theme'

const theme: CustomThemeDefinition = {
  id: 'theme-midnight',
  name: '午夜青',
  kind: 'dark',
  seeds: {
    app: '#18191b',
    surface: '#1e1f21',
    text: '#edecea',
    accent: '#a7deca',
    success: '#34d399',
    warning: '#fbbf24',
    error: '#f87171',
  },
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_001_000,
}

const REQUIRED_CSS_VARS = [
  '--bg-root',
  '--bg-panel',
  '--bg-elevated',
  '--bg-hover',
  '--bg-active',
  '--bg-code',
  '--border',
  '--border-strong',
  '--text-primary',
  '--text-secondary',
  '--text-muted',
  '--accent',
  '--accent-ink',
  '--accent-soft',
  '--pi-color',
  '--pi-soft',
  '--omp-color',
  '--omp-soft',
  '--prime-color',
  '--prime-soft',
  '--success',
  '--warning',
  '--danger',
  '--diff-add-bg',
  '--diff-add-text',
  '--diff-del-bg',
  '--diff-del-text',
  '--cm-keyword',
  '--cm-string',
  '--cm-comment',
  '--cm-number',
  '--cm-fn',
  '--cm-type',
  '--cm-tag',
  '--cm-prop',
] as const

describe('custom themes', () => {
  it('normalizes a valid theme without retaining mutable seed references', () => {
    const normalized = normalizeCustomTheme(theme)
    expect(normalized).toEqual(theme)
    expect(normalized).not.toBe(theme)
    expect(normalized?.seeds).not.toBe(theme.seeds)
  })

  it('trims text fields and accepts short hex seed colors', () => {
    const normalized = normalizeCustomTheme({
      ...theme,
      id: '  theme-short  ',
      name: '  短色号  ',
      seeds: { ...theme.seeds, app: ' #abc ' },
      ignored: true,
    })
    expect(normalized).toEqual({
      ...theme,
      id: 'theme-short',
      name: '短色号',
      seeds: { ...theme.seeds, app: '#abc' },
    })
    expect(() => deriveCustomThemeCssVars(normalized!, 'dark')).not.toThrow()
  })

  it('rejects malformed themes and unsafe seed values', () => {
    const invalidValues: unknown[] = [
      null,
      [],
      {},
      { ...theme, id: '   ' },
      { ...theme, name: '' },
      { ...theme, kind: 'sepia' },
      { ...theme, createdAt: -1 },
      { ...theme, updatedAt: 1.5 },
      { ...theme, seeds: null },
      { ...theme, seeds: { ...theme.seeds, accent: 'not-a-color' } },
      { ...theme, seeds: { ...theme.seeds, app: '#fff; background: red' } },
      { ...theme, seeds: { ...theme.seeds, error: undefined } },
    ]

    for (const value of invalidValues) {
      expect(normalizeCustomTheme(value)).toBeNull()
    }
  })

  it('round-trips through JSON and emits only the normalized contract', () => {
    const json = customThemeToJson(theme)
    expect(JSON.parse(json)).toEqual(theme)
    expect(customThemeFromJson(json)).toEqual(theme)
    expect(customThemeFromJson(`\uFEFF${json}`)).toEqual(theme)
  })

  it('rejects invalid JSON, invalid shapes, and oversized imports', () => {
    expect(() => customThemeFromJson('{')).toThrow(/Invalid custom theme JSON/)
    expect(() => customThemeFromJson(JSON.stringify({ ...theme, kind: 'unknown' }))).toThrow(
      /Invalid custom theme JSON/,
    )
    expect(() =>
      customThemeFromJson(JSON.stringify({ ...theme, name: 'x'.repeat(MAX_CUSTOM_THEME_JSON_BYTES) })),
    ).toThrow(/exceeds/)
  })

  it('derives every required CSS variable for both resolved modes', () => {
    for (const mode of ['dark', 'light'] as const) {
      const vars = deriveCustomThemeCssVars(theme, mode)
      expect(Object.keys(vars)).toEqual(expect.arrayContaining([...REQUIRED_CSS_VARS]))
      expect(vars['--bg-root']).toBe(theme.seeds.app)
      expect(vars['--bg-panel']).toBe(theme.seeds.surface)
      expect(vars['--text-primary']).toBe(theme.seeds.text)
      expect(vars['--accent']).toBe(theme.seeds.accent)
      expect(vars['--success']).toBe(theme.seeds.success)
      expect(vars['--warning']).toBe(theme.seeds.warning)
      expect(vars['--danger']).toBe(theme.seeds.error)

      for (const name of REQUIRED_CSS_VARS) {
        expect(vars[name]).toMatch(/^(?:#[0-9a-f]{3,6}|color-mix\(in srgb, [^;]+\))$/i)
      }
    }
  })

  it('changes derived neutral layers with the resolved mode', () => {
    const dark = deriveCustomThemeCssVars(theme, 'dark')
    const light = deriveCustomThemeCssVars(theme, 'light')
    expect(dark['--bg-code']).not.toBe(light['--bg-code'])
    expect(dark['--text-secondary']).not.toBe(light['--text-secondary'])
    expect(dark['--border-strong']).not.toBe(light['--border-strong'])
  })

  it('chooses readable accent ink and rejects invalid derive inputs', () => {
    expect(
      deriveCustomThemeCssVars(
        { ...theme, seeds: { ...theme.seeds, accent: '#ffffff' } },
        'light',
      )['--accent-ink'],
    ).toBe('#000000')
    expect(
      deriveCustomThemeCssVars(
        { ...theme, seeds: { ...theme.seeds, accent: '#000000' } },
        'dark',
      )['--accent-ink'],
    ).toBe('#ffffff')
    expect(() => deriveCustomThemeCssVars({ ...theme, name: '' }, 'dark')).toThrow(/Invalid custom theme/)
  })
})
