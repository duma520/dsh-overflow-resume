/**
 * lib/service.js —— 超窗续跑服务：事件监听、错误恢复调度（同会话继续 / 新建会话交接 / 人工处置记录）、账本持久化。
 *
 * 协调协议（与其他插件的全局 symbol，不依赖 import）：
 *   - 本插件注册 globalThis[Symbol.for('duma520.dshOverflowResume')] =
 *       { version, plugin, handleOverflow(sessionId, reason, opts) }
 *       返回 true：已接管（含排队中 / 已耗尽）；false：未接管。
 *       1.1.0 起 {@link hook.version} = 2，新增 handleRecovery(sessionId, reason, opts)（全动作）；
 *       handleOverflow 只处理上下文溢出（action=handover），保持旧语义。
 *   - 若排号插件（dsh-queue ≥ 0.8.1）已注册
 *       globalThis[Symbol.for('duma520.dshQueue')].ownsSession(sid)，
 *     则排队中的会话由排号插件负责，本插件不抢。
 */

import { randomUUID } from 'node:crypto'
import * as paths from './paths.js'
import {
  classifyTurnEnd,
  shouldResetContinueStreak,
  continueDelayMs,
  continuePrompt,
  isTopLevelSession,
  summarizeMessages,
  mergeTask,
  clipText,
  handoverPrompt,
} from './overflow.js'

export const PLUGIN_VERSION = '1.1.1'
export const HOOK_KEY = Symbol.for('duma520.dshOverflowResume')
export const QUEUE_BRIDGE_KEY = Symbol.for('duma520.dshQueue')

