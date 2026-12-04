import { HARNESS_IDS, THINKING_LEVELS, type HarnessId, type ThinkingLevel } from './types'
import {
  GLASS_BLUR_RANGE,
  isThemePresetId,
  isWallpaperPresetId,
  SURFACE_OPACITY_RANGE,
  WALLPAPER_BLUR_RANGE,
  WALLPAPER_VEIL_RANGE,
  type ThemePresetId,
  type WallpaperFit,
  type WallpaperMode,
  type WallpaperPresetId,
} from './themes'
import { coerceCustomThemeList, type CustomThemeDefinition } from './custom-theme'

export interface HarnessDefaults {
  model: { provider: string; id: string } | null
  thinkingLevel: ThinkingLevel | null
}

export interface AppearanceSettings {
  theme: 'system' | 'light' | 'dark'
  themePreset: ThemePresetId
  conversationWidth: 'standard' | 'wide' | 'full'
  codeFontSize: 12 | 13 | 14 | 16
  /** UI text size, independent from code font size. */
  uiFontSize: 12 | 13 | 14 | 15
  /** Control and row spacing for compact vs comfortable workspaces. */
  density: 'compact' | 'comfortable'
  /** Corner language used by panels, cards, buttons and inputs. */
  cornerStyle: 'sharp' | 'rounded' | 'soft'
  reduceMotion: boolean
  terminalPlacement: 'right' | 'bottom'
  /** Closing the main window hides to system tray so scheduled tasks stay active. */
  closeToTray: boolean
  wallpaperMode: WallpaperMode
  wallpaperPreset: WallpaperPresetId
  wallpaperFit: WallpaperFit
  surfaceOpacity: number
  wallpaperBlur: number
  wallpaperVeil: number
  glassBlur: number
  /** User-authored seed-color themes and the currently active custom theme. */
  customThemes: CustomThemeDefinition[]
  activeCustomThemeId: string | null
}

export interface ConversationSettings {
  enterWhileRunning: 'followUp' | 'steer'
  collapseToolGroups: boolean
}

export const DEFAULT_CONVERSATION: ConversationSettings = {
  enterWhileRunning: 'followUp',
  collapseToolGroups: true,
}

export function normalizeConversation(value?: Partial<ConversationSettings> | null): ConversationSettings {
  return {
    enterWhileRunning: value?.enterWhileRunning === 'steer' ? 'steer' : 'followUp',
    collapseToolGroups: value?.collapseToolGroups !== false,
  }
}

export const DEFAULT_APPEARANCE: AppearanceSettings = {
  theme: 'system',
  themePreset: 'default',
  conversationWidth: 'standard',
  codeFontSize: 12,
  uiFontSize: 14,
  density: 'comfortable',
  cornerStyle: 'rounded',
  reduceMotion: false,
  terminalPlacement: 'right',
  closeToTray: false,
  wallpaperMode: 'none',
  wallpaperPreset: 'aurora',
  wallpaperFit: 'cover',
  surfaceOpacity: SURFACE_OPACITY_RANGE.default,
  wallpaperBlur: WALLPAPER_BLUR_RANGE.default,
  wallpaperVeil: WALLPAPER_VEIL_RANGE.default,
  glassBlur: GLASS_BLUR_RANGE.default,
  customThemes: [],
  activeCustomThemeId: null,
}

export const DEFAULT_HARNESS_SETTINGS: HarnessDefaults = { model: null, thinkingLevel: null }
export const CODE_FONT_SIZES = [12, 13, 14, 16] as const
export const UI_FONT_SIZES = [12, 13, 14, 15] as const
export const THINKING_LABELS: Record<ThinkingLevel, string> = {
  off: '关闭', minimal: '极低', low: '低', medium: '中', high: '高', xhigh: '很高', max: '最高',
}

function clampOrDefault(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  const n = Math.round(value)
  return n >= min && n <= max ? n : fallback
}

export function normalizeAppearance(value?: Partial<AppearanceSettings> | null): AppearanceSettings {
  const customThemes = coerceCustomThemeList(value?.customThemes)
  return {
    theme: value?.theme === 'light' || value?.theme === 'dark' ? value.theme : 'system',
    themePreset: isThemePresetId(value?.themePreset) ? value.themePreset : 'default',
    conversationWidth: value?.conversationWidth === 'wide' || value?.conversationWidth === 'full'
      ? value.conversationWidth : 'standard',
    codeFontSize: value?.codeFontSize && CODE_FONT_SIZES.includes(value.codeFontSize) ? value.codeFontSize : 12,
    uiFontSize: value?.uiFontSize && UI_FONT_SIZES.includes(value.uiFontSize) ? value.uiFontSize : 14,
    density: value?.density === 'compact' ? 'compact' : 'comfortable',
    cornerStyle: value?.cornerStyle === 'sharp' || value?.cornerStyle === 'soft' ? value.cornerStyle : 'rounded',
    reduceMotion: value?.reduceMotion === true,
    terminalPlacement: value?.terminalPlacement === 'bottom' ? 'bottom' : 'right',
    closeToTray: value?.closeToTray === true,
    wallpaperMode: value?.wallpaperMode === 'preset' || value?.wallpaperMode === 'custom' ? value.wallpaperMode : 'none',
    wallpaperPreset: isWallpaperPresetId(value?.wallpaperPreset) ? value.wallpaperPreset : 'aurora',
    wallpaperFit: value?.wallpaperFit === 'contain' ? 'contain' : 'cover',
    surfaceOpacity: clampOrDefault(value?.surfaceOpacity, SURFACE_OPACITY_RANGE.min, SURFACE_OPACITY_RANGE.max, SURFACE_OPACITY_RANGE.default),
    wallpaperBlur: clampOrDefault(value?.wallpaperBlur, WALLPAPER_BLUR_RANGE.min, WALLPAPER_BLUR_RANGE.max, WALLPAPER_BLUR_RANGE.default),
    wallpaperVeil: clampOrDefault(value?.wallpaperVeil, WALLPAPER_VEIL_RANGE.min, WALLPAPER_VEIL_RANGE.max, WALLPAPER_VEIL_RANGE.default),
    glassBlur: clampOrDefault(value?.glassBlur, GLASS_BLUR_RANGE.min, GLASS_BLUR_RANGE.max, GLASS_BLUR_RANGE.default),
    customThemes,
    activeCustomThemeId: resolveActiveCustomThemeId(value?.activeCustomThemeId, customThemes),
  }
}

function resolveActiveCustomThemeId(value: unknown, themes: CustomThemeDefinition[]): string | null {
  if (typeof value !== 'string') return null
  const id = value.trim()
  return id && themes.some((theme) => theme.id === id) ? id : null
}

export function normalizeHarnessDefaults(value?: Partial<HarnessDefaults> | null): HarnessDefaults {
  const model = value?.model
  const provider = typeof model?.provider === 'string' ? model.provider.trim() : ''
  const id = typeof model?.id === 'string' ? model.id.trim() : ''
  return {
    model: provider && id ? { provider, id } : null,
    thinkingLevel: value?.thinkingLevel && THINKING_LEVELS.includes(value.thinkingLevel) ? value.thinkingLevel : null,
  }
}

export function normalizeHarnessSettings(values?: Partial<Record<HarnessId, HarnessDefaults>> | null) {
  const defaults: Partial<Record<HarnessId, HarnessDefaults>> = {}
  for (const id of HARNESS_IDS) {
    if (values?.[id]) defaults[id] = normalizeHarnessDefaults(values[id])
  }
  return defaults
}
