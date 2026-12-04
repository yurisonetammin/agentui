import { useRef, useState } from 'react'
import { Check, CircleAlert, ImagePlus, RotateCcw, Sparkles, Trash2 } from 'lucide-react'
import { CODE_FONT_SIZES, DEFAULT_APPEARANCE, UI_FONT_SIZES, type AppearanceSettings } from '@shared/settings'
import {
  ALLOWED_WALLPAPER_MIME_TYPES,
  GLASS_BLUR_RANGE,
  getWallpaperPreset,
  SURFACE_OPACITY_RANGE,
  THEME_PRESETS,
  WALLPAPER_BLUR_RANGE,
  WALLPAPER_PRESETS,
  WALLPAPER_VEIL_RANGE,
} from '@shared/themes'
import type { CustomWallpaperInfo } from '@shared/types'
import { errorText, Segments, SettingsRow } from './SettingsControls'
import { ThemeEditor } from './ThemeEditor'

interface Props {
  settings: AppearanceSettings
  resolvedTheme: 'light' | 'dark'
  customWallpaper: CustomWallpaperInfo
  onPreview: (patch: Partial<AppearanceSettings>) => void
  onSave: (patch: Partial<AppearanceSettings>) => Promise<void>
  onPickWallpaper: () => Promise<void>
  onUploadWallpaperFile: (file: File) => Promise<void>
  onClearWallpaper: () => Promise<void>
  focusMode?: boolean
  onToggleFocusMode?: () => void
}

function formatBytes(sizeBytes: number): string {
  if (!sizeBytes || sizeBytes <= 0) return '0 KB'
  if (sizeBytes >= 1024 * 1024) return `${(sizeBytes / (1024 * 1024)).toFixed(1)} MB`
  return `${Math.max(1, Math.round(sizeBytes / 1024))} KB`
}

