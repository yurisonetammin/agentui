import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { UsageService } from '../electron/main/usage-service'
import { UnsavedBodyStore } from '../src/shared/file-edit'

it('saves the successful file once, retains a failed peer and rebases newer typing on the successful revision', async () => {
  const a = { cwd: 'C:/a', path: 'README.md', draft: 'a1', revision: 'a0' }
  const b = { ...a, cwd: 'C:/b', draft: 'b1', revision: 'b0' }
  const writeWorkspaceFile = vi.fn()
    .mockResolvedValueOnce({ ok: false, message: 'conflict' })
    .mockResolvedValueOnce({ ok: true, revision: 'b1' })
    .mockImplementationOnce(async () => {
      store.replace([{ ...a, draft: 'a2' }])
      return { ok: true, revision: 'a1' }
    })
    .mockResolvedValueOnce({ ok: true, revision: 'a2' })
  const store = new UnsavedBodyStore()
  store.replace([a, b])
  expect((await store.save(writeWorkspaceFile)).failed).toEqual(['README.md：conflict'])
  expect((await store.save(writeWorkspaceFile)).ok).toBe(false)
  expect((await store.save(writeWorkspaceFile)).ok).toBe(true)
  expect(writeWorkspaceFile.mock.calls).toEqual([
    ['C:/a', 'README.md', 'a1', 'a0'],
    ['C:/b', 'README.md', 'b1', 'b0'],
    ['C:/a', 'README.md', 'a1', 'a0'],
    ['C:/a', 'README.md', 'a2', 'a1'],
  ])
})

it('keeps home usage local, distinguishes zero and missing price and deduplicates a fork across projects', async () => {
  const root = mkdtempSync(join(tmpdir(), 'usage-local-'))
  try {
    const line = (id: string, input: number, cost?: number) => JSON.stringify({
      type: 'message', id, message: { role: 'assistant', model: 'm', timestamp: '2026-11-20T10:00:00Z',
        usage: { input, output: 2, totalTokens: input + 2, cost: cost === undefined ? undefined : { total: cost } } },
    })
    const first = line('one', 100, 0)
    const threads = ['a', 'b'].map((id, index) => ({
      id, projectId: id, harness: 'pi', createdAt: index, sessionPath: join(root, id + '.jsonl'),
    }))
    writeFileSync(threads[0]!.sessionPath, first)
    writeFileSync(threads[1]!.sessionPath, first + '\n' + line('two', 200))
    const projects = threads.map(t => ({ id: t.id, name: t.id }))
    const discover = vi.fn(() => { throw new Error('unexpected discovery') })
    const live = vi.fn(() => { throw new Error('unexpected RPC') })
    const service = new UsageService(...[
      { snapshot: () => ({ threads, projects }) }, { snapshot: discover }, { isRuntimeAlive: live },
    ] as unknown as ConstructorParameters<typeof UsageService>)
    for (const id of ['b', 'a', 'b', 'unknown']) {
      const report = await service.getReport({ projectId: id, localOnly: true }, true)
      expect(report.totals.calls).toBe(id === 'unknown' ? 0 : 1)
      expect(report.totals.totalTokens).toBe(id === 'a' ? 102 : id === 'b' ? 202 : 0)
      expect(report.totals.costTotal).toBe(id === 'a' ? 0 : null)
      expect(report.engineGlobals).toEqual([])
    }
    expect(discover).not.toHaveBeenCalled()
    expect(live).not.toHaveBeenCalled()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
