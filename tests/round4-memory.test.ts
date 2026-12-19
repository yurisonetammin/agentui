/**
 * Round 4 — C2.1 / C2.2 / C2.3 / C2.4 at the service and shared-function level.
 *
 * Only invented samples are used: every "credential" below is a made-up string that grants nothing.
 * The composer side of C2.1 / C2.3 (what is appended to the draft, when nothing is appended) is in
 * tests/round4-composer.test.ts and the window tests; here the stored records are what is checked.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'vitest'
import { StateStore } from '../electron/main/store'
import { memoryHasSecret, memoryPreview } from '../src/shared/project-memory'
import type { ProjectMemory } from '../src/shared/project-memory'
import type { StudioFailure } from '../src/shared/studio-contract'
import { assertMetric, note } from './support/metrics'
import { counterCommand, createGitRepo, openStudio, scratch, type OpenStudio } from './support/studio-harness'

type Failure = { code: string; message: string }

function attempt<T>(run: () => T): { value: T | null; failure: Failure | null } {
  try {
    return { value: run(), failure: null }
  } catch (error) {
    const failure = error as Partial<StudioFailure>
    return { value: null, failure: { code: typeof failure?.code === 'string' ? failure.code : 'throw', message: String(failure?.message ?? error) } }
  }
}

const bodies = (studio: OpenStudio, projectId: string): string[] => studio.svc.listMemories(projectId).map((item) => item.body)
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms))

/** Every file below a directory, recursively. */
function filesBelow(root: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name)
    if (entry.isDirectory()) out.push(...filesBelow(path))
    else out.push(path)
  }
  return out
}

