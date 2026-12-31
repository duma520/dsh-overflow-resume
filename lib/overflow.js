/**
 * lib/overflow.js —— 纯函数：错误分类与恢复策略、超窗识别、会话摘要与提示词。
 *
 * 恢复策略（action）：
 *   - handover：上下文窗口溢出 → 新建会话交接（旧的 422 路径）
 *   - continue：暂时性错误 / max-tokens → 同一会话自动「继续」
 *   - manual：鉴权、额度、配置/模型类错误 → 自动重试无意义，记录原因与建议供人工处理
 *   - none：正常结束 / 用户中止 / 被中断 / 被阻塞 → 不接管
 *
 * 不依赖 DSH 运行时，可单独做离线回归。
 */

/** 归一化字符串（压缩空白、去首尾空格）。 */
export function normText(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim()
}

/** 截断文本并标注，max <= 0 返回空串。 */
export function clipText(text, max) {
  const s = String(text ?? '').trim()
  const limit = Math.floor(Number(max) || 0)
  if (limit <= 0) return ''
  if (s.length <= limit) return s
  return `${s.slice(0, limit)}…（已截断）`
}

function matchOverflowText(text) {
  const msg = String(text ?? '')
  if (msg === '') return false
  // 2026-12-28 线上真实形态：DSH 把它包成 code=PI_AI_ERROR，message 是 `422: {json}`，
  // 里面是 bili_gate_oversize_refusal_fallback（billion-context 本地拒绝：bili proxy 没起来，
  // 未压缩体 ~1.7M tok 超过 1,000,000 窗口，提示 start a fresh session）。
  if (
    /bili_gate_oversize|billion-context refused this request locally|outgrown the (?:context )?window|oversize[_ -]?(?:refusal|fallback|history)/i.test(
      msg,
    )
  ) {
    return true
  }
  if (/CONTEXT_(?:WINDOW|LENGTH)_EXCEEDED|CONTEXT_OVERFLOW|PROMPT_TOO_LONG|TOO_MANY_TOKENS/i.test(msg)) return true
  if (/payload (?:is )?too large|request (?:body|entity|payload) (?:is )?too large|entity too large|input (?:is )?too (?:long|large)|request too large/i.test(msg)) {
    return true
  }
  // `the model context window`（model 没有所有格）也要匹配；不能只匹配泛泛的 context window，
  // 否则 MODEL_SWITCH_COMPACTION_FAILED 之类非溢出错误会被误判。
  return /context[_ -]?(window|length)[_ -]?exceed|prompt is too long|maximum context|exceeds? the (?:model'?s? |models )?(?:maximum )?context|exceeds the (?:context )?window|too many tokens|reduce the length of the messages|input length .{0,60}exceeds/i.test(
    msg,
  )
}

function codeIsOverflow(code) {
  const c = String(code ?? '').trim().toUpperCase()
  if (c === '') return false
  if (c === 'CONTEXT_WINDOW_EXCEEDED' || c === 'CONTEXT_LENGTH_EXCEEDED') return true
  if (c.includes('OVERSIZE')) return true
  if (c.includes('CONTEXT') && (c.includes('EXCEED') || c.includes('LENGTH'))) return true
  return false
}

function isOverflowInner(error, depth) {
  if (!error || depth > 4) return false
  if (typeof error === 'string') return matchOverflowText(error)
  if (typeof error !== 'object') return false
  if (codeIsOverflow(error.code)) return true
  if (error.code && matchOverflowText(error.code)) return true
  if (typeof error.message === 'string' && matchOverflowText(error.message)) return true
  if (typeof error.errorCode === 'string' && matchOverflowText(error.errorCode)) return true
  for (const key of ['error', 'cause', 'reason', 'details']) {
    const inner = error[key]
    if (inner && inner !== error && isOverflowInner(inner, depth + 1)) return true
  }
  return false
}

/**
 * 判断一个 LlmFailure / 异常信息是否属于「上下文窗口溢出」。
 * 支持字符串、Error、普通对象以及嵌套结构（error / cause / reason / details）。
 */
export function isContextOverflowFailure(error) {
  if (!error) return false
  return isOverflowInner(error, 0)
}

/** DSH 内置「继续生成」允许的失败码（sessionController 空 content prompt 的 CONTINUABLE_FAILURES）。 */
export const NATIVE_CONTINUE_CODES = Object.freeze(
  new Set(['RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT', 'EMPTY_RESPONSE', 'STREAM_CLOSED', 'INVALID_TOOL_ARGUMENTS']),
)

