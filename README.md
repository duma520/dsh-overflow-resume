# 自动续跑（原超窗续跑，`@duma520/dsh-overflow-resume`）

> **一句话**：DSH 会话某轮失败时，插件会先看「错在哪」——能自己救的原会话自动继续（429/5xx/超时/断流/空响应/max-tokens），上下文真满了就换一个干净会话交接任务继续，只有鉴权、额度、配置这类必须人来处理的才停下并写清原因。
>
> **适合谁**：长时间跑编码任务、经常撞上 429 冷却或 422 上下文溢出、又不希望任务停在半路的 DSH 用户。
>
> **解决什么问题**：告别「本轮运行失败」后手动点继续 / 手动复制任务到新会话；告别 429 冷却期内反复重试把重试次数烧光；告别出错后不知道原因只能翻日志。

当前版本：**1.1.2**（2027-01-02）

---

## 目录

1. [零基础入门：它是什么、装在哪、怎么确认生效](#零基础入门它是什么装在哪怎么确认生效)
2. [功能说明：错误分类与动作](#功能说明错误分类与动作)
3. [真实场景操作示例](#真实场景操作示例)
4. [配置详解](#配置详解)
5. [工作原理（技术参考）](#工作原理技术参考)
6. [排错手册（按症状查）](#排错手册按症状查)
7. [FAQ（常见问题）](#faq常见问题)
8. [版本更新简介](#版本更新简介)
9. [已知限制与安全说明](#已知限制与安全说明)
10. [目录结构、开发与测试、贡献与许可](#目录结构开发与测试贡献与许可)

---

## 零基础入门：它是什么、装在哪、怎么确认生效

### 1.1 它是什么

一个 DSH（DeepSeek Harness）Host 插件。它不提供按钮，也不需要你记命令：它在后台监听每个**顶层会话**的「本轮结束」事件，读本轮结束的原因（`reason`），按下面的规则自动处理。

### 1.2 它装在哪

- 源码/安装目录：`G:\DSH\dsh-plugins\dsh-overflow-resume`
- 状态与日志（数据目录）：`%USERPROFILE%\.dsh\dsh-overflow-resume\`
  - `state.json`：去重、任务链、同会话继续计数、人工待处理清单、统计
  - `log.txt`：运行日志（超过 2MB 自动滚存为 `log.1.txt`）
- 可用环境变量 `DSH_OVERFLOW_RESUME_DIR` 或 `DSH_HOME` 改数据目录位置。

### 1.3 安装步骤（三步）

本机 `desktop` profile 已完成安装（`dependencies` 为 `link:G:/DSH/dsh-plugins/dsh-overflow-resume`，`dsh.profile.bundles` 含 `@duma520/dsh-overflow-resume`，`node_modules\@duma520\dsh-overflow-resume` 为 Junction）。换机器或新 profile 时：

1. 把插件目录放到本机（如 `G:\DSH\dsh-plugins\dsh-overflow-resume`）。
2. 编辑 `%USERPROFILE%\.dsh\profiles\<profile>\package.json`：`dependencies` 加 `"@duma520/dsh-overflow-resume": "link:G:/DSH/dsh-plugins/dsh-overflow-resume"`，`dsh.profile.bundles` 数组加 `"@duma520/dsh-overflow-resume"`；并在 `node_modules\@duma520\` 下建同名 Junction 指向插件目录。
3. **完全退出 DSH 再打开**（刷新页面不算）。

### 1.4 怎么确认真的生效

- 打开 `%USERPROFILE%\.dsh\dsh-overflow-resume\log.txt`，重启后应有一行：
  `... service started (v1.1.2, data=...)`
- 如果只看到更旧的版本号（如 `v1.1.0` / `v1.0.0`），说明 DSH 进程里还是旧代码，需要完全重启 DSH。
- 升级后首次遇到 429/5xx 时，日志里应出现 `detected recoverable failure for <会话id> ... scheduled auto-continue attempt 1/3 in <N>ms (retryAfter=...)`。

---

## 功能说明：错误分类与动作

监听 `session/event` 里的 `turn/end`。只处理**顶层会话**（`origin !== 'subagent'` 且 `delegationDepth <= 0`）；子智能体、用户手动中止、被分叉（forked）、被中断（interrupted）、被阻塞（blocked）一律不自动处理。

| 分类 | 错误码 / 触发条件 | 动作 |
|---|---|---|
| 上下文溢出 | 422、`CONTEXT_WINDOW_EXCEEDED`、`bili_gate_oversize_refusal_fallback`、`billion-context refused this request locally`、`context window exceeded`、`prompt is too long` 等（`code` 或 `message` 命中，支持嵌套 `error/cause/reason/details`） | **新建会话交接**：等 `delayMs` → 二次确认原会话不在运行 → 同 cwd 建新会话（沿用原 `agentPreset`）→ 投递「【超窗续跑 · 新会话接手】」交接词（原任务 + 最后进展 + 先核实工作区再续做） |
| max-tokens | `kind === 'max-tokens'`（输出达到上限） | **同会话文本继续**：发 `继续` 让模型接着写，不新建会话 |
| 暂时性错误 | `RATE_LIMIT`（含 429、`soft_rate`、`wb-cn-cooldown`、`本地已暂停发送`）、`SERVER`（5xx）、`TIMEOUT`、`TRANSPORT`、`NETWORK_ERROR`、`STREAM_CLOSED`、`EMPTY_RESPONSE`、`INVALID_TOOL_ARGUMENTS`、`MALFORMED_RESPONSE`、`PI_AI_ERROR`、`INVALID_RESPONSE`、`UNKNOWN`（未知码按可恢复兜底） | **同会话自动继续**：先尝试 DSH 原生「继续生成」，不可用/失败再回退为文本 `继续`；按次数指数退避；失败达 `maxContinueAttempts` 次后停止并记 `exhausted` |
| 需要人工 | `AUTH`、`INVALID_CREDENTIAL`、`MISSING_CREDENTIAL`、`NO_CREDENTIAL_STORE`、`ACCOUNT_SIGN_IN_REQUIRED`、`ACCOUNT_TOKEN_INVALID`、`QUOTA`、`ACCOUNT_QUOTA`、`CLIENT_UPGRADE_REQUIRED`、`CONTENT_REFUSED`、`INVALID_REQUEST`、`UNSUPPORTED_CONTENT`、`UNSUPPORTED_OPTION`、`UNSUPPORTED_REASONING_EFFORT`、`IMAGE_OFFLOAD_REQUIRED`、`FILES_API`、`REQUEST_EXTENSION`、`REQUEST_HEADERS`、`INVALID_PREPARED_CALL`、`INVALID_REPLAY_STATE`、`INVALID_CONFIG`、`INVALID_ADAPTER`、`DUPLICATE_ADAPTER`、`INVALID_DIRECTORY`、`DUPLICATE_DIRECTORY`、`INVALID_DISCOVERY`、`DUPLICATE_DISCOVERY`、`DISCOVERY_UNSUPPORTED`、`DISCOVERY_FAILED`、`NO_DISCOVERY`、`REGISTRATION_DISPOSED`、`NO_ADAPTER`、`INVALID_CATALOG`、`UNKNOWN_MODEL`、`MODEL_UNSUPPORTED`、`INVALID_MODEL_CONTEXT`、`INVALID_MODEL_INFO`、`INVALID_MODEL_MAX_TOKENS`、`INVALID_MODEL_REASONING`、`MODEL_SWITCH_COMPACTION_FAILED`、`ABORTED` | **不自动重试、不新建会话**：写 `state.manual[sid]` 与 `state.recent`（`status: 'needs_user'`），日志记 `manual action needed for <id>: <标题> — <详情>`；`advice` 给处理建议（补密钥/等额度/修配置/内容被拒后改写并手动发「继续」等） |

分类细节：

- `code` 为空或 `UNKNOWN`/`PI_AI_ERROR` 时会从 `message` 里推断错误码（如 `WB_...rate limit...` → `RATE_LIMIT`）。
- `aborted` 且 `reason.kind === 'user'` → 用户手动中止，不处理。
- 正常完成、分叉、被阻塞、用户中止 → **清空**该会话的连续失败计数（`continues[sid].count`），下次再出错重新从 1 开始。
- 未知错误码默认走「暂时性错误」自动继续（宁可多救一次，不直接停），但连续达到 `maxContinueAttempts` 后会停。

### 2.1 429 / 限流 / 冷却期（重点）

DSH 内置请求层只有短退避（默认 5 次、500ms→10s），但网关软限流（`soft_rate` / `wb-cn-cooldown`）给的是**绝对冷却时刻**，例如：

```
429: {"message":"[wb-cn-cooldown] 本地已暂停发送，未向上游重试。国内池该模型最早可于 2026-12-31T20:26:31.113Z 再试。建议先缩短上下文或降低并发。","type":"soft_rate","code":"soft_rate"}
```

插件会：

1. 把 `soft_rate` / `wb-cn-cooldown` / `本地已暂停发送` / `cooldown` 识别为 `RATE_LIMIT`（即使 `code` 是 `PI_AI_ERROR` 或没有码）。
2. 从**完整错误信息**（不截断到 240 字）中解析等待时长 `retryAfterMs`：
   - **明确与重试绑定的时刻优先**：`最早可于 2026-12-31T20:26:31.113Z 再试`（也支持本地时间格式）→ 距现在的毫秒数 + 1500ms 缓冲；已过期则不加等待。
   - `Retry-After: 30`（秒，可带 `s/秒/m/分钟/h/小时` 单位）、`retry-after-ms: 750`、`try again in 2 minutes`、`请 45 秒后再试`、`wait 5s` 等相对写法。
   - 只有文本里出现了 `最早可于 … 再试`、`Retry-After`、`try again in …` 这类**明确重试信息**时，才与 DSH 传入的 `providerRetryAfterMs` / `retryAfterMs` 取较大值。
   - **1.1.1 修复**：一条 429 里同时出现 `当前账号被限流，账号冷却至 2027-01-01T20:55:10.000Z`（约 22 小时后）和 `国内池该模型最早可于 2026-12-31T22:55:54.934Z 再试`（约 5 分钟后）时，只认「最早可于 … 再试」的 5 分钟，不再被账号冷却的 22 小时盖掉；文本里只有通用的 `账号冷却至 …` 时刻时，优先信 `providerRetryAfterMs`，没有它才退回该时刻。
   - 上限 24 小时（`MAX_RETRY_AFTER_MS = 86400000`）；**不会再被普通退避的 120 秒上限截断**。
   - 不支持 HTTP-date 格式（`Retry-After: Wed, 21 Oct 2026 ...`）——解析不到时退回指数退避。
3. 调度等待：`wait = max(基础退避（delayMs×2^(attempt-1)，封顶 120s）, retryAfterMs)`。等待期间**不发起任何请求**，也不增加已用次数。
4. 把等待计划落盘（`continues[sid].pendingUntil` + `pendingClass`），**DSH 重启后启动时自动重新排期**（等待剩余时间，最少 1 秒），不丢冷却中的续跑。
5. 等待到点后二次确认会话不在运行 → 执行原生「继续生成」（不行回退文本 `继续`）→ 成功才 `count += 1`，清掉 pending 标记。

如果同一会话在冷却期间开始了新一轮（`turn/start`），旧的定时器与 pending 标记会被取消清除，避免重复续跑。

### 2.2 同会话自动继续的投递方式

- 优先 DSH 原生继续：`sessionController.prompt(sessionId, { mode: 'queue', content: [] })`（空内容）——由宿主根据上一轮失败/截断状态续跑当前回合，不追加用户消息污染上下文，也不与用户已打完的草稿冲突；投递后宿主立即返回，插件再等约 800ms 看会话是否仍停在失败态（未启动则视为原生不可用）。
- 回退：文本 `继续`（`mode: 'queue'`，`content: [{type:'text', text:'继续'}]`）。
- 投递失败会最多重试 4 次（间隔为 `retryBase × 2^(n-1)`，`retryBase = min(delayMs, 1000)`，即默认 1000ms→2s→4s），全部失败记 `continue_failed` 并停止（不会无限刷屏）。
- 达到 `maxContinueAttempts` 后记 `exhausted` 并停止，等用户手动处理；用户手动发消息后正常完成一轮即清零计数。

### 2.3 与排号叫号（`@duma520/dsh-queue`）的协同

- 全局桥：`globalThis[Symbol.for('duma520.dshOverflowResume')]`，版本 2，提供 `handleOverflow(sessionId, reason)` 与 `cooldownWaitMs(reason)`。
- 排号叫号管理的会话（`ownsSession(sid) === true`）：本插件不抢，不新建也不继续；该会话的溢出/新建交给排号插件按自己的规则处理。
- 非排号会话的溢出：排号插件可以调 `handleOverflow` 委托给本插件，避免两个插件各建一个新会话。
- 非溢出错误由排号插件在自己的 `autoRecoverOnTurnEnd` 里重挂同一会话；0.10.1 起它会先调用 `cooldownWaitMs(reason)`，把 429 冷却时长加到下次重试的延迟上，冷却期内不再反复触发 429 把自动续跑次数烧光。若本插件未加载，排号回退到旧延迟行为。

---

## 真实场景操作示例

### 场景 A：普通会话撞上 422 上下文溢出

1. 继续工作，直到出现「本轮运行失败」且信息含 `CONTEXT_WINDOW_EXCEEDED` / `prompt is too long` / `bili_gate_oversize...`。
2. 约 1.5 秒后（`delayMs`），会话列表出现一个新会话，cwd 与原会话相同。
3. 新会话第一条消息是 `【超窗续跑 · 新会话接手】……`，包含原任务、最后进展、以及「先核实工作区现状再继续」的要求。
4. 旧会话保留为只读参考；不要再在旧会话手动重试。

日志样子：

```
detected overflow for session-xxxx (CONTEXT_WINDOW_EXCEEDED): scheduled attempt 1/3 in 1500ms
creating continuation for session-xxxx: attempt 1/3 cwd=G:\some\project
continued session-xxxx -> session-yyyy (attempt 1/3, cwd=G:\some\project)
```

### 场景 B：会话撞上 429 或 429 soft_rate 冷却

1. 出现「本轮运行失败 429: ...最早可于 ...Z 再试」。
2. 不需要你点继续：插件在日志写下 `scheduled auto-continue attempt 1/3 in 240000ms (retryAfter=241500)`。
3. 等待期间不再请求，不会继续撞 429；到点后原会话自动继续（原生继续或无消息的 `继续`）。
4. 如果等待期间你手动发消息或 DSH 重启：手动接管会取消等待；重启后等待计划从 `state.json` 恢复并继续等剩余时间。

### 场景 C：鉴权失败 / 额度用尽 / 配置错误

1. 出现 `AUTH` / `QUOTA` / `INVALID_CONFIG` 等错误。
2. 插件不会自动重试、也不会新建会话，日志写 `manual action needed for <会话id>: <标题> — <详情>`。
3. 打开 `state.json` 的 `manual[sid]`：`label`、`code`、`message`、`advice`（例如「请重新登录对应账号或更新 API Key，然后在原会话发送继续」）。
4. 处理完凭证/额度后，在原会话发送「继续」即可。

### 场景 D：排号叫号里的会话撞上 429

- 排号会话由排号插件接管：本轮因 `出错（RATE_LIMIT）` 结束后，排号插件在自己的日志写 `auto-enroll ... next caller in Xms ... (cooldown <ms>ms)`，等冷却结束才重新挂号；次数按 `autoRecoverMaxAttempts` 计。本插件不抢。

---

## 配置详解

### 4.1 配置放在哪

所有字段均为 volatile（面板修改即时生效；手改 `cordis.patch.yml` 后需重启 DSH）。在 profile 的 `cordis.patch.yml` 中给 `@duma520/dsh-overflow-resume` 插件条目加 `config`，或在插件配置界面修改。默认值即推荐值，一般无需改。

### 4.2 字段表

| 字段 | 类型 | 默认 | 取值范围 | 含义 | 什么时候改 |
|---|---|---|---|---|---|
| `enabled` | boolean | `true` | true/false | 总开关；关闭后不新建、不继续、不恢复冷却计划；排号会话回退给排号处理 | 想完全手动控制时关掉 |
| `maxChainAttempts` | number | `3` | 0–20 | 同一任务链最多自动新建会话次数；0=不新建 | 需要更多次续用时调大；想禁止换会话设 0 |
| `maxContinueAttempts` | number | `3` | 0–20 | 同一会话同一段连续失败最多自动继续次数；0=关闭同会话继续 | 长任务频繁临时出错时调大；防配额消耗调小 |
| `delayMs` | number | `1500` | 0–30000 | 基础延迟（毫秒）：溢出新建前等待；同会话继续的退避基数 | 想更快反应调小；不想太急调大 |
| `maxTaskChars` | number | `1400` | 100–20000 | 交接给新会话的「原任务」最大字符数 | 任务描述很长需要完整交接时调大 |
| `maxProgressChars` | number | `1200` | 100–20000 | 交接的「最后进展」最大字符数 | 进展很长时调大 |
| `maxUserMessages` | number | `3` | 1–10 | 提取原任务时取最近几条真实用户消息 | 任务跨多轮指令时调大 |

改错会怎样：类型不对/超范围会被 `readConfig` 夹到边界或回退默认（如 `maxContinueAttempts` 负数会被当 0）；布尔值必须写真 `true`/`false`。改坏后删掉覆盖项重启即可恢复默认。

### 4.3 配置示例

```yaml
# cordis.patch.yml 示意（按你 profile 里实际条目结构合并，不要整文件覆盖）
- id: '@duma520/dsh-overflow-resume'
  config:
    enabled: true
    maxChainAttempts: 5
    maxContinueAttempts: 3
    delayMs: 1500
```

### 4.4 怎么确认配置真的生效

看下一次 `detected recoverable failure ... scheduled auto-continue attempt 1/3 in <N>ms` 日志里的次数上限、延迟；或看 `state.json` 的 `continues[sid].count` 与 `maxAttempts`。

---

## 工作原理（技术参考）

### 5.1 模块划分

| 文件 | 职责 |
|---|---|
| `lib/index.js` | 插件入口：导出 `name`、`Config` Schema（6 字段）、`apply(ctx, config)`；创建服务并挂 `ctx.effect` 清理 |
| `lib/service.js`（约 1140 行） | 核心服务：读配置、状态持久化、监听 `session/event`、分类调度、新建会话交接、同会话继续、冷却落盘恢复、全局协同桥 |
| `lib/overflow.js`（约 660 行） | 纯函数库：超窗/错误分类 `classifyTurnEnd`、错误码归一化与推断、`parseRetryDelayMs`、`continueDelayMs`、`summarizeMessages`、`handoverPrompt`、`isTopLevelSession`、续跑计数重置判断 |
| `lib/paths.js` | 数据目录解析（`DSH_OVERFLOW_RESUME_DIR` > `DSH_HOME` > `~/.dsh`）、原子写 JSON、追加滚动日志 |
| `scaffold/overflow.spec.mjs` | 纯函数回归（识别、摘要、交接词、错误分类、延迟解析） |
| `scaffold/service.spec.mjs` | 服务级回归（模拟 host：create/prompt/retry/去重/429 冷却/重启恢复/排号协同） |

### 5.2 一次失败的处理流程

```
session/event(turn/start)  → 取消该会话待执行的继续/交接定时器，清理 pending 冷却标记
session/event(turn/end)    → 取 reason = event.data?.reason ?? event.reason
  → classifyTurnEnd(reason) 得到 { action, code, label, detail, advice, overflow, nativeContinue, retryAfterMs }
  → action === 'handover'  → handleOverflow()   （仅顶层会话；延迟、去重、建会话、交接）
  → action === 'continue'  → handleRecovery()   （仅顶层会话；非排号占有；延迟/冷却、原生继续优先、失败回退文本、重试 4 次）
  → action === 'manual'    → recordManual()     （记录 manual + needs_user，不重试）
  → 其余忽略
```

服务还监听 `turn/start`：若会话重新开始，取消已有定时器并清 pending 标记。

### 5.3 投递与去重

- `sessions.get(sid)` 读会话；`isSessionRunning(sid)` 查状态，若已重新运行则跳过。
- 建会话：`agents.create({ meta: { cwd, agentPreset }, setup: presets.mount })`；`agents` 服务未就绪时最多重试 6 次（300ms×2^n，封顶 3s）。建好后 `promptSession(newSid, handover, { retries: 4 })` 投递交接词；投递失败记 `handed_over`+`delivery_failed` 状态并记录，不再重复建。
- 去重键：`state.handled[sid]`（旧会话→新会话）；任务链 `state.chains[chainRoot]`，attempt 上限 `maxChainAttempts`。新会话若再超窗，继承原任务/进展与原链计数。
- 每次状态变更 `writeJsonAtomic`（同目录临时文件+重命名），写失败只记日志不抛错。

### 5.4 `state.json` 字段

```jsonc
{
  "version": 2,
  "handled": { "<旧会话id>": { "newSid": "...", "at": 0, "chainRoot": "...", "attempt": 1, "status": "handed_over", "reasonLabel": "..." } },
  "chains": { "<chainRoot>": { "attempt": 1, "lastSessionId": "...", "updatedAt": 0 } },
  "continuations": { "<新会话id>": { "fromSessionId": "...", "chainRoot": "...", "attempt": 1, "task": "...", "progress": "...", "cwd": "...", "presetId": "...", "createdAt": 0 } },
  "continues": { "<会话id>": { "count": 2, "lastCode": "RATE_LIMIT", "lastStatus": "continued", "updatedAt": 0, "pendingUntil": 1767..., "pendingClass": { "label": "...", "detail": "...", "code": "RATE_LIMIT", "advice": "...", "nativeContinue": true, "retryAfterMs": 240000 } } },
  "manual": { "<会话id>": { "at": 0, "label": "...", "code": "AUTH", "message": "...", "advice": "..." } },
  "stats": { "detected": 0, "created": 0, "failed": 0, "skipped": 0, "continued": 0, "manual": 0 },
  "recent": [ /* 最近 50 条事件，带 status / at / sourceSessionId / newSessionId / code / label / detail 等 */ ]
}
```

- `continues[sid].count`：同一段连续失败里已经成功继续的次数；正常完成/用户接手后清零并删条目。等待期间（`pendingUntil` > 当前时间）不计次。
- `manual`：每个会话保留最近一次需要人工的记录；手动处理成功并正常完成一轮后会被清掉（或新错误覆盖）。
- `version` 为 2；旧版（1.0.0，`version` 1）的 `handled/chains/continuations/stats/recent` 结构兼容保留，读取时 `normalizeState` 补齐默认字段。

### 5.5 日志格式

文件 `%USERPROFILE%\.dsh\dsh-overflow-resume\log.txt`，每行 `UTC时间 + 消息`。常见行：

```
service started (v1.1.2, data=C:\Users\...\dsh-overflow-resume)
detected overflow for <sid> (<detail>): scheduled attempt 1/3 in 1500ms
creating continuation for <sid>: attempt 1/3 cwd=<cwd>
continued <sid> -> <newSid> (attempt 1/3, cwd=<cwd>)
detected recoverable failure for <sid> (<label>; code=<code>): scheduled auto-continue attempt 1/3 in 240000ms (retryAfter=241500)
restored pending auto-continue for <sid> (<label>; code=RATE_LIMIT): attempt 1/3 in <N>ms
auto-continued <sid> (attempt 1/3, code=RATE_LIMIT, via=native|text)
auto-continue exhausted for <sid>: 3/3 attempts already used
manual action needed for <sid>: 认证失败（AUTH） — <详情>
auto-continue canceled for <sid>: a new turn started
```

### 5.6 性能与边界

- 纯事件驱动，无轮询；单实例 `setTimeout` 定时器，卸载时 `dispose` 全部清理。
- 状态文件很小（几十 KB 量级），每次变更同步原子写；日志超过 2MB 滚存一份。
- 不做的事情：不拦截/修改模型请求，不重发旧请求；不处理子智能体；不替你解决凭证/额度/内容拒绝；不读取或外发你的代码内容（交接词与原任务摘要只在本机 `state.json`/日志记录）。

---

## 排错手册（按症状查）

| 现象 | 可能原因 | 解决 |
|---|---|---|
| 日志最后仍是 `service started (v1.1.1)` 或更旧，429 后没有自动继续 | DSH 进程还是旧代码 | 完全退出并重新打开 DSH；确认日志出现 `v1.1.2` |
| 日志出现 `state probe failed for <sid>: Cannot read properties of undefined (reading 'throwIfAborted')` 或 `apply` 报 `Invalid effect` | 插件版本 < 1.1.2，不兼容 DSH 0.4.1 的 `sessionController.state(request, signal)` 与 Cordis effect 校验 | 升级到 1.1.2 并完全重启 DSH；1.1.2 起 state 调用带 2 秒超时的 `AbortSignal`，`apply` 不再返回值 |
| 429 日志里 `scheduled auto-continue ... in 79455233ms` 这种十几小时的等待，而错误原文写着「国内池该模型最早可于 <约5分钟后> 再试」 | 1.1.0 及更早把文案里所有 ISO 时刻取最大值，账号冷却至次日把模型最早重试时刻盖掉了 | 升级到 1.1.1 并完全重启 DSH；1.1.1 只取「最早可于 … 再试」的明确时刻与 `providerRetryAfterMs` 的较大值 |
| 429 后切了模型、发「继续」还是立刻失败，但日志里没有新的 429 请求 | 会话的排号票 A0xx 处于「等待」且 `freezeArmed`，排号插件把这次「继续」拒成 `blocked`（根本没发到模型）；或 `maxContinueAttempts` 已用完 | 看排号日志是否有 `freeze: reject step for waiting <票号>`；等排到自己被叫号，或在排号面板退掉该票后再手动发「继续」。本插件只在错误确实是 429 等请求失败时记 429 |
| 出现 429 后没有任何自动继续日志 | 错误码被判为人工类？或会话是排号占有？或 `enabled=false`？或已达到 `maxContinueAttempts` | 搜 `manual action needed`、`skipped_queue`、`exhausted`、`auto-continue disabled` |
| 429 后等了几分钟仍显示失败 | 文案里的冷却时刻还没到（最长 24h）；或文案是本地时间但没被解析到 | 看日志 `scheduled ... in <N>ms (retryAfter=...)`；如确实很久，先缩短上下文、降低并发；到点会自动继续 |
| 429 冷却期间被反复重试、次数很快耗尽 | 是排号叫号插件在重挂会话，且 queue < 0.10.1 或未加载本插件 | 升级 `@duma520/dsh-queue` 到 0.10.1+ 并重启 DSH；排号日志应带 `(cooldown <ms>ms)` |
| DSH 重启后冷却中的自动继续丢了 | 旧版无持久化；或会话已不再处于失败态 | 1.1.0 会从 `state.json` 的 `continues[sid].pendingUntil` 恢复；若会话已被你手动继续或状态变了，则属于正常取消 |
| 一直 `auto-continued` 后仍失败，最后 `exhausted` | 上游持续异常，或模型/内容问题被归为可重试 | 看 `state.recent` 的 `label/code/detail`；必要时调大 `maxContinueAttempts` 或手动处理后发「继续」 |
| 鉴权/额度错误没有自动继续 | 属于必须人工的错误，按设计不重试 | 看 `state.manual[sid].advice`，处理后手动在原会话发「继续」 |
| 上下文溢出后没建新会话 | 该会话被排号插件管理（不抢）、或已达 `maxChainAttempts`、或 `enabled=false`、或两次检查间会话又运行了 | 搜日志 `skipped_queue` / `exhausted` / `auto-continue disabled` / `session is running again` |
| `manual` 里记录有些中文/字段乱码 | 用 PowerShell `Get-Content` 以错误编码读 UTF-8 文件 | 用 `node -e "console.log(require('fs').readFileSync(...,'utf8'))"` 或支持 UTF-8 的编辑器查看 |
| 升级后插件完全没加载 | profile `package.json` 两处登记缺失、Junction 丢失或语法错误 | 检查 `node_modules\@duma520\dsh-overflow-resume\package.json` 可读且版本 1.1.2；`node --check lib/service.js`；重启后看日志 |
| 日志里出现 `handoff failed ... agents.create unavailable after retries` | DSH `agents` 服务尚未就绪或异常 | 稍等重试；重启 DSH；若仍失败查 DSH 自身日志 |

日志与状态路径：`C:\Users\duma520\.dsh\dsh-overflow-resume\log.txt`、`state.json`。

---

## FAQ（常见问题）

1. **它和 DSH 自带的自动续跑有什么区别？** DSH 自带的 `dsh-session-auto-resume` 只处理 Host 重启导致的中断（未结束/被中断的回合）；本插件处理**进程存活时**的本轮失败（422/429/5xx/超时/空响应/max-tokens 等）。
2. **它和排号叫号插件的自动续跑冲突吗？** 不冲突：排号占有的会话本插件不抢；非排号会话的溢出可被排号委托给本插件；非溢出错误的同会话重挂由排号做，并 0.10.1 起参考本插件的冷却解析。
3. **为什么 429 不是马上重试，而要等？** `soft_rate`/`wb-cn-cooldown` 是网关在冷却期直接拒绝（「本地已暂停发送，未向上游重试」），立刻重试只会继续撞 429 并浪费次数。等文案给的最早可重试时刻是最稳的。
4. **429 冷却最多等多久？** 24 小时；解析不到时间则用指数退避（默认 1.5s、3s、6s 级别）。普通退避封顶 120s，但冷却时长不受这个上限约束。1.1.1 起，文案同时给出「账号冷却至 <更晚时刻>」和「该模型最早可于 <更早时刻> 再试」时，按后者（以及 DSH 的 `providerRetryAfterMs`）等。
5. **怎么知道它睡多久？** 日志里 `scheduled auto-continue attempt x/y in Nms (retryAfter=M)`；`state.json` 的 `continues[sid].pendingUntil` 是预计继续的时间戳（毫秒）。
6. **为什么 my session 没被处理？** 看它是否是子智能体（`origin: subagent`）、是否被排号占有、是否用户手动中止、以及是否 `enabled=false`。
7. **连续失败计数什么时候清零？** 本轮正常完成、被分叉、被阻塞或用户中止后清零；用户手动发消息得到一轮正常完成后也清零。
8. **max-tokens 会新建会话吗？** 不会：只发 `继续` 文本继续生成；达到 `maxContinueAttempts` 停止。
9. **默认 `maxContinueAttempts=3`，会不会太容易停？** 足够覆盖常见瞬时抖动；若上游长时间异常，多试无益。可在配置面板调大（0–20），或在 `manual`/`recent` 里看原因。
10. **它会上传我的代码或对话吗？** 不会：它只在本机读写 `state.json`、`log.txt`，把原任务摘要放进交接词发给同一 DSH 内的新会话。
11. **升级后要不要清理旧 `state.json`？** 不需要：1.1.0 兼容旧版字段，自动补默认值；若想重置统计可手动删除 `state.json`（会丢失去重记录，旧会话可能被再处理）。
12. **重启 DSH 后正在等待的冷却会继续吗？** 会（1.1.0）：启动时 `restorePendingContinues` 扫描 `pendingUntil` 未过期且次数未满的条目重新排期；过期则清理并放弃。
13. **如何关闭自动处理？** 在插件配置里把 `enabled` 设为 `false`，或 `maxContinueAttempts=0`（关同会话继续）、`maxChainAttempts=0`（关新建会话）。
14. **配置面板里改了立刻生效吗？** 全部 volatile，面板改了即时生效；手改 `cordis.patch.yml` 后需重启 DSH。
15. **在哪看过去发生了什么？** `log.txt`（滚动）与 `state.json` 的 `recent`（最近 50 条）、`manual`（待人工）、`continues`（继续次数/等待）。

---

## 版本更新简介

| 版本 | 日期 | 一句话变更 |
|---|---|---|
| 1.0.0 | 2026-12-29 | 首版：上下文溢出（422 等）自动新建会话交接任务；与排号叫号协同 |
| 1.1.0 | 2027-01-01 | 全错误码恢复：429/5xx/超时/断流/空响应/工具参数无效等在原会话自动继续（原生继续优先），429 解析冷却时刻并等待、等待计划落盘可跨重启恢复；max-tokens 文本继续；鉴权/额度/配置/内容拒绝等记录为待人工并给建议；排号插件配合冷却延迟 |
| 1.1.1 | 2027-01-01 | 修复 429 冷却解析：错误里同时含「账号冷却至（约 22 小时后）」和「该模型最早可于 … 再试（约 5 分钟后）」时，取明确的最早重试时刻与 `providerRetryAfterMs` 的较大值，不再误等 22 小时 |
| 1.1.2 | 2027-01-02 | 适配 DSH 0.4.1：`apply` 不再返回 service 对象（Cordis 把返回值当 effect，返回普通对象抛 `Invalid effect` 导致整个插件加载失败）；`sessionController.state` 调用补传 `AbortSignal`（否则抛 `Cannot read properties of undefined (reading 'throwIfAborted')`，状态探测失败、续跑判定失灵）；回归补强 signal 必填校验并修掉一条日期敏感用例 |

---

## 已知限制与安全说明

- 只处理 `turn/end` 里 `kind === 'error'`（或带 `error` 字段的非 aborted 结束）以及 `max-tokens`；被中断（`interrupted`）、被阻塞（`blocked`）、用户中止、分叉不处理。
- 网络/网关返回的冷却文案是自由文本：ISO 带时区时间、常见中英文相对写法可解析；HTTP-date 格式不支持，解析失败会退回指数退避（可能仍撞冷却，但受次数上限保护）。
- 未知错误码按可重试处理，靠次数上限兜底，不保证对所有错误都正确。
- 自动继续只是代你发「继续」，模型是否真正推进取决于任务本身与模型输出；不会修改或补全你的提示词内容。
- 数据仅存本机数据目录；`log.txt` 与 `state.json` 可能含错误信息片段与任务摘要，注意共享机器上的目录权限；不要将其提交到公开仓库（`.gitignore` 已忽略）。
- 未做真实模型故障注入测试：回归为离线模拟（37 项），真实环境需重启 DSH 加载后观察日志；1.1.1 的修复用 2026-12-31T22:50:56Z 的真实 429 错误原文做了回放级单测。

---

## 目录结构、开发与测试、贡献与许可

### 10.1 仓库目录

```
dsh-overflow-resume/
├─ package.json          # 包元数据、scripts（typecheck/test）
├─ cordis.patch.yml      # DSH bundle 声明
├─ icon.svg
├─ LICENSE               # MIT
├─ README.md / INSTALL.txt / 软件升级迭代记录.md
├─ locale/{zh,en}.json
├─ lib/
│  ├─ index.js           # 入口与 Config Schema
│  ├─ service.js         # 核心服务（监听/调度/新建/继续/冷却恢复/协同桥）
│  ├─ overflow.js        # 纯函数：分类、延迟解析、摘要、交接词
│  └─ paths.js           # 路径与原子写、日志滚动
├─ scaffold/
│  ├─ overflow.spec.mjs  # 离线单测
│  └─ service.spec.mjs   # 服务级模拟测试
└─ version/              # 历史备份（不进 Release zip）
```

### 10.2 开发与回归命令

```powershell
# 语法检查（lib 四个模块 + 两份测试脚本）
node --check lib/index.js; node --check lib/service.js; node --check lib/overflow.js; node --check lib/paths.js
node --check scaffold/overflow.spec.mjs; node --check scaffold/service.spec.mjs

# 离线回归（node:test；不依赖真实 DSH / 模型，不会创建真实会话）
node --test --test-reporter=tap scaffold/overflow.spec.mjs scaffold/service.spec.mjs
```

本版基线：**36/36 通过**（约 5 秒；含 429 冷却等待、重启恢复等新用例）。排号插件 `@duma520/dsh-queue` 回归基线 **69/69 通过**（`node scaffold/test_queue.mjs`）。

### 10.3 修改代码时注意

- 新增错误码归类时改 `lib/overflow.js` 的 `MANUAL_CODES` / `TRANSIENT_INFO` / `NATIVE_CONTINUE_CODES`，并在 `scaffold/overflow.spec.mjs` 加用例。
- 新增配置字段时同步更新 `lib/index.js` Schema、`DEFAULTS`、`readConfig` 边界，以及 `README` 字段表。
- 状态结构变更必须兼容读取旧 `state.json`（`normalizeState`），并同步 `version/` 备份与本记录。
- 每次发版跑完整回归；改版本号三处一致（`package.json`、`lib/service.js` 的 `PLUGIN_VERSION`、README 版本表与本记录）。

### 10.4 贡献与许可

- 许可证：MIT（见 [LICENSE](LICENSE)）。
- 仓库：https://github.com/duma520/dsh-overflow-resume
- 贡献：欢迎提 Issue / PR；改动请附回归结果与版本说明。