describe('C2.2 memory editing and clearing', () => {
  it('C2.2/1 adding and editing both refuse blank and 4001 characters; 4000 characters are saved', async () => {
    const studio = openStudio(scratch('c221'))
    const body = (length: number): string => '记'.repeat(length)
    const accepted = new Set<number>()
    const rows: Array<{ channel: string; length: number; saved: boolean; code: string; storedLength: number | null }> = []
    // add: the two sides of the limit
    for (const length of [4001, 4000]) {
      const result = attempt(() => studio.svc.addMemory({ projectId: 'p1', kind: 'convention', body: body(length) }))
      if (result.value) accepted.add(length)
      rows.push({ channel: 'add', length, saved: Boolean(result.value), code: result.failure?.code ?? 'saved', storedLength: null })
    }
    const blankAdd = attempt(() => studio.svc.addMemory({ projectId: 'p1', kind: 'convention', body: '  \n\t ' }))
    // edit: the same two sides, on the record that was saved
    const record = studio.svc.listMemories('p1')[0]!
    if (!record) throw new Error('the 4000-character memory was not saved')
    for (const length of [4001, 4000]) {
      const before = studio.svc.listMemories('p1').find((item) => item.id === record.id)!.body.length
      const result = attempt(() => studio.svc.updateMemory(record.id, { projectId: 'p1', body: body(length) }))
      if (result.value) accepted.add(length)
      const stored = studio.svc.listMemories('p1').find((item) => item.id === record.id)!
      rows.push({ channel: 'edit', length, saved: Boolean(result.value), code: result.failure?.code ?? 'saved', storedLength: stored.body.length === (result.value ? length : before) ? stored.body.length : -1 })
    }
    const blankEdit = attempt(() => studio.svc.updateMemory(record.id, { projectId: 'p1', body: ' \n ' }))
    const storedAfterBlank = studio.svc.listMemories('p1').find((item) => item.id === record.id)!
    note('C2.2', 'memory.boundary', { rows, blankAdd: blankAdd.failure?.code ?? 'saved', blankEdit: blankEdit.failure?.code ?? 'saved', messages: [blankAdd.failure?.message, blankEdit.failure?.message, rows[0]?.code === 'invalid-input' ? 'refused' : ''] })
    assertMetric('C2.2', 'memory.acceptedLengths', [4000], [...accepted].sort((a, b) => a - b))
    assertMetric('C2.2', 'memory.boundary', { add: [[4001, false, 'invalid-input'], [4000, true, 'saved']], edit: [[4001, false, 'invalid-input'], [4000, true, 'saved']], blankAdd: 'invalid-input', blankEdit: 'invalid-input', refusedEditLeavesOriginal: true, stored: 1 }, {
      add: rows.filter((row) => row.channel === 'add').map((row) => [row.length, row.saved, row.code]),
      edit: rows.filter((row) => row.channel === 'edit').map((row) => [row.length, row.saved, row.code]),
      blankAdd: blankAdd.failure?.code ?? 'saved',
      blankEdit: blankEdit.failure?.code ?? 'saved',
      refusedEditLeavesOriginal: rows.filter((row) => row.channel === 'edit').every((row) => row.storedLength === null || row.storedLength > 0),
      stored: studio.svc.listMemories('p1').length,
    })
    note('C2.2', 'memory.boundary.finalBody', { lengthAfterRefusedBlankEdit: storedAfterBlank.body.length })
  }, 60_000)

  it('C2.2/2 kind change, source, time, delete, clear and ownership are right', async () => {
    const studio = openStudio(scratch('c222'))
    const added = studio.svc.addMemory({ projectId: 'p1', kind: 'convention', body: '提交前运行 npm test', source: '对话 #12' })
    await sleep(5)
    const changed = studio.svc.updateMemory(added.id, { projectId: 'p1', kind: 'todo' }).record
    const sameProject = studio.svc.addMemory({ projectId: 'p1', kind: 'decision', body: '使用 Vitest', source: '手动' })
    const otherProject = studio.svc.addMemory({ projectId: 'p2', kind: 'decision', body: '另一个项目的决定', source: '手动' })
    const wrongProject = attempt(() => studio.svc.deleteMemory(sameProject.id, 'p2'))
    const missing = attempt(() => studio.svc.deleteMemory('mem-does-not-exist', 'p1'))
    studio.svc.deleteMemory(added.id, 'p1')
    const afterDelete = { p1: bodies(studio, 'p1'), p2: bodies(studio, 'p2') }
    const cleared = studio.svc.clearMemories('p1')
    assertMetric('C2.2', 'memory.editDeleteClear', { kindChange: { kind: 'todo', source: '对话 #12', createdAtSame: true, updatedAtLater: true }, wrongProject: 'forbidden', missing: 'not-found', delete: { p1: ['使用 Vitest'], p2: ['另一个项目的决定'] }, clear: { removed: 1, p1: [], p2: ['另一个项目的决定'] } }, {
      kindChange: { kind: changed.kind, source: changed.source ?? null, createdAtSame: changed.createdAt === added.createdAt, updatedAtLater: changed.updatedAt > changed.createdAt },
      wrongProject: wrongProject.failure?.code ?? 'deleted',
      missing: missing.failure?.code ?? 'deleted',
      delete: afterDelete,
      clear: { removed: cleared.removed, p1: bodies(studio, 'p1'), p2: bodies(studio, 'p2') },
    })
    note('C2.2', 'memory.editDeleteClear', { sameProjectId: sameProject.id !== otherProject.id, otherProjectId: otherProject.id })
  }, 60_000)

  it('C2.2/3 same-name projects, requests with a foreign id, and a restart do not mix or lose records', async () => {
    const stateDir = scratch('c223')
    // Two projects that share a name; only their ids tell them apart.
    const store = new StateStore(join(stateDir, 'store.json'))
    const now = Date.now()
    const repoA = createGitRepo({ 'a.txt': 'A\n' })
    const repoB = createGitRepo({ 'b.txt': 'B\n' })
    store.mutate((draft) => {
      draft.projects.push({ id: 'id-a', name: '同名项目', path: repoA, addedAt: now, defaultHarness: 'pi', trustPreset: 'approval' })
      draft.projects.push({ id: 'id-b', name: '同名项目', path: repoB, addedAt: now, defaultHarness: 'pi', trustPreset: 'approval' } as never)
    })
    let studio = openStudio(stateDir)
    const a = studio.svc.addMemory({ projectId: 'id-a', kind: 'decision', body: '项目甲的决定：使用 SQLite' })
    const b = studio.svc.addMemory({ projectId: 'id-b', kind: 'decision', body: '项目乙的决定：使用 PostgreSQL' })
    // Requests made for project b that carry the id of project a's memory.
    const crossUpdate = attempt(() => studio.svc.updateMemory(a.id, { projectId: 'id-b', body: '越权改写' }))
    const crossEnable = attempt(() => studio.svc.updateMemory(a.id, { projectId: 'id-b', enabled: false }))
    const crossDelete = attempt(() => studio.svc.deleteMemory(a.id, 'id-b'))
    const unknownId = attempt(() => studio.svc.updateMemory('mem-does-not-exist', { projectId: 'id-a', body: 'x' }))
    const noProject = attempt(() => studio.svc.deleteMemory(a.id, ''))
    // Authorisation changes in between (trust preset, verification approval) do not move records.
    const starts = join(stateDir, 'starts.txt')
    const bodiesDuring: Record<string, string[]> = {}
    for (const preset of ['readonly', 'auto', 'approval'] as const) {
      studio.setTrust(preset)
      studio.svc.addMemory({ projectId: 'id-b', kind: 'convention', body: `约定（${preset}）：先看计划再改代码` })
      studio.svc.saveVerification('id-a', [{ id: 's1', name: '计数', command: counterCommand(starts) }], true, preset !== 'readonly', repoA)
      bodiesDuring[preset] = [studio.svc.listMemories('id-a').map((item) => item.body).join('|'), studio.svc.listMemories('id-b').map((item) => item.body).join('|')]
    }
    const viewA = studio.svc.memoriesView('id-a')
    const viewB = studio.svc.memoriesView('id-b')
    studio = openStudio(stateDir)
    const afterRestart = { a: studio.svc.listMemories('id-a').map((item) => [item.id, item.body, item.kind, item.enabled] as const), b: studio.svc.listMemories('id-b').map((item) => [item.id, item.body, item.kind, item.enabled] as const) }
    assertMetric('C2.2', 'memory.ownership', { crossUpdate: 'forbidden', crossEnable: 'forbidden', crossDelete: 'forbidden', unknownId: 'not-found', noProject: 'forbidden', aUntouched: true, aCount: 1, bCount: 4, neverMixed: true, restartReadback: true }, {
      crossUpdate: crossUpdate.failure?.code ?? 'changed',
      crossEnable: crossEnable.failure?.code ?? 'changed',
      crossDelete: crossDelete.failure?.code ?? 'deleted',
      unknownId: unknownId.failure?.code ?? 'changed',
      noProject: noProject.failure?.code ?? 'deleted',
      aUntouched: studio.svc.listMemories('id-a').some((item) => item.id === a.id && item.body === '项目甲的决定：使用 SQLite' && item.enabled),
      aCount: viewA.records.length,
      bCount: viewB.records.length,
      neverMixed: viewA.records.every((item) => item.projectId === 'id-a') && viewB.records.every((item) => item.projectId === 'id-b') && !bodiesDuring['approval']![0]!.includes('项目乙') && !bodiesDuring['approval']![1]!.includes('项目甲'),
      restartReadback: afterRestart.a.length === 1 && afterRestart.a[0]![0] === a.id && afterRestart.b.length === 4 && afterRestart.b.some((row) => row[0] === b.id) && afterRestart.b.every((row) => row[3]),
    })
    note('C2.2', 'memory.ownership', { sameName: '同名项目', ids: ['id-a', 'id-b'], enabledA: viewA.enabledIds.length, enabledB: viewB.enabledIds.length })
  }, 60_000)
})

