/**
 * lib/service.js —— 超窗续跑服务：事件监听、调度、建会话与交接、账本持久化。
 *
 * 协调协议（与其他插件的全局 symbol，不依赖 import）：
 *   - 本插件注册 globalThis[Symbol.for('duma520.dshOverflowResume')] =
 *       { version, plugin, handleOverflow(sessionId, reason, opts) }
 *       返回 true：已接管（含排队中 / 已耗尽）；false：未接管。
 *   - 若排号插件（dsh-queue ≥ 0.8.1）已注册
 *       globalThis[Symbol.for('duma520.dshQueue')].ownsSession(sid)，
 *     则排队中的会话由排号插件负责，本插件不抢。
 */

import { randomUUID } from 'node:crypto'
import * as paths from './paths.js'
import {
  classifyTurnEnd,
  isTopLevelSession,
  summarizeMessages,
  mergeTask,
  clipText,
  handoverPrompt,
} from './overflow.js'

export const PLUGIN_VERSION = '1.0.0'
export const HOOK_KEY = Symbol.for('duma520.dshOverflowResume')
export const QUEUE_BRIDGE_KEY = Symbol.for('duma520.dshQueue')

export const DEFAULTS = Object.freeze({
  enabled: true,
  maxChainAttempts: 3,
  delayMs: 1500,
  maxTaskChars: 1400,
  maxProgressChars: 1200,
  maxUserMessages: 3,
})

/** 读取 volatile 字段的当前值（兼容裸值、测试注入与热更新）。 */
function readField(config, key, fallback) {
  let value
  try {
    value = config?.[key]
  } catch {
    return fallback
  }
  if (value === undefined || value === null) return fallback
  if (typeof value?.get === 'function') {
    try {
      const v = value.get()
      return v === undefined || v === null ? fallback : v
    } catch {
      return fallback
    }
  }
  return value
}

/** 把配置规范化为安全值域。 */
export function readConfig(rawConfig) {
  const cfg = rawConfig && typeof rawConfig === 'object' ? rawConfig : {}
  const bool = (key, fallback) => {
    const v = readField(cfg, key, fallback)
    return typeof v === 'boolean' ? v : fallback
  }
  const int = (key, fallback, min, max) => {
    const n = Number(readField(cfg, key, fallback))
    if (!Number.isFinite(n)) return fallback
    return Math.min(max, Math.max(min, Math.floor(n)))
  }
  return {
    enabled: bool('enabled', DEFAULTS.enabled),
    maxChainAttempts: int('maxChainAttempts', DEFAULTS.maxChainAttempts, 0, 20),
    delayMs: int('delayMs', DEFAULTS.delayMs, 0, 30000),
    maxTaskChars: int('maxTaskChars', DEFAULTS.maxTaskChars, 100, 20000),
    maxProgressChars: int('maxProgressChars', DEFAULTS.maxProgressChars, 100, 20000),
    maxUserMessages: int('maxUserMessages', DEFAULTS.maxUserMessages, 1, 10),
  }
}

function ensureObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

function normalizeState(raw) {
  const src = ensureObject(raw)
  const stats = ensureObject(src.stats)
  const num = (v) => (Number.isFinite(Number(v)) ? Math.max(0, Math.floor(Number(v))) : 0)
  return {
    version: 1,
    handled: ensureObject(src.handled),
    chains: ensureObject(src.chains),
    continuations: ensureObject(src.continuations),
    stats: {
      detected: num(stats.detected),
      created: num(stats.created),
      failed: num(stats.failed),
      skipped: num(stats.skipped),
    },
    recent: Array.isArray(src.recent) ? src.recent.slice(-50) : [],
  }
}

function formatError(error) {
  if (!error) return 'unknown error'
  if (typeof error === 'string') return error
  const code = error.code ? `[${String(error.code)}] ` : ''
  return `${code}${String(error.message ?? error)}`
}

function withTimeout(promise, ms, label) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms)
    Promise.resolve(promise).then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

