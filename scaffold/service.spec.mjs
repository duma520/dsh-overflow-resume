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
  env.listenerCount = (name = 'session/event') => (listeners.get(name) ?? []).length

  const promptFn = async (req) => {
    const text = Array.isArray(req?.content) ? req.content.map((b) => b.text ?? '').join('\n') : ''
    calls.push({ type: 'prompt', sessionId: req?.sessionId, text })
    if (env.promptImpl) return env.promptImpl(req)
    env.prompts.push({ sessionId: req?.sessionId, text, req })
    const sess = sessions.get(req?.sessionId)
    if (sess) sess.messages.push({ role: 'user', content: [{ type: 'text', text }] })
    running.add(req?.sessionId)
    return { accepted: true }
  }
  const controller = {
    async state({ sessionId }) {
      calls.push({ type: 'state', sessionId })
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
  assert.deepEqual(st.stats, { detected: 1, created: 1, failed: 0, skipped: 0 })

  // 同一会话的重复 turn/end 不再建第二个会话
  env.emitOverflow('A')
  await sleep(60)
  assert.equal(env.created.length, 1)
  assert.equal(svc.getState().stats.detected, 1)

  const log = fs.readFileSync(path.join(dir, 'log.txt'), 'utf8')
  assert.match(log, /detected overflow for A/)
  assert.match(log, new RegExp(`continued A -> ${b.sid}`))
})

test('普通错误 / completed / max-tokens / 子智能体都不触发续跑', async (t) => {
  const { dir, services } = setupTest(t)
  const env = makeEnv()
  env.addSession('N')
  env.addSession('SUB', { header: { origin: 'subagent' } })
  env.addSession('DEEP', { header: { delegationDepth: 2 } })
  const svc = createOverflowService(env.ctx, { enabled: true, delayMs: 0 }, { dir })
  services.push(svc)

  env.emitOverflow('N', { kind: 'error', error: { code: 'NETWORK_ERROR', message: 'fetch failed: ECONNRESET' } })
  env.emitOverflow('N', { kind: 'completed' })
  env.emitOverflow('N', { kind: 'max-tokens' })
  env.emitOverflow('N', { kind: 'aborted', reason: { kind: 'user' } })
  env.emitOverflow('SUB')
  env.emitOverflow('DEEP')
  await sleep(100)

  assert.equal(env.created.length, 0)
  assert.equal(env.prompts.length, 0)
  assert.equal(svc.getState().stats.detected, 0)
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
