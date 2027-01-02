/**
 * scaffold/service.spec.mjs —— 服务集成离线回归（假 DSH 宿主，不连真机、不发真请求）。
 * 运行：node --test scaffold/service.spec.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createOverflowService, HOOK_KEY, QUEUE_BRIDGE_KEY } from '../lib/service.js'

const SCREENSHOT_MSG =
  '422: {"type":"server_error","code":"bili_gate_oversize_refusal_fallback","message":"billion-context refused this request locally: ... 1,723,231 tok ... exceeds the model context window (1,000,000); ... start a fresh session.","retryable":true}'
const overflowReason = () => ({ kind: 'error', error: { code: 'PI_AI_ERROR', message: SCREENSHOT_MSG } })
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(predicate, timeout = 4000, label = 'condition') {
  const start = Date.now()
  while (Date.now() - start < timeout) {
    if (await predicate()) return true
    await sleep(15)
  }
  throw new Error('timeout waiting for ' + label)
}

function setupTest(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-overflow-resume-test-'))
  const hadQueue = Object.prototype.hasOwnProperty.call(globalThis, QUEUE_BRIDGE_KEY)
  const prevQueue = globalThis[QUEUE_BRIDGE_KEY]
  const services = []
  t.after(() => {
    for (const svc of services) {
      try {
        svc.dispose()
      } catch {
        /* ignore */
      }
    }
    try {
      if (hadQueue) globalThis[QUEUE_BRIDGE_KEY] = prevQueue
      else delete globalThis[QUEUE_BRIDGE_KEY]
    } catch {
      /* ignore */
    }
    try {
      if (globalThis[HOOK_KEY]?.plugin === '@duma520/dsh-overflow-resume') delete globalThis[HOOK_KEY]
    } catch {
      /* ignore */
    }
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  })
  return { dir, services }
}

function makeEnv() {
  const listeners = new Map()
  const sessions = new Map()
  const running = new Set()
  const calls = []
  let seq = 0
  const env = {
    calls,
    sessions,
    running,
    created: [],
    prompts: [],
    mounts: [],
    createFailures: 0,
    promptUnavailable: false,
    stateImpl: null,
    createImpl: null,
    promptImpl: null,
    resolveImpl: null,
  }

  env.addSession = (sid, { messages = [], header = {}, isRunning = false } = {}) => {
    const sess = {
      id: sid,
      header: { id: sid, cwd: 'G:\\work\\demo', delegationDepth: 0, agentPreset: 'ptc', ...header },
      messages: messages.map((m) => ({ ...m })),
      deriveMessages() {
        return this.messages
      },
    }
    sessions.set(sid, sess)
    if (isRunning) running.add(sid)
    return sess
  }
  env.setRunning = (sid, value) => {
    if (value) running.add(sid)
    else running.delete(sid)
  }
  env.emitOverflow = (sid, reason = overflowReason()) => {
    const session = sessions.get(sid)
    const event = { type: 'turn/end', data: { reason } }
    for (const fn of [...(listeners.get('session/event') ?? [])]) fn(session, event)
  }
  env.emitTurnStart = (sid) => {
    const session = sessions.get(sid)
    const event = { type: 'turn/start', data: { turn: 1 } }
    for (const fn of [...(listeners.get('session/event') ?? [])]) fn(session, event)
  }
  env.listenerCount = (name = 'session/event') => (listeners.get(name) ?? []).length

  const promptFn = async (req, signal) => {
    const text = Array.isArray(req?.content) ? req.content.map((b) => b.text ?? '').join('\n') : ''
    const native = !Array.isArray(req?.content) || req.content.length === 0
    calls.push({ type: 'prompt', sessionId: req?.sessionId, text, native })
    if (env.promptImpl) return env.promptImpl(req, signal)
    env.prompts.push({ sessionId: req?.sessionId, text, native, req })
    const sess = sessions.get(req?.sessionId)
    if (sess && !native) sess.messages.push({ role: 'user', content: [{ type: 'text', text }] })
    running.add(req?.sessionId)
    return { accepted: true }
  }
  const controller = {
    // DSH 0.4.1 起 state(request, signal) 的 signal 必填：缺了会抛 TypeError（线上 state probe failed 的根因）。
    async state({ sessionId }, signal) {
      if (!signal || typeof signal.throwIfAborted !== 'function') {
        throw new TypeError("Cannot read properties of undefined (reading 'throwIfAborted')")
      }
      calls.push({ type: 'state', sessionId, hasSignal: true })
      if (env.stateImpl) return env.stateImpl(sessionId)
      return { running: running.has(sessionId), queue: [], pendingInput: [] }
    },
  }
  Object.defineProperty(controller, 'prompt', {
    enumerable: true,
    get() {
      return env.promptUnavailable ? undefined : promptFn
    },
  })

  const services = {
    sessions: { get: (sid) => sessions.get(sid) },
    agents: {
      get: (sid) => (sessions.has(sid) ? { id: sid } : undefined),
      async create(opts) {
        calls.push({ type: 'create', opts })
        if (env.createImpl) return env.createImpl(opts)
        if (env.createFailures > 0) {
          env.createFailures -= 1
          throw new Error('create boom')
        }
        if (typeof opts?.setup === 'function') await opts.setup({ id: 'setup-ctx' })
        const sid = `new-${++seq}`
        sessions.set(sid, {
          id: sid,
          header: {
            id: sid,
            cwd: opts?.meta?.cwd,
            agentPreset: opts?.meta?.agentPreset,
            delegationDepth: 0,
          },
          messages: [],
          deriveMessages() {
            return this.messages
          },
        })
        env.created.push({ sid, opts })
        return { agent: { id: sid } }
      },
    },
    sessionController: controller,
    agentPresets: {
      async resolve(id) {
        calls.push({ type: 'preset.resolve', id })
        return env.resolveImpl ? env.resolveImpl(id) : id
      },
      async mount(_agentCtx, id) {
        calls.push({ type: 'preset.mount', id })
        env.mounts.push(id)
      },
      presetForSession: (session) => session?.header?.agentPreset ?? 'ptc',
    },
  }

  env.ctx = {
    on(name, fn) {
      if (!listeners.has(name)) listeners.set(name, [])
      listeners.get(name).push(fn)
      return () => {
        const list = listeners.get(name) ?? []
        const i = list.indexOf(fn)
        if (i >= 0) list.splice(i, 1)
      }
    },
    get(name) {
      return services[name]
    },
    effect(fn) {
      return fn()
    },
  }
  return env
}