/** 自动重试/新建会话都无济于事的错误码：需要用户补凭据、等额度或修配置。 */
export const MANUAL_CODES = Object.freeze(
  new Set([
    'AUTH',
    'INVALID_CREDENTIAL',
    'MISSING_CREDENTIAL',
    'NO_CREDENTIAL_STORE',
    'ACCOUNT_SIGN_IN_REQUIRED',
    'ACCOUNT_TOKEN_INVALID',
    'QUOTA',
    'ACCOUNT_QUOTA',
    'CLIENT_UPGRADE_REQUIRED',
    'CONTENT_REFUSED',
    'INVALID_REQUEST',
    'UNSUPPORTED_CONTENT',
    'UNSUPPORTED_OPTION',
    'UNSUPPORTED_REASONING_EFFORT',
    'IMAGE_OFFLOAD_REQUIRED',
    'FILES_API',
    'REQUEST_EXTENSION',
    'REQUEST_HEADERS',
    'INVALID_PREPARED_CALL',
    'INVALID_REPLAY_STATE',
    'INVALID_CONFIG',
    'INVALID_ADAPTER',
    'DUPLICATE_ADAPTER',
    'INVALID_DIRECTORY',
    'DUPLICATE_DIRECTORY',
    'INVALID_DISCOVERY',
    'DUPLICATE_DISCOVERY',
    'DISCOVERY_UNSUPPORTED',
    'DISCOVERY_FAILED',
    'NO_DISCOVERY',
    'REGISTRATION_DISPOSED',
    'NO_ADAPTER',
    'INVALID_CATALOG',
    'UNKNOWN_MODEL',
    'MODEL_UNSUPPORTED',
    'INVALID_MODEL_CONTEXT',
    'INVALID_MODEL_INFO',
    'INVALID_MODEL_MAX_TOKENS',
    'INVALID_MODEL_REASONING',
    'MODEL_SWITCH_COMPACTION_FAILED',
    'ABORTED',
  ]),
)

const TRANSIENT_INFO = Object.freeze({
  RATE_LIMIT: {
    title: '请求被限流（429 / RATE_LIMIT）',
    advice: '上游限流：按退避时间等待后自动继续；若持续失败，请检查模型配额或稍后手动重试。',
  },
  SERVER: {
    title: '上游服务端错误（5xx / SERVER）',
    advice: '上游服务暂时不可用：退避后自动继续；多次失败请稍后重试或切换模型。',
  },
  TIMEOUT: {
    title: '请求超时（TIMEOUT）',
    advice: '网络或上游超时：退避后自动继续；反复超时请检查网络或代理。',
  },
  TRANSPORT: {
    title: '传输中断（TRANSPORT）',
    advice: '连接中断：核对已落盘的改动后自动继续；反复中断请检查网络或代理。',
  },
  NETWORK_ERROR: {
    title: '网络异常（NETWORK_ERROR）',
    advice: '网络请求失败：核对已落盘的改动后自动继续；反复失败请检查网络或代理。',
  },
  STREAM_CLOSED: {
    title: '流式连接提前关闭（STREAM_CLOSED）',
    advice: '上游流式连接提前结束：退避后自动继续；反复出现请检查网络或代理。',
  },
  EMPTY_RESPONSE: {
    title: '模型返回空响应（EMPTY_RESPONSE）',
    advice: '模型没有返回内容：自动重新生成上一步；多次为空请切换模型或稍后重试。',
  },
  INVALID_TOOL_ARGUMENTS: {
    title: '工具参数无效（INVALID_TOOL_ARGUMENTS）',
    advice: '模型生成了无效的工具参数：自动重新生成并修正上一步调用。',
  },
  MALFORMED_RESPONSE: {
    title: '响应格式异常（MALFORMED_RESPONSE）',
    advice: '上游返回的响应格式异常：自动继续；多次失败请切换模型或稍后重试。',
  },
  PI_AI_ERROR: {
    title: '上游模型调用失败（PI_AI_ERROR）',
    advice: '上游返回未归类错误：先按可重试处理，自动继续；多次失败请查看错误详情。',
  },
  INVALID_RESPONSE: {
    title: '响应结构无效（INVALID_RESPONSE）',
    advice: '上游返回了结构无效的响应：自动继续；多次失败请切换模型。',
  },
  UNKNOWN: {
    title: '未归类错误（UNKNOWN）',
    advice: '本轮以未归类错误结束：按可恢复处理，自动继续；多次失败会停止并等待人工查看。',
  },
})