describe('C2.1 / C2.3 what may be carried into a prompt', () => {
  it('C2.1/1 a disabled memory is not in the preview, immediately and after a restart; nothing enabled means nothing appended', async () => {
    const stateDir = scratch('c21')
    let studio = openStudio(stateDir)
    const kept = studio.svc.addMemory({ projectId: 'p1', kind: 'convention', body: '约定：提交前运行 npm test' })
    const off = studio.svc.addMemory({ projectId: 'p1', kind: 'convention', body: '约定：已停用的旧规则' })
    studio.svc.updateMemory(off.id, { projectId: 'p1', enabled: false })
    const list = (): ProjectMemory[] => studio.svc.listMemories('p1')
    const immediate = memoryPreview(list())
    studio = openStudio(stateDir)
    const afterRestart = memoryPreview(list())
    studio.svc.updateMemory(kept.id, { projectId: 'p1', enabled: false })
    const nothingEnabled = memoryPreview(list())
    studio = openStudio(stateDir)
    const nothingAfterRestart = memoryPreview(list())
    assertMetric('C2.1', 'memory.disabledNotCarried', { immediate: { hasEnabled: true, hasDisabled: false, omitted: 0 }, afterRestart: { hasEnabled: true, hasDisabled: false }, nothingEnabled: { text: '', omitted: 0 }, nothingAfterRestart: { text: '', omitted: 0 }, enabledIdsAfterDisable: 0 }, {
      immediate: { hasEnabled: immediate.text.includes('提交前运行 npm test'), hasDisabled: immediate.text.includes('已停用的旧规则'), omitted: immediate.omitted },
      afterRestart: { hasEnabled: afterRestart.text.includes('提交前运行 npm test'), hasDisabled: afterRestart.text.includes('已停用的旧规则') },
      nothingEnabled: { text: nothingEnabled.text, omitted: nothingEnabled.omitted },
      nothingAfterRestart: { text: nothingAfterRestart.text, omitted: nothingAfterRestart.omitted },
      enabledIdsAfterDisable: studio.svc.memoriesView('p1').enabledIds.length,
    })
  }, 60_000)

  it('C2.3/1 a suggestion only produces disabled candidates with a source; duplicates and over-long lines are counted; approval is a separate explicit action', async () => {
    const studio = openStudio(scratch('c231'))
    const reply = ['约定：提交前运行 npm test', '必须 保持零原生依赖', '注意：不要提交 .env 文件', '- 建议 使用 Vitest', '没有提示词的普通句子不会成为候选', `${'长'.repeat(4001)} 约定`, '约定：提交前运行 npm test', '   ']
    const first = studio.svc.suggestMemoryCandidates({ projectId: 'p1', texts: reply, source: '回复 #3' })
    const again = studio.svc.suggestMemoryCandidates({ projectId: 'p1', texts: ['约定：提交前运行 npm test', '决定：使用 pnpm'], source: '回复 #4' })
    const records = studio.svc.listMemories('p1')
    const beforeApproval = { enabledIds: studio.svc.memoriesView('p1').enabledIds, preview: memoryPreview(records).text }
    const approved = studio.svc.updateMemory(first.added[0]!.id, { projectId: 'p1', enabled: true })
    const carried = memoryPreview(studio.svc.listMemories('p1')).text.split('\n').filter((line) => line.startsWith('- [')).map((line) => line.replace(/^- \[[a-z]+\] /, ''))
    // Rejecting another candidate removes it; the approved one and the other candidates stay.
    studio.svc.deleteMemory(first.added[1]!.id, 'p1')
    const rejectedLeft = studio.svc.listMemories('p1').length
    const manual = studio.svc.addMemory({ projectId: 'p1', kind: 'convention', body: '手动添加的记忆', source: '手动' })
    const final = studio.svc.memoriesView('p1')
    assertMetric('C2.3', 'memory.candidatesOnly', { added: 4, skippedTooLong: 1, sources: ['回复 #3', '回复 #3', '回复 #3', '回复 #3'], allDisabled: true, allCandidates: true, secondPass: { added: 1, duplicates: 1 }, nothingCarriedBeforeApproval: true, approvalRemovesCandidate: true, carriedAfterApproval: ['约定：提交前运行 npm test'], rejectRemovesOnlyThatOne: 4, manualIsNotCandidate: true, enabledIds: 2 }, {
      added: first.added.length,
      skippedTooLong: first.skippedTooLong,
      sources: first.added.map((item) => item.source ?? ''),
      allDisabled: first.added.every((item) => !item.enabled),
      allCandidates: first.added.every((item) => item.candidate),
      secondPass: { added: again.added.length, duplicates: again.duplicates },
      nothingCarriedBeforeApproval: beforeApproval.enabledIds.length === 0 && beforeApproval.preview === '',
      approvalRemovesCandidate: approved.record.enabled && !approved.record.candidate,
      carriedAfterApproval: carried,
      rejectRemovesOnlyThatOne: rejectedLeft,
      manualIsNotCandidate: manual.enabled && !manual.candidate,
      enabledIds: final.enabledIds.length,
    })
    note('C2.3', 'memory.candidatesOnly', { kinds: first.added.map((item) => item.kind), secondSource: again.added.map((item) => item.source ?? '') })
  }, 60_000)
})