function makeAbortSignal(ms) {
  try {
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') return AbortSignal.timeout(ms)
  } catch {
    /* fallthrough */
  }
  const controller = new AbortController()
  setTimeout(() => controller.abort(new Error('timeout')), ms)
  return controller.signal
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * 创建超窗续跑服务。
 * @param {any} ctx Cordis 上下文（或测试用假 ctx）
 * @param {any} rawConfig 插件配置（volatile 字段或普通对象均可）
 * @param {{ dir?: string }} [options]
 */
export function createOverflowService(ctx, rawConfig = {}, options = {}) {
  const dir = options.dir ? String(options.dir) : paths.dataDir()
  let disposed = false
  let timerCount = 0
  let state = normalizeState(paths.readJsonFile(paths.statePath(dir), {}))
  /** @type {Map<string, { timer: any, info: any, snapshot: any, retries: number }>} */
  const pending = new Map()

  function log(message) {
    paths.appendLog(message, dir)
  }

  function persist() {
    try {
      paths.writeJsonAtomic(paths.statePath(dir), state)
      return true
    } catch (error) {
      log(`state persist failed: ${formatError(error)}`)
      return false
    }
  }

  function service(name) {
    try {
      if (typeof ctx?.get === 'function') {
        const s = ctx.get(name)
        if (s) return s
      }
    } catch {
      /* 服务尚未就绪 */
    }
    try {
      return ctx?.[name]
    } catch {
      return undefined
    }
  }

  function getSession(sid) {
    try {
      const sessions = service('sessions')
      if (sessions && typeof sessions.get === 'function') return sessions.get(sid)
    } catch {
      /* ignore */
    }
    return undefined
  }

  function queueOwnsSession(sid) {
    try {
      const bridge = globalThis[QUEUE_BRIDGE_KEY]
      if (bridge && typeof bridge.ownsSession === 'function') return bridge.ownsSession(sid) === true
    } catch (error) {
      log(`queue bridge query failed for ${sid}: ${formatError(error)}`)
    }
    return false
  }

  function recordRecent(entry) {
    const clean = { ...entry }
    if (clean.at === undefined) clean.at = Date.now()
    const last = state.recent[state.recent.length - 1]
    if (
      clean.status === 'exhausted' &&
      last &&
      last.status === 'exhausted' &&
      last.sourceSessionId === clean.sourceSessionId &&
      last.attempt === clean.attempt
    ) {
      return
    }
    state.recent.push(clean)
    if (state.recent.length > 50) state.recent = state.recent.slice(-50)
    persist()
  }

  /**
   * 生成交接快照：在同一任务链上保留首次提取的原任务，并把本轮续跑会话里的
   * 新用户交代追加进去；最后进展优先取本轮最后一条 assistant 文本。
   */
  function buildSnapshot(sid, info, cfg = readConfig(rawConfig)) {
    const session = getSession(sid)
    const header = session?.header ?? {}
    const parent = info?.parent ?? state.continuations[sid]
    let messages = []
    try {
      if (session && typeof session.deriveMessages === 'function') {
        const derived = session.deriveMessages()
        if (Array.isArray(derived)) messages = derived
      }
    } catch (error) {
      log(`deriveMessages failed for ${sid}: ${formatError(error)}`)
    }
    const sum = summarizeMessages(messages, {
      maxTask: cfg.maxTaskChars,
      maxProgress: cfg.maxProgressChars,
      maxUserMessages: cfg.maxUserMessages,
    })
    const task = parent ? mergeTask(parent.task, sum.task, cfg.maxTaskChars) : sum.task
    const progress = clipText(sum.progress || parent?.progress || '', cfg.maxProgressChars)
    return {
      task,
      progress,
      cwd: String(header.cwd || parent?.cwd || '').trim(),
      presetId: String(header.agentPreset || parent?.presetId || '').trim(),
    }
  }

  function combineSnapshot(fresh, fallback) {
    if (!fallback) return fresh
    return {
      task: fresh.task || fallback.task || '',
      progress: fresh.progress || fallback.progress || '',
      cwd: fresh.cwd || fallback.cwd || '',
      presetId: fresh.presetId || fallback.presetId || '',
    }
  }

  async function resolvePreset(srcSession, snapshot) {
    const presets = service('agentPresets')
    const header = srcSession?.header ?? {}
    let presetId = String(header.agentPreset || snapshot.presetId || '').trim()
    if (presetId === '' && srcSession && typeof presets?.presetForSession === 'function') {
      try {
        presetId = String(presets.presetForSession(srcSession) || '').trim()
      } catch (error) {
        log(`presetForSession warning: ${formatError(error)}`)
      }
    }
    if (presetId !== '' && presets && typeof presets.resolve === 'function') {
      try {
        const resolved = await withTimeout(Promise.resolve(presets.resolve(presetId)), 5000, 'preset resolve')
        const id = typeof resolved === 'string' ? resolved : (resolved?.id ?? resolved?.name ?? presetId)
        if (id) presetId = String(id)
      } catch (error) {
        // 预设解析失败时仍尝试沿用原 id；agents.create 若失败会记入 recent
        log(`preset resolve warning for ${presetId}: ${formatError(error)}`)
      }
    }
    return presetId
  }

  async function isSessionRunning(sid) {
    try {
      const ctrl = service('sessionController')
      if (!ctrl || typeof ctrl.state !== 'function') return false
      const st = await withTimeout(Promise.resolve(ctrl.state({ sessionId: sid })), 2000, 'state')
      return st?.running === true
    } catch (error) {
      log(`state probe failed for ${sid}: ${formatError(error)}`)
      return false
    }
  }

  async function deliverPrompt(newSid, prompt) {
    const ctrl = service('sessionController')
    if (!ctrl || typeof ctrl.prompt !== 'function') return { ok: false, error: 'sessionController.prompt unavailable' }
    let lastError = 'prompt not accepted'
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        const requestId = `overflow-resume-${randomUUID()}`
        const response = await withTimeout(
          Promise.resolve(
            ctrl.prompt(
              {
                requestId,
                sessionId: newSid,
                mode: 'queue',
                content: [{ type: 'text', text: prompt }],
              },
              makeAbortSignal(15000),
            ),
          ),
          17000,
          'prompt',
        )
        if (response && response.accepted === true) return { ok: true }
        // 某些版本/适配器可能返回 void 或不等价于 accepted 的对象：以会话状态为准再确认一次。
        let st = null
        try {
          if (typeof ctrl.state === 'function') {
            st = await withTimeout(Promise.resolve(ctrl.state({ sessionId: newSid })), 2000, 'state')
          }
        } catch {
          /* ignore */
        }
        if (
          st?.running === true ||
          (Array.isArray(st?.queue) && st.queue.length > 0) ||
          (Array.isArray(st?.pendingInput) && st.pendingInput.length > 0)
        ) {
          return { ok: true }
        }
        lastError = `prompt not accepted (accepted=${String(response?.accepted)})`
      } catch (error) {
        lastError = formatError(error)
      }
      if (attempt < 3) await sleep(300 * 2 ** attempt)
    }
    return { ok: false, error: lastError }
  }

  function scheduleRetry(sid, entry, why) {
    entry.retries = (entry.retries ?? 0) + 1
    if (entry.retries > 6) {
      if (pending.get(sid) === entry) pending.delete(sid)
      state.stats.failed += 1
      recordRecent({
        at: Date.now(),
        status: 'failed',
        sourceSessionId: sid,
        chainRoot: entry.info?.chainRoot,
        attempt: entry.info?.attempt,
        reasonLabel: entry.info?.cls?.label,
        error: `agents.create unavailable after ${entry.retries - 1} retries: ${why}`,
      })
      log(`handoff failed for ${sid}: agents.create unavailable after retries (${why})`)
      return false
    }
    const wait = Math.min(3000, 300 * 2 ** (entry.retries - 1))
    log(`agents service not ready for ${sid} (${entry.retries}/6): retry in ${wait}ms (${why})`)
    entry.timer = setTimeout(() => {
      entry.timer = null
      void runHandover(sid, entry)
    }, wait)
    timerCount += 1
    return true
  }

  async function performHandover(sid, entry) {
    if (disposed) {
      if (pending.get(sid) === entry) pending.delete(sid)
      return
    }
    const cfg = readConfig(rawConfig)
    if (!cfg.enabled) {
      if (pending.get(sid) === entry) pending.delete(sid)
      log(`handoff skipped ${sid}: plugin disabled before handoff`)
      return
    }
    if (pending.get(sid) !== entry) return
    const existing = state.handled[sid]
    if (existing && existing.newSid) {
      pending.delete(sid)
      log(`handoff skipped ${sid}: already handled -> ${existing.newSid}`)
      return
    }
    const sourceSession = getSession(sid)
    if (sourceSession && !isTopLevelSession(sourceSession)) {
      pending.delete(sid)
      state.stats.skipped += 1
      recordRecent({ at: Date.now(), status: 'skipped_subagent', sourceSessionId: sid })
      log(`handoff skipped ${sid}: not a top-level session`)
      return
    }
    if (await isSessionRunning(sid)) {
      pending.delete(sid)
      state.stats.skipped += 1
      recordRecent({
        at: Date.now(),
        status: 'skipped_running',
        sourceSessionId: sid,
        chainRoot: entry.info?.chainRoot,
        attempt: entry.info?.attempt,
      })
      log(`handoff skipped ${sid}: session is running again`)
      return
    }

    const agents = service('agents')
    if (!agents || typeof agents.create !== 'function') {
      scheduleRetry(sid, entry, 'agents.create unavailable')
      return
    }

    const info = entry.info
    let fresh = null
    try {
      fresh = buildSnapshot(sid, info, cfg)
    } catch (error) {
      log(`snapshot build warning for ${sid}: ${formatError(error)}`)
    }
    const snapshot = fresh ? combineSnapshot(fresh, entry.snapshot) : (entry.snapshot ?? { task: '', progress: '', cwd: '', presetId: '' })
    const srcSession = sourceSession ?? (snapshot.cwd || snapshot.presetId ? { header: { cwd: snapshot.cwd, agentPreset: snapshot.presetId } } : undefined)
    const presetId = await resolvePreset(srcSession, snapshot)
    const cwd = String(sourceSession?.header?.cwd || snapshot.cwd || process.cwd()).trim()

    let handle = null
    try {
      const presets = service('agentPresets')
      const meta = { cwd }
      if (presetId !== '') meta.agentPreset = presetId
      const createOptions = { meta }
      if (presetId !== '' && presets && typeof presets.mount === 'function') {
        createOptions.setup = async (agentCtx) => {
          await presets.mount(agentCtx, presetId)
        }
      }
      log(
        `creating continuation for ${sid}: attempt ${info.attempt}/${cfg.maxChainAttempts} cwd=${cwd} preset=${presetId || '(default)'}`,
      )
      handle = await withTimeout(Promise.resolve(agents.create(createOptions)), 20000, 'agents.create')
    } catch (error) {
      pending.delete(sid)
      state.stats.failed += 1
      recordRecent({
        at: Date.now(),
        status: 'failed',
        sourceSessionId: sid,
        chainRoot: info.chainRoot,
        attempt: info.attempt,
        reasonLabel: info.cls.label,
        error: formatError(error),
      })
      log(`agents.create failed for ${sid}: ${formatError(error)}`)
      return
    }

    const newSid = String(handle?.agent?.id ?? handle?.agent?.session?.id ?? handle?.id ?? '').trim()
    if (newSid === '') {
      pending.delete(sid)
      state.stats.failed += 1
      recordRecent({
        at: Date.now(),
        status: 'failed',
        sourceSessionId: sid,
        chainRoot: info.chainRoot,
        attempt: info.attempt,
        reasonLabel: info.cls.label,
        error: 'agents.create returned no session id',
      })
      log(`agents.create returned no session id for ${sid}`)
      return
    }

    const now = Date.now()
    state.handled[sid] = {
      newSid,
      at: now,
      chainRoot: info.chainRoot,
      attempt: info.attempt,
      status: 'created',
      reasonLabel: info.cls.label,
    }
    state.chains[info.chainRoot] = { attempt: info.attempt, lastSessionId: newSid, updatedAt: now }
    state.continuations[newSid] = {
      fromSessionId: sid,
      chainRoot: info.chainRoot,
      attempt: info.attempt,
      task: snapshot.task,
      progress: snapshot.progress,
      cwd,
      presetId: presetId || null,
      createdAt: now,
    }
    state.stats.created += 1
    persist()

    const prompt = handoverPrompt({
      sourceSessionId: sid,
      chainRoot: info.chainRoot,
      attempt: info.attempt,
      maxAttempts: cfg.maxChainAttempts,
      cwd,
      reasonLabel: info.cls.label,
      task: snapshot.task,
      progress: snapshot.progress,
    })
    const delivery = await deliverPrompt(newSid, prompt)
    if (delivery.ok) {
      state.handled[sid].status = 'continued'
      state.handled[sid].deliveredAt = Date.now()
      recordRecent({
        at: Date.now(),
        status: 'continued',
        sourceSessionId: sid,
        newSid,
        chainRoot: info.chainRoot,
        attempt: info.attempt,
        maxAttempts: cfg.maxChainAttempts,
        reasonLabel: info.cls.label,
        cwd,
        presetId: presetId || null,
        durationMs: Date.now() - info.scheduledAt,
      })
      log(`continued ${sid} -> ${newSid} (attempt ${info.attempt}/${cfg.maxChainAttempts}, cwd=${cwd})`)
    } else {
      state.handled[sid].status = 'prompt_failed'
      state.handled[sid].error = delivery.error
      state.stats.failed += 1
      recordRecent({
        at: Date.now(),
        status: 'prompt_failed',
        sourceSessionId: sid,
        newSid,
        chainRoot: info.chainRoot,
        attempt: info.attempt,
        reasonLabel: info.cls.label,
        cwd,
        error: delivery.error,
      })
      log(`created ${newSid} for ${sid} but failed to deliver handover prompt: ${delivery.error}`)
    }
    pending.delete(sid)
  }

  async function runHandover(sid, entry) {
    try {
      await performHandover(sid, entry)
    } catch (error) {
      if (pending.get(sid) === entry) pending.delete(sid)
      state.stats.failed += 1
      recordRecent({
        at: Date.now(),
        status: 'failed',
        sourceSessionId: sid,
        chainRoot: entry?.info?.chainRoot,
        attempt: entry?.info?.attempt,
        reasonLabel: entry?.info?.cls?.label,
        error: formatError(error),
      })
      log(`handover crashed for ${sid}: ${formatError(error)}`)
    }
  }

  /**
   * 接管一次超窗结束（可供本插件事件监听或其他插件通过全局钩子调用）。
   * @returns {boolean} true=已接管（含排队中 / 已耗尽 / 已处理过）；false=不归本插件管
   */
  function handleOverflow(sessionId, reason, opts = {}) {
    const sid = String(sessionId ?? '').trim()
    if (disposed || sid === '') return false
    const cfg = readConfig(rawConfig)
    if (!cfg.enabled) return false
    const cls = classifyTurnEnd(reason)
    if (!cls.overflow) return false

    const session = opts.session ?? getSession(sid)
    if (session && !isTopLevelSession(session)) return false
    if (opts.fromHook !== true && !session) {
      log(`overflow ignored ${sid}: session not available for top-level check`)
      return false
    }
    if (queueOwnsSession(sid)) return false
    if (pending.has(sid)) return true
    const existing = state.handled[sid]
    if (existing && existing.newSid) {
      log(`overflow ignored ${sid}: already handled -> ${existing.newSid}`)
      return true
    }

    const parent = state.continuations[sid]
    const chainRoot = parent?.chainRoot ?? sid
    const used = Math.max(0, Number(state.chains[chainRoot]?.attempt ?? parent?.attempt ?? 0) || 0)
    if (used >= cfg.maxChainAttempts) {
      log(
        `chain exhausted for ${sid}: ${used}/${cfg.maxChainAttempts} handovers already used; not creating another session`,
      )
      state.stats.skipped += 1
      recordRecent({
        at: Date.now(),
        status: 'exhausted',
        sourceSessionId: sid,
        chainRoot,
        attempt: used,
        maxAttempts: cfg.maxChainAttempts,
        reasonLabel: cls.label,
      })
      return true
    }

    const info = {
      sourceSessionId: sid,
      cls,
      detail: cls.detail,
      chainRoot,
      attempt: used + 1,
      parent,
      scheduledAt: Date.now(),
    }
    let snapshot = null
    try {
      snapshot = buildSnapshot(sid, info, cfg)
    } catch (error) {
      log(`snapshot capture warning for ${sid}: ${formatError(error)}`)
    }
    const entry = { timer: null, info, snapshot, retries: 0 }
    pending.set(sid, entry)
    state.stats.detected += 1
    persist()
    log(
      `detected overflow for ${sid} (${cls.detail || cls.label}): scheduled attempt ${info.attempt}/${cfg.maxChainAttempts} in ${cfg.delayMs}ms`,
    )
    entry.timer = setTimeout(() => {
      entry.timer = null
      void runHandover(sid, entry)
    }, cfg.delayMs)
    timerCount += 1
    return true
  }

  function onSessionEvent(session, event) {
    if (disposed) return
    try {
      if (!event || event.type !== 'turn/end') return
      const sid = String(session?.id ?? session?.sessionId ?? session?.header?.id ?? '').trim()
      if (sid === '') return
      const reason = event?.data?.reason ?? event?.reason
      const cls = classifyTurnEnd(reason)
      if (!cls.overflow) return
      if (!isTopLevelSession(session)) return
      handleOverflow(sid, reason, { session, trustedTopLevel: true })
    } catch (error) {
      log(`session/event handler error: ${formatError(error)}`)
    }
  }

  let removeListener = null
  try {
    if (typeof ctx?.on === 'function') {
      const off = ctx.on('session/event', onSessionEvent)
      if (typeof off === 'function') removeListener = off
    }
  } catch (error) {
    log(`register session/event failed: ${formatError(error)}`)
  }

  const hook = Object.freeze({
    version: 1,
    plugin: '@duma520/dsh-overflow-resume',
    handleOverflow: (sessionId, reason, opts) => handleOverflow(String(sessionId ?? ''), reason, { ...(opts || {}), fromHook: true }),
  })
  try {
    globalThis[HOOK_KEY] = hook
  } catch (error) {
    log(`register global hook failed: ${formatError(error)}`)
  }

  function dispose() {
    if (disposed) return
    disposed = true
    for (const entry of pending.values()) {
      if (entry.timer) clearTimeout(entry.timer)
    }
    pending.clear()
    try {
      if (typeof removeListener === 'function') removeListener()
    } catch {
      /* ignore */
    }
    try {
      if (globalThis[HOOK_KEY] === hook) delete globalThis[HOOK_KEY]
    } catch {
      /* ignore */
    }
    log('service stopped')
  }

  log(`service started (v${PLUGIN_VERSION}, data=${dir})`)

  return {
    version: PLUGIN_VERSION,
    handleOverflow,
    dispose,
    getState: () => state,
    getConfig: () => readConfig(rawConfig),
    snapshot: () => ({
      enabled: readConfig(rawConfig).enabled,
      pending: [...pending.keys()],
      state,
    }),
    _internals: { onSessionEvent, buildSnapshot, performHandover, deliverPrompt, isSessionRunning },
  }
}
