/**
 * Curated color theme presets and built-in gradient wallpaper metadata for AgentUI.
 * Pure data module shared across main, preload, renderer, and tests.
 */

export const THEME_PRESET_IDS = [
  'default',
  'catppuccin',
  'tokyo-night',
  'dracula',
  'nord',
  'codex-slate',
  'rose-pine',
  'oled',
] as const

export type ThemePresetId = (typeof THEME_PRESET_IDS)[number]

export interface ThemePresetMeta {
  id: ThemePresetId
  label: string
  description: string
  /** Preview swatch hexes [bg, panel, accent, text] for dark & light modes. */
  swatches: {
    dark: readonly [string, string, string, string]
    light: readonly [string, string, string, string]
  }
}

export const THEME_PRESETS: readonly ThemePresetMeta[] = [
  {
    id: 'default',
    label: '默认青灰',
    description: 'AgentUI 原生深浅青灰与暖纸平衡配色',
    swatches: {
      dark: ['#18191b', '#1e1f21', '#a7deca', '#edecea'],
      light: ['#faf9f7', '#f0efec', '#236247', '#252726'],
    },
  },
  {
    id: 'catppuccin',
    label: 'Catppuccin',
    description: '暗色 Mocha 柔夜紫 / 浅色 Latte 奶油紫罗兰',
    swatches: {
      dark: ['#1e1e2e', '#181825', '#cba6f7', '#cdd6f4'],
      light: ['#eff1f5', '#e6e9ef', '#8839ef', '#4c4f69'],
    },
  },
  {
    id: 'tokyo-night',
    label: 'Tokyo Night',
    description: '暗色东京霓虹夜蓝 / 浅色东京晴日灰蓝',
    swatches: {
      dark: ['#1a1b26', '#16161e', '#7aa2f7', '#c0caf5'],
      light: ['#e6e7ed', '#d8dae3', '#2e7de9', '#343b58'],
    },
  },
  {
    id: 'dracula',
    label: 'Dracula',
    description: '经典高辨识度紫粉配色与浅色柔纸适配',
    swatches: {
      dark: ['#282a36', '#21222c', '#bd93f9', '#f8f8f2'],
      light: ['#f8f8f2', '#eeeee6', '#7c3aed', '#282a36'],
    },
  },
  {
    id: 'nord',
    label: 'Nord',
    description: '北欧极地冷蓝灰与冰川青低疲劳色板',
    swatches: {
      dark: ['#2e3440', '#272c36', '#88c0d0', '#eceff4'],
      light: ['#eceff4', '#e5e9f0', '#5e81ac', '#2e3440'],
    },
  },
  {
    id: 'codex-slate',
    label: 'Codex Slate',
    description: '石板冷蓝底色与青绿高亮，贴近 Codex / OMP 风格',
    swatches: {
      dark: ['#1b1f2b', '#161a24', '#5eead4', '#e6edf7'],
      light: ['#f4f6fa', '#eaedf4', '#0f766e', '#1e2433'],
    },
  },
  {
    id: 'rose-pine',
    label: 'Rosé Pine',
    description: '暗色优雅玫瑰松 / 浅色 Dawn 晨曦暖米',
    swatches: {
      dark: ['#191724', '#1f1d2e', '#ebbcba', '#e0def4'],
      light: ['#faf4ed', '#f2e9e1', '#b4637a', '#575279'],
    },
  },
  {
    id: 'oled',
    label: 'OLED 纯黑',
    description: '极致 #000000 纯黑省电与高对比极简白纸',
    swatches: {
      dark: ['#000000', '#0a0b0d', '#5eead4', '#f4f4f5'],
      light: ['#ffffff', '#f5f6f7', '#0f766e', '#111315'],
    },
  },
]

export function isThemePresetId(value: unknown): value is ThemePresetId {
  return typeof value === 'string' && (THEME_PRESET_IDS as readonly string[]).includes(value)
}