export function SettingsAppearancePage({
  settings,
  resolvedTheme,
  customWallpaper,
  onPreview,
  onSave,
  onPickWallpaper,
  onUploadWallpaperFile,
  onClearWallpaper,
  focusMode = false,
  onToggleFocusMode,
}: Props) {
  const [saving, setSaving] = useState(false)
  const [wallpaperBusy, setWallpaperBusy] = useState(false)
  const [dragOver, setDragOver] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)

  async function save(patch: Partial<AppearanceSettings>) {
    setSaving(true)
    setError(null)
    try {
      await onSave(patch)
    } catch (err) {
      setError(errorText(err))
    } finally {
      setSaving(false)
    }
  }

  async function runWallpaperAction(fn: () => Promise<void>) {
    setWallpaperBusy(true)
    setError(null)
    try {
      await fn()
    } catch (err) {
      setError(errorText(err))
    } finally {
      setWallpaperBusy(false)
    }
  }

  const presetWallpaper = getWallpaperPreset(settings.wallpaperPreset)
  const presetGradient = resolvedTheme === 'light' ? presetWallpaper.lightGradient : presetWallpaper.darkGradient
  const hasCustomImage = settings.wallpaperMode === 'custom' && customWallpaper.exists && Boolean(customWallpaper.dataUrl)
  const wallpaperActive = settings.wallpaperMode === 'preset' || hasCustomImage
  const glassModified =
    settings.surfaceOpacity !== DEFAULT_APPEARANCE.surfaceOpacity ||
    settings.glassBlur !== DEFAULT_APPEARANCE.glassBlur ||
    settings.wallpaperBlur !== DEFAULT_APPEARANCE.wallpaperBlur ||
    settings.wallpaperVeil !== DEFAULT_APPEARANCE.wallpaperVeil

  return (
    <div className="appearance-section-stack">
      <div className="settings-page-heading">
        <h1>外观与布局</h1>
        <p>定制配色主题包、壁纸/渐变背景与毛玻璃视觉层次，调节即刻实时生效。</p>
      </div>

      {error && (
        <p className="settings-feedback is-error" role="alert">
          <CircleAlert size={14} />
          {error}
        </p>
      )}

      {/* Real-time miniature preview */}
      <section className="settings-card appearance-card-section" aria-label="实时外观预览">
        <div className="appearance-subblock-head">
          <div className="settings-row-copy">
            <div>实时视觉预览</div>
            <p>当前：{THEME_PRESETS.find((p) => p.id === settings.themePreset)?.label ?? '默认青灰'} · {resolvedTheme === 'dark' ? '深色' : '浅色'}</p>
          </div>
          {wallpaperActive && (
            <span className="mono-chip">
              不透明度 {settings.surfaceOpacity}% · 模糊 {settings.glassBlur}px · 暗幕 {settings.wallpaperVeil}%
            </span>
          )}
        </div>

        <div className="appearance-live-preview" data-wallpaper-active={wallpaperActive ? 'true' : undefined}>
          {hasCustomImage && customWallpaper.dataUrl && (
            <img
              src={customWallpaper.dataUrl}
              alt=""
              aria-hidden="true"
              className={`appearance-preview-bg ${settings.wallpaperFit === 'contain' ? 'is-contain' : 'is-cover'}`}
            />
          )}
          {settings.wallpaperMode === 'preset' && (
            <div className="appearance-preview-bg is-cover" style={{ background: presetGradient }} aria-hidden="true" />
          )}
          {wallpaperActive && <div className="appearance-preview-veil" aria-hidden="true" />}

          <div className="appearance-preview-topbar">
            <span>AgentUI Workbench</span>
            <span className="appearance-preview-wincontrols" aria-hidden="true">
              <span />
              <span />
              <span />
            </span>
          </div>
          <div className="appearance-preview-sidebar">
            <div className="appearance-preview-nav-item is-active" />
            <div className="appearance-preview-nav-item" />
            <div className="appearance-preview-nav-item" />
          </div>
          <div className="appearance-preview-main">
            <div className="appearance-preview-bubble">请重构主题系统并开启毛玻璃质感</div>
            <div className="appearance-preview-reply">已完成配色包、壁纸与实时透明度同步。</div>
            <div className="appearance-preview-composer">
              <span>描述你想完成的任务…</span>
              <span className="appearance-preview-send" />
            </div>
          </div>
        </div>
      </section>

      {/* Theme Mode & Preset Color Packs */}
      <fieldset className="settings-card settings-appearance" disabled={saving}>
        <SettingsRow id="appearance-theme" label="外观模式" description="同时应用到界面、代码编辑器和窗口标题栏。">
          <Segments
            labelId="appearance-theme-label"
            value={settings.theme}
            onChange={(theme) => void save({ theme })}
            options={[
              { value: 'system', label: '跟随系统' },
              { value: 'light', label: '浅色' },
              { value: 'dark', label: '深色' },
            ]}
          />
        </SettingsRow>

        <div id="appearance-preset" tabIndex={-1} className="appearance-subblock">
          <div className="settings-row-copy">
            <div id="appearance-preset-label">预设配色主题包</div>
            <p>提供 8 套深/浅双模式高对比配色，可独立于背景壁纸自由组合。</p>
          </div>
          <div className="theme-preset-grid" role="group" aria-labelledby="appearance-preset-label">
            {THEME_PRESETS.map((preset) => {
              const active = !settings.activeCustomThemeId && settings.themePreset === preset.id
              return (
                <button
                  key={preset.id}
                  type="button"
                  className="theme-preset-card"
                  data-preset-id={preset.id}
                  aria-pressed={active}
                  onClick={() => void save({ themePreset: preset.id, activeCustomThemeId: null })}
                >
                  <span className="theme-preset-head">
                    <span>{preset.label}</span>
                    {active && <Check size={14} />}
                  </span>
                  <span className="theme-preset-modes" aria-hidden="true">
                    {(['dark', 'light'] as const).map((mode) => (
                      <span key={mode} className="theme-preset-swatches" title={mode === 'dark' ? '深色' : '浅色'}>
                        {preset.swatches[mode].map((hex, index) => (
                          <span key={`${preset.id}-${mode}-${index}`} style={{ backgroundColor: hex }} />
                        ))}
                      </span>
                    ))}
                  </span>
                  <span className="theme-preset-desc">{preset.description}</span>
                </button>
              )
            })}
          </div>
        </div>
      </fieldset>

      <ThemeEditor
        themes={settings.customThemes}
        activeThemeId={settings.activeCustomThemeId}
        resolvedTheme={resolvedTheme}
        onPreview={onPreview}
        onSave={onSave}
      />

      {/* Wallpaper / Gradient Background & Frosted Glass Sliders */}
      <section className="settings-card settings-appearance">
        <SettingsRow id="appearance-wallpaper" label="背景模式" description="纯色省电模式，或叠加内置渐变与本地壁纸启用毛玻璃效果。">
          <Segments
            labelId="appearance-wallpaper-label"
            value={settings.wallpaperMode}
            onChange={(wallpaperMode) => void save({ wallpaperMode })}
            options={[
              { value: 'none', label: '纯色' },
              { value: 'preset', label: '内置渐变' },
              { value: 'custom', label: '自定义壁纸' },
            ]}
          />
        </SettingsRow>

        {settings.wallpaperMode === 'preset' && (
          <div className="appearance-subblock">
            <div className="settings-row-copy">
              <div id="appearance-wallpaper-preset-label">内置渐变背景</div>
              <p>随深/浅外观模式自动切换明暗色调，无需外部图片。</p>
            </div>
            <div className="wallpaper-preset-grid" role="group" aria-labelledby="appearance-wallpaper-preset-label">
              {WALLPAPER_PRESETS.map((wp) => {
                const active = settings.wallpaperPreset === wp.id
                const bg = resolvedTheme === 'light' ? wp.lightGradient : wp.darkGradient
                return (
                  <button
                    key={wp.id}
                    type="button"
                    className="wallpaper-preset-tile"
                    data-wallpaper-preset={wp.id}
                    aria-pressed={active}
                    style={{ background: bg }}
                    onClick={() => void save({ wallpaperPreset: wp.id })}
                  >
                    <span className="wallpaper-preset-label">{wp.label}</span>
                  </button>
                )
              })}
            </div>
          </div>
        )}

        {settings.wallpaperMode === 'custom' && (
          <div className="appearance-subblock">
            <div className="wallpaper-custom-box">
              <div
                className={`wallpaper-dropzone${dragOver ? ' is-drag-over' : ''}`}
                onDragOver={(e) => {
                  if (Array.from(e.dataTransfer.types).includes('Files')) {
                    e.preventDefault()
                    setDragOver(true)
                  }
                }}
                onDragLeave={() => setDragOver(false)}
                onDrop={(e) => {
                  e.preventDefault()
                  setDragOver(false)
                  const file = e.dataTransfer.files?.[0]
                  if (file) void runWallpaperAction(() => onUploadWallpaperFile(file))
                }}
              >
                <div className="wallpaper-thumb-info">
                  {customWallpaper.exists && customWallpaper.dataUrl ? (
                    <img src={customWallpaper.dataUrl} alt={customWallpaper.fileName ?? '当前自定义壁纸'} className="wallpaper-thumb" />
                  ) : (
                    <div className="wallpaper-thumb" aria-hidden="true" />
                  )}
                  <div className="wallpaper-thumb-meta">
                    <strong>{customWallpaper.exists ? customWallpaper.fileName ?? '自定义壁纸' : '尚未选择自定义壁纸'}</strong>
                    <small>
                      {customWallpaper.exists
                        ? `${formatBytes(customWallpaper.sizeBytes)} · ${customWallpaper.mimeType ?? ''}`
                        : '支持 PNG / JPG / WebP / GIF / BMP / AVIF，最大 15 MB，可拖拽至此'}
                    </small>
                  </div>
                </div>
                <div className="settings-actions">
                  <button
                    type="button"
                    className="btn-primary"
                    disabled={wallpaperBusy}
                    onClick={() => void runWallpaperAction(onPickWallpaper)}
                  >
                    <ImagePlus size={14} />
                    {customWallpaper.exists ? '更换壁纸' : '选择本地图片'}
                  </button>
                  <button
                    type="button"
                    className="btn-small"
                    disabled={wallpaperBusy}
                    onClick={() => fileInputRef.current?.click()}
                  >
                    浏览上传
                  </button>
                  {customWallpaper.exists && (
                    <button
                      type="button"
                      className="btn-small"
                      disabled={wallpaperBusy}
                      onClick={() => void runWallpaperAction(onClearWallpaper)}
                    >
                      <Trash2 size={13} />
                      清除壁纸
                    </button>
                  )}
                </div>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept={ALLOWED_WALLPAPER_MIME_TYPES.join(',')}
                  style={{ display: 'none' }}
                  onChange={(e) => {
                    const file = e.target.files?.[0]
                    if (file) void runWallpaperAction(() => onUploadWallpaperFile(file))
                    e.target.value = ''
                  }}
                />
              </div>

              <SettingsRow id="appearance-wallpaper-fit" label="图片缩放模式" description="选择填满工作区或保持完整比例居中显示。">
                <Segments
                  labelId="appearance-wallpaper-fit-label"
                  value={settings.wallpaperFit}
                  onChange={(wallpaperFit) => void save({ wallpaperFit })}
                  options={[
                    { value: 'cover', label: '铺满裁切' },
                    { value: 'contain', label: '完整适应' },
                  ]}
                />
              </SettingsRow>
            </div>
          </div>
        )}

        {/* Frosted glass controls stay in DOM at all times for quick tuning and E2E access */}
        <div id="appearance-glass" tabIndex={-1} className="appearance-subblock">
          <div className="appearance-subblock-head">
            <div className="settings-row-copy">
              <div>毛玻璃透明度、模糊与暗幕</div>
              <p>拖动滑块即时预览工作台透视与对比度，松手自动保存。</p>
            </div>
            {glassModified && (
              <button
                type="button"
                className="btn-small"
                onClick={() =>
                  void save({
                    surfaceOpacity: DEFAULT_APPEARANCE.surfaceOpacity,
                    glassBlur: DEFAULT_APPEARANCE.glassBlur,
                    wallpaperBlur: DEFAULT_APPEARANCE.wallpaperBlur,
                    wallpaperVeil: DEFAULT_APPEARANCE.wallpaperVeil,
                  })
                }
              >
                <RotateCcw size={13} />
                恢复默认毛玻璃参数
              </button>
            )}
          </div>

          {!wallpaperActive && (
            <div className="glass-hint-banner">
              <span>
                {settings.wallpaperMode === 'custom'
                  ? '请先选择一张本地图片，毛玻璃透视效果将在背景加载后立即生效。'
                  : '当前为纯色模式，开启内置渐变或自定义壁纸后即可呈现毛玻璃效果。'}
              </span>
              {settings.wallpaperMode === 'none' && (
                <button
                  type="button"
                  className="btn-small"
                  onClick={() => void save({ wallpaperMode: 'preset', wallpaperPreset: 'aurora' })}
                >
                  <Sparkles size={13} />
                  启用极光渐变预览
                </button>
              )}
            </div>
          )}

          <div className="glass-slider-grid">
            <label className="glass-slider-row">
              <span className="glass-slider-label">
                <span>面板不透明度</span>
                <span className="glass-slider-value">{settings.surfaceOpacity}%</span>
              </span>
              <input
                type="range"
                className="glass-range"
                aria-label="面板不透明度"
                min={SURFACE_OPACITY_RANGE.min}
                max={SURFACE_OPACITY_RANGE.max}
                step={1}
                value={settings.surfaceOpacity}
                onChange={(e) => onPreview({ surfaceOpacity: Math.round(Number(e.target.value)) })}
              />
              <span className="glass-slider-desc">控制侧栏、顶栏、设置卡片与气泡的背景实度（{SURFACE_OPACITY_RANGE.min}–{SURFACE_OPACITY_RANGE.max}%）。</span>
            </label>

            <label className="glass-slider-row">
              <span className="glass-slider-label">
                <span>面板毛玻璃模糊</span>
                <span className="glass-slider-value">{settings.glassBlur} px</span>
              </span>
              <input
                type="range"
                className="glass-range"
                aria-label="面板毛玻璃模糊"
                min={GLASS_BLUR_RANGE.min}
                max={GLASS_BLUR_RANGE.max}
                step={1}
                value={settings.glassBlur}
                onChange={(e) => onPreview({ glassBlur: Math.round(Number(e.target.value)) })}
              />
              <span className="glass-slider-desc">调节浮层与面板的 backdrop-filter 磨砂半径（0–{GLASS_BLUR_RANGE.max} px）。</span>
            </label>

            <label className="glass-slider-row">
              <span className="glass-slider-label">
                <span>背景壁纸模糊</span>
                <span className="glass-slider-value">{settings.wallpaperBlur} px</span>
              </span>
              <input
                type="range"
                className="glass-range"
                aria-label="背景壁纸模糊"
                min={WALLPAPER_BLUR_RANGE.min}
                max={WALLPAPER_BLUR_RANGE.max}
                step={1}
                value={settings.wallpaperBlur}
                onChange={(e) => onPreview({ wallpaperBlur: Math.round(Number(e.target.value)) })}
              />
              <span className="glass-slider-desc">柔化壁纸细节减少文字干扰，自动微放大防止边缘白边（0–{WALLPAPER_BLUR_RANGE.max} px）。</span>
            </label>

            <label className="glass-slider-row">
              <span className="glass-slider-label">
                <span>背景暗幕遮罩</span>
                <span className="glass-slider-value">{settings.wallpaperVeil}%</span>
              </span>
              <input
                type="range"
                className="glass-range"
                aria-label="背景暗幕遮罩"
                min={WALLPAPER_VEIL_RANGE.min}
                max={WALLPAPER_VEIL_RANGE.max}
                step={1}
                value={settings.wallpaperVeil}
                onChange={(e) => onPreview({ wallpaperVeil: Math.round(Number(e.target.value)) })}
              />
              <span className="glass-slider-desc">压暗或提亮壁纸底幕，保证主对话区正文对比度（0–{WALLPAPER_VEIL_RANGE.max}%）。</span>
            </label>
          </div>
        </div>
      </section>

      {/* Layout & Interaction */}
      <fieldset className="settings-card settings-appearance" disabled={saving}>
        <SettingsRow id="appearance-width" label="对话列宽" description="时间线、输入区和最近项目共用同一宽度。">
          <Segments
            labelId="appearance-width-label"
            value={settings.conversationWidth}
            onChange={(conversationWidth) => void save({ conversationWidth })}
            options={[
              { value: 'standard', label: '标准' },
              { value: 'wide', label: '宽' },
              { value: 'full', label: '满宽' },
            ]}
          />
        </SettingsRow>
        <SettingsRow id="appearance-ui-font" label="界面字号" description="正文默认 14px。紧凑密度会收紧间距，不改变这组字号。">
          <Segments
            labelId="appearance-ui-font-label"
            value={settings.uiFontSize}
            onChange={(uiFontSize) => void save({ uiFontSize })}
            options={UI_FONT_SIZES.map((value) => ({ value, label: `${value}` }))}
          />
        </SettingsRow>
        <SettingsRow id="appearance-density" label="界面密度" description="舒适适合日常阅读，紧凑适合同时打开分屏和工具面板。">
          <Segments
            labelId="appearance-density-label"
            value={settings.density}
            onChange={(density) => void save({ density })}
            options={[
              { value: 'comfortable', label: '舒适' },
              { value: 'compact', label: '紧凑' },
            ]}
          />
        </SettingsRow>
        <SettingsRow id="appearance-corners" label="圆角" description="作用于面板、卡片、按钮和输入框。">
          <Segments
            labelId="appearance-corners-label"
            value={settings.cornerStyle}
            onChange={(cornerStyle) => void save({ cornerStyle })}
            options={[
              { value: 'sharp', label: '直角' },
              { value: 'rounded', label: '圆角' },
              { value: 'soft', label: '柔和' },
            ]}
          />
        </SettingsRow>
        <SettingsRow id="appearance-focus" label="专注模式" description="隐藏侧栏并减弱壁纸，把空间留给当前任务。">
          <button type="button" className="btn-small" disabled={!onToggleFocusMode} onClick={onToggleFocusMode}>
            {focusMode ? '退出专注' : '进入专注'}
          </button>
        </SettingsRow>
        <SettingsRow id="appearance-font" label="代码字号" description="适用于代码块、文件预览、差异、工具输出和终端。">
          <Segments
            labelId="appearance-font-label"
            value={settings.codeFontSize}
            onChange={(codeFontSize) => void save({ codeFontSize })}
            options={CODE_FONT_SIZES.map((value) => ({ value, label: `${value} px` }))}
          />
        </SettingsRow>
        <SettingsRow id="appearance-motion" label="减少动效" description="可主动关闭界面动效。系统的减少动效偏好也会生效。">
          <button
            className="settings-switch"
            type="button"
            role="switch"
            aria-labelledby="appearance-motion-label"
            aria-checked={settings.reduceMotion}
            onClick={() => void save({ reduceMotion: !settings.reduceMotion })}
          >
            <span />
          </button>
        </SettingsRow>
        <SettingsRow id="appearance-terminal" label="默认终端位置" description="在下次打开终端时使用。">
          <Segments
            labelId="appearance-terminal-label"
            value={settings.terminalPlacement}
            onChange={(terminalPlacement) => void save({ terminalPlacement })}
            options={[
              { value: 'right', label: '右侧面板' },
              { value: 'bottom', label: '底部' },
            ]}
          />
        </SettingsRow>
      </fieldset>

      <button
        className="btn-small settings-reset"
        type="button"
        disabled={saving}
        onClick={() => void save({ ...DEFAULT_APPEARANCE, closeToTray: settings.closeToTray })}
      >
        恢复默认外观
      </button>
    </div>
  )
}
