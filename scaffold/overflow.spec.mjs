/**
 * scaffold/overflow.spec.mjs —— 纯函数离线回归：超窗识别 / 摘要 / 交接词。
 * 运行：node --test scaffold/overflow.spec.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  isContextOverflowFailure,
  classifyTurnEnd,
  isTopLevelSession,
  summarizeMessages,
  mergeTask,
  handoverPrompt,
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