export const WALLPAPER_MODES = ['none', 'preset', 'custom'] as const
export type WallpaperMode = (typeof WALLPAPER_MODES)[number]

export const WALLPAPER_FITS = ['cover', 'contain'] as const
export type WallpaperFit = (typeof WALLPAPER_FITS)[number]

export const WALLPAPER_PRESET_IDS = [
  'aurora',
  'midnight-ocean',
  'sunset-silk',
  'forest-fog',
  'cyber-glow',
  'warm-paper',
] as const

export type WallpaperPresetId = (typeof WALLPAPER_PRESET_IDS)[number]

export interface WallpaperPresetMeta {
  id: WallpaperPresetId
  label: string
  /** Pure CSS gradient background for preview thumbnails and dark/light rendering. */
  darkGradient: string
  lightGradient: string
}

export const WALLPAPER_PRESETS: readonly WallpaperPresetMeta[] = [
  {
    id: 'aurora',
    label: '极光青紫',
    darkGradient:
      'radial-gradient(circle at 18% 22%, rgba(56, 189, 248, 0.42), transparent 48%), radial-gradient(circle at 82% 26%, rgba(168, 85, 247, 0.44), transparent 50%), radial-gradient(circle at 52% 88%, rgba(52, 211, 153, 0.34), transparent 52%), linear-gradient(135deg, #0b1020 0%, #15142b 52%, #0c1f24 100%)',
    lightGradient:
      'radial-gradient(circle at 18% 22%, rgba(56, 189, 248, 0.34), transparent 50%), radial-gradient(circle at 82% 24%, rgba(192, 132, 252, 0.34), transparent 52%), radial-gradient(circle at 52% 86%, rgba(52, 211, 153, 0.28), transparent 52%), linear-gradient(135deg, #eef6ff 0%, #f5efff 52%, #ebfbf5 100%)',
  },
  {
    id: 'midnight-ocean',
    label: '深海幽蓝',
    darkGradient:
      'radial-gradient(circle at 14% 78%, rgba(14, 165, 233, 0.36), transparent 52%), radial-gradient(circle at 84% 18%, rgba(99, 102, 241, 0.38), transparent 48%), linear-gradient(155deg, #07111f 0%, #0d1d36 48%, #091426 100%)',
    lightGradient:
      'radial-gradient(circle at 14% 78%, rgba(56, 189, 248, 0.30), transparent 52%), radial-gradient(circle at 84% 18%, rgba(129, 140, 248, 0.30), transparent 50%), linear-gradient(155deg, #ebf4ff 0%, #e4ecfb 52%, #edf6ff 100%)',
  },
  {
    id: 'sunset-silk',
    label: '暮光琥珀',
    darkGradient:
      'radial-gradient(circle at 22% 18%, rgba(251, 146, 60, 0.38), transparent 48%), radial-gradient(circle at 82% 76%, rgba(244, 63, 94, 0.36), transparent 52%), radial-gradient(circle at 56% 42%, rgba(168, 85, 247, 0.26), transparent 54%), linear-gradient(140deg, #1d1216 0%, #241626 54%, #18131d 100%)',
    lightGradient:
      'radial-gradient(circle at 22% 18%, rgba(253, 186, 116, 0.44), transparent 50%), radial-gradient(circle at 82% 76%, rgba(251, 113, 133, 0.32), transparent 52%), linear-gradient(140deg, #fff6ec 0%, #fdf0f4 54%, #f8f1fb 100%)',
  },
  {
    id: 'forest-fog',
    label: '晨雾松林',
    darkGradient:
      'radial-gradient(circle at 26% 24%, rgba(52, 211, 153, 0.34), transparent 50%), radial-gradient(circle at 78% 80%, rgba(20, 184, 166, 0.30), transparent 54%), linear-gradient(145deg, #0b1815 0%, #102420 50%, #0d1619 100%)',
    lightGradient:
      'radial-gradient(circle at 26% 24%, rgba(110, 231, 183, 0.38), transparent 50%), radial-gradient(circle at 78% 80%, rgba(94, 234, 212, 0.32), transparent 54%), linear-gradient(145deg, #edf8f3 0%, #e7f4ee 52%, #eef6f6 100%)',
  },
  {
    id: 'cyber-glow',
    label: '赛博星云',
    darkGradient:
      'radial-gradient(circle at 15% 15%, rgba(236, 72, 153, 0.38), transparent 45%), radial-gradient(circle at 85% 25%, rgba(59, 130, 246, 0.42), transparent 48%), radial-gradient(circle at 50% 90%, rgba(139, 92, 246, 0.38), transparent 52%), linear-gradient(135deg, #100c1e 0%, #16102d 50%, #0b162a 100%)',
    lightGradient:
      'radial-gradient(circle at 15% 15%, rgba(244, 114, 182, 0.30), transparent 46%), radial-gradient(circle at 85% 25%, rgba(96, 165, 250, 0.32), transparent 48%), radial-gradient(circle at 50% 90%, rgba(167, 139, 250, 0.30), transparent 52%), linear-gradient(135deg, #fdf2f8 0%, #f3f0ff 52%, #eff6ff 100%)',
  },
  {
    id: 'warm-paper',
    label: '暖阳流沙',
    darkGradient:
      'radial-gradient(circle at 24% 20%, rgba(245, 158, 11, 0.28), transparent 48%), radial-gradient(circle at 76% 78%, rgba(148, 163, 184, 0.24), transparent 52%), linear-gradient(145deg, #1b1815 0%, #231e19 52%, #19191b 100%)',
    lightGradient:
      'radial-gradient(circle at 24% 20%, rgba(251, 191, 36, 0.34), transparent 50%), radial-gradient(circle at 76% 78%, rgba(167, 222, 202, 0.38), transparent 54%), linear-gradient(145deg, #fcf8f0 0%, #f6f1e6 52%, #f1f5f2 100%)',
  },
]

