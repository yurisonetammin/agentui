/**
 * Runs as a separate Node process (bundled with esbuild by the W4/W5 tests): opens the StudioService
 * on a state directory and performs a restore whose fault hook kills this process right after the
 * first file was replaced and before the journal could record it — the on-disk state of a real crash.
 *
 * argv: <stateDir> <checkpointId> <selectedJson> <confirmDeletesJson> <mode>
 */
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { GitService } from '../../electron/main/git/git-service'
import { StudioService } from '../../electron/main/studio-service'
import { TerminalService } from '../../electron/main/terminal-service'

async function main(): Promise<void> {
  const [stateDir, id, selectedJson, confirmDeletesJson, mode] = process.argv.slice(2)
  if (!stateDir || !id) throw new Error('usage: kill-driver <stateDir> <checkpointId> <selectedJson> <confirmDeletesJson> <mode>')
  const terminal = new TerminalService({ onOutput: () => undefined, onExit: () => undefined })
  const svc = new StudioService(join(stateDir, 'state.json'), terminal, new GitService(), () => 'approval', {
    faults: {
      crashAfterWrite: (index) => {
        if (index !== 0) return
        writeFileSync(join(stateDir, 'kill-point.json'), JSON.stringify({ at: Date.now(), pid: process.pid, index, mode }))
        if (mode === 'kill') process.kill(process.pid!, 'SIGKILL')
      },
    },
  })
  const selected = JSON.parse(selectedJson ?? '[]') as string[]
  const confirmDeletes = JSON.parse(confirmDeletesJson ?? '[]') as string[]
  const preview = await svc.previewRestore({ projectId: 'p', id, selected, confirmDeletes })
  const outcome = await svc.restoreCheckpoint({ projectId: 'p', id, selected, token: preview.token, confirmDeletes })
  process.stdout.write(`DRIVER-RESULT ${JSON.stringify(outcome)}\n`)
}

main().catch((error: unknown) => {
  process.stdout.write(`DRIVER-ERROR ${String(error)}\n`)
  process.exit(3)
})