const DEFAULT_TRANSIENT_ADVICE = '未归类的错误：按可恢复处理，自动继续；达到次数上限后会停止并等待人工查看。'

function manualInfo(code) {
  const c = String(code ?? '')
  if (c === 'QUOTA' || c === 'ACCOUNT_QUOTA' || c.includes('QUOTA')) {
    return {
      title: `额度已用尽（${c}）`,
      advice: '当前账号或模型额度已用尽：请等待额度恢复、切换模型或充值/切换账号后，在原会话发送「继续」。',
    }
  }
  if (c === 'AUTH' || /AUTH|CREDENTIAL|API_KEY|SIGN_IN|TOKEN_INVALID/.test(c)) {
    return {
      title: `认证失败（${c}）`,
      advice: 'API 密钥或登录态无效/过期：请重新登录对应账号或更新 API Key，然后在原会话发送「继续」；重复自动重试不会解决。',
    }
  }
  if (c === 'CONTENT_REFUSED') {
    return {
      title: `内容被模型拒绝（${c}）`,
      advice: '模型拒绝了本次请求：请调整请求内容（去掉敏感或违规部分）或切换模型后，在原会话发送「继续」。',
    }
  }
  if (c === 'CLIENT_UPGRADE_REQUIRED') {
    return {
      title: `客户端需要升级（${c}）`,
      advice: '当前客户端或驱动版本过旧：请升级后重新打开 DSH，再在原会话发送「继续」。',
    }
  }
  if (c === 'INVALID_REQUEST' || /UNSUPPORTED|INVALID_PREPARED_CALL|INVALID_REPLAY_STATE|FILES_API|REQUEST_|IMAGE_OFFLOAD/.test(c)) {
    return {
      title: `请求无效或不受支持（${c}）`,
      advice: '上游拒绝了请求参数或输入内容：请检查模型、参数或附件后手动重试；若因输入过长，可新开会话交接。',
    }
  }
  if (c === 'ABORTED') {
    return {
      title: `请求被中止（${c}）`,
      advice: '本次请求被中止：若不是你手动取消，可在原会话重新发送「继续」。',
    }
  }
  if (/^HTTP_4\d\d$/.test(c)) {
    return {
      title: `请求被上游拒绝（${c}）`,
      advice: '上游以 4xx 拒绝了请求：请检查模型、参数、附件或账号权限后手动重试；若因输入过长，可新开会话交接。',
    }
  }
  return {
    title: `配置/模型不可用（${c}）`,
    advice: '模型或插件配置有问题：请检查并修正模型配置/预设，或切换可用模型后，在原会话发送「继续」。',
  }
}

function statusToCode(status) {
  const s = Math.trunc(Number(status))
  if (!Number.isFinite(s) || s < 100 || s > 599) return ''
  if (s === 408) return 'TIMEOUT'
  if (s === 429) return 'RATE_LIMIT'
  if (s === 401 || s === 403) return 'AUTH'
  if (s === 402) return 'QUOTA'
  if (s >= 500 && s <= 599) return 'SERVER'
  if ([400, 404, 405, 413, 415, 422].includes(s)) return 'INVALID_REQUEST'
  return `HTTP_${s}`
}

function normalizeCode(rawCode, status) {
  let code = rawCode === undefined || rawCode === null ? '' : String(rawCode).trim().toUpperCase()
  const numericStatus = typeof status === 'number' && Number.isFinite(status) ? status : undefined
  if (code === '' && numericStatus !== undefined) code = statusToCode(numericStatus)
  const m = /^HTTP[_ -]?(\d{3})$/.exec(code)
  if (m) code = statusToCode(Number(m[1]))
  return code
}

function isManualCode(code) {
  if (MANUAL_CODES.has(code)) return true
  if (/AUTH|CREDENTIAL|API_KEY|SIGN_IN|QUOTA|UNKNOWN_MODEL|MODEL_UNSUPPORTED/.test(code)) return true
  if (/^HTTP_4\d\d$/.test(code)) return true
  return false
}

