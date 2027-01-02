/**
 * scaffold/overflow.spec.mjs —— 纯函数离线回归：超窗识别 / 摘要 / 交接词。
 * 运行：node --test scaffold/overflow.spec.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  isContextOverflowFailure,
  classifyTurnEnd,
  shouldResetContinueStreak,
  continueDelayMs,
  MAX_CONTINUE_DELAY_MS,
  MAX_RETRY_AFTER_MS,
  RETRY_AFTER_GRACE_MS,
  parseRetryDelayMs,
  NATIVE_CONTINUE_CODES,
  MANUAL_CODES,
  isTopLevelSession,
  summarizeMessages,
  mergeTask,
  handoverPrompt,
  continuePrompt,
  isGeneratedText,
  stripRuntimeNoise,
} from '../lib/overflow.js'

const SCREENSHOT_MSG =
  '422: {"type":"server_error","code":"bili_gate_oversize_refusal_fallback","message":"billion-context refused this request locally: the bili proxy did not come up (spawn failed or is still starting past the wait budget), so this body would go to the provider uncompressed — but its core text alone (est ~1,723,231 tok; 1,723,231 tok optimistic floor, which already exceeds the window on its own) exceeds the model context window (1,000,000); the provider rejects it and every retry re-sends the same oversized history, so the turn cannot succeed while the proxy stays down (#4516/#5613). bili keeps retrying the proxy automatically — retry shortly; if this conversation has outgrown the window, start a fresh session.","retryable":true}'

test('识别截图里的 422 超窗错误（code=PI_AI_ERROR，message 里才是真正原因）', () => {
  const err = { code: 'PI_AI_ERROR', message: SCREENSHOT_MSG }
  assert.equal(isContextOverflowFailure(err), true)
  assert.equal(isContextOverflowFailure(SCREENSHOT_MSG), true)
  assert.equal(isContextOverflowFailure({ code: 'CONTEXT_WINDOW_EXCEEDED', message: 'too big' }), true)
  assert.equal(isContextOverflowFailure({ code: 'SOME_OVERSIZE_CODE', message: 'x' }), true)
  assert.equal(isContextOverflowFailure({ code: 'X', message: 'context_length_exceeded: 120000 > 100000' }), true)
  assert.equal(isContextOverflowFailure({ code: 'X', message: 'Prompt is too long: 200000 tokens' }), true)
  assert.equal(isContextOverflowFailure({ code: 'X', message: 'the request exceeds the model context window of 1,000,000 tokens' }), true)
  assert.equal(isContextOverflowFailure({ error: { message: 'billion-context refused this request locally' } }), true)
  assert.equal(isContextOverflowFailure({ cause: { code: 'CONTEXT_LENGTH_EXCEEDED' } }), true)
})

test('不把普通错误、输出上限、compaction 失败误判为超窗', () => {
  assert.equal(isContextOverflowFailure(null), false)
  assert.equal(isContextOverflowFailure({ code: 'NETWORK_ERROR', message: 'fetch failed: ECONNRESET' }), false)
  assert.equal(isContextOverflowFailure({ code: 'RATE_LIMIT', message: '429 too many requests' }), false)
  assert.equal(isContextOverflowFailure({ code: 'MAX_OUTPUT_TOKENS', message: 'maximum output tokens reached' }), false)
  assert.equal(
    isContextOverflowFailure({
      code: 'MODEL_SWITCH_COMPACTION_FAILED',
      message: 'context compaction failed: provider error; retry or select a model with a larger context window',
    }),
    false,
  )
})

test('classifyTurnEnd：只有 error 类里的超窗才 overflow；max-tokens/completed 不算', () => {
  const a = classifyTurnEnd({ kind: 'error', error: { code: 'PI_AI_ERROR', message: SCREENSHOT_MSG } })
  assert.equal(a.overflow, true)
  assert.match(a.label, /上下文窗口溢出/)
  assert.equal(classifyTurnEnd({ kind: 'completed' }).overflow, false)
  assert.equal(classifyTurnEnd({ kind: 'forked' }).overflow, false)
  assert.equal(classifyTurnEnd({ kind: 'max-tokens' }).overflow, false)
  assert.equal(classifyTurnEnd({ kind: 'aborted', reason: { kind: 'user' } }).overflow, false)
  assert.equal(classifyTurnEnd({ kind: 'error', error: 'upstream 502 bad gateway' }).overflow, false)
  const str = classifyTurnEnd({ kind: 'error', error: SCREENSHOT_MSG })
  assert.equal(str.overflow, true)
  const nested = classifyTurnEnd({ kind: 'error', error: { message: '422', cause: { code: 'CONTEXT_WINDOW_EXCEEDED' } } })
  assert.equal(nested.overflow, true)
})

test('顶层会话判断：忽略 subagent 与 delegationDepth > 0', () => {
  assert.equal(isTopLevelSession({ header: { id: 'a', cwd: 'G:\\x', delegationDepth: 0 } }), true)
  assert.equal(isTopLevelSession({ header: { id: 'a', origin: 'subagent', delegationDepth: 0 } }), false)
  assert.equal(isTopLevelSession({ header: { id: 'a', delegationDepth: 2 } }), false)
  assert.equal(isTopLevelSession({ header: { id: 'a' } }), true)
  assert.equal(isTopLevelSession(null), false)
})

test('摘要：取真实用户任务、过滤自动消息、取最后助手文本', () => {
  const messages = [
    { role: 'user', content: [{ type: 'text', text: '请修复登录模块的空值判断。' }] },
    { role: 'assistant', content: [{ type: 'text', text: '已定位到 auth.js，接下来改判断并跑测试。' }] },
    { role: 'user', content: '补充：不要动注册流程。' },
    { role: 'user', content: '【排号叫号 · 新会话续跑】A001 号。' },
    { role: 'user', content: '【超窗续跑 · 新会话接手】旧会话 ...' },
    { role: 'user', content: 'Background subagent reviewer finished. <result>whatever</result>' },
    { role: 'user', content: 'The Harness was restarted while you were working in this session.' },
    { role: 'user', content: '<skill_content name="x">do something</skill_content>' },
    { role: 'user', content: '[SCHEDULE REMINDER] 提醒' },
    { role: 'user', content: '<system-reminder>内部提醒，不属于用户</system-reminder>继续做' },
    { role: 'assistant', content: [{ type: 'text', text: '  正在修改 auth.js，下一步运行 npm test。  ' }] },
  ]
  const s = summarizeMessages(messages, { maxTask: 500, maxProgress: 200, maxUserMessages: 3 })
  assert.match(s.task, /请修复登录模块的空值判断/)
  assert.match(s.task, /不要动注册流程/)
  assert.match(s.task, /继续做/)
  assert.doesNotMatch(s.task, /排号叫号|超窗续跑|Background subagent|Harness was restarted|skill_content|SCHEDULE REMINDER|system-reminder/)
  assert.ok(s.task.indexOf('请修复登录模块') < s.task.indexOf('不要动注册流程'), '任务应按时间顺序排列')
  assert.equal(s.progress, '正在修改 auth.js，下一步运行 npm test。')
})

test('摘要：超长任务被截断并保留最近交代；maxTask=0 返回空', () => {
  const messages = [
    { role: 'user', content: 'A'.repeat(1200) },
    { role: 'user', content: 'B'.repeat(1200) },
  ]
  const s = summarizeMessages(messages, { maxTask: 200, maxProgress: 50, maxUserMessages: 3 })
  assert.ok(s.task.includes('B'.repeat(50)))
  assert.ok(s.task.endsWith('…（已截断）'))
  assert.equal(summarizeMessages(messages, { maxTask: 0 }).task, '')
})

test('mergeTask：链式续跑保留原任务并追加新交代', () => {
  const merged = mergeTask('原任务：把插件发布到 GitHub 并打 Release。', '后续补充：先不要推送，等测试全绿。', 500)
  assert.match(merged, /原任务：把插件发布/)
  assert.match(merged, /后续补充：先不要推送/)
  const same = mergeTask('只此一条', '只此一条', 500)
  assert.equal(same, '只此一条')
  assert.equal(mergeTask('', '新增任务', 500), '新增任务')
})

test('自动文本识别与运行期噪音剥离', () => {
  assert.equal(isGeneratedText('【超窗续跑 · 新会话接手】'), true)
  assert.equal(isGeneratedText('【排号叫号 · 新会话续跑】'), true)
  assert.equal(isGeneratedText('真正用户消息'), false)
  assert.equal(stripRuntimeNoise('  <system-reminder>x</system-reminder> 继续  '), '继续')
})

test('交接提示词包含原任务、进展、工作区、续跑要求与空任务兜底', () => {
  const p = handoverPrompt({
    sourceSessionId: 'sess-old',
    chainRoot: 'sess-old',
    attempt: 2,
    maxAttempts: 3,
    cwd: 'G:\\work\\demo',
    reasonLabel: '上下文窗口溢出（422 / 超窗）',
    task: '请修复登录模块的 bug。',
    progress: '已改一半，还剩测试。',
  })
  assert.match(p, /^【超窗续跑 · 新会话接手】/)
  assert.match(p, /sess-old/)
  assert.match(p, /G:\\work\\demo/)
  assert.match(p, /第 2\/3 次超窗接手/)
  assert.match(p, /请修复登录模块的 bug/)
  assert.match(p, /已改一半，还剩测试/)
  assert.match(p, /不要只回复“继续”/)
  assert.doesNotMatch(p, /排号叫号/)

  const empty = handoverPrompt({ sourceSessionId: 's', attempt: 1, cwd: 'G:\\work', task: '', progress: '' })
  assert.match(empty, /未能从原会话提取到用户任务文本/)
  assert.match(empty, /原会话在给出最后一条助手文本前/)
  assert.doesNotMatch(empty, /第 \d+\/\d+ 次超窗接手/)
})

test('classifyTurnEnd：暂时性错误 → continue，并区分可原生继续与只能文本继续', () => {
  const rl = classifyTurnEnd({ kind: 'error', error: { code: 'RATE_LIMIT', message: '429 too many requests', providerRetryAfterMs: 2500 } })
  assert.equal(rl.action, 'continue')
  assert.equal(rl.overflow, false)
  assert.equal(rl.code, 'RATE_LIMIT')
  assert.equal(rl.nativeContinue, true)
  assert.equal(rl.retryAfterMs, 2500)
  assert.match(rl.advice, /上游限流/)
  assert.match(rl.label, /请求被限流/)

  for (const code of ['SERVER', 'TIMEOUT', 'TRANSPORT', 'EMPTY_RESPONSE', 'STREAM_CLOSED', 'INVALID_TOOL_ARGUMENTS']) {
    const r = classifyTurnEnd({ kind: 'error', error: { code, message: 'detail-' + code } })
    assert.equal(r.action, 'continue', code)
    assert.equal(r.nativeContinue, true, code)
    assert.equal(r.code, code, code)
    assert.equal(r.detail, 'detail-' + code, code)
  }
  for (const code of NATIVE_CONTINUE_CODES) assert.equal(MANUAL_CODES.has(code), false, code)
})

test('classifyTurnEnd：未知/自定义/推断错误码默认 continue（不放弃），不误入 manual', () => {
  const unknown = classifyTurnEnd({ kind: 'error', error: { code: 'SOME_NEW_PROVIDER_CODE', message: 'upstream weirdness' } })
  assert.equal(unknown.action, 'continue')
  assert.equal(unknown.code, 'SOME_NEW_PROVIDER_CODE')
  assert.equal(unknown.nativeContinue, false)
  assert.match(unknown.advice, /未归类的错误：按可恢复处理/)
  assert.match(unknown.label, /出错（SOME_NEW_PROVIDER_CODE）/)

  const inferred = classifyTurnEnd({ kind: 'error', error: { code: 'PI_AI_ERROR', message: 'upstream 503 Service Unavailable' } })
  assert.equal(inferred.action, 'continue')
  assert.equal(inferred.code, 'SERVER')
  assert.equal(inferred.nativeContinue, true)

  const byStatus = classifyTurnEnd({ kind: 'error', error: { message: 'HTTP 408 Request Timeout', status: 408 } })
  assert.equal(byStatus.action, 'continue')
  assert.equal(byStatus.code, 'TIMEOUT')
  assert.equal(byStatus.nativeContinue, true)

  const net = classifyTurnEnd({ kind: 'error', error: { code: 'NETWORK_ERROR', message: 'fetch failed: ECONNRESET' } })
  assert.equal(net.action, 'continue')
  assert.equal(net.code, 'NETWORK_ERROR')
  assert.equal(net.nativeContinue, false)
  assert.match(net.label, /网络异常|网络/)

  const noCode = classifyTurnEnd({ kind: 'error', error: { message: '' } })
  assert.equal(noCode.action, 'continue')
  assert.match(noCode.advice, /按可恢复处理/)

  const strErr = classifyTurnEnd({ kind: 'error', error: 'upstream 502 bad gateway' })
  assert.equal(strErr.action, 'continue')
  assert.equal(strErr.code, 'SERVER')
  assert.equal(strErr.nativeContinue, true)
})

test('classifyTurnEnd：需要人工处理的错误 → manual，带原因与建议', () => {
  const cases = [
    [{ code: 'AUTH', message: 'invalid api key' }, /认证失败/, /API Key|重新登录/],
    [{ code: 'QUOTA', message: 'insufficient quota' }, /额度已用尽/, /额度/],
    [{ code: 'HTTP_400', message: 'bad request' }, /请求无效或不受支持/, /检查模型、参数或附件/],
    [{ code: 'UNSUPPORTED_CONTENT', message: 'image not supported' }, /请求无效或不受支持/, /检查模型、参数或附件/],
    [{ code: 'UNKNOWN_MODEL', message: 'no such model' }, /配置\/模型不可用/, /模型配置/],
    [{ code: 'CONTENT_REFUSED', message: 'refused' }, /内容被模型拒绝/, /调整请求内容/],
    [{ code: 'CLIENT_UPGRADE_REQUIRED', message: 'upgrade' }, /客户端需要升级/, /升级/],
    [{ code: 'HTTP_418', message: 'teapot' }, /请求被上游拒绝/, /4xx/],
  ]
  for (const [error, labelRe, adviceRe] of cases) {
    const r = classifyTurnEnd({ kind: 'error', error })
    assert.equal(r.action, 'manual', error.code)
    assert.equal(r.nativeContinue, false, error.code)
    assert.match(r.label, labelRe, error.code)
    assert.match(r.advice, adviceRe, error.code)
  }
  const inferredAuth = classifyTurnEnd({ kind: 'error', error: { code: 'PI_AI_ERROR', message: '401 Unauthorized: invalid x-api-key' } })
  assert.equal(inferredAuth.action, 'manual')
  assert.equal(inferredAuth.code, 'AUTH')

  const inferredQuota = classifyTurnEnd({ kind: 'error', error: { code: '', message: '429 Too Many Requests: rate limit exceeded' } })
  assert.equal(inferredQuota.action, 'continue')
  assert.equal(inferredQuota.code, 'RATE_LIMIT')

  const aborted = classifyTurnEnd({ kind: 'error', error: { code: 'ABORTED', message: 'request aborted' } })
  assert.equal(aborted.action, 'manual')
  assert.match(aborted.label, /请求被中止/)
})

test('classifyTurnEnd：超窗仍走 handover；max-tokens → 文本 continue；completed/interrupted/blocked 不接管', () => {
  const over = classifyTurnEnd({ kind: 'error', error: { code: 'PI_AI_ERROR', message: SCREENSHOT_MSG } })
  assert.equal(over.action, 'handover')
  assert.equal(over.overflow, true)

  const mt = classifyTurnEnd({ kind: 'max-tokens' })
  assert.equal(mt.action, 'continue')
  assert.equal(mt.overflow, false)
  assert.equal(mt.code, 'MAX_TOKENS')
  assert.equal(mt.nativeContinue, false)
  assert.match(mt.advice, /回答被输出上限截断/)

  for (const kind of ['completed', 'forked', 'interrupted', 'blocked']) {
    const r = classifyTurnEnd({ kind })
    assert.equal(r.action, 'none', kind)
    assert.equal(r.overflow, false, kind)
  }
  const userAbort = classifyTurnEnd({ kind: 'aborted', reason: { kind: 'user' } })
  assert.equal(userAbort.action, 'none')
  assert.equal(userAbort.interruption, false)
  const otherAbort = classifyTurnEnd({ kind: 'aborted', reason: { kind: 'restart' } })
  assert.equal(otherAbort.action, 'none')
  assert.equal(otherAbort.interruption, true)
  assert.match(otherAbort.label, /被中止（restart）/)
})

test('shouldResetContinueStreak：正常收敛/用户接手清计数，中断/错误不清', () => {
  assert.equal(shouldResetContinueStreak({ kind: 'completed' }), true)
  assert.equal(shouldResetContinueStreak({ kind: 'forked' }), true)
  assert.equal(shouldResetContinueStreak({ kind: 'blocked' }), true)
  assert.equal(shouldResetContinueStreak({ kind: 'aborted', reason: { kind: 'user' } }), true)
  assert.equal(shouldResetContinueStreak({ kind: 'aborted', reason: { kind: 'restart' } }), false)
  assert.equal(shouldResetContinueStreak({ kind: 'error', error: { code: 'SERVER' } }), false)
  assert.equal(shouldResetContinueStreak({ kind: 'max-tokens' }), false)
  assert.equal(shouldResetContinueStreak({ kind: 'interrupted' }), false)
  assert.equal(shouldResetContinueStreak(null), false)
})

test('continueDelayMs：指数退避、尊重 providerRetryAfterMs、上限封顶、delayMs=0 立即', () => {
  assert.equal(continueDelayMs({}), 0)
  assert.equal(continueDelayMs({ delayMs: 0, attempt: 3 }), 0)
  assert.equal(continueDelayMs({ delayMs: 1500, attempt: 1 }), 1500)
  assert.equal(continueDelayMs({ delayMs: 1500, attempt: 2 }), 3000)
  assert.equal(continueDelayMs({ delayMs: 1500, attempt: 3 }), 6000)
  assert.equal(continueDelayMs({ delayMs: 1500, attempt: 30 }), MAX_CONTINUE_DELAY_MS)
  assert.equal(continueDelayMs({ delayMs: 500, attempt: 1, retryAfterMs: 4000 }), 4000)
  assert.equal(continueDelayMs({ delayMs: 5000, attempt: 2, retryAfterMs: 1000 }), 10000)
  // provider 给出的冷却时间不被普通退避上限（120s）截断，最多 24h（429 soft_rate 实测约 4.4 分钟）。
  assert.equal(continueDelayMs({ delayMs: 500, attempt: 1, retryAfterMs: 999999 }), 999999)
  assert.equal(continueDelayMs({ delayMs: 500, attempt: 1, retryAfterMs: MAX_RETRY_AFTER_MS + 5000 }), MAX_RETRY_AFTER_MS)
  assert.equal(continueDelayMs({ delayMs: -10, attempt: -1, retryAfterMs: -5 }), 0)
})

test('parseRetryDelayMs：解析 429 soft_rate 的「最早可于 … 再试」、Retry-After 与相对时间', () => {
  const now = Date.parse('2026-12-31T20:22:00.000Z')
  // 线上截图原文：最早可于 2026-12-31T20:26:31.113Z 再试（约 271.1 秒 + 1.5 秒缓冲）
  const real = '429: {"message":"[wb-cn-cooldown] 本地已暂停发送，未向上游重试。国内池该模型最早可于 2026-12-31T20:26:31.113Z 再试。建议先缩短上下文或降低并发。","type":"soft_rate","code":"soft_rate"}'
  const ms = parseRetryDelayMs(real, now)
  assert.equal(ms, 271113 + RETRY_AFTER_GRACE_MS)
  // 时刻已过去（迟到/重放）→ 不等待
  assert.equal(parseRetryDelayMs(real, Date.parse('2026-12-31T20:30:00.000Z')), null)
  // Retry-After 秒 / 毫秒 / 相对时间 / HTTP-date
  assert.equal(parseRetryDelayMs('429 Too Many Requests; Retry-After: 30', now), 30000)
  assert.equal(parseRetryDelayMs('retry-after-ms: 750', now), 750)
  assert.equal(parseRetryDelayMs('rate limited, try again in 2 minutes', now), 120000)
  assert.equal(parseRetryDelayMs('请 45 秒后再试', now), 45000)
  // HTTP-date 未列入支持范围：解析不了就返回 null（不误抓其中的数字）
  const httpDate = new Date(now + 90000).toUTCString()
  assert.equal(parseRetryDelayMs(`Retry-After: ${httpDate}`, now), null)
  assert.equal(parseRetryDelayMs('没有任何时间提示', now), null)
})

test('classifyTurnEnd：429 soft_rate 冷却归为 RATE_LIMIT 继续，并带出冷却等待时间', () => {
  const now = Date.now()
  const until = new Date(now + 4 * 60 * 1000 + 500).toISOString()
  const reason = {
    kind: 'error',
    error: {
      code: 'RATE_LIMIT',
      status: 429,
      message: `429: {"message":"[wb-cn-cooldown] 本地已暂停发送，未向上游重试。国内池该模型最早可于 ${until} 再试。建议先缩短上下文或降低并发。","type":"soft_rate","code":"soft_rate"}`,
    },
  }
  const cls = classifyTurnEnd(reason)
  assert.equal(cls.action, 'continue')
  assert.equal(cls.code, 'RATE_LIMIT')
  assert.equal(cls.nativeContinue, true)
  assert.ok(cls.retryAfterMs >= 240000 + RETRY_AFTER_GRACE_MS - 50)
  assert.ok(cls.retryAfterMs <= 240500 + RETRY_AFTER_GRACE_MS + 50)
  assert.match(cls.advice, /软限流/)
  // 即使原始 code 是 PI_AI_ERROR / UNKNOWN，仅凭 soft_rate 文案也能归到 RATE_LIMIT 且取到冷却时间
  const cls2 = classifyTurnEnd({ kind: 'error', error: { code: 'PI_AI_ERROR', message: `429: {"message":"[wb-cn-cooldown] 最早可于 ${until} 再试","type":"soft_rate","code":"soft_rate"}` } })
  assert.equal(cls2.code, 'RATE_LIMIT')
  assert.equal(cls2.action, 'continue')
  assert.ok(cls2.retryAfterMs >= 240000)
  // providerRetryAfterMs 与文本取较大值
  const cls3 = classifyTurnEnd({ kind: 'error', error: { code: 'RATE_LIMIT', message: `最早可于 ${until} 再试`, providerRetryAfterMs: 1000 } })
  assert.ok(cls3.retryAfterMs >= 240000 + RETRY_AFTER_GRACE_MS - 50)
})

test('429 线上事故原文：同时含「账号冷却至（次日）」和「该模型最早可于…再试（约5分钟后）」时，取明确的最早重试时刻而不是 22 小时后的账号冷却', () => {
  const now = Date.parse('2026-12-31T22:50:56.201Z')
  const accountUntil = '2027-01-01T20:55:10.000Z'
  const modelUntil = '2026-12-31T22:55:54.934Z'
  const message = `429: {"message":"[wb-cn-cooldown] 上游 6004：当前账号被限流，账号冷却至 ${accountUntil}。未向其他账号重放。国内池该模型最早可于 ${modelUntil} 再试。建议先缩短上下文或降低并发。","type":"soft_rate","code":"soft_rate"}`
  const ms = parseRetryDelayMs(message, now)
  assert.equal(ms, Date.parse(modelUntil) - now + RETRY_AFTER_GRACE_MS)
  assert.ok(ms < 10 * 60 * 1000)
  const cls = classifyTurnEnd({
    kind: 'error',
    error: { code: 'RATE_LIMIT', status: 429, providerRetryAfterMs: 300000, message },
  })
  assert.equal(cls.action, 'continue')
  assert.ok(cls.retryAfterMs >= 300000, `retryAfterMs=${cls.retryAfterMs}`)
  assert.ok(cls.retryAfterMs <= 305000, `retryAfterMs=${cls.retryAfterMs}`)
  assert.ok(cls.retryAfterMs < 3600000)
  // 没有「最早可于…再试」时，文案里的通用 ISO（账号冷却至次日）不应盖过 providerRetryAfterMs
  const onlyAccount = `429: {"message":"[wb-cn-cooldown] 当前账号被限流，账号冷却至 ${accountUntil}。未向其他账号重放。","type":"soft_rate","code":"soft_rate"}`
  const cls2 = classifyTurnEnd({
    kind: 'error',
    error: { code: 'RATE_LIMIT', status: 429, providerRetryAfterMs: 300000, message: onlyAccount },
  })
  assert.equal(cls2.retryAfterMs, 300000)
  // 没有 providerRetryAfterMs 时才退回文本里的通用 ISO 时刻（约 22 小时后，封顶 24 小时）。
  // 注意：classifyTurnEnd 内部用 Date.now()，这里必须用相对当前时间的未来时刻，否则用例会随时间流逝失效
  // （事故原文的固定时刻 2027-01-01T20:55:10Z 已过期，只用于上面显式传 now 的 parseRetryDelayMs 断言）。
  const futureAccountUntil = new Date(Date.now() + 22 * 3600 * 1000).toISOString()
  const onlyAccountFuture = `429: {"message":"[wb-cn-cooldown] 当前账号被限流，账号冷却至 ${futureAccountUntil}。未向其他账号重放。","type":"soft_rate","code":"soft_rate"}`
  const cls3 = classifyTurnEnd({ kind: 'error', error: { code: 'RATE_LIMIT', message: onlyAccountFuture } })
  assert.ok(cls3.retryAfterMs > 20 * 3600 * 1000, `retryAfterMs=${cls3.retryAfterMs}`)
  assert.ok(cls3.retryAfterMs <= 24 * 3600 * 1000, `retryAfterMs=${cls3.retryAfterMs}`)
})

test('continuePrompt：同会话【自动续跑】提示词带次数/原因/建议，并注入为自动文本', () => {
  const p = continuePrompt({
    sessionId: 'sess-x',
    attempt: 2,
    maxAttempts: 3,
    reasonLabel: '请求被限流（429 / RATE_LIMIT）',
    detail: '429 Too Many Requests',
    advice: '上游限流：按退避时间等待后自动继续。',
  })
  assert.match(p, /^【自动续跑】/)
  assert.match(p, /请求被限流/)
  assert.match(p, /同会话自动接续（第 2\/3 次）/)
  assert.match(p, /429 Too Many Requests/)
  assert.match(p, /上游限流：按退避时间等待后自动继续/)
  assert.match(p, /不要复述这段提示/)
  assert.match(p, /从中断处继续未完成的工作/)
  assert.doesNotMatch(p, /【超窗续跑/)
  assert.doesNotMatch(p, /新建会话交接/)
  assert.equal(isGeneratedText(p), true)

  const min = continuePrompt({ attempt: 1, maxAttempts: 3 })
  assert.match(min, /^【自动续跑】/)
  assert.match(min, /暂时性错误/)
  assert.match(min, /第 1\/3 次/)
  assert.match(min, /不要只回复“继续”/)
  assert.equal(isGeneratedText(min), true)
})
