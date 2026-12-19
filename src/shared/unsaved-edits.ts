export interface UnsavedFileRef {
  projectId: string
  projectName: string
  cwd: string
  path: string
}

export function unsavedKey(file: Pick<UnsavedFileRef, 'cwd' | 'path'>): string {
  return `${file.cwd.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()}::${file.path.replace(/\\/g, '/').replace(/^\/+/, '')}`
}

export function mergeUnsavedFiles(files: readonly UnsavedFileRef[]): UnsavedFileRef[] {
  const map = new Map<string, UnsavedFileRef>()
  for (const file of files) {
    if (!file.cwd || !file.path) continue
    map.set(unsavedKey(file), file)
  }
  return [...map.values()]
}

export function shouldBlockQuit(files: readonly UnsavedFileRef[], discardAuthorized: boolean): boolean {
  return files.length > 0 && !discardAuthorized
}
