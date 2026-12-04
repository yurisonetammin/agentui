import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { WallpaperService } from '../electron/main/wallpaper-service'
import { StateStore } from '../electron/main/store'
import { DEFAULT_APPEARANCE, normalizeAppearance } from '../src/shared/settings'
import {
  computeGlassCssVars,
  detectWallpaperMimeFromBytes,
  getThemePresetMeta,
  getThemeWindowChrome,
  getWallpaperPreset,
  MAX_WALLPAPER_BYTES,
  resolveThemeMode,
  THEME_PRESETS,
  WALLPAPER_PRESETS,
} from '../src/shared/themes'

const ONE_BY_ONE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2DcAAAAASUVORK5CYII='

describe('themes, appearance settings, and wallpaper service', () => {
  const dirs: string[] = []

  afterEach(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true })
    dirs.length = 0
  })

  it('provides valid theme presets, wallpaper presets, and window chrome resolution', () => {
    expect(THEME_PRESETS.length).toBe(8)
    for (const preset of THEME_PRESETS) {
      expect(preset.swatches.dark).toHaveLength(4)
      expect(preset.swatches.light).toHaveLength(4)
      for (const hex of [...preset.swatches.dark, ...preset.swatches.light]) {
        expect(hex).toMatch(/^#[0-9a-fA-F]{6}$/)
      }
    }
    expect(WALLPAPER_PRESETS.length).toBe(6)
    expect(getThemePresetMeta('catppuccin').label).toBe('Catppuccin')
    expect(getWallpaperPreset('aurora').label).toBe('极光青紫')

    expect(resolveThemeMode('system', true)).toBe('light')
    expect(resolveThemeMode('system', false)).toBe('dark')
    expect(resolveThemeMode('dark', true)).toBe('dark')
    expect(resolveThemeMode('light', false)).toBe('light')

    expect(getThemeWindowChrome('oled', 'dark')).toEqual({
      backgroundColor: '#000000',
      symbolColor: '#f4f4f5',
    })
    expect(getThemeWindowChrome('oled', 'light')).toEqual({
      backgroundColor: '#ffffff',
      symbolColor: '#111315',
    })
  })

  it('computes clamped frosted glass CSS variables and blur overscan', () => {
    const active = computeGlassCssVars(
      { surfaceOpacity: 72, wallpaperBlur: 10, wallpaperVeil: 40, glassBlur: 16 },
      true,
    )
    expect(active['--surface-opacity']).toBe('72%')
    expect(active['--glass-panel-alpha']).toBe('72%')
    expect(active['--glass-backdrop']).toBe('blur(16px) saturate(1.16)')
    expect(active['--wallpaper-blur']).toBe('10px')
    expect(active['--wallpaper-blur-scale']).toBe('1.0800')
    expect(active['--wallpaper-veil']).toBe('40%')

    const clamped = computeGlassCssVars(
      { surfaceOpacity: 5, wallpaperBlur: 99, wallpaperVeil: -10, glassBlur: 0 },
      false,
    )
    expect(clamped['--surface-opacity']).toBe('45%')
    expect(clamped['--wallpaper-blur']).toBe('24px')
    expect(clamped['--wallpaper-veil']).toBe('0%')
    expect(clamped['--glass-backdrop']).toBe('none')
  })

  it('normalizes legacy and out-of-range appearance values and persists them via StateStore', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentui-theme-store-'))
    dirs.push(dir)
    const file = join(dir, 'state.json')
    writeFileSync(
      file,
      JSON.stringify({
        appearance: {
          theme: 'dark',
          themePreset: 'unknown-preset',
          wallpaperMode: 'custom',
          surfaceOpacity: 200,
          glassBlur: 12.6,
        },
      }),
      'utf8',
    )

    const store = new StateStore(file)
    expect(store.snapshot().appearance).toEqual({
      ...DEFAULT_APPEARANCE,
      theme: 'dark',
      themePreset: 'default',
      wallpaperMode: 'custom',
      surfaceOpacity: DEFAULT_APPEARANCE.surfaceOpacity,
      glassBlur: 13,
    })

    const normalized = normalizeAppearance({
      themePreset: 'tokyo-night',
      wallpaperMode: 'preset',
      wallpaperPreset: 'cyber-glow',
      wallpaperFit: 'contain',
      surfaceOpacity: 68,
      wallpaperBlur: 8,
      wallpaperVeil: 35,
      glassBlur: 18,
    })
    store.mutate((draft) => {
      draft.appearance = normalized
    })
    expect(new StateStore(file).snapshot().appearance).toEqual(normalized)
  })

  it('sniffs supported raster wallpaper magic bytes and rejects SVG/text payloads', () => {
    const png = Buffer.from(ONE_BY_ONE_PNG_BASE64, 'base64')
    expect(detectWallpaperMimeFromBytes(png)).toBe('image/png')
    expect(detectWallpaperMimeFromBytes(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe('image/jpeg')
    expect(detectWallpaperMimeFromBytes(Buffer.from('GIF89a'))).toBe('image/gif')
    expect(detectWallpaperMimeFromBytes(Buffer.from('RIFF\x00\x00\x00\x00WEBP'))).toBe('image/webp')
    expect(detectWallpaperMimeFromBytes(new Uint8Array([0x42, 0x4d, 0x00, 0x00]))).toBe('image/bmp')
    expect(detectWallpaperMimeFromBytes(Buffer.from('\x00\x00\x00\x1cftypavif'))).toBe('image/avif')

    expect(detectWallpaperMimeFromBytes(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'))).toBeNull()
    expect(detectWallpaperMimeFromBytes(Buffer.from('plain text'))).toBeNull()
    expect(detectWallpaperMimeFromBytes(new Uint8Array([]))).toBeNull()
  })

  it('stores, replaces, imports, validates, and clears custom wallpapers atomically', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentui-wp-'))
    dirs.push(dir)
    const svc = new WallpaperService(dir)

    expect(svc.get().exists).toBe(false)

    const savedPng = svc.saveData({
      dataBase64: ONE_BY_ONE_PNG_BASE64,
      mimeType: 'image/png',
      fileName: 'desktop-bg.png',
    })
    expect(savedPng.exists).toBe(true)
    expect(savedPng.mimeType).toBe('image/png')
    expect(savedPng.fileName).toBe('desktop-bg.png')
    expect(savedPng.dataUrl).toBe(`data:image/png;base64,${ONE_BY_ONE_PNG_BASE64}`)

    const reloaded = svc.get()
    expect(reloaded.exists).toBe(true)
    expect(reloaded.fileName).toBe('desktop-bg.png')

    // Replace with JPEG file import and verify extension cleanup
    const jpgPath = join(dir, 'sample.jpg')
    writeFileSync(jpgPath, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]))
    const importedJpg = svc.importFile(jpgPath)
    expect(importedJpg.mimeType).toBe('image/jpeg')
    expect(svc.get().mimeType).toBe('image/jpeg')

    // Reject SVG and oversized data
    expect(() =>
      svc.saveData({
        dataBase64: Buffer.from('<svg></svg>').toString('base64'),
        mimeType: 'image/svg+xml',
        fileName: 'bad.svg',
      }),
    ).toThrow()

    const hugeBase64 = Buffer.alloc(MAX_WALLPAPER_BYTES + 16, 0xff).toString('base64')
    expect(() =>
      svc.saveData({
        dataBase64: hugeBase64,
        mimeType: 'image/jpeg',
        fileName: 'huge.jpg',
      }),
    ).toThrow()

    svc.clear()
    expect(svc.get().exists).toBe(false)
  })
})