test('顶层会话超窗：同 cwd / 同预设新建会话，交接原任务与进展；重复事件不重复建', async (t) => {
  const { dir, services } = setupTest(t)
  const env = makeEnv()
  env.addSession('A', {
    messages: [
      { role: 'user', content: [{ type: 'text', text: '请修复登录模块的 bug。' }] },
      { role: 'assistant', content: [{ type: 'text', text: '已定位到 auth.js 的空值判断，改完还需跑 npm test。' }] },
    ],
  })
  const svc = createOverflowService(env.ctx, { enabled: true, delayMs: 0, maxChainAttempts: 3 }, { dir })
  services.push(svc)

  env.emitOverflow('A')
  await waitFor(() => svc.getState().recent.some((r) => r.status === 'continued'), 4000, 'continued A->B')

  assert.equal(env.created.length, 1)
  const b = env.created[0]
  assert.equal(b.opts.meta.cwd, 'G:\\work\\demo')
  assert.equal(b.opts.meta.agentPreset, 'ptc')
  assert.deepEqual(env.mounts, ['ptc'])
  assert.equal(env.prompts.length, 1)
  const prompt = env.prompts[0]
  assert.equal(prompt.sessionId, b.sid)
  assert.match(prompt.text, /^【超窗续跑 · 新会话接手】/)
  assert.match(prompt.text, /原会话 A/)
  assert.match(prompt.text, /G:\\work\\demo/)
  assert.match(prompt.text, /请修复登录模块的 bug/)
  assert.match(prompt.text, /已定位到 auth\.js 的空值判断/)
  assert.match(prompt.text, /不要只回复“继续”/)

  const st = svc.getState()
  assert.equal(st.handled.A.newSid, b.sid)
  assert.equal(st.handled.A.status, 'continued')
  assert.equal(st.handled.A.attempt, 1)
  assert.equal(st.continuations[b.sid].fromSessionId, 'A')
  assert.equal(st.continuations[b.sid].chainRoot, 'A')
  assert.equal(st.chains.A.attempt, 1)
  assert.deepEqual(st.stats, { detected: 1, created: 1, failed: 0, skipped: 0, continued: 0, manual: 0 })

  // 同一会话的重复 turn/end 不再建第二个会话
  env.emitOverflow('A')
  await sleep(60)
  assert.equal(env.created.length, 1)
  assert.equal(svc.getState().stats.detected, 1)

  const log = fs.readFileSync(path.join(dir, 'log.txt'), 'utf8')
  assert.match(log, /detected overflow for A/)
  assert.match(log, new RegExp(`continued A -> ${b.sid}`))
})

test('同会话原生继续：暂时性错误用空 content 续写，不建会话、不新增文本消息', async (t) => {
  const { dir, services } = setupTest(t)
  const env = makeEnv()
  env.addSession('N', {
    messages: [
      { role: 'user', content: [{ type: 'text', text: '继续完成任务 N。' }] },
      { role: 'assistant', content: [{ type: 'text', text: '进展：已完成一半。' }] },
    ],
  })
  let nativeCalls = 0
  let textCalls = 0
  env.promptImpl = async (req) => {
    if (Array.isArray(req.content) && req.content.length === 0) {
      nativeCalls += 1
      env.setRunning(req.sessionId, true)
      return { accepted: true }
    }
    textCalls += 1
    return { accepted: true }
  }
  const svc = createOverflowService(env.ctx, { enabled: true, delayMs: 0, maxContinueAttempts: 3 }, { dir })
  services.push(svc)

  env.emitOverflow('N', { kind: 'error', error: { code: 'TIMEOUT', message: 'request timed out' } })
  await waitFor(() => svc.getState().recent.some((r) => r.status === 'auto_continued'), 4000, 'auto_continued native')

  assert.equal(nativeCalls, 1)
  assert.equal(textCalls, 0)
  assert.equal(env.created.length, 0)
  const st = svc.getState()
  assert.deepEqual(st.continues.N && { count: st.continues.N.count, lastCode: st.continues.N.lastCode, lastStatus: st.continues.N.lastStatus }, {
    count: 1,
    lastCode: 'TIMEOUT',
    lastStatus: 'continued',
  })
  assert.equal(st.recent.at(-1).via, 'native')
  assert.equal(st.recent.at(-1).attempt, 1)
  assert.equal(st.recent.at(-1).code, 'TIMEOUT')
  assert.deepEqual(st.stats, { detected: 1, created: 0, failed: 0, skipped: 0, continued: 1, manual: 0 })
  const log = fs.readFileSync(path.join(dir, 'log.txt'), 'utf8')
  assert.match(log, /detected recoverable failure for N .*TIMEOUT/)
  assert.match(log, /auto-continued N \(attempt 1\/3, code=TIMEOUT, via=native\)/)
  assert.equal(svc.getState().handled.N, undefined)
})

