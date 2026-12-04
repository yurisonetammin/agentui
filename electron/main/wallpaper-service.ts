import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import {
  detectWallpaperMimeFromBytes,
  MAX_WALLPAPER_BYTES,
  WALLPAPER_MIME_TO_EXT,
  type WallpaperMimeType,
} from '@shared/themes'
import type { CustomWallpaperInfo, SetCustomWallpaperInput } from '@shared/types'

interface WallpaperMeta {
  file: string
  fileName: string
  mimeType: WallpaperMimeType
  sizeBytes: number
  updatedAt: number
}

const SAFE_STORED_FILE_RE = /^custom\.(png|jpg|webp|gif|bmp|avif)$/

const EMPTY_WALLPAPER: CustomWallpaperInfo = {
  exists: false,
  dataUrl: null,
  fileName: null,
  mimeType: null,
  sizeBytes: 0,
  updatedAt: null,
}

function sanitizeFileName(raw: string | undefined, ext: string): string {
  const base = basename(String(raw ?? '').trim()).replace(/[\r\n\0<>:"/\\|?*]+/g, '_').slice(0, 120)
  return base || `wallpaper.${ext}`
}

function stripDataUrlPrefix(raw: string): string {
  const trimmed = raw.trim()
  const commaIdx = trimmed.indexOf(',')
  if (trimmed.startsWith('data:') && commaIdx !== -1) {
    return trimmed.slice(commaIdx + 1).trim()
  }
  return trimmed
}

/**
 * Manages the user's custom desktop wallpaper file stored alongside state.json.
 * Stores raw image bytes on disk rather than embedding megabytes into state.json,
 * and validates raster magic bytes so non-image/SVG files are rejected.
 */
export class WallpaperService {
  private readonly dir: string
  private readonly metaPath: string

  constructor(baseDir: string) {
    this.dir = join(baseDir, 'wallpapers')
    this.metaPath = join(this.dir, 'meta.json')
  }

  get(): CustomWallpaperInfo {
    try {
      if (!existsSync(this.metaPath)) return { ...EMPTY_WALLPAPER }
      const raw = JSON.parse(readFileSync(this.metaPath, 'utf8')) as Partial<WallpaperMeta>
      if (typeof raw.file !== 'string' || !SAFE_STORED_FILE_RE.test(raw.file)) {
        return { ...EMPTY_WALLPAPER }
      }
      const target = join(this.dir, raw.file)
      if (!existsSync(target)) return { ...EMPTY_WALLPAPER }
      const stat = statSync(target)
      if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_WALLPAPER_BYTES) {
        return { ...EMPTY_WALLPAPER }
      }
      const bytes = readFileSync(target)
      const mimeType = detectWallpaperMimeFromBytes(bytes)
      if (!mimeType) return { ...EMPTY_WALLPAPER }
      return {
        exists: true,
        dataUrl: `data:${mimeType};base64,${bytes.toString('base64')}`,
        fileName: typeof raw.fileName === 'string' && raw.fileName.trim() ? raw.fileName : raw.file,
        mimeType,
        sizeBytes: bytes.length,
        updatedAt: typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : stat.mtimeMs,
      }
    } catch {
      return { ...EMPTY_WALLPAPER }
    }
  }

  importFile(filePath: string): CustomWallpaperInfo {
    const trimmed = String(filePath ?? '').trim()
    if (!trimmed || !existsSync(trimmed)) {
      throw new Error('所选壁纸文件不存在')
    }
    const stat = statSync(trimmed)
    if (!stat.isFile()) {
      throw new Error('所选路径不是有效图片文件')
    }
    if (stat.size <= 0) {
      throw new Error('图片文件为空')
    }
    if (stat.size > MAX_WALLPAPER_BYTES) {
      throw new Error(`图片超过 ${Math.round(MAX_WALLPAPER_BYTES / (1024 * 1024))} MB 上限`)
    }
    const bytes = readFileSync(trimmed)
    return this.writeImageBytes(bytes, basename(trimmed))
  }

  saveData(input: SetCustomWallpaperInput): CustomWallpaperInfo {
    if (!input || typeof input !== 'object' || typeof input.dataBase64 !== 'string') {
      throw new Error('无效的壁纸图片数据')
    }
    const base64 = stripDataUrlPrefix(input.dataBase64).replace(/\s+/g, '')
    if (!base64 || !/^[A-Za-z0-9+/=]+$/.test(base64)) {
      throw new Error('壁纸图片编码格式无效')
    }
    const estimatedBytes = Math.floor((base64.length * 3) / 4)
    if (estimatedBytes > MAX_WALLPAPER_BYTES + 4) {
      throw new Error(`图片超过 ${Math.round(MAX_WALLPAPER_BYTES / (1024 * 1024))} MB 上限`)
    }
    const bytes = Buffer.from(base64, 'base64')
    if (bytes.length === 0) {
      throw new Error('图片数据为空')
    }
    if (bytes.length > MAX_WALLPAPER_BYTES) {
      throw new Error(`图片超过 ${Math.round(MAX_WALLPAPER_BYTES / (1024 * 1024))} MB 上限`)
    }
    return this.writeImageBytes(bytes, input.fileName)
  }

  clear(): void {
    try {
      if (!existsSync(this.dir)) return
      for (const name of readdirSync(this.dir)) {
        if (name === 'meta.json' || SAFE_STORED_FILE_RE.test(name)) {
          try {
            unlinkSync(join(this.dir, name))
          } catch {
            /* ignore cleanup failure */
          }
        }
      }
    } catch {
      /* ignore cleanup failure */
    }
  }

  private writeImageBytes(bytes: Buffer, rawFileName?: string): CustomWallpaperInfo {
    const mimeType = detectWallpaperMimeFromBytes(bytes)
    if (!mimeType) {
      throw new Error('不支持的图片格式（仅支持 PNG、JPG、WebP、GIF、BMP、AVIF）')
    }
    const ext = WALLPAPER_MIME_TO_EXT[mimeType]
    const storedFile = `custom.${ext}`
    const fileName = sanitizeFileName(rawFileName, ext)
    const updatedAt = Date.now()

    mkdirSync(this.dir, { recursive: true })
    const targetPath = join(this.dir, storedFile)
    const tmpImg = `${targetPath}.tmp-${process.pid}-${updatedAt}`
    writeFileSync(tmpImg, bytes)
    renameSync(tmpImg, targetPath)

    // Remove stale wallpaper files with different extensions.
    for (const name of readdirSync(this.dir)) {
      if (name !== storedFile && SAFE_STORED_FILE_RE.test(name)) {
        try {
          unlinkSync(join(this.dir, name))
        } catch {
          /* ignore stale cleanup */
        }
      }
    }

    const meta: WallpaperMeta = {
      file: storedFile,
      fileName,
      mimeType,
      sizeBytes: bytes.length,
      updatedAt,
    }
    const tmpMeta = `${this.metaPath}.tmp-${process.pid}-${updatedAt}`
    writeFileSync(tmpMeta, JSON.stringify(meta, null, 2), 'utf8')
    renameSync(tmpMeta, this.metaPath)

    return {
      exists: true,
      dataUrl: `data:${mimeType};base64,${bytes.toString('base64')}`,
      fileName,
      mimeType,
      sizeBytes: bytes.length,
      updatedAt,
    }
  }
}