export function getThemePresetMeta(id: ThemePresetId): ThemePresetMeta {
  return THEME_PRESETS.find((p) => p.id === id) ?? THEME_PRESETS[0]!
}

export function resolveThemeMode(
  theme: 'system' | 'light' | 'dark',
  systemPrefersLight: boolean,
): 'light' | 'dark' {
  if (theme === 'light' || theme === 'dark') return theme
  return systemPrefersLight ? 'light' : 'dark'
}

export function getThemeWindowChrome(
  id: ThemePresetId,
  mode: 'light' | 'dark',
): { backgroundColor: string; symbolColor: string } {
  const preset = getThemePresetMeta(id)
  const [backgroundColor, , , symbolColor] = preset.swatches[mode]
  return { backgroundColor, symbolColor }
}

export function isWallpaperPresetId(value: unknown): value is WallpaperPresetId {
  return typeof value === 'string' && (WALLPAPER_PRESET_IDS as readonly string[]).includes(value)
}

export function getWallpaperPreset(id: WallpaperPresetId): WallpaperPresetMeta {
  return WALLPAPER_PRESETS.find((p) => p.id === id) ?? WALLPAPER_PRESETS[0]!
}

export const SURFACE_OPACITY_RANGE = { min: 45, max: 98, default: 84 } as const
export const WALLPAPER_BLUR_RANGE = { min: 0, max: 24, default: 0 } as const
export const WALLPAPER_VEIL_RANGE = { min: 0, max: 85, default: 28 } as const
export const GLASS_BLUR_RANGE = { min: 0, max: 24, default: 14 } as const

export const MAX_WALLPAPER_BYTES = 15 * 1024 * 1024

export const ALLOWED_WALLPAPER_MIME_TYPES = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/bmp',
  'image/avif',
] as const