test('原生不可用回退文本：RATE_LIMIT 发【自动续跑】提示词；max-tokens 与未知错误也文本继续', async (t) => {
  const { dir, services } = setupTest(t)
  const env = makeEnv()
  env.addSession('N')
  env.addSession('M')
  env.addSession('U')
  const texts = []
  let nativeCalls = 0
  env.promptImpl = async (req) => {
    if (Array.isArray(req.content) && req.content.length === 0) {
      nativeCalls += 1
      return { accepted: false, error: 'generation continuation is unavailable' }
    }
    texts.push({ sessionId: req.sessionId, text: req.content?.[0]?.text ?? '', content: req.content })
    env.setRunning(req.sessionId, true)
    return { accepted: true }
  }
  const svc = createOverflowService(env.ctx, { enabled: true, delayMs: 0 }, { dir })
  services.push(svc)

  env.emitOverflow('N', { kind: 'error', error: { code: 'RATE_LIMIT', message: '429 Too Many Requests' } })
  await waitFor(() => svc.getState().recent.some((r) => r.status === 'auto_continued' && r.sourceSessionId === 'N'), 4000, 'continued N')
  assert.equal(nativeCalls, 1)
  assert.equal(texts.length, 1)
  assert.equal(texts[0].sessionId, 'N')
  assert.deepEqual(texts[0].content.map((b) => b.type), ['text'])
  assert.match(texts[0].text, /^【自动续跑】/)
  assert.match(texts[0].text, /请求被限流/)
  assert.match(texts[0].text, /第 1\/3 次/)
  assert.match(texts[0].text, /429 Too Many Requests/)
  assert.match(texts[0].text, /按退避时间等待后自动继续/)
  assert.match(texts[0].text, /不要复述这段提示/)
  assert.equal(svc.getState().recent.at(-1).via, 'text')
  assert.equal(svc.getState().continues.N.lastCode, 'RATE_LIMIT')
  assert.equal(env.created.length, 0)

  // max-tokens 不是超窗：文本继续，不新建会话
  env.emitOverflow('M', { kind: 'max-tokens' })
  await waitFor(() => svc.getState().recent.some((r) => r.status === 'auto_continued' && r.sourceSessionId === 'M'), 4000, 'continued M')
  const mText = texts.find((x) => x.sessionId === 'M').text
  assert.match(mText, /^【自动续跑】/)
  assert.match(mText, /max-tokens/)
  assert.match(mText, /回答被输出上限截断/)
  assert.match(mText, /第 1\/3 次/)
  assert.equal(svc.getState().continues.M.lastCode, 'MAX_TOKENS')

  // 未知/自定义错误码（旧版会直接放弃）：同样同会话继续，并把错误详情带给模型
  env.emitOverflow('U', { kind: 'error', error: { code: 'NETWORK_ERROR', message: 'fetch failed: ECONNRESET' } })
  await waitFor(() => svc.getState().recent.some((r) => r.status === 'auto_continued' && r.sourceSessionId === 'U'), 4000, 'continued U')
  const uText = texts.find((x) => x.sessionId === 'U').text
  assert.match(uText, /^【自动续跑】/)
  assert.match(uText, /NETWORK_ERROR/)
  assert.match(uText, /fetch failed: ECONNRESET/)
  assert.equal(svc.getState().continues.U.lastCode, 'NETWORK_ERROR')
  assert.equal(svc.getState().stats.created, 0)
})