function inferCodeFromMessage(message, status) {
  const msg = String(message ?? '')
  if (msg !== '') {
    if (
      /\b401\b|\b403\b|unauthori[sz]ed|authentication (?:failed|required)|invalid (?:api[ _-]?key|credential|token)|incorrect api key|invalid x-api-key|account (?:sign|not signed)|sign[ -]?in required|api key.*(?:invalid|expired|missing)/i.test(
        msg,
      )
    ) {
      return 'AUTH'
    }
    if (/insufficient[ _-]?quota|quota[ _-]?exceeded|exceeded your current quota|billing.*(?:hard )?limit|额度已用尽|余额不足|额度不足|欠费/i.test(msg)) {
      return 'QUOTA'
    }
    // 2027-01-01 线上真实形态（billion-context 本地网关）：429 + [wb-cn-cooldown] soft_rate 软限流冷却。
    if (/soft[ _-]?rate|wb-cn-cooldown|本地已暂停发送|cooldown/i.test(msg)) return 'RATE_LIMIT'
    if (/rate[ _-]?limit|too many requests|\b429\b/i.test(msg)) return 'RATE_LIMIT'
    if (/timeout|timed out|ETIMEDOUT|\b408\b/i.test(msg)) return 'TIMEOUT'
    if (/\b5\d\d\b|bad gateway|service unavailable|internal server error|overloaded|server_error/i.test(msg)) return 'SERVER'
    if (/ECONNRESET|ECONNREFUSED|ENOTFOUND|EPIPE|EAI_AGAIN|socket hang up|fetch failed|network error|connection (?:reset|refused|closed)|premature close|other side closed|stream closed|stream ended/i.test(msg)) {
      return 'TRANSPORT'
    }
  }
  if (typeof status === 'number' && Number.isFinite(status)) return statusToCode(status)
  return ''
}

/** 429 / soft_rate 冷却提示里「最早可于 … 再试」可等的上限（24 小时；setTimeout 安全上限内）。 */
export const MAX_RETRY_AFTER_MS = 86400000
/** 绝对时刻型冷却提示的缓冲：到点后多等 1.5 秒再试，避免网关时钟边界还没解锁。 */
export const RETRY_AFTER_GRACE_MS = 1500

/**
 * 从错误文本里解析重试等待信息。返回 `{ ms, strong }`：
 *   - strong=true：明确与“重试”绑定的等待（`最早可于 … 再试`、`Retry-After`、`try again in …`）
 *   - strong=false：只是文本里出现的通用绝对时刻（例如 `账号冷却至 …`）
 *
 * 真实事故（2027-01-01 06:50 +08，session-9b3ff7c5）：一条 429 里同时出现
 * `当前账号被限流，账号冷却至 2027-01-01T20:55:10.000Z`（约 22 小时后）和
 * `国内池该模型最早可于 2026-12-31T22:55:54.934Z 再试`（约 5 分钟后）。
 * 旧实现取“所有 ISO 时刻的最大值”，把 5 分钟的模型重试时间误算成 22 小时。
 * 现在明确的重试时刻优先；通用时刻只在没有 Retry-After / providerRetryAfterMs 时兜底。
 */
function parseRetryInfo(text, now) {
  if (text === '') return null
  const current = Number.isFinite(Number(now)) ? Number(now) : Date.now()
  const strong = []
  const generic = []
  const push = (list, ms) => {
    const n = Math.round(Number(ms))
    if (Number.isFinite(n) && n > 0) list.push(n)
  }
  let m
  // 1) 「最早可于 … 再试」：ISO 绝对时刻或本地时间（如 2026-12-31 20:26:31），都是明确重试时刻。
  const cnRe = /最早可于\s*([^，。；;]+?)\s*再试/g
  while ((m = cnRe.exec(text)) !== null) {
    const raw = m[1].trim()
    const t = Date.parse(raw)
    if (Number.isFinite(t)) {
      const delta = t - current
      if (delta > 0) push(strong, delta + RETRY_AFTER_GRACE_MS)
    }
  }
  // 2) 仅作为兜底的通用 ISO 绝对时刻（不参与 strong 优先级）。
  const isoRe = /\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:?\d{2}))\b/g
  while ((m = isoRe.exec(text)) !== null) {
    const t = Date.parse(m[1])
    if (Number.isFinite(t)) {
      const delta = t - current
      if (delta > 0) push(generic, delta + RETRY_AFTER_GRACE_MS)
    }
  }
  // 3) Retry-After / retry-after-ms 头文本
  const raMs = /retry[-\s]?after[-\s]?ms\s*[:：=]?\s*(\d+(?:\.\d+)?)/i.exec(text)
  if (raMs) push(strong, Number(raMs[1]))
  const unitMs = (unit) => {
    const u = String(unit ?? '').toLowerCase()
    if (/ms|milli|毫秒/.test(u)) return 1
    if (/^h|hour|hrs|小时/.test(u)) return 3600000
    if (/^m$|min|分钟/.test(u)) return 60000
    return 1000
  }
  const ra = /retry[-\s]?after\s*[:：=]?\s*(\d+(?:\.\d+)?)\s*(ms|milliseconds?|毫秒|s|sec|secs|seconds?|秒|m|mins?|minutes?|分钟|h|hours?|小时)?/i.exec(text)
  if (ra) push(strong, Number(ra[1]) * unitMs(ra[2]))
  // 4) 相对时间措辞（try again in 2 minutes / 请 30 秒后再试）
  const relRe = /(?:try again|retry|available again|wait|请|等待)\s*(?:in|after|于)?\s*(\d+(?:\.\d+)?)\s*(毫秒|ms|milliseconds?|秒|seconds?|secs?|s|分钟|minutes?|mins?|m|小时|hours?|hrs?|h)/gi
  while ((m = relRe.exec(text)) !== null) push(strong, Number(m[1]) * unitMs(m[2]))
  const cnRel = /(\d+(?:\.\d+)?)\s*(毫秒|秒|分钟|小时)\s*后再试/.exec(text)
  if (cnRel) push(strong, Number(cnRel[1]) * unitMs(cnRel[2]))
  if (strong.length > 0) return { ms: Math.min(MAX_RETRY_AFTER_MS, Math.max(...strong)), strong: true }
  if (generic.length > 0) return { ms: Math.min(MAX_RETRY_AFTER_MS, Math.max(...generic)), strong: false }
  return null
}