export type WallpaperMimeType = (typeof ALLOWED_WALLPAPER_MIME_TYPES)[number]

export const WALLPAPER_MIME_TO_EXT: Record<WallpaperMimeType, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/bmp': 'bmp',
  'image/avif': 'avif',
}

/**
 * Sniff supported raster wallpaper MIME type from raw file magic bytes.
 * Explicitly excludes SVG or arbitrary text/binary payloads.
 */
export function detectWallpaperMimeFromBytes(bytes: Uint8Array): WallpaperMimeType | null {
  if (bytes.length < 4) return null
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png'
  }
  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg'
  }
  // GIF: GIF87a / GIF89a
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return 'image/gif'
  }
  // WEBP: RIFF....WEBP
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp'
  }
  // BMP: BM
  if (bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return 'image/bmp'
  }
  // AVIF: ISO BMFF box with "ftyp" at offset 4 and avif/avis/mif1 brand
  if (
    bytes.length >= 12 &&
    bytes[4] === 0x66 &&
    bytes[5] === 0x74 &&
    bytes[6] === 0x79 &&
    bytes[7] === 0x70
  ) {
    const brandWindow = String.fromCharCode(...bytes.slice(8, Math.min(bytes.length, 32)))
    if (brandWindow.includes('avif') || brandWindow.includes('avis') || brandWindow.includes('mif1')) {
      return 'image/avif'
    }
  }
  return null
}

function clampInt(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback
  return Math.max(min, Math.min(max, Math.round(value)))
}

export interface GlassTuningInput {
  surfaceOpacity: number
  wallpaperBlur: number
  wallpaperVeil: number
  glassBlur: number
}

/**
 * Pure computation of CSS custom properties driving frosted glass surfaces,
 * wallpaper blur edge-overscan, and contrast veil strength.
 */
export function computeGlassCssVars(
  tuning: GlassTuningInput,
  wallpaperActive: boolean,
): Record<string, string> {
  const opacity = clampInt(
    tuning.surfaceOpacity,
    SURFACE_OPACITY_RANGE.min,
    SURFACE_OPACITY_RANGE.max,
    SURFACE_OPACITY_RANGE.default,
  )
  const wallpaperBlur = clampInt(
    tuning.wallpaperBlur,
    WALLPAPER_BLUR_RANGE.min,
    WALLPAPER_BLUR_RANGE.max,
    WALLPAPER_BLUR_RANGE.default,
  )
  const wallpaperVeil = clampInt(
    tuning.wallpaperVeil,
    WALLPAPER_VEIL_RANGE.min,
    WALLPAPER_VEIL_RANGE.max,
    WALLPAPER_VEIL_RANGE.default,
  )
  const glassBlur = clampInt(
    tuning.glassBlur,
    GLASS_BLUR_RANGE.min,
    GLASS_BLUR_RANGE.max,
    GLASS_BLUR_RANGE.default,
  )

  return {
    '--surface-opacity': `${opacity}%`,
    '--glass-panel-alpha': `${opacity}%`,
    '--glass-elevated-alpha': `${Math.min(96, opacity + 4)}%`,
    '--glass-root-alpha': `${Math.max(18, opacity - 14)}%`,
    '--glass-settings-alpha': `${Math.max(12, opacity - 28)}%`,
    '--glass-code-alpha': `${Math.min(96, opacity + 8)}%`,
    '--glass-floating-alpha': `${Math.min(97, opacity + 10)}%`,
    '--glass-blur': `${glassBlur}px`,
    '--glass-backdrop': wallpaperActive && glassBlur > 0 ? `blur(${glassBlur}px) saturate(1.16)` : 'none',
    '--wallpaper-blur': `${wallpaperBlur}px`,
    '--wallpaper-blur-scale': wallpaperBlur > 0 ? (1 + wallpaperBlur * 0.008).toFixed(4) : '1',
    '--wallpaper-veil': `${wallpaperVeil}%`,
  }
}