test('completed / 用户中止重置继续计数；interrupted / blocked / 子智能体都不触发', async (t) => {
  const { dir, services } = setupTest(t)
  const env = makeEnv()
  env.addSession('N')
  env.addSession('SUB', { header: { origin: 'subagent' } })
  env.addSession('DEEP', { header: { delegationDepth: 2 } })
  const svc = createOverflowService(env.ctx, { enabled: true, delayMs: 0 }, { dir })
  services.push(svc)

  // 连续失败两次：计数累加到 2
  env.emitOverflow('N', { kind: 'error', error: { code: 'SERVER', message: '502 bad gateway' } })
  await waitFor(() => svc.getState().recent.some((r) => r.status === 'auto_continued' && r.attempt === 1), 4000, 'attempt 1')
  env.setRunning('N', false)
  env.emitOverflow('N', { kind: 'error', error: { code: 'SERVER', message: '503 service unavailable' } })
  await waitFor(() => svc.getState().recent.some((r) => r.status === 'auto_continued' && r.attempt === 2), 4000, 'attempt 2')
  assert.equal(svc.getState().continues.N.count, 2)
  assert.equal(env.prompts.length, 2)

  // completed → 计数清零
  env.emitOverflow('N', { kind: 'completed' })
  assert.equal(svc.getState().continues.N, undefined)
  env.setRunning('N', false)
  env.emitOverflow('N', { kind: 'error', error: { code: 'SERVER', message: '500 again' } })
  await waitFor(() => svc.getState().recent.filter((r) => r.status === 'auto_continued' && r.sourceSessionId === 'N').length === 3, 4000, 'attempt reset to 1')
  assert.equal(svc.getState().recent.at(-1).attempt, 1)

  // 用户手动中止 → 计数清零，且不触发继续
  env.emitOverflow('N', { kind: 'aborted', reason: { kind: 'user' } })
  assert.equal(svc.getState().continues.N, undefined)
  const detectedAfterUserAbort = svc.getState().stats.detected
  env.emitOverflow('N', { kind: 'interrupted' })
  env.emitOverflow('N', { kind: 'blocked' })
  env.emitOverflow('SUB')
  env.emitOverflow('SUB', { kind: 'error', error: { code: 'SERVER', message: '502' } })
  env.emitOverflow('DEEP')
  env.emitOverflow('DEEP', { kind: 'error', error: { code: 'TIMEOUT', message: 'timed out' } })
  await sleep(80)
  assert.equal(svc.getState().stats.detected, detectedAfterUserAbort)
  assert.equal(env.created.length, 0)
  assert.equal(env.prompts.length, 3)
  const log = fs.readFileSync(path.join(dir, 'log.txt'), 'utf8')
  assert.doesNotMatch(log, /auto-continue skipped SUB/)
})

test('同会话继续次数上限：达到 maxContinueAttempts 后记录 continue_exhausted；不新建会话', async (t) => {
  const { dir, services } = setupTest(t)
  const env = makeEnv()
  env.addSession('L')
  env.promptImpl = async (req) => {
    env.prompts.push({ sessionId: req.sessionId, req })
    env.setRunning(req.sessionId, true)
    return { accepted: true }
  }
  const svc = createOverflowService(env.ctx, { enabled: true, delayMs: 0, maxContinueAttempts: 2 }, { dir })
  services.push(svc)

  env.emitOverflow('L', { kind: 'error', error: { code: 'SERVER', message: '500' } })
  await waitFor(() => svc.getState().continues.L?.count === 1 && svc.getState().continues.L.lastStatus === 'continued', 4000, 'count 1')
  env.setRunning('L', false)
  env.emitOverflow('L', { kind: 'error', error: { code: 'SERVER', message: '500 again' } })
  await waitFor(() => svc.getState().continues.L?.count === 2, 4000, 'count 2')
  env.setRunning('L', false)
  env.emitOverflow('L', { kind: 'error', error: { code: 'SERVER', message: '500 third' } })
  await waitFor(() => svc.getState().recent.some((r) => r.status === 'continue_exhausted' && r.sourceSessionId === 'L'), 3000, 'exhausted')
  await sleep(50)
  assert.equal(env.prompts.length, 2)
  assert.equal(env.created.length, 0)
  const st = svc.getState()
  assert.equal(st.stats.continued, 2)
  assert.equal(st.stats.skipped, 1)
  assert.equal(st.recent.at(-1).attempt, 2)
  const recentBefore = st.recent.length
  env.emitOverflow('L', { kind: 'error', error: { code: 'SERVER', message: '500 fourth' } })
  await sleep(50)
  assert.equal(svc.getState().recent.length, recentBefore)
  assert.equal(env.prompts.length, 2)
})

test('需要人工的错误：AUTH / QUOTA / INVALID_REQUEST 记录 needs_user 与建议，不自动继续、不新建会话', async (t) => {
  const { dir, services } = setupTest(t)
  const env = makeEnv()
  env.addSession('A')
  env.addSession('Q')
  env.addSession('B')
  const promptsBefore = env.prompts.length
  const svc = createOverflowService(env.ctx, { enabled: true, delayMs: 0 }, { dir })
  services.push(svc)

  env.emitOverflow('A', { kind: 'error', error: { code: 'AUTH', message: 'invalid api key' } })
  env.emitOverflow('A', { kind: 'error', error: { code: 'AUTH', message: 'invalid api key' } })
  env.emitOverflow('Q', { kind: 'error', error: { code: 'QUOTA', message: 'insufficient quota' } })
  env.emitOverflow('B', { kind: 'error', error: { code: 'HTTP_400', message: 'bad request' } })
  await sleep(80)

  const st = svc.getState()
  assert.equal(env.prompts.length, promptsBefore)
  assert.equal(env.created.length, 0)
  assert.equal(st.stats.continued, 0)
  assert.equal(st.stats.manual, 4)
  assert.equal(st.stats.skipped, 0)
  assert.equal(st.manual.A.code, 'AUTH')
  assert.match(st.manual.A.label, /认证失败/)
  assert.match(st.manual.A.advice, /API Key|重新登录/)
  assert.match(st.manual.Q.label, /额度已用尽/)
  assert.match(st.manual.Q.advice, /额度/)
  assert.equal(st.manual.B.code, 'INVALID_REQUEST')
  assert.match(st.manual.B.advice, /检查模型、参数或附件/)
  const needs = st.recent.filter((r) => r.status === 'needs_user')
  assert.equal(needs.filter((r) => r.sourceSessionId === 'A').length, 1) // 5 秒内重复事件不刷屏
  assert.equal(needs.some((r) => r.sourceSessionId === 'Q' && r.code === 'QUOTA'), true)
  assert.equal(needs.some((r) => r.sourceSessionId === 'B' && r.code === 'INVALID_REQUEST'), true)
  const manualSnapshot = JSON.parse(JSON.stringify(st.manual))
  assert.equal(manualSnapshot.A.code, 'AUTH')
  assert.match(fs.readFileSync(path.join(dir, 'log.txt'), 'utf8'), /manual action needed for A: 认证失败（AUTH）/)

  // 人工处理后正常完成一轮 → 清除该会话的人工处置标记
  env.emitOverflow('A', { kind: 'completed' })
  assert.equal(svc.getState().manual.A, undefined)
})