/**
 * 从错误文本里解析「多久之后才能再试」：
 *   - 明确重试时刻/头信息优先：`最早可于 2026-12-31T20:26:31.113Z 再试`、`Retry-After: 30`、`try again in 2 minutes`、`请 30 秒后再试`
 *   - 没有明确重试信息时，退回文本里出现的通用未来 ISO 时刻
 * 返回毫秒（已含绝对时刻的 1.5s 缓冲），无法解析或时刻已过期返回 null。
 */
export function parseRetryDelayMs(message, now = Date.now()) {
  const info = parseRetryInfo(String(message ?? ''), now)
  return info ? info.ms : null
}

function positiveMs(value) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.min(MAX_RETRY_AFTER_MS, Math.round(n)) : null
}

function outcome(kind, action, fields = {}) {
  return {
    kind: String(kind ?? ''),
    action,
    overflow: false,
    interruption: false,
    label: '',
    detail: '',
    code: '',
    message: '',
    advice: '',
    nativeContinue: false,
    retryAfterMs: null,
    ...fields,
  }
}

/**
 * 分类一次 turn/end reason。
 * @returns {{kind: string, action: 'none'|'handover'|'continue'|'manual', overflow: boolean, interruption: boolean,
 *   label: string, detail: string, code: string, message: string, advice: string, nativeContinue: boolean, retryAfterMs: number|null}}
 */