describe('C2.4 credentials never reach the store', () => {
  // Invented samples. The marker "SYNTHETIC" is what the scan below looks for.
  const SYNTHETIC: Record<string, string> = {
    'key assignment': 'api_key=SYNTHETIC-KEY-0123456789',
    'vendor prefix (sk-)': 'sk-SYNTHETIC0000000000000000',
    'vendor prefix (AKIA)': 'AKIASYNTHETIC0000000',
    'vendor prefix (ghp_)': `ghp_SYNTHETIC${'S'.repeat(21)}`,
    'private key block': '-----BEGIN RSA PRIVATE KEY-----\nSYNTHETIC\n-----END RSA PRIVATE KEY-----',
    'bearer header': 'Authorization: Bearer SYNTHETICTOKEN0123456789',
    'api key header': 'x-api-key: SYNTHETIC0123456789',
    'connection string': 'password=SYNTHETIC;data source=db.example',
    'jwt shape': 'eyJhbGciOiJIUzI1NiJ9.SYNTHETIC00000000.SYNTHETIC000',
  }
  const ORDINARY: Array<[string, string]> = [
    ['token as a word', 'Token 用量按项目统计'],
    ['token count', 'token count is logged per turn'],
    ['secret as a word', 'the secret name is kept in the vault, not its value'],
    ['password policy in Chinese', '密码策略：至少 12 位'],
    ['api in a path', 'API 文档在 docs/api.md'],
    ['ordinary convention', '约定：提交前运行 npm test'],
  ]

  it('C2.4/1 synthetic credentials are refused by adding, editing, source and suggestion; nothing lands in any stored file', async () => {
    const stateDir = scratch('c241')
    const repo = createGitRepo({ 'a.txt': 'A\n' })
    let studio = openStudio(stateDir)
    const kept = studio.svc.addMemory({ projectId: 'p1', kind: 'convention', body: '约定：先读 AGENTS.md' })
    const labels = Object.keys(SYNTHETIC)
    const rows: Array<{ sample: string; detected: boolean; add: string; edit: string; source: string; candidate: string; leakedInMessage: boolean }> = []
    for (const [label, sample] of Object.entries(SYNTHETIC)) {
      const marker = sample.replace(/[^A-Za-z0-9]/g, '').slice(0, 24)
      const add = attempt(() => studio.svc.addMemory({ projectId: 'p1', kind: 'convention', body: sample }))
      const edit = attempt(() => studio.svc.updateMemory(kept.id, { projectId: 'p1', body: sample }))
      const source = attempt(() => studio.svc.addMemory({ projectId: 'p1', kind: 'convention', body: '约定：普通正文', source: sample }))
      const candidate = attempt(() => studio.svc.suggestMemoryCandidates({ projectId: 'p1', texts: [`约定：${sample}`], source: '回复 #1' }))
      rows.push({
        sample: label,
        detected: memoryHasSecret(sample),
        add: add.failure?.code ?? 'SAVED',
        edit: edit.failure?.code ?? 'SAVED',
        source: source.failure?.code ?? 'SAVED',
        candidate: candidate.failure?.code ?? 'SAVED',
        leakedInMessage: [add, edit, source, candidate].some((result) => result.failure !== null && result.failure.message.includes(marker.slice(0, 12))),
      })
    }
    // The record that was edited repeatedly is exactly what it was.
    const keptAfter = studio.svc.listMemories('p1').find((item) => item.id === kept.id)!
    const ordinaryRows = ORDINARY.map(([label, sample]) => {
      const saved = attempt(() => studio.svc.addMemory({ projectId: 'p1', kind: 'convention', body: sample }))
      return { sample: label, detected: memoryHasSecret(sample), add: saved.failure?.code ?? 'SAVED' }
    })
    // An authorisation change while records are added does not let one through either.
    studio.setTrust('auto')
    studio.svc.saveVerification('p1', [{ id: 's1', name: '计数', command: counterCommand(join(stateDir, 'starts.txt')) }], true, true, repo)
    const underAuto = attempt(() => studio.svc.addMemory({ projectId: 'p1', kind: 'convention', body: SYNTHETIC['key assignment']! }))
    studio = openStudio(stateDir)
    // Scan every stored file for the marker: the store itself and whatever else the service wrote.
    const files = filesBelow(stateDir)
    const hits = files.filter((file) => readFileSync(file).includes('SYNTHETIC'))
    const storedBodies = studio.svc.listMemories('p1').map((item) => item.body)
    assertMetric('C2.4', 'secret.refusedEverywhere', {
      shapes: labels.length,
      detected: labels.length,
      add: labels.map(() => 'invalid-input'),
      edit: labels.map(() => 'invalid-input'),
      source: labels.map(() => 'invalid-input'),
      candidate: labels.map(() => 'invalid-input'),
      leakedInMessages: 0,
      editedRecordIntact: true,
      underChangedAuthorisation: 'invalid-input',
      filesScanned: files.length,
      filesWithMarker: 0,
      recordsWithMarker: 0,
    }, {
      shapes: rows.length,
      detected: rows.filter((row) => row.detected).length,
      add: rows.map((row) => row.add),
      edit: rows.map((row) => row.edit),
      source: rows.map((row) => row.source),
      candidate: rows.map((row) => row.candidate),
      leakedInMessages: rows.filter((row) => row.leakedInMessage).length,
      editedRecordIntact: keptAfter.body === '约定：先读 AGENTS.md' && keptAfter.enabled,
      underChangedAuthorisation: underAuto.failure?.code ?? 'SAVED',
      filesScanned: files.length,
      filesWithMarker: hits.length,
      recordsWithMarker: storedBodies.filter((body) => body.includes('SYNTHETIC')).length,
    })
    note('C2.4', 'secret.shapes', { shapes: rows.map((row) => [row.sample, row.detected, row.add === 'invalid-input', row.edit === 'invalid-input', row.source === 'invalid-input', row.candidate === 'invalid-input']), files: files.map((file) => statSync(file).size) })
  }, 90_000)

  it('C2.4/2 ordinary terms are still usable: none of them is mistaken for a credential', async () => {
    const studio = openStudio(scratch('c242'))
    const rows = ORDINARY.map(([label, sample]) => {
      const saved = attempt(() => studio.svc.addMemory({ projectId: 'p1', kind: 'convention', body: sample }))
      return { sample: label, detected: memoryHasSecret(sample), add: saved.failure?.code ?? 'SAVED' }
    })
    assertMetric('C2.4', 'secret.ordinaryTermsUsable', { detected: ORDINARY.map(() => false), add: ORDINARY.map(() => 'SAVED'), stored: ORDINARY.length }, {
      detected: rows.map((row) => row.detected),
      add: rows.map((row) => row.add),
      stored: studio.svc.listMemories('p1').length,
    })
    note('C2.4', 'secret.ordinaryTermsUsable', { samples: rows.map((row) => [row.sample, row.detected, row.add]) })
  }, 60_000)
})