test('继续投递失败：有限重试后记录 continue_failed 并计入一次尝试；到上限后不再投递', async (t) => {
  const { dir, services } = setupTest(t)
  const env = makeEnv()
  env.promptUnavailable = true
  env.addSession('F')
  const svc = createOverflowService(env.ctx, { enabled: true, delayMs: 0, maxContinueAttempts: 2 }, { dir })
  services.push(svc)

  env.emitOverflow('F', { kind: 'error', error: { code: 'TRANSPORT', message: 'socket hang up' } })
  await waitFor(() => svc.getState().recent.some((r) => r.status === 'continue_failed' && r.sourceSessionId === 'F'), 4000, 'continue_failed 1')
  let st = svc.getState()
  assert.equal(st.continues.F.count, 1)
  assert.equal(st.continues.F.lastStatus, 'failed')
  assert.equal(st.stats.failed, 1)
  assert.equal(st.stats.continued, 0)
  assert.match(st.recent.at(-1).error, /sessionController\.prompt unavailable/)
  assert.deepEqual(svc.snapshot().pending, [])
  const log = fs.readFileSync(path.join(dir, 'log.txt'), 'utf8')
  assert.match(log, /auto-continue delivery failed for F \(retry 1\/4 in 0ms\)/)
  assert.match(log, /auto-continue failed for F \(attempt 1\/2\)/)

  env.emitOverflow('F', { kind: 'error', error: { code: 'TRANSPORT', message: 'socket hang up' } })
  await waitFor(() => svc.getState().continues.F?.count === 2, 4000, 'continue_failed 2')
  env.emitOverflow('F', { kind: 'error', error: { code: 'TRANSPORT', message: 'socket hang up' } })
  await waitFor(() => svc.getState().recent.some((r) => r.status === 'continue_exhausted' && r.sourceSessionId === 'F'), 3000, 'continue exhausted')
  st = svc.getState()
  assert.equal(st.stats.failed, 2)
  assert.equal(st.stats.skipped, 1)
  assert.equal(st.stats.continued, 0)
})

test('调度期间关闭插件或开始新一轮：取消自动继续，不发 prompt', async (t) => {
  const { dir, services } = setupTest(t)
  const env = makeEnv()
  env.addSession('D')
  env.addSession('T')
  const cfg = { enabled: true, delayMs: 60 }
  const svc = createOverflowService(env.ctx, cfg, { dir })
  services.push(svc)

  env.emitOverflow('D', { kind: 'error', error: { code: 'RATE_LIMIT', message: '429' } })
  assert.equal(svc.snapshot().pending.length, 1)
  cfg.enabled = false
  await waitFor(() => svc.snapshot().pending.length === 0, 2000, 'cancelled after disable')
  assert.equal(env.prompts.length, 0)
  assert.equal(env.created.length, 0)
  assert.equal(svc.getState().continues.D, undefined)
  assert.match(fs.readFileSync(path.join(dir, 'log.txt'), 'utf8'), /auto-continue skipped D: plugin disabled before continue/)

  cfg.enabled = true
  env.emitOverflow('T', { kind: 'error', error: { code: 'RATE_LIMIT', message: '429' } })
  assert.equal(svc.snapshot().pending.length, 1)
  env.emitTurnStart('T')
  assert.deepEqual(svc.snapshot().pending, [])
  await sleep(120)
  assert.equal(env.prompts.length, 0)
  assert.match(fs.readFileSync(path.join(dir, 'log.txt'), 'utf8'), /auto-continue canceled for T: a new turn started/)
})

