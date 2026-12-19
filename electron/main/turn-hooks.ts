/**
 * Production wiring between real turns and the Studio (turn checkpoints + automatic verification).
 *
 * The app entry and the integration tests both use this module, so a test goes through the same
 * code the user's turn goes through. Every decision is appended to a JSON-lines log in the state
 * directory, which is how a turn can be audited afterwards: baseline ready → prompt released →
 * turn ended with outcome → verification started or skipped (and why).
 */
import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { TurnOutcome } from '@shared/types'

export interface TurnHookStudio {
  beginTurnCheckpoint(input: { projectId: string; cwd: string; threadId: string | null; turnId: string }): Promise<{ ok: boolean; reason?: string; retention?: boolean }>
  /** Records the release time in the open checkpoint so the ordering can be proven from disk. */
  markPromptSent(turnId: string, at: number): void
  finishOpenTurn(turnId: string): Promise<unknown>
  forgetOpenTurn(turnId: string): void
  runAutomaticTurn(input: { projectId: string; cwd: string; threadId: string | null; turnId: string; outcome: TurnOutcome }): Promise<{ started: boolean; reason?: string; groupId?: string }>
}

export type TurnHookEvent = 'baseline-ready' | 'baseline-failed' | 'prompt-released' | 'abandoned' | 'turn-ended' | 'verification-started' | 'verification-skipped'

export interface TurnHookRecord {
  at: number
  threadId: string
  turnId: string
  event: TurnHookEvent
  outcome?: TurnOutcome
  detail?: string
}

const MAX_LOG_BYTES = 2 * 1024 * 1024

/** Append-only JSON lines; rotated once when it grows past 2 MiB so it can never fill the disk. */
export class TurnLog {
  constructor(readonly file: string) {}

  append(record: TurnHookRecord): void {
    try {
      mkdirSync(dirname(this.file), { recursive: true })
      try {
        if (statSync(this.file).size > MAX_LOG_BYTES) renameSync(this.file, `${this.file}.1`)
      } catch {
        /* no file yet */
      }
      appendFileSync(this.file, `${JSON.stringify(record)}\n`, 'utf8')
    } catch {
      /* the log is diagnostics; losing a line must never break a turn */
    }
  }
}

export function createTurnHooks(studio: TurnHookStudio, options: { log?: TurnLog } = {}) {
  const records: TurnHookRecord[] = []
  const record = (entry: TurnHookRecord) => {
    records.push(entry)
    if (records.length > 500) records.shift()
    options.log?.append(entry)
  }

  return {
    /** In-memory copy of the latest records (tests read this instead of a private map). */
    records: (): TurnHookRecord[] => records.slice(),

    async onTurnStarted({ thread, turnId }: { thread: { id: string; projectId: string; cwd: string }; turnId: string }): Promise<void> {
      const result = await studio.beginTurnCheckpoint({ projectId: thread.projectId, cwd: thread.cwd, threadId: thread.id, turnId })
      record(
        result.ok
          ? { at: Date.now(), threadId: thread.id, turnId, event: 'baseline-ready', detail: result.retention === false ? '项目未开启源码留存，没有保存源码副本' : undefined }
          : { at: Date.now(), threadId: thread.id, turnId, event: 'baseline-failed', detail: result.reason },
      )
    },

    onTurnPromptReleased({ thread, turnId, at }: { thread: { id: string }; turnId: string; at: number }): void {
      studio.markPromptSent(turnId, at)
      record({ at, threadId: thread.id, turnId, event: 'prompt-released' })
    },

    onTurnAbandoned({ threadId, turnId }: { threadId: string; turnId: string }): void {
      studio.forgetOpenTurn(turnId)
      record({ at: Date.now(), threadId, turnId, event: 'abandoned', detail: '请求没有发给引擎，或会话在回合结束前被停止' })
    },

    async onTurnFinished({ thread, turnId, outcome, reason }: { thread: { id: string; projectId: string; cwd: string }; turnId: string; outcome: TurnOutcome; reason: string | null }): Promise<void> {
      await studio.finishOpenTurn(turnId).catch(() => undefined)
      record({ at: Date.now(), threadId: thread.id, turnId, event: 'turn-ended', outcome, ...(reason ? { detail: reason } : {}) })
      // The service decides: only a turn that ended successfully may start the automatic verification.
      // A stop, a failure, a lost process, a replayed end event or a restart never catches up on it.
      let result: { started: boolean; reason?: string; groupId?: string }
      try {
        result = await studio.runAutomaticTurn({ projectId: thread.projectId, cwd: thread.cwd, threadId: thread.id, turnId, outcome })
      } catch (error) {
        result = { started: false, reason: error instanceof Error ? error.message : String(error) }
      }
      record(
        result.started
          ? { at: Date.now(), threadId: thread.id, turnId, event: 'verification-started', detail: result.groupId }
          : { at: Date.now(), threadId: thread.id, turnId, event: 'verification-skipped', detail: result.reason },
      )
    },
  }
}

export type TurnHooks = ReturnType<typeof createTurnHooks>