export function classifyTurnEnd(reason) {
  const kind = reason?.kind
  if (kind === 'completed') return outcome(kind, 'none', { label: '正常完成' })
  if (kind === 'forked') return outcome(kind, 'none', { label: '分叉' })
  if (kind === 'max-tokens') {
    return outcome(kind, 'continue', {
      interruption: true,
      label: '输出达到 max-tokens 上限（非上下文溢出）',
      detail: 'max-tokens',
      code: 'MAX_TOKENS',
      advice: '回答被输出上限截断：自动发送「继续」让模型接着输出，不新建会话；达到次数上限后停止。',
    })
  }
  const hasError = kind === 'error' || reason?.error !== undefined
  if (hasError && kind !== 'aborted') {
    const raw = reason?.error
    const err = typeof raw === 'string' ? { message: raw } : (raw ?? {})
    const numericStatus = Number(err.status)
    const status = Number.isFinite(numericStatus) ? numericStatus : undefined
    const initialCode = normalizeCode(err.code, status)
    let fullMessage = ''
    try {
      fullMessage = normText(
        typeof err.message === 'string' ? err.message : err.message == null ? '' : JSON.stringify(err.message),
      )
    } catch {
      fullMessage = normText(String(err.message ?? ''))
    }
    const msg = fullMessage.slice(0, 240)
    // 429 / soft_rate 冷却提示：解析「最早可于 … 再试」等时间，决定要等多久再继续（不被 240 字截断影响）。
    const softRate = /soft[ _-]?rate|wb-cn-cooldown|本地已暂停发送|cooldown/i.test(fullMessage)
    const rateHint =
      softRate || /rate[ _-]?limit|too many requests|\b429\b|retry[-\s]?after|try again in|最早可于/i.test(fullMessage)
    const parsedInfo = rateHint ? parseRetryInfo(fullMessage, Date.now()) : null
    const parsedWait = parsedInfo ? parsedInfo.ms : null
    const providerWait = positiveMs(err.providerRetryAfterMs) ?? positiveMs(err.retryAfterMs)
    // 明确的重试时刻/头信息（strong）与 providerRetryAfterMs 取较大值（留足安全余量）；
    // 文本里只是出现“账号冷却至 …”这类通用 ISO 时刻（strong=false）时，优先信 providerRetryAfterMs。
    const retryAfterMs =
      providerWait !== null && !(parsedInfo && parsedInfo.strong)
        ? providerWait
        : Math.max(providerWait ?? 0, parsedWait ?? 0) || null
    if (isContextOverflowFailure(err) || isContextOverflowFailure(reason)) {
      return outcome(kind, 'handover', {
        overflow: true,
        interruption: true,
        label: '上下文窗口溢出（422 / 超窗）',
        detail: initialCode || msg,
        code: initialCode,
        message: msg,
        advice: '旧会话上下文已满：新建会话并交接原任务与最后进展继续，不重发旧请求。',
        retryAfterMs,
      })
    }
    let code = initialCode
    if (code === '' || code === 'UNKNOWN' || code === 'PI_AI_ERROR') {
      const inferred = inferCodeFromMessage(msg, status)
      if (inferred !== '') code = inferred
    }
    if (isManualCode(code)) {
      const info = manualInfo(code)
      return outcome(kind, 'manual', {
        interruption: true,
        label: info.title,
        detail: msg || code,
        code,
        message: msg,
        advice: info.advice,
        retryAfterMs,
      })
    }
    const info = TRANSIENT_INFO[code] ?? {
      title: code ? `出错（${code}）` : '出错',
      advice: DEFAULT_TRANSIENT_ADVICE,
    }
    const advice =
      code === 'RATE_LIMIT' && softRate
        ? '网关软限流（soft_rate）冷却期：会等到错误提示的最早可重试时刻后再继续，冷却期间不重复请求；频繁出现请缩短上下文或降低并发。'
        : info.advice
    return outcome(kind, 'continue', {
      interruption: true,
      label: info.title,
      detail: msg || code,
      code,
      message: msg,
      advice,
      nativeContinue: NATIVE_CONTINUE_CODES.has(code),
      retryAfterMs,
    })
  }
  if (kind === 'interrupted') return outcome(kind, 'none', { interruption: true, label: '被中断' })
  if (kind === 'blocked') return outcome(kind, 'none', { interruption: true, label: '被阻塞' })
  if (kind === 'aborted') {
    const cause = reason?.reason?.kind
    if (cause === 'user') return outcome(kind, 'none', { label: '用户手动中止', detail: 'user' })
    return outcome(kind, 'none', {
      interruption: true,
      label: `被中止（${cause || '未知原因'}）`,
      detail: String(cause || ''),
    })
  }
  return outcome(kind, 'none', { label: String(kind || '未知') })
}

/** 这些结束原因表示本轮正常收敛/用户接手：清空同会话自动继续计数。 */
export function shouldResetContinueStreak(reason) {
  const kind = reason?.kind
  if (kind === 'completed' || kind === 'forked' || kind === 'blocked') return true
  return kind === 'aborted' && reason?.reason?.kind === 'user'
}

/** 同一段连续失败里，第 attempt 次自动继续前要等待的毫秒数（指数退避，尊重 retryAfterMs/冷却时刻）。 */
export const MAX_CONTINUE_DELAY_MS = 120000
export function continueDelayMs({ delayMs = 0, attempt = 1, retryAfterMs = null } = {}) {
  const base = Math.max(0, Number(delayMs) || 0)
  const n = Math.max(1, Math.floor(Number(attempt) || 1))
  const backoff = base === 0 ? 0 : Math.min(MAX_CONTINUE_DELAY_MS, base * 2 ** (n - 1))
  const providerWait = Number(retryAfterMs)
  // provider 明确给出的冷却时间可以超过普通退避上限（最多 24h），但不会被指数退避放大。
  const extra = Number.isFinite(providerWait) && providerWait > 0 ? Math.min(MAX_RETRY_AFTER_MS, providerWait) : 0
  return Math.max(backoff, extra)
}