test('maxContinueAttempts=0：关闭同会话继续，但超窗仍走新建会话交接', async (t) => {
  const { dir, services } = setupTest(t)
  const env = makeEnv()
  env.addSession('N', { messages: [{ role: 'user', content: '关闭继续的任务' }] })
  env.addSession('O', { messages: [{ role: 'user', content: '超窗任务' }] })
  const svc = createOverflowService(env.ctx, { enabled: true, delayMs: 0, maxContinueAttempts: 0 }, { dir })
  services.push(svc)

  assert.equal(globalThis[HOOK_KEY].version, 2)
  assert.equal(typeof globalThis[HOOK_KEY].handleRecovery, 'function')
  assert.equal(globalThis[HOOK_KEY].handleRecovery('N', { kind: 'error', error: { code: 'SERVER', message: '500' } }), false)
  await sleep(60)
  assert.equal(env.prompts.length, 0)
  assert.equal(env.created.length, 0)
  assert.equal(svc.getState().stats.detected, 0)

  env.emitOverflow('O')
  await waitFor(() => svc.getState().recent.some((r) => r.status === 'continued' && r.sourceSessionId === 'O'), 4000, 'handover still works')
  assert.equal(env.created.length, 1)
  assert.equal(env.prompts.length, 1)
  assert.match(env.prompts[0].text, /^【超窗续跑 · 新会话接手】/)
})

test('总开关关闭：不接管、不建会话，全局钩子返回 false', async (t) => {
  const { dir, services } = setupTest(t)
  const env = makeEnv()
  env.addSession('A')
  const svc = createOverflowService(env.ctx, { enabled: false, delayMs: 0 }, { dir })
  services.push(svc)

  env.emitOverflow('A')
  await sleep(50)
  assert.equal(env.created.length, 0)
  assert.equal(globalThis[HOOK_KEY].handleOverflow('A', overflowReason()), false)
  assert.equal(svc.getState().stats.detected, 0)
})

test('任务链：B 再次超窗时保留 A 的原任务并追加新交代；达到上限后停止且状态可跨重载恢复', async (t) => {
  const { dir, services } = setupTest(t)
  const env = makeEnv()
  env.addSession('A', {
    messages: [
      { role: 'user', content: [{ type: 'text', text: '原任务：实现超窗续跑插件并补齐文档。' }] },
      { role: 'assistant', content: [{ type: 'text', text: '已完成模块拆分与测试，还剩 README。' }] },
    ],
  })
  const cfg = { enabled: true, delayMs: 0, maxChainAttempts: 2, maxTaskChars: 600, maxProgressChars: 300 }
  const svc1 = createOverflowService(env.ctx, cfg, { dir })
  services.push(svc1)

  env.emitOverflow('A')
  await waitFor(() => svc1.getState().recent.some((r) => r.status === 'continued'), 4000, 'continued A->B')
  const b = env.created[0].sid
  assert.equal(env.prompts[0].text.includes('原任务：实现超窗续跑插件并补齐文档。'), true)

  // 模拟 B 会话：收到交接词、用户后续补充、助手做了更多工作，然后再次超窗
  const bSession = env.sessions.get(b)
  bSession.messages.push({ role: 'user', content: [{ type: 'text', text: '后续补充：不要推送 GitHub，先本地验证。' }] })
  bSession.messages.push({ role: 'assistant', content: [{ type: 'text', text: '已写一半 README，排错章节还没补。' }] })
  // B 的这一轮已结束（真实 DSH 在 turn/end 时 running=false），随后才报告超窗
  env.setRunning(b, false)

  // 模拟插件重载：旧服务卸载，新服务从 state.json 恢复账本与任务链
  svc1.dispose()
  const svc2 = createOverflowService(env.ctx, cfg, { dir })
  services.push(svc2)
  assert.equal(svc2.getState().chains.A.attempt, 1)
  assert.equal(svc2.getState().continuations[b].fromSessionId, 'A')

  env.emitOverflow(b)
  await waitFor(() => svc2.getState().recent.some((r) => r.status === 'continued' && r.sourceSessionId === b), 4000, 'continued B->C')
  assert.equal(env.created.length, 2)
  const c = env.created[1].sid
  const prompt2 = env.prompts[1]
  assert.equal(prompt2.sessionId, c)
  assert.match(prompt2.text, /原任务：实现超窗续跑插件并补齐文档/)
  assert.match(prompt2.text, /后续补充：不要推送 GitHub/)
  assert.match(prompt2.text, /已写一半 README，排错章节还没补/)
  assert.match(prompt2.text, /第 2\/2 次超窗接手/)
  assert.match(prompt2.text, new RegExp(`链首会话 A`))
  assert.equal(env.created[1].opts.meta.cwd, 'G:\\work\\demo')
  assert.equal(svc2.getState().chains.A.attempt, 2)
  assert.equal(svc2.getState().continuations[c].fromSessionId, b)
  assert.equal(svc2.getState().continuations[c].chainRoot, 'A')

  // C 再次超窗：已达 maxChainAttempts=2，不再建 D
  env.sessions.get(c).messages.push({ role: 'assistant', content: [{ type: 'text', text: '正在继续补排错章节。' }] })
  env.emitOverflow(c)
  await waitFor(() => svc2.getState().recent.some((r) => r.status === 'exhausted' && r.sourceSessionId === c), 2000, 'exhausted')
  await sleep(50)
  assert.equal(env.created.length, 2)
  assert.equal(env.prompts.length, 2)
  assert.equal(svc2.getState().stats.skipped, 1)
  // 对同一会话再次调用钩子仍返回 true（表明已接管且不会再建），且不重复追加 exhausted 记录
  const recentBefore = svc2.getState().recent.length
  assert.equal(globalThis[HOOK_KEY].handleOverflow(c, overflowReason()), true)
  assert.equal(svc2.getState().recent.length, recentBefore)
})

