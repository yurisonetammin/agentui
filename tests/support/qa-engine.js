// Controllable local test engine for AgentUI acceptance runs. It is a real child process that
// speaks the plain JSONL RPC used by the Pi and TypeScript Prime adapters. No model is called and
// nothing is sent to the network. Behaviour is chosen with [[QA ...]] directives in the prompt text:
//   [[QA write <relpath> <text>]]   write a file (the literal "\n" becomes a newline) as soon as the prompt arrives
//   [[QA delete <relpath>]]         delete a file
//   [[QA rename <old> <new>]]       rename a file
//   [[QA touch <count> <prefix>]]   create <count> files <prefix>-000001.txt …
//   [[QA gitmv <old> <new>]]        run `git mv`
//   [[QA commit <message>]]         `git add -A` and `git commit`
//   [[QA reply <text>]]             final assistant text (default is the lane marker, e.g. LEFT-OK)
//   [[QA tool <name> <detail>]]     emit one tool start/end pair
//   [[QA fail <text>]]              end the turn with an error
//   [[QA crash <code>]]             exit the process without ending the turn
//   [[QA hold]]                     stay streaming until abort or a release file appears
//   [[QA delay <ms>]]               wait before continuing
//   [[QA approve <count>]]          raise <count> confirm requests and wait for the answers
//   [[QA reject-first <ms>]]        reject the first delivery of this exact message after <ms>, accept later ones
//   [[QA barrier <name> <count>]]   block until <count> engine processes have reached the same barrier
// Every step is appended to the receiver log (AGENTUI_QA_ENGINE_LOG) as one JSON line.
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'

const lane = process.env.QA_ENGINE_LANE === 'right' ? 'right' : 'left'
const LOG = process.env.AGENTUI_QA_ENGINE_LOG || ''
const CONTROL = LOG ? `${LOG}.control` : ''

function log(event, extra = {}) {
  const line = `${JSON.stringify({ lane, event, pid: process.pid, cwd: process.cwd(), at: new Date().toISOString(), ...extra })}\n`
  if (LOG) {
    try {
      appendFileSync(LOG, line)
    } catch {
      // The receiver log is evidence; if it cannot be written the step is still visible on stderr.
    }
  }
  process.stderr.write(line)
}

const sha = (buf) => createHash('sha256').update(buf).digest('hex')