/** 是否顶层会话（子智能体会话不参与超窗续跑，避免喧宾夺主）。 */
export function isTopLevelSession(sessionOrHeader) {
  const header = sessionOrHeader?.header ?? sessionOrHeader
  if (!header || typeof header !== 'object') return false
  if (header.origin === 'subagent') return false
  const depth = Number(header.delegationDepth ?? 0)
  if (Number.isFinite(depth) && depth > 0) return false
  return true
}

/** 从一条消息里抽出纯文本（兼容 string content 与 ContentBlock[]）。 */
export function messageText(message) {
  const content = message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    if ((block.type === 'text' || block.type === 'input_text' || block.type === 'output_text') && typeof block.text === 'string') {
      parts.push(block.text)
    }
  }
  return parts.join('\n')
}

/** 去掉提示词里夹带的 <system-reminder> 运行期附加块（可能未闭合被截断）。 */
export function stripRuntimeNoise(text) {
  return normText(
    String(text ?? '')
      .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, ' ')
      .replace(/<system-reminder>[\s\S]*$/i, ' '),
  )
}

/**
 * 以 user 身份投递、但并非用户真实任务/交代的自动文本：
 * 排号插件叫号词、本插件自己的续跑交接词、Harness 重启接续、定时提醒、
 * 子智能体结束/来消息通知、后台任务完成通知、技能清单注入块。
 */
export function isGeneratedText(text) {
  const t = String(text ?? '').trim()
  if (t === '') return true
  if (t.startsWith('【排号叫号')) return true
  if (t.startsWith('【超窗续跑')) return true
  if (t.startsWith('【自动续跑')) return true
  if (/^The Harness was restarted while you were working in this session\./i.test(t)) return true
  if (/^\[SCHEDULE REMINDER\]/i.test(t)) return true
  if (/^Background subagent\b[\s\S]{0,200}?\b(?:finished|sent a message)/i.test(t)) return true
  if (/^Subagent\b[\s\S]{0,200}?\b(?:finished|sent a message)/i.test(t)) return true
  if (/^Agent\s+[\w.-]+\s+sent a message\b/i.test(t)) return true
  if (/^background job\s+\S+[\s\S]{0,200}?\bfinished\b/i.test(t)) return true
  if (t.startsWith('<skill_content')) return true
  return false
}

/**
 * 从会话消息中提炼：
 *   task     —— 最近 maxUserMessages 条真实用户消息（按时间顺序拼接，剥掉运行期噪音与自动消息）
 *   progress —— 最后一条 assistant 文本（截断到 maxProgress）
 */
export function summarizeMessages(messages, { maxTask = 1400, maxProgress = 1200, maxUserMessages = 3 } = {}) {
  const list = Array.isArray(messages) ? messages : []
  const userTexts = list
    .filter((m) => m && m.role === 'user')
    .map((m) => stripRuntimeNoise(messageText(m)))
    .filter((t) => t !== '' && !isGeneratedText(t))
  const assistantTexts = list
    .filter((m) => m && m.role === 'assistant')
    .map((m) => normText(messageText(m)))
    .filter((t) => t !== '')

  const picked = []
  let remaining = Math.max(0, Math.floor(Number(maxTask) || 0))
  const limit = Math.max(1, Math.floor(Number(maxUserMessages) || 3))
  for (let i = userTexts.length - 1; i >= 0 && picked.length < limit; i -= 1) {
    if (remaining <= 0) break
    if (picked.length > 0 && remaining <= 120) break
    const part = clipText(userTexts[i], remaining)
    picked.push(part)
    remaining -= part.length
  }
  const task = picked.reverse().join('\n（更早的交代）\n')
  const progressLimit = Math.max(0, Math.floor(Number(maxProgress) || 0))
  const progress = progressLimit > 0 ? clipText(assistantTexts[assistantTexts.length - 1] || '', progressLimit) : ''
  return { task, progress }
}

/**
 * 把同一任务链上一次的原任务与续跑会话里的新增用户交代合并，预算优先留给新交代。
 */