test('到点执行前源会话已恢复运行：跳过并记账，不建会话', async (t) => {
  const { dir, services } = setupTest(t)
  const env = makeEnv()
  env.addSession('A', { messages: [{ role: 'user', content: '任务 A' }, { role: 'assistant', content: '进展 A' }] })
  const svc = createOverflowService(env.ctx, { enabled: true, delayMs: 80 }, { dir })
  services.push(svc)

  env.emitOverflow('A')
  env.setRunning('A', true)
  await waitFor(() => svc.getState().recent.some((r) => r.status === 'skipped_running'), 2000, 'skipped_running')
  assert.equal(env.created.length, 0)
  assert.equal(svc.getState().handled.A, undefined)
  assert.equal(svc.getState().stats.skipped, 1)
  assert.deepEqual(svc.snapshot().pending, [])
})

test('与 dsh-queue 协同：排队会话不抢；非排队会话可由全局钩子接管', async (t) => {
  const { dir, services } = setupTest(t)
  globalThis[QUEUE_BRIDGE_KEY] = { version: 1, ownsSession: (sid) => sid === 'Q' }
  const env = makeEnv()
  env.addSession('Q', { messages: [{ role: 'user', content: '排队任务 Q' }, { role: 'assistant', content: '进展 Q' }] })
  env.addSession('P', { messages: [{ role: 'user', content: '独立任务 P' }, { role: 'assistant', content: '进展 P' }] })
  env.addSession('R', { messages: [{ role: 'user', content: '独立任务 R' }, { role: 'assistant', content: '进展 R' }] })
  const svc = createOverflowService(env.ctx, { enabled: true, delayMs: 0 }, { dir })
  services.push(svc)

  // 排队中的会话：本插件不接管
  env.emitOverflow('Q')
  await sleep(60)
  assert.equal(env.created.length, 0)
  assert.equal(svc.getState().stats.detected, 0)
  assert.equal(globalThis[HOOK_KEY].handleOverflow('Q', overflowReason()), false)

  // 普通会话：插件自己监听事件即可处理
  env.emitOverflow('P')
  await waitFor(() => svc.getState().recent.some((r) => r.status === 'continued' && r.sourceSessionId === 'P'), 4000, 'continued P')
  assert.equal(env.created.length, 1)
  assert.match(env.prompts[0].text, /独立任务 P/)

  // 排号插件把非排队会话委托过来：通过全局钩子调用也能接管
  const claimed = globalThis[HOOK_KEY].handleOverflow('R', overflowReason(), { fromQueue: true })
  assert.equal(claimed, true)
  await waitFor(() => svc.getState().recent.some((r) => r.status === 'continued' && r.sourceSessionId === 'R'), 4000, 'continued R')
  assert.equal(env.created.length, 2)
  assert.match(env.prompts[1].text, /独立任务 R/)
  assert.equal(globalThis[HOOK_KEY].handleOverflow('R', overflowReason(), { fromQueue: true }), true)
  assert.equal(env.created.length, 2)
})

test('新建会话失败：记账失败且不写 handled，后续事件可重试成功', async (t) => {
  const { dir, services } = setupTest(t)
  const env = makeEnv()
  env.createFailures = 1
  env.addSession('A', { messages: [{ role: 'user', content: '失败后重试的任务' }, { role: 'assistant', content: '进展' }] })
  const svc = createOverflowService(env.ctx, { enabled: true, delayMs: 0 }, { dir })
  services.push(svc)

  env.emitOverflow('A')
  await waitFor(() => svc.getState().recent.some((r) => r.status === 'failed'), 3000, 'failed first')
  assert.equal(env.created.length, 0)
  assert.equal(svc.getState().handled.A, undefined)
  assert.equal(svc.getState().stats.failed, 1)
  assert.deepEqual(svc.snapshot().pending, [])
  assert.match(svc.getState().recent.at(-1).error, /create boom/)

  env.emitOverflow('A')
  await waitFor(() => svc.getState().recent.some((r) => r.status === 'continued'), 4000, 'continued after retry')
  assert.equal(env.created.length, 1)
  assert.equal(svc.getState().handled.A.status, 'continued')
  assert.equal(svc.getState().stats.created, 1)
  assert.equal(svc.getState().stats.failed, 1)
})

test('已建会话但交接提示词投递失败：记录 prompt_failed，保留新会话与链映射', async (t) => {
  const { dir, services } = setupTest(t)
  const env = makeEnv()
  env.promptUnavailable = true
  env.addSession('A', { messages: [{ role: 'user', content: '投递失败的任务' }, { role: 'assistant', content: '进展' }] })
  const svc = createOverflowService(env.ctx, { enabled: true, delayMs: 0 }, { dir })
  services.push(svc)

  env.emitOverflow('A')
  await waitFor(() => svc.getState().recent.some((r) => r.status === 'prompt_failed'), 3000, 'prompt_failed')
  assert.equal(env.created.length, 1)
  const b = env.created[0].sid
  const st = svc.getState()
  assert.equal(st.handled.A.status, 'prompt_failed')
  assert.equal(st.handled.A.newSid, b)
  assert.match(st.handled.A.error, /sessionController\.prompt unavailable/)
  assert.equal(st.continuations[b].fromSessionId, 'A')
  assert.equal(st.stats.created, 1)
  assert.equal(st.stats.failed, 1)
  assert.deepEqual(svc.snapshot().pending, [])
})

