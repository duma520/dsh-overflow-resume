/**
 * lib/overflow.js —— 纯函数：超窗识别、会话摘要与交接提示词。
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

/**
 * 分类一次 turn/end reason。
 * @returns {{overflow: boolean, interruption: boolean, label: string, detail: string}}
 */
export function classifyTurnEnd(reason) {
  const kind = reason?.kind
  if (kind === 'completed') return { overflow: false, interruption: false, label: '正常完成', detail: '' }
  if (kind === 'forked') return { overflow: false, interruption: false, label: '分叉', detail: '' }
  if (kind === 'max-tokens') {
    return { overflow: false, interruption: true, label: '输出达到 max-tokens 上限（非上下文溢出）', detail: 'max-tokens' }
  }
  const hasError = kind === 'error' || reason?.error !== undefined
  if (hasError && kind !== 'aborted') {
    const raw = reason?.error
    const err = typeof raw === 'string' ? { message: raw } : (raw ?? {})
    const code = String(err.code ?? '').trim()
    const msg = normText(typeof err.message === 'string' ? err.message : err.message == null ? '' : JSON.stringify(err.message)).slice(0, 240)
    if (isContextOverflowFailure(err) || isContextOverflowFailure(reason)) {
      return {
        overflow: true,
        interruption: true,
        label: '上下文窗口溢出（422 / 超窗）',
        detail: code || msg,
      }
    }
    return {
      overflow: false,
      interruption: true,
      label: code ? `出错（${code}）` : '出错',
      detail: msg || code,
    }
  }
  if (kind === 'interrupted') return { overflow: false, interruption: true, label: '被中断', detail: '' }
  if (kind === 'blocked') return { overflow: false, interruption: true, label: '被阻塞', detail: '' }
  if (kind === 'aborted') {
    const cause = reason?.reason?.kind
    if (cause === 'user') return { overflow: false, interruption: false, label: '用户手动中止', detail: 'user' }
    return { overflow: false, interruption: true, label: `被中止（${cause || '未知原因'}）`, detail: String(cause || '') }
  }
  return { overflow: false, interruption: false, label: String(kind || '未知'), detail: '' }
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