export function mergeTask(baseTask, extraTask, maxTask) {
  const base = String(baseTask ?? '').trim()
  const extra = String(extraTask ?? '').trim()
  const limit = Math.max(0, Math.floor(Number(maxTask) || 0))
  if (limit <= 0) return ''
  if (!base) return clipText(extra, limit)
  if (!extra || extra === base) return clipText(base, limit)
  const marker = '\n（后续补充）\n'
  const budget = Math.max(0, limit - marker.length)
  if (budget < 40) return clipText(extra || base, limit)
  const extraBudget = Math.max(30, Math.floor(budget * 0.45))
  const extraClipped = clipText(extra, Math.min(extraBudget, budget))
  const baseBudget = Math.max(30, budget - extraClipped.length)
  const baseClipped = clipText(base, baseBudget)
  return clipText(`${baseClipped}${marker}${extraClipped}`, limit)
}

/** 新会话的交接提示词。 */
export function handoverPrompt({ sourceSessionId, chainRoot, attempt, maxAttempts, cwd, reasonLabel, task, progress }) {
  const rawTask = String(task ?? '').trim()
  const taskText = rawTask === '' || isGeneratedText(rawTask) ? '' : rawTask
  const lines = []
  lines.push('【超窗续跑 · 新会话接手】')
  lines.push(
    `原会话 ${sourceSessionId || '（未知）'} 因「${reasonLabel || '上下文窗口溢出'}」已无法继续——旧会话的上下文已经装满，再发消息只会继续报 422。系统已在同一工作区新建本会话，请你接替它把没做完的任务继续做完。`,
  )
  lines.push(`- 工作区 cwd：${cwd || '（沿用当前会话工作区）'}`)
  if (Number(attempt) > 1) {
    lines.push(
      `- 这是同一任务链的第 ${attempt}/${maxAttempts || attempt} 次超窗接手（链首会话 ${chainRoot || sourceSessionId || '未知'}）；前几次接手都因上下文再次装满而中断。`,
    )
  }
  lines.push('')
  lines.push('## 原任务')
  if (taskText === '') {
    lines.push('（未能从原会话提取到用户任务文本。请先检查原会话记录或工作区现状，谨慎判断下一步，不要臆造任务。）')
  } else {
    lines.push(taskText)
  }
  lines.push('')
  lines.push('## 中断前最后的进展 / 交代')
  if (String(progress ?? '').trim() === '') {
    lines.push('（原会话在给出最后一条助手文本前就因超窗中断；请以原任务和工作区实际状态为准。）')
  } else {
    lines.push(String(progress).trim())
  }
  lines.push('')
  lines.push('## 你要怎么做')
  lines.push('1. 这是全新会话：旧会话的中间对话与工具调用结果不在你的记忆里。先核实工作区当前状态（文件、git diff/status、测试或构建结果、相关日志），确认哪些已经做了、哪些还没做。')
  lines.push('2. 从中断处继续未完成的部分；已经完成并验证过的事不要重做，无法确认的用工具查证，禁止臆造文件内容或运行结果。')
  lines.push('3. 直接开始执行续跑，不要只回复“继续”或反问是否需要继续；如果确实缺少只有用户才能提供的关键信息，再具体提问。')
  lines.push('4. 完成后按原任务的验收标准做验证，并汇报结论、改动与验证情况。')
  return lines.join('\n')
}

/** 同会话自动续跑时发给原 session 的提示词（以 user 身份投递）。 */
export function continuePrompt({ sessionId, chainRoot, attempt, maxAttempts, reasonLabel, detail, advice }) {
  const lines = []
  lines.push('【自动续跑】上一轮因「' + String(reasonLabel || '暂时性错误') + '」中断，这是同会话自动接续（第 ' + String(attempt) + '/' + String(maxAttempts) + ' 次），不是新的用户请求。')
  if (chainRoot && chainRoot !== sessionId) lines.push('- 任务链首会话：' + chainRoot)
  const d = String(detail ?? '').trim()
  if (d !== '') lines.push('- 错误详情：' + clipText(d, 400))
  const a = String(advice ?? '').trim()
  if (a !== '') lines.push('- 处理提示：' + a)
  lines.push('')
  lines.push('## 你要怎么做')
  lines.push('1. 先核对工作区现状（文件、git diff/status、测试或构建结果、相关日志），确认中断发生在哪一步，不要重复已经完成的改动。')
  lines.push('2. 从中断处继续未完成的工作：工具调用没做完就重新发工具调用；代码没改完就继续改；需要验证就验证。不要重做已经完成并验证过的步骤。')
  lines.push('3. 不要复述这段提示，也不要只回复“继续”或反问是否需要继续；直接接着推进任务。若原任务其实已经完成，按原任务验收标准做验证并给出最终汇报。')
  lines.push('4. 如果确实缺少只有用户才能提供的关键信息，再具体提问。')
  return lines.join('\n')
}