test('卸载：清理事件监听与全局钩子，且不会误删后来注册的钩子', async (t) => {
  const { dir, services } = setupTest(t)
  const env = makeEnv()
  env.addSession('A')
  const svc = createOverflowService(env.ctx, { enabled: true, delayMs: 0 }, { dir })
  assert.equal(env.listenerCount('session/event'), 1)
  assert.equal(globalThis[HOOK_KEY]?.plugin, '@duma520/dsh-overflow-resume')

  svc.dispose()
  assert.equal(env.listenerCount('session/event'), 0)
  assert.equal(globalThis[HOOK_KEY], undefined)

  // 新实例注册钩子后，旧实例再次 dispose 不能删掉新钩子
  const svcNew = createOverflowService(env.ctx, { enabled: true, delayMs: 0 }, { dir })
  services.push(svcNew)
  svc.dispose()
  assert.equal(globalThis[HOOK_KEY]?.plugin, '@duma520/dsh-overflow-resume')
  assert.equal(env.listenerCount('session/event'), 1)
})

test('429 soft_rate 冷却：等到最早可重试时刻再原生继续，冷却期间不重试、不消耗次数', async (t) => {
  const { dir, services } = setupTest(t)
  const env = makeEnv()
  env.addSession('C', { messages: [{ role: 'user', content: '长任务' }, { role: 'assistant', content: '进展' }] })
  const svc = createOverflowService(env.ctx, { enabled: true, delayMs: 0 }, { dir })
  services.push(svc)

  const target = Date.now() + 350
  const until = new Date(target).toISOString()
  const reason = {
    kind: 'error',
    error: {
      code: 'RATE_LIMIT',
      status: 429,
      message: `429: {"message":"[wb-cn-cooldown] 本地已暂停发送，未向上游重试。国内池该模型最早可于 ${until} 再试。建议先缩短上下文或降低并发。","type":"soft_rate","code":"soft_rate"}`,
    },
  }
  assert.ok(globalThis[HOOK_KEY].cooldownWaitMs(reason) >= 300)
  env.emitOverflow('C', reason)
  assert.deepEqual(svc.snapshot().pending, ['continue:C'])
  assert.equal(svc.getState().continues.C.lastStatus, 'waiting')
  assert.equal(svc.getState().continues.C.count, 0)
  assert.ok(svc.getState().continues.C.pendingUntil >= target)
  assert.equal(typeof svc.getState().continues.C.pendingClass, 'object')

  await sleep(150)
  assert.equal(env.prompts.length, 0, '冷却期内不得提前重试')
  await waitFor(() => env.prompts.length === 1, 3000, 'cooldown continue')
  assert.ok(Date.now() >= target, '不能早于最早可重试时刻')
  assert.equal(env.prompts[0].native, true, 'RATE_LIMIT 用 DSH 原生继续（空 content），不新增 user 消息')
  await waitFor(() => svc.getState().continues.C?.lastStatus === 'continued', 2000, 'cooldown continued')
  assert.equal(svc.getState().continues.C.count, 1)
  assert.equal(svc.getState().continues.C.pendingUntil, undefined)
  assert.equal(svc.getState().continues.C.pendingClass, undefined)
})

test('重启恢复：落盘的等待中自动继续在服务启动后重新排期并投递（不丢冷却等待）', async (t) => {
  const { dir, services } = setupTest(t)
  const env = makeEnv()
  env.addSession('R', { messages: [{ role: 'user', content: '恢复任务' }, { role: 'assistant', content: '进展' }] })
  const until = Date.now() + 300
  fs.writeFileSync(
    path.join(dir, 'state.json'),
    JSON.stringify({
      version: 2,
      handled: {},
      chains: {},
      continuations: {},
      continues: {
        R: {
          count: 0,
          updatedAt: Date.now(),
          lastCode: 'RATE_LIMIT',
          lastStatus: 'waiting',
          pendingUntil: until,
          pendingClass: {
            kind: 'error',
            label: '请求被限流（429 / RATE_LIMIT）',
            detail: '429',
            code: 'RATE_LIMIT',
            message: '429',
            advice: '等待冷却',
            nativeContinue: true,
            retryAfterMs: null,
          },
        },
      },
      manual: {},
      stats: {},
      recent: [],
    }),
    'utf8',
  )
  const svc = createOverflowService(env.ctx, { enabled: true, delayMs: 0 }, { dir })
  services.push(svc)
  assert.ok(svc.snapshot().pending.includes('continue:R'))

  await sleep(100)
  assert.equal(env.prompts.length, 0)
  await waitFor(() => env.prompts.length === 1, 3000, 'restored continue')
  assert.equal(env.prompts[0].native, true)
  await waitFor(() => svc.getState().continues.R?.lastStatus === 'continued', 2000, 'restored continued')
  assert.equal(svc.getState().continues.R.count, 1)
  assert.equal(svc.getState().continues.R.pendingUntil, undefined)
})