export const DEFAULTS = Object.freeze({
  enabled: true,
  maxChainAttempts: 3,
  maxContinueAttempts: 3,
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
    maxContinueAttempts: int('maxContinueAttempts', DEFAULTS.maxContinueAttempts, 0, 20),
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
    version: 2,
    handled: ensureObject(src.handled),
    chains: ensureObject(src.chains),
    continuations: ensureObject(src.continuations),
    continues: ensureObject(src.continues),
    manual: ensureObject(src.manual),
    stats: {
      detected: num(stats.detected),
      created: num(stats.created),
      failed: num(stats.failed),
      skipped: num(stats.skipped),
      continued: num(stats.continued),
      manual: num(stats.manual),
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
  /** 同会话自动继续的待执行项（按 sid）。与新建会话的 pending 分开，互不阻塞。 */
  /** @type {Map<string, { timer: any, info: any, retries: number, delivering: boolean }>} */
  const continuePending = new Map()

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
      (clean.status === 'exhausted' || clean.status === 'continue_exhausted') &&
      last &&
      last.status === clean.status &&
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
      // DSH 0.4.1 起 sessionController.state(request, signal) 的 signal 为必填（内部会调 signal.throwIfAborted()），
      // 不传会在读状态时抛 TypeError: Cannot read properties of undefined (reading 'throwIfAborted')。
      const st = await withTimeout(Promise.resolve(ctrl.state({ sessionId: sid }, makeAbortSignal(2000))), 2000, 'state')
      return st?.running === true
    } catch (error) {
      log(`state probe failed for ${sid}: ${formatError(error)}`)
      return false
    }
  }

  /**
   * 向会话投递一次 prompt。
   * content 为 null 表示 DSH 原生「继续生成」（沿用会话内已有上下文，不新增 user 消息）；
   * content 为消息数组时按普通 user 消息投递。
   * @returns {Promise<{ok:boolean, error?:string}>}
   */
  async function promptSession(sid, content, { retries = 4 } = {}) {
    const ctrl = service('sessionController')
    if (!ctrl || typeof ctrl.prompt !== 'function') return { ok: false, error: 'sessionController.prompt unavailable' }
    let lastError = 'prompt not accepted'
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      try {
        const requestId = `overflow-resume-${randomUUID()}`
        // content === null：DSH 原生「继续生成」要求显式 content: []（空数组），
        // 公开 sessionController.prompt 会把它记为 source.kind='retry' 并续写同一轮。
        const request = { requestId, sessionId: sid, mode: 'queue', content: content === null ? [] : content }
        const response = await withTimeout(
          Promise.resolve(ctrl.prompt(request, makeAbortSignal(15000))),
          17000,
          'prompt',
        )
        if (response && response.accepted === true) return { ok: true }
        // 某些版本/适配器可能返回 void 或不等价于 accepted 的对象：以会话状态为准再确认一次。
        let st = null
        try {
          if (typeof ctrl.state === 'function') {
            st = await withTimeout(Promise.resolve(ctrl.state({ sessionId: sid }, makeAbortSignal(2000))), 2000, 'state')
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
        if (typeof response?.error === 'string' && response.error !== '') lastError += `: ${response.error}`
      } catch (error) {
        lastError = formatError(error)
      }
      if (attempt < retries) await sleep(300 * 2 ** attempt)
    }
    return { ok: false, error: lastError }
  }

  async function deliverPrompt(newSid, prompt) {
    return promptSession(newSid, [{ type: 'text', text: prompt }], { retries: 3 })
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

  function resetStreak(sid) {
    let dirty = false
    if (state.continues[sid]) {
      delete state.continues[sid]
      dirty = true
    }
    if (state.manual[sid]) {
      delete state.manual[sid]
      dirty = true
    }
    if (dirty) persist()
  }

  function emptyContinueEntry(sid, cls, attempt, cfg) {
    return {
      timer: null,
      info: { sourceSessionId: sid, cls, code: cls.code || '', attempt, maxAttempts: cfg.maxContinueAttempts, scheduledAt: Date.now() },
      retries: 0,
      delivering: false,
    }
  }

  /** 清掉「已排期、等待冷却/退避」的落盘标记（真正开始投递、被取消或插件被关掉时调用）。 */
  function clearPendingMarker(sid) {
    const rec = state.continues[sid]
    if (!rec || typeof rec !== 'object') return
    if (rec.pendingUntil === undefined && rec.pendingClass === undefined) return
    delete rec.pendingUntil
    delete rec.pendingClass
    // 还没真正投递过（count=0）的纯等待记录：取消后整条删掉，保持与旧行为一致。
    if (Math.max(0, Number(rec.count ?? 0) || 0) === 0) delete state.continues[sid]
    persist()
  }

  /**
   * 1.1.0：把上次进程退出时仍在等待的自动继续重新排上（429 冷却可达数分钟到数小时，
   * 不能因为 DSH 重启就丢掉）。到点（或已过点）后由 performContinue 照常检查会话是否已被接手。
   */
  function restorePendingContinues() {
    const cfg = readConfig(rawConfig)
    if (!cfg.enabled) return
    const now = Date.now()
    let dirty = false
    for (const [sid, rec] of Object.entries(state.continues)) {
      if (!rec || typeof rec !== 'object') continue
      const until = Number(rec.pendingUntil)
      if (!Number.isFinite(until) || until <= 0 || !rec.pendingClass || typeof rec.pendingClass !== 'object') continue
      const used = Math.max(0, Number(rec.count ?? 0) || 0)
      if (used >= cfg.maxContinueAttempts) {
        delete rec.pendingUntil
        delete rec.pendingClass
        dirty = true
        continue
      }
      if (continuePending.has(sid)) continue
      const cls = { ...rec.pendingClass, action: 'continue', overflow: false, interruption: true }
      const attempt = used + 1
      const wait = Math.max(1000, until - now)
      const entry = emptyContinueEntry(sid, cls, attempt, cfg)
      entry.info.scheduledAt = now
      continuePending.set(sid, entry)
      log(
        `restored pending auto-continue for ${sid} (${cls.label}; code=${cls.code || '-'}): attempt ${attempt}/${cfg.maxContinueAttempts} in ${wait}ms`,
      )
      entry.timer = setTimeout(() => {
        entry.timer = null
        void runContinue(sid, entry)
      }, wait)
      timerCount += 1
    }
    if (dirty) persist()
  }

  function recordManual(sid, cls) {
    const now = Date.now()
    const prev = state.manual[sid]
    const entry = {
      code: cls.code || '',
      label: cls.label,
      detail: clipText(cls.detail || '', 400),
      advice: cls.advice || '',
      at: now,
    }
    state.manual[sid] = entry
    state.stats.detected += 1
    state.stats.manual += 1
    const duplicate = prev && prev.code === entry.code && now - (Number(prev.at) || 0) < 5000
    if (duplicate) {
      persist()
      return
    }
    recordRecent({
      at: now,
      status: 'needs_user',
      sourceSessionId: sid,
      code: entry.code,
      reasonLabel: entry.label,
      detail: entry.detail,
      advice: entry.advice,
    })
    log(`manual action needed for ${sid}: ${entry.label}${entry.detail ? ` — ${entry.detail}` : ''}`)
  }

  function scheduleContinue(sid, cls, cfg) {
    if (cfg.maxContinueAttempts <= 0) {
      log(`auto-continue disabled for ${sid}: maxContinueAttempts=0`)
      return false
    }
    if (state.handled[sid]?.newSid) {
      log(`auto-continue ignored ${sid}: session already handed over -> ${state.handled[sid].newSid}`)
      return true
    }
    if (continuePending.has(sid)) return true
    const used = Math.max(0, Number(state.continues[sid]?.count ?? 0) || 0)
    if (used >= cfg.maxContinueAttempts) {
      log(`auto-continue exhausted for ${sid}: ${used}/${cfg.maxContinueAttempts} attempts already used`)
      state.stats.skipped += 1
      recordRecent({
        at: Date.now(),
        status: 'continue_exhausted',
        sourceSessionId: sid,
        code: cls.code || '',
        reasonLabel: cls.label,
        attempt: used,
        maxAttempts: cfg.maxContinueAttempts,
      })
      return true
    }
    const attempt = used + 1
    const wait = continueDelayMs({ delayMs: cfg.delayMs, attempt, retryAfterMs: cls.retryAfterMs })
    const entry = emptyContinueEntry(sid, cls, attempt, cfg)
    continuePending.set(sid, entry)
    const prev = state.continues[sid] && typeof state.continues[sid] === 'object' ? state.continues[sid] : {}
    state.continues[sid] = {
      ...prev,
      count: used,
      updatedAt: Date.now(),
      lastCode: cls.code || '',
      lastStatus: 'waiting',
      pendingUntil: entry.info.scheduledAt + wait,
      pendingClass: {
        kind: cls.kind,
        label: cls.label,
        detail: cls.detail,
        code: cls.code,
        message: cls.message,
        advice: cls.advice,
        nativeContinue: cls.nativeContinue === true,
        retryAfterMs: cls.retryAfterMs ?? null,
      },
    }
    state.stats.detected += 1
    persist()
    log(
      `detected recoverable failure for ${sid} (${cls.label}; code=${cls.code || '-'}): scheduled auto-continue attempt ${attempt}/${cfg.maxContinueAttempts} in ${wait}ms${cls.retryAfterMs ? ` (retryAfter=${cls.retryAfterMs}ms)` : ''}`,
    )
    entry.timer = setTimeout(() => {
      entry.timer = null
      void runContinue(sid, entry)
    }, wait)
    timerCount += 1
    return true
  }

  function finishContinueFailed(sid, entry, attempt, cfg, error) {
    if (continuePending.get(sid) === entry) continuePending.delete(sid)
    state.continues[sid] = {
      count: attempt,
      updatedAt: Date.now(),
      lastCode: entry?.info?.code || '',
      lastStatus: 'failed',
    }
    state.stats.failed += 1
    recordRecent({
      at: Date.now(),
      status: 'continue_failed',
      sourceSessionId: sid,
      reasonLabel: entry?.info?.cls?.label,
      code: entry?.info?.code || '',
      attempt,
      maxAttempts: cfg.maxContinueAttempts,
      error,
    })
    log(`auto-continue failed for ${sid} (attempt ${attempt}/${cfg.maxContinueAttempts}): ${error}`)
  }

  async function performContinue(sid, entry) {
    if (disposed) {
      if (continuePending.get(sid) === entry) continuePending.delete(sid)
      return
    }
    if (continuePending.get(sid) !== entry) return
    const cfg = readConfig(rawConfig)
    clearPendingMarker(sid)
    if (!cfg.enabled) {
      continuePending.delete(sid)
      log(`auto-continue skipped ${sid}: plugin disabled before continue`)
      return
    }
    const sourceSession = getSession(sid)
    if (sourceSession && !isTopLevelSession(sourceSession)) {
      continuePending.delete(sid)
      state.stats.skipped += 1
      recordRecent({ at: Date.now(), status: 'skipped_subagent', sourceSessionId: sid })
      log(`auto-continue skipped ${sid}: not a top-level session`)
      return
    }
    if (queueOwnsSession(sid)) {
      continuePending.delete(sid)
      state.stats.skipped += 1
      recordRecent({ at: Date.now(), status: 'skipped_queue', sourceSessionId: sid })
      log(`auto-continue skipped ${sid}: queued session is owned by dsh-queue`)
      return
    }
    if (await isSessionRunning(sid)) {
      continuePending.delete(sid)
      state.stats.skipped += 1
      recordRecent({
        at: Date.now(),
        status: 'skipped_running',
        sourceSessionId: sid,
        attempt: entry.info.attempt,
        reasonLabel: entry.info.cls.label,
      })
      log(`auto-continue skipped ${sid}: session is running again`)
      return
    }
    const used = Math.max(0, Number(state.continues[sid]?.count ?? 0) || 0)
    if (used >= cfg.maxContinueAttempts) {
      continuePending.delete(sid)
      state.stats.skipped += 1
      recordRecent({
        at: Date.now(),
        status: 'continue_exhausted',
        sourceSessionId: sid,
        code: entry.info?.code || '',
        reasonLabel: entry.info?.cls?.label,
        attempt: used,
        maxAttempts: cfg.maxContinueAttempts,
      })
      return
    }
    const attempt = used + 1
    const cls = entry.info.cls
    let ok = false
    let via = 'text'
    let error = ''
    if (cls.nativeContinue) {
      entry.delivering = true
      const native = await promptSession(sid, null, { retries: 0 })
      if (native.ok) {
        ok = true
        via = 'native'
      } else {
        log(`native continue failed for ${sid} (${native.error || 'unknown'}); falling back to text prompt`)
      }
    }
    if (!ok) {
      const ctrl = service('sessionController')
      if (!ctrl || typeof ctrl.prompt !== 'function') {
        error = 'sessionController.prompt unavailable'
      } else {
        const prompt = continuePrompt({
          sessionId: sid,
          chainRoot: sid,
          attempt,
          maxAttempts: cfg.maxContinueAttempts,
          reasonLabel: cls.label,
          detail: cls.detail,
          advice: cls.advice,
        })
        entry.delivering = true
        const delivered = await promptSession(sid, [{ type: 'text', text: prompt }], { retries: 3 })
        if (delivered.ok) {
          ok = true
          via = 'text'
        } else {
          error = delivered.error || 'prompt failed'
        }
      }
    }
    entry.delivering = false
    if (disposed) {
      if (continuePending.get(sid) === entry) continuePending.delete(sid)
      return
    }
    if (ok) {
      if (continuePending.get(sid) === entry) continuePending.delete(sid)
      state.continues[sid] = {
        count: attempt,
        updatedAt: Date.now(),
        lastCode: entry.info?.code || '',
        lastStatus: 'continued',
      }
      state.stats.continued += 1
      recordRecent({
        at: Date.now(),
        status: 'auto_continued',
        sourceSessionId: sid,
        reasonLabel: cls.label,
        code: entry.info?.code || '',
        attempt,
        maxAttempts: cfg.maxContinueAttempts,
        via,
      })
      log(`auto-continued ${sid} (attempt ${attempt}/${cfg.maxContinueAttempts}, code=${entry.info?.code || '-'}, via=${via})`)
      return
    }
    // 投递失败：先有限重试，避免一次瞬时抖动就停摆；重试耗尽才计入一次失败尝试。
    entry.retries += 1
    if (entry.retries <= 4) {
      // 投递重试基数跟随 delayMs（默认 1500ms → 基数 1000ms：1s/2s/4s/8s）；
      // 测试把 delayMs 设为 0 时退化为立即重试，避免用例被退避拖慢。
      const retryBase = Math.min(1000, Math.max(0, cfg.delayMs))
      const wait = Math.min(15000, retryBase * 2 ** (entry.retries - 1))
      log(`auto-continue delivery failed for ${sid} (retry ${entry.retries}/4 in ${wait}ms): ${error}`)
      entry.timer = setTimeout(() => {
        entry.timer = null
        void runContinue(sid, entry)
      }, wait)
      timerCount += 1
      return
    }
    finishContinueFailed(sid, entry, attempt, cfg, error)
  }

  async function runContinue(sid, entry) {
    try {
      await performContinue(sid, entry)
    } catch (error) {
      finishContinueFailed(sid, entry, entry?.info?.attempt ?? 1, readConfig(rawConfig), formatError(error))
      log(`auto-continue crashed for ${sid}: ${formatError(error)}`)
    }
  }

  function scheduleHandover(sid, cls, cfg) {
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

  /**
   * 接管一次超窗结束（旧入口，只处理上下文溢出；通过全局钩子调用时 fromHook=true）。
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
    return scheduleHandover(sid, cls, cfg)
  }

  /**
   * 1.1.0 统一入口：按 classifyTurnEnd 的 action 分派 新建会话 / 同会话继续 / 人工处置记录。
   * @returns {boolean} true=已接管（含排队中 / 已耗尽 / 已处理过）；false=不归本插件管
   */
  function handleRecovery(sessionId, reason, opts = {}) {
    const sid = String(sessionId ?? '').trim()
    if (disposed || sid === '') return false
    const cfg = readConfig(rawConfig)
    if (!cfg.enabled) return false
    const cls = classifyTurnEnd(reason)
    if (cls.action === 'none') return false

    const session = opts.session ?? getSession(sid)
    if (session && !isTopLevelSession(session)) return false
    if (opts.fromHook !== true && !session) {
      log(`recovery ignored ${sid}: session not available for top-level check`)
      return false
    }
    if (queueOwnsSession(sid)) return false

    if (cls.action === 'manual') {
      recordManual(sid, cls)
      return true
    }
    if (cls.action === 'handover') return scheduleHandover(sid, cls, cfg)
    if (cls.action === 'continue') return scheduleContinue(sid, cls, cfg)
    return false
  }

  function onSessionEvent(session, event) {
    if (disposed) return
    try {
      if (!event) return
      const sid = String(session?.id ?? session?.sessionId ?? session?.header?.id ?? '').trim()
      if (sid === '') return
      if (event.type === 'turn/start') {
        // 会话又开始新一轮：此前排队的自动继续作废（用户已接手或已有其他轮次在跑）。
        const entry = continuePending.get(sid)
        if (entry && !entry.delivering) {
          if (entry.timer) clearTimeout(entry.timer)
          continuePending.delete(sid)
          clearPendingMarker(sid)
          log(`auto-continue canceled for ${sid}: a new turn started`)
        }
        return
      }
      if (event.type !== 'turn/end') return
      const reason = event?.data?.reason ?? event?.reason
      if (!isTopLevelSession(session)) return
      const cls = classifyTurnEnd(reason)
      if (shouldResetContinueStreak(reason)) {
        // 正常收敛或用户主动接手：清掉继续计数与人工处置标记，同时取消未触发的继续计时器。
        const entry = continuePending.get(sid)
        if (entry && !entry.delivering) {
          if (entry.timer) clearTimeout(entry.timer)
          continuePending.delete(sid)
        }
        resetStreak(sid)
        return
      }
      if (cls.action === 'none') return
      handleRecovery(sid, reason, { session, trustedTopLevel: true })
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
    version: 2,
    plugin: '@duma520/dsh-overflow-resume',
    handleOverflow: (sessionId, reason, opts) => handleOverflow(String(sessionId ?? ''), reason, { ...(opts || {}), fromHook: true }),
    handleRecovery: (sessionId, reason, opts) => handleRecovery(String(sessionId ?? ''), reason, { ...(opts || {}), fromHook: true }),
    cooldownWaitMs: (reason) => {
      try {
        const cls = classifyTurnEnd(reason)
        const wait = Number(cls?.retryAfterMs)
        return Number.isFinite(wait) && wait > 0 ? wait : 0
      } catch {
        return 0
      }
    },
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
    for (const entry of continuePending.values()) {
      if (entry.timer) clearTimeout(entry.timer)
    }
    continuePending.clear()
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

  restorePendingContinues()
  log(`service started (v${PLUGIN_VERSION}, data=${dir})`)

  return {
    version: PLUGIN_VERSION,
    handleOverflow,
    handleRecovery,
    dispose,
    getState: () => state,
    getConfig: () => readConfig(rawConfig),
    snapshot: () => ({
      enabled: readConfig(rawConfig).enabled,
      pending: [...pending.keys(), ...[...continuePending.keys()].map((sid) => `continue:${sid}`)],
      state,
    }),
    _internals: { onSessionEvent, buildSnapshot, performHandover, deliverPrompt, promptSession, performContinue, runContinue, isSessionRunning },
  }
}