export function main() {
  const args = process.argv.slice(2)
  if (args.includes('--version')) {
    process.stdout.write(lane === 'right' ? '0.8.1 qa-right\n' : '1.2.0 qa-left\n')
    process.exit(0)
  }

  let streaming = false
  let currentTurn = { aborted: false }
  let buffer = ''
  let toolSeq = 0
  log('process-start', { args })

  const emit = (value) => process.stdout.write(`${JSON.stringify(value)}\n`)
  const reply = (id, data = {}, error) => {
    emit(error === undefined ? { type: 'response', id, success: true, data } : { type: 'response', id, success: false, error })
  }
  const sleep = (ms) => new Promise((done) => setTimeout(done, ms))
  const unescape = (text) => text.replace(/\\n/g, '\n').replace(/\\t/g, '\t')

  function parseDirectives(text) {
    const out = []
    const pattern = /\[\[QA\s+([a-z-]+)((?:\s[^\]]*)?)\]\]/g
    let match
    while ((match = pattern.exec(text)) !== null) {
      const rest = (match[2] || '').trim()
      const parts = rest.length ? rest.split(/\s+/) : []
      out.push({ name: match[1], args: parts, rest })
    }
    return out
  }

  // Like the real engine, `agent_end` carries the turn's assistant messages, including the one whose
  // stopReason says whether the turn stopped, errored or was aborted.
  const messages = []

  function finishTurn(text, failed) {
    if (failed) {
      const message = {
        role: 'assistant',
        stopReason: 'error',
        errorMessage: failed,
        content: [{ type: 'text', text: failed }],
      }
      emit({ type: 'message_end', message })
      messages.push(message)
    } else if (text) {
      emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: text } })
      const message = { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text }] }
      emit({ type: 'message_end', message })
      messages.push(message)
    }
    streaming = false
    emit({ type: 'agent_end', messages })
    log(failed ? 'finished-with-error' : 'finished', { text: failed ?? text ?? null })
  }

  async function runActions(directives, message, turn) {
    let replyText = lane === 'right' ? 'RIGHT-OK' : 'LEFT-OK'
    let failure = null
    for (const directive of directives) {
      const [first, second] = directive.args
      switch (directive.name) {
        case 'write': {
          const abs = resolve(process.cwd(), first)
          mkdirSync(dirname(abs), { recursive: true })
          const body = Buffer.from(unescape(directive.rest.slice(first.length).trim()), 'utf8')
          const before = existsSync(abs) ? sha(readFileSync(abs)) : null
          writeFileSync(abs, body)
          log('wrote', { path: first, sha256: sha(body), bytes: body.length, previousSha256: before })
          break
        }
        case 'delete': {
          const abs = resolve(process.cwd(), first)
          const existed = existsSync(abs)
          if (existed) rmSync(abs)
          log('deleted', { path: first, existed })
          break
        }
        case 'rename': {
          renameSync(resolve(process.cwd(), first), resolve(process.cwd(), second))
          log('renamed', { from: first, to: second })
          break
        }
        case 'touch': {
          const count = Number(first) || 0
          for (let index = 1; index <= count; index += 1) {
            const rel = `${second}-${String(index).padStart(6, '0')}.txt`
            writeFileSync(resolve(process.cwd(), rel), `file ${index}\n`)
          }
          log('touched', { count, prefix: second })
          break
        }
        case 'gitmv': {
          execFileSync('git', ['mv', first, second], { cwd: process.cwd(), stdio: 'pipe' })
          log('git-mv', { from: first, to: second })
          break
        }
        case 'commit': {
          execFileSync('git', ['add', '-A'], { cwd: process.cwd(), stdio: 'pipe' })
          execFileSync('git', ['commit', '--allow-empty-message', '-m', directive.rest], { cwd: process.cwd(), stdio: 'pipe' })
          const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: process.cwd(), encoding: 'utf8' }).trim()
          log('committed', { message: directive.rest, head })
          break
        }
        case 'tool': {
          toolSeq += 1
          const toolCallId = `tc-${process.pid}-${toolSeq}`
          emit({ type: 'tool_execution_start', toolCallId, toolName: first, args: { detail: directive.rest.slice(first.length).trim() } })
          emit({ type: 'tool_execution_end', toolCallId, toolName: first, result: { detail: directive.rest.slice(first.length).trim() }, isError: false })
          log('tool', { toolCallId, toolName: first })
          break
        }
        case 'reply':
          replyText = unescape(directive.rest)
          break
        case 'fail':
          failure = unescape(directive.rest) || 'QA 引擎按测试要求报告失败'
          break
        case 'delay':
          await sleep(Number(first) || 0)
          break
        case 'barrier': {
          const name = first
          const needed = Number(second) || 2
          const dir = join(CONTROL, 'barriers', name)
          mkdirSync(dir, { recursive: true })
          writeFileSync(join(dir, `${lane}-${process.pid}.arrived`), '')
          log('barrier-arrived', { barrier: name, needed })
          const deadline = Date.now() + 60_000
          while (readdirSync(dir).filter((entry) => entry.endsWith('.arrived')).length < needed) {
            if (Date.now() > deadline || turn.aborted) break
            await sleep(20)
          }
          log('barrier-released', { barrier: name, needed })
          break
        }
        case 'approve': {
          const count = Number(first) || 1
          const pending = new Set()
          for (let index = 1; index <= count; index += 1) {
            const requestId = `qa-approve-${process.pid}-${toolSeq}-${index}`
            pending.add(requestId)
            emit({
              type: 'extension_ui_request',
              id: requestId,
              method: 'confirm',
              title: `需要确认 ${index}/${count}`,
              message: `${lane} 请求写入文件`,
              command: 'write qa-output.txt',
            })
            log('approval-requested', { id: requestId })
          }
          const outcome = await new Promise((done) => {
            approvalWait = { pending, answers: new Map(), done }
          })
          let allowed = true
          for (const requestId of pending) {
            if (outcome.get(requestId) !== true) allowed = false
          }
          log('approval-settled', { allowed })
          if (!allowed) failure = 'QA 引擎：用户拒绝了写入请求'
          break
        }
        case 'hold': {
          log('holding')
          const release = join(CONTROL, `release-${sha(Buffer.from(message)).slice(0, 12)}`)
          const deadline = Date.now() + 120_000
          while (!turn.aborted && !existsSync(release) && Date.now() < deadline) await sleep(30)
          log('released', { aborted: turn.aborted })
          break
        }
        case 'crash': {
          log('crashing', { code: Number(first) || 9 })
          process.exit(Number(first) || 9)
          break
        }
        default:
          log('unknown-directive', { directive: directive.name })
      }
    }
    return { replyText, failure }
  }

  /** The one approval batch that is currently waiting for answers. */
  let approvalWait = null

  async function onPrompt(message) {
    const id = message.id
    const text = typeof message.message === 'string' ? message.message : ''
    const images = Array.isArray(message.images)
      ? message.images.filter((image) => image && typeof image.data === 'string').map((image) => {
          const bytes = Buffer.from(image.data, 'base64')
          return { sha256: sha(bytes), bytes: bytes.length, mimeType: image.mimeType ?? null }
        })
      : []
    const directives = parseDirectives(text)
    const rejectFirst = directives.find((directive) => directive.name === 'reject-first')
    log('received', { message: text, images })
    if (rejectFirst) {
      const marker = join(CONTROL, `reject-${sha(Buffer.from(text)).slice(0, 16)}`)
      let seen = 0
      try {
        seen = Number(existsSync(marker) ? readFileSync(marker, 'utf8').trim() : '0') || 0
      } catch {
        seen = 0
      }
      mkdirSync(CONTROL, { recursive: true })
      writeFileSync(marker, String(seen + 1))
      if (seen === 0) {
        await sleep(Number(rejectFirst.args[0]) || 0)
        log('rejected', { message: text })
        reply(id, undefined, 'QA 引擎按测试要求拒绝了第一次请求')
        return
      }
    }
    // A previous turn's cancellation must not release a later hold.
    const turn = { aborted: false }
    currentTurn = turn
    streaming = true
    emit({ type: 'agent_start' })
    reply(id, {})
    const { replyText, failure } = await runActions(directives.filter((directive) => directive.name !== 'reject-first'), text, turn)
    if (turn === currentTurn) finishTurn(replyText, failure)
  }

  function handle(line) {
    let message
    try {
      message = JSON.parse(line)
    } catch {
      return
    }
    if (message.type === 'extension_ui_response') {
      if (approvalWait) {
        approvalWait.answers.set(String(message.id), message.confirmed === true)
        if ([...approvalWait.pending].every((requestId) => approvalWait.answers.has(requestId))) {
          const settled = approvalWait
          approvalWait = null
          settled.done(settled.answers)
        }
      }
      log('approval-response', { id: message.id, confirmed: message.confirmed === true })
      return
    }
    const id = message.id
    if (message.type === 'get_state') {
      reply(id, {
        isStreaming: streaming,
        isCompacting: false,
        model: { provider: 'qa', id: `qa-${lane}` },
        thinkingLevel: message.thinkingLevel ?? 'off',
        contextUsage: { tokens: 1200, contextWindow: 4000, percent: 30 },
      })
      return
    }
    if (message.type === 'get_session_stats') {
      reply(id, { contextUsage: { tokens: 1200, contextWindow: 4000, percent: 30 } })
      return
    }
    if (message.type === 'abort') {
      // The assistant message that was running reports the stop; a second `agent_end` may follow
      // when the running action loop unwinds — real engines also send late duplicate end events.
      const wasStreaming = streaming
      currentTurn.aborted = true
      streaming = false
      log('aborted', { wasStreaming })
      reply(id, {})
      if (wasStreaming) {
        const message = { role: 'assistant', stopReason: 'aborted', content: [] }
        emit({ type: 'message_end', message })
        messages.push(message)
      }
      emit({ type: 'agent_end', messages })
      return
    }
    if (message.type === 'prompt') {
      void onPrompt(message).catch((error) => {
        log('engine-error', { error: String(error && error.stack ? error.stack : error) })
        streaming = false
        emit({ type: 'agent_end' })
      })
      return
    }
    if (typeof id === 'string') reply(id, {})
  }

  process.stdin.on('data', (chunk) => {
    buffer += chunk.toString('utf8')
    let index = buffer.indexOf('\n')
    while (index >= 0) {
      const line = buffer.slice(0, index).replace(/\r$/, '')
      buffer = buffer.slice(index + 1)
      if (line.trim()) handle(line)
      index = buffer.indexOf('\n')
    }
  })
  process.stdin.on('end', () => {
    log('stdin-end')
    process.exit(0)
  })
}
