# 超窗续跑（@duma520/dsh-overflow-resume）

> **一句话**：DSH 会话因为上下文窗口装满而报 422 / `CONTEXT_WINDOW_EXCEEDED` 时，自动在原工作区新建一个会话，把「原任务 + 最后进展」交接过去继续干。
>
> **适合谁**：经常把单个会话聊到几十万字、遇到 `bili_gate_oversize_refusal_fallback` / `billion-context refused this request locally` / `context window exceeded` 后只能手工复制任务另开会话的人。
>
> **解决什么问题**：旧会话的上下文已经超过模型窗口，再重试 100 次也是同一个 422；本插件不再依赖旧会话，而是换一条新会话从工作区现状继续，并防止同一任务链无限新建会话。

---

## 目录

- [一、零基础入门：它是什么、装在哪、怎么确认生效](#一零基础入门它是什么装在哪怎么确认生效)
- [二、功能说明：什么时候触发、具体做什么、不做什么](#二功能说明什么时候触发具体做什么不做什么)
- [三、三个真实场景](#三三个真实场景)
- [四、配置详解](#四配置详解)
- [五、工作原理（技术参考）](#五工作原理技术参考)
- [六、排错手册（按症状查）](#六排错手册按症状查)
- [七、FAQ（常见问题）](#七faq常见问题)
- [八、版本更新简介](#八版本更新简介)
- [九、已知限制与安全说明](#九已知限制与安全说明)
- [十、目录结构、开发与测试、贡献与许可](#十目录结构开发与测试贡献与许可)

---

## 一、零基础入门：它是什么、装在哪、怎么确认生效

### 1.1 它是什么

DSH 的一个 Host 插件（`@duma520/dsh-overflow-resume`，当前版本 `1.0.0`）。它没有自己的按钮、菜单或工具——装好并启用后**自动生效**：

1. 它在后台监听每个顶层会话的 `turn/end` 事件。
2. 如果这一轮结束的原因是**上下文窗口溢出**（常见就是截图里那种 422：`bili_gate_oversize_refusal_fallback`、`billion-context refused this request locally`、`exceeds the model context window`、`start a fresh session` 等），它就记一笔账。
3. 等 `delayMs`（默认 1.5 秒）后，在**原会话的工作目录（cwd）**、尽量沿用**原 agent preset**，通过 DSH 的 `agents.create` 新建一个会话，再给新会话投递一份「交接提示词」（原任务 + 最后进展 + 要求先核实工作区现状再续跑）。
4. 新会话自己开始执行；旧会话不动，也不删它的历史记录。你会在 DSH 会话列表里看到一个新会话自动出现并开始工作。

它和排号插件 `@duma520/dsh-queue`（≥ `0.8.1`）是协同关系：**排号中的会话仍由排号插件负责**（排号插件会新建会话并挂回队列），本插件不抢；非排号会话则由本插件接管，避免同一轮 422 两边各建一个新会话。

### 1.2 它装在哪

这是一个「profile 级」插件。以本机为例：

- 插件代码目录：`G:\DSH\dsh-plugins\dsh-overflow-resume`
- 当前生效的 profile：`desktop`（`C:\Users\duma520\.dsh\profiles\desktop`）
- 运行期数据目录：`C:\Users\duma520\.dsh\dsh-overflow-resume\`
  - `log.txt`：启动、识别、创建、交接、失败日志（超过 2MB 自动滚动成 `log.1.txt`）
  - `state.json`：去重与任务链账本（详见第五节）

> 换一台机器时，`<用户目录>` 可能是 `C:\Users\你的用户名`，profile 可能是 `desktop` / `web` / `default` 等。先按 1.3 第 1 步确认当前运行的 profile，下面都用 `<profile>` 代替。

### 1.3 安装步骤（三步）

#### 第 1 步：确认当前 profile

PowerShell 里看正在运行的 DSH 进程命令行，出现 `\.dsh\profiles\desktop\` 就是 `desktop`：

```powershell
Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Select-Object ProcessId, CommandLine |
  Where-Object { $_.CommandLine -like '*dsh*' }
```

看不到就打开 DSH 的「设置 / 关于」看当前 profile，或看 `%USERPROFILE%\.dsh\profiles\` 下哪个目录最近在更新。**装错 profile 会出现「文件都在、插件却不生效」。**

#### 第 2 步：把插件放进本机

- **方式 A（推荐，后续升级方便）**：把仓库 clone 或解压到 `G:\DSH\dsh-plugins\dsh-overflow-resume`（或 `~/dsh-plugins/dsh-overflow-resume`）。以后升级只换代码，不动数据目录。
- **方式 B**：下载 Release 里的 `dsh-overflow-resume-v1.0.0.zip`，解压后把 `dsh-overflow-resume-v1.0.0/` 改名为 `dsh-overflow-resume` 放到插件根目录。

目录里应能看到：`package.json`、`cordis.patch.yml`、`lib/`、`locale/`、`README.md`、`INSTALL.txt`、`LICENSE`。

#### 第 3 步：在 profile 里登记并建链接

编辑 `C:\Users\duma520\.dsh\profiles\<profile>\package.json`，在**两处**加上（其它已有内容不要删）：

```json
{
  "dependencies": {
    "@duma520/dsh-overflow-resume": "link:G:/DSH/dsh-plugins/dsh-overflow-resume"
  },
  "dsh": {
    "profile": {
      "bundles": [
        "@duma520/dsh-overflow-resume"
      ]
    }
  }
}
```

> 这是示意片段，不是完整文件：合并进你原来的 `dependencies` 和 `dsh.profile.bundles`，JSON 末尾不要留多余逗号。Windows 路径在 JSON 里写成 `G:/DSH/...` 最省事（反斜杠要写两个 `\\`）。

然后在 profile 的 `node_modules` 里建链接：

```powershell
New-Item -ItemType Directory -Force -Path "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\@duma520" | Out-Null
New-Item -ItemType Junction `
  -Path   "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\@duma520\dsh-overflow-resume" `
  -Target "G:\DSH\dsh-plugins\dsh-overflow-resume"
```

macOS / Linux：

```bash
mkdir -p ~/.dsh/profiles/desktop/node_modules/@duma520
ln -s ~/dsh-plugins/dsh-overflow-resume ~/.dsh/profiles/desktop/node_modules/@duma520/dsh-overflow-resume
```

#### 第 4 步：完全重启 DSH

`lib/*.js` 是启动时加载的，**只刷新页面不够**。完全退出 DSH 再打开。重启后：

1. 看 `C:\Users\duma520\.dsh\dsh-overflow-resume\log.txt`，应出现类似：

   ```text
   2026-12-29T14:00:00.000Z service started (v1.0.0, data=C:\Users\duma520\.dsh\dsh-overflow-resume)
   ```

2. 若同时装了 `@duma520/dsh-queue` ≥ 0.8.1，队列的 `C:\Users\duma520\.dsh\dsh-queue\log.txt` 会在启动后提供 `ownsSession` 协同桥，无需额外配置。
3. 想确认插件已经被加载，可看 DSH 启动日志里是否出现 `dsh-overflow-resume`；旧版本有配置面板时也能在插件列表看到「超窗续跑」。

> 没有可点击的「开始」按钮：安装并重启后，只要 `enabled` 为 `true`（默认），它就会自动工作。

### 1.4 第一次使用：不用记任何命令

1. 照常和某个会话聊天（可以是很长、很复杂的任务）。
2. 当它撞上上下文溢出 422 结束时，**什么都不用做**：等 1.5 秒左右，会话列表里会自动多出一个同工作区的新会话。
3. 新会话的第一条消息是「【超窗续跑 · 新会话接手】……」交接提示词；它会先检查工作区文件 / git / 测试结果，再继续没做完的任务。
4. 想确认它真的接管了，打开 `log.txt` 搜 `continued`，或看 `state.json` 的 `recent` 最后几条。

---

## 二、功能说明：什么时候触发、具体做什么、不做什么

### 2.1 触发条件（必须同时满足）

| 条件 | 说明 |
|---|---|
| 是 `turn/end` 事件且 `reason` 被识别为上下文溢出 | 典型：`reason.kind === 'error'`，其 `error` 对象或嵌套的 `cause/error/details` 文本命中 422 超窗；也支持 `reason.kind === 'error'` 但 `reason.error.code === 'CONTEXT_WINDOW_EXCEEDED'` 等 |
| 会话是「顶层会话」 | `session.header.origin !== 'subagent'` 且 `delegationDepth` 不大于 0；子智能体任务不自动另开会话，避免喧宾夺主 |
| 该会话不是排号插件管的号 | 通过 `globalThis[Symbol.for('duma520.dshQueue')].ownsSession(sid)` 判断；被排号插件管理（运行中 / 等待 / 暂挂 / 预留）的会话不归本插件处理 |
| 插件 `enabled` 为 `true` | 关闭后不接管任何会话 |
| 同一会话没有正在排队的交接，且 `state.handled[sid]` 没有已生成的新会话 | 去重，防同一轮 422 重复触发、或重试重发同一超窗错误再次建会话 |
| 当前任务链已用接手次数 `used < maxChainAttempts` | 默认最多接手 3 次；0 表示不新建 |

**不触发的情况**：
- `kind === 'completed'` / `'forked'`；
- 用户手动中止（`aborted` 且 `reason.kind === 'user'`）；
- `kind === 'max-tokens'`（输出达到单轮最大 token，不是上下文窗口溢出；它虽然同为中断，但不由本插件处理）；
- 普通网络错误、鉴权错误、限流 429、500 等——只要错误文本没有命中超窗特征，一律忽略；
- 子智能体会话。

### 2.2 被识别为「超窗」的错误形态

`lib/overflow.js` 的 `classifyTurnEnd` / `isContextOverflowFailure` 会递归检查 `reason.error` 及其 `error / cause / reason / details`（最多 4 层），支持字符串、`Error` 对象和普通对象。命中包括：

- 错误码包含：`CONTEXT_WINDOW_EXCEEDED`、`CONTEXT_LENGTH_EXCEEDED`、`CONTEXT_OVERFLOW`、`PROMPT_TOO_LONG`、`TOO_MANY_TOKENS`，或含 `OVERSIZE`，或同时含 `CONTEXT` 与 `EXCEED` / `LENGTH` 的 code；
- 错误文本包含（忽略大小写）：
  - `bili_gate_oversize_refusal_fallback`、`bili_gate_oversize`、`billion-context refused this request locally`
  - `oversize refusal / oversize fallback / oversize history`、`outgrown the (context) window`
  - `CONTEXT_WINDOW_EXCEEDED`、`CONTEXT_LENGTH_EXCEEDED`、`CONTEXT_OVERFLOW`、`PROMPT_TOO_LONG`、`TOO_MANY_TOKENS`
  - `context window exceeded`、`context length exceeded`、`prompt is too long`、`maximum context`、`exceeds the model context window`、`exceeds the context window`、`too many tokens`、`reduce the length of the messages`、`input length ... exceeds`。

> 注意：`PI_AI_ERROR` 只是外层错误码，本身不是判据；真正的判据是它里面 `message` 的 422 JSON。只要外层 message 里包含 `bili_gate_oversize_refusal_fallback` 或 `billion-context refused this request locally` 就会被识别。

### 2.3 接管后具体做什么

1. **记检测**：`stats.detected += 1`，日志写 `detected overflow for <sid> ...: scheduled attempt N/M in Xms`。
2. **抓快照**：从原会话 `session.deriveMessages()` 取消息：
   - 只采 `role === 'user'` 的**真实**用户消息（最近 `maxUserMessages` 条，默认 3 条），过滤掉 `<system-reminder>…` 运行期块、队列叫号词（`【排号叫号…`）、本插件自己的交接词（`【超窗续跑…`）、Harness 重启提示、定时提醒、子智能体/后台任务通知、技能清单注入块；
   - 截断到 `maxTaskChars`（默认 1400 字符）；
   - 最后一条 `assistant` 文本作为「中断前最后的进展 / 交代」，截断到 `maxProgressChars`（默认 1200 字符）。
3. **等 `delayMs`**（默认 1500ms）：给宿主落盘错误、给用户先手动重试的机会。
4. **二次校验**：如果这时原会话又变成 `running`，跳过并记 `skipped_running`；如果服务已关闭，放弃。
5. **找 `agents` 服务**：暂时拿不到就按 300 / 600 / 1200 / 2400 / 3000 / 3000ms 重试，最多 6 次；仍失败记 `failed`。
6. **建新会话**：调用 `agents.create({ meta: { cwd, agentPreset? }, setup? })`：
   - `cwd` 取原会话 `header.cwd`，取不到则用快照里的 cwd，再取不到用进程 cwd；
   - `agentPreset` 取原会话 `header.agentPreset`，若为空则尝试 `agentPresets.presetForSession(srcSession)`，再尝试 `agentPresets.resolve()` 规范化；
   - 有 `agentPresets.mount` 时会通过 `setup` 把同款预设挂到新会话上。
7. **写账本**：`handled[旧会话] = { newSid, status, ... }`、`chains[链首] = { attempt, lastSessionId }`、`continuations[新会话] = { fromSessionId, chainRoot, attempt, task, progress, cwd, presetId, createdAt }`，原子落盘到 `state.json`。
8. **投递交接提示词**：通过 `sessionController.prompt({ sessionId: 新会话, mode: 'queue', content:[{type:'text', text: 交接词}] })` 投递。提示词含：
   - 旧会话 id、中断原因（超窗）、工作区 cwd、当前尝试次数；
   - `## 原任务`：真实用户任务文本（没有就明确写「未能提取到，请先核实，不要臆造」）；
   - `## 中断前最后的进展 / 交代`：旧会话最后一条 assistant 文本（没有就写「请以原任务和工作区现状为准」）；
   - `## 你要怎么做`：先检查工作区现状、接着做没做完的、不要只回复「继续」、最后按原验收标准验证。
   - 投递用 4 次重试（300 / 600 / 1200ms 间隔），并校验 `accepted === true` 或会话状态已变成 running / queue / pendingInput。
9. **记录结果**：成功改写 `handled[旧].status = 'continued'`、`deliveredAt`、追加 `recent`；创建成功但投递失败改写 `prompt_failed` 并记录错误。
10. **同一任务链再次超窗**：新会话的超窗会再次触发本插件。此时 `chainRoot` 指向链首，`attempt` 递增（A→B 是 1，B→C 是 2……）；新快照会**保留上一代的 `原任务`**，并把新会话里用户的新交代用「（后续补充）」拼进去，预算优先给新内容，所以不会只记住最后一句「继续」。

### 2.4 它明确不做的事

- **不改旧会话、不删旧会话、不向旧会话重发请求**：旧上下文已经超窗，重试只会得到同一个 422。
- **不替换排号规则**：排号中的会话由排号插件继续处理（它把新会话挂回原线队列）；本插件不碰。
- **不自动 `fork`**：fork 会继承旧上下文并再次超窗，所以是真正新建一个空白会话，只交接文字摘要。
- **不无限建会话**：默认一条任务链最多 3 次接手；达到上限记 `exhausted` 后停止，日志 `chain exhausted for ...`。
- **不向上限外“续命”**：如果原任务本身无法用摘要说清，交接词会明确要求新会话先核实工作区，而不是编造。
- **不提供交互界面**：没有新增工具、菜单、设置页、Web API；配置走 DSH 插件配置（见第四节）。

---

## 三、三个真实场景

### 场景 A：普通会话撞上 422，自动换个干净会话

**背景**：你让 DSH 整理某个大仓库，聊了很久；最后一次提问后界面报：

```text
本轮运行失败 422:
{"type":"server_error","code":"bili_gate_oversize_refusal_fallback","message":"billion-context refused this request locally: ... exceeds the model context window (1,000,000) ... start a fresh session.","retryable":true}
```

**发生什么**：

1. 宿主结束本回合，`turn/end` 事件 `reason.kind === 'error'`，错误对象里带上述 422 message。
2. 本插件识别为超窗 → 记 `detected overflow` 日志 → 等 1500ms。
3. 在原工作区创建新会话（沿用原 preset），把最近最多 3 条用户消息里最关键的（在 1400 字符预算内）和最后一条助手文本（1200 字符预算内）交给新会话。
4. 约 1–2 秒后，会话列表里多出新会话；它首条用户消息是：
   `【超窗续跑 · 新会话接手】`
   `原会话 session-xxxx 因「上下文窗口溢出（422 / 超窗）」已无法继续……`
5. 新会话检查工作区文件 / git diff / 测试，然后继续未完成的工作。

**你不需要做的**：复制旧问题、手动新建会话、重新解释项目背景。**不要做的**：在旧会话里反复重试（只会继续 422）。

### 场景 B：正在排号的会话撞上 422（防止“双胞胎会话”）

**背景**：会话 B 已经用 `queue_join` 排在队伍中，轮到它执行时撞上 422。

**发生什么**：

1. 排号插件（`dsh-queue` ≥ 0.8.1）先在 `autoRecoverOnTurnEnd` 看到这个 422：
   - 它注册了 `{ ownsSession(sid) }` 协同桥，当前会话 B 是它管理的号，所以本插件（监听同一个 `turn/end`）会查到 `ownsSession(B) === true`，直接放过；
   - 排号插件自己执行原来的超窗逻辑：新建会话、挂回原队列，继续叫号。
2. 结果：只出现一个新会话，且它在队列里，不会出现「排号新建了一个 + 超窗续跑又新建了一个」的双份会话。

**若是非排号的普通会话撞 422 且同时装了排号插件**：

- 排号插件的自动续跑逻辑也会看到这个 `turn/end`。它不是排号 active 号，因此会调用本插件注册的全局钩子 `handleOverflow(sid, reason, { topLevel: true, fromQueue: true })`；
- 本插件返回 `true` 表示已接管；排号记一行 `auto-recover delegated ...` 后返回，不占排号自动续跑次数；
- 若本插件关闭、钩子不存在或返回 `false`，排号插件回退到它原来的逻辑。

### 场景 C：新会话又超窗 / 达到任务链上限

**背景**：原任务特别长，交接后的新会话 B 又把 1M 上下文用满了。

**发生什么**：

1. B 的 `turn/end` 再次超窗，且 `state.continuations[B]` 存在：`chainRoot` 仍是 A，`parent.task` 是 A 交下来的原任务；
2. 本插件生成 C：原任务 = A 的最初任务 + B 里新增的真实用户交代（用「后续补充」连接，总长仍 ≤ `maxTaskChars`）；最后进展取 B 的最后一条 assistant 文本；
3. 日志：`creating continuation for B: attempt 2/3 ...`，成功后 `continued B -> C (attempt 2/3 ...)`；
4. 如果 C 再超窗，`attempt` 变为 3/3 → 建 D；D 再超窗时 `used >= maxChainAttempts`，记 `exhausted`，日志 `chain exhausted for D: 3/3 handovers already used; not creating another session`，不会无限建下去。

**想放宽 / 收紧**：改 `maxChainAttempts`（0–20，默认 3）。不建议设太大，否则每次交接都要花一次模型额度。

---

## 四、配置详解

### 4.1 配置放在哪

本插件不单独维护 `config.json`：配置由 DSH 的插件配置系统提供。默认值在仓库的 `cordis.patch.yml`：

```yaml
# @duma520/dsh-overflow-resume bundle declaration：向 host 复合体插入「超窗续跑」插件条目
- insert:
    - id: dsh-overflow-resume
      name: "@duma520/dsh-overflow-resume"
      config:
        enabled: true
        maxChainAttempts: 3
        delayMs: 1500
        maxTaskChars: 1400
        maxProgressChars: 1200
        maxUserMessages: 3
```

修改方式（任选其一）：

1. **在 profile 的 `cordis.patch.yml` 里覆盖**（持久化、重启后仍在）——在文件顶层数组中加入：

   ```yaml
   - id: dsh-overflow-resume
     name: "@duma520/dsh-overflow-resume"
     config:
       enabled: true
       maxChainAttempts: 3
       delayMs: 1500
       maxTaskChars: 1400
       maxProgressChars: 1200
       maxUserMessages: 3
   ```

2. **装好后若 DSH 插件配置界面提供该插件的配置项**，直接在界面里改（插件 Schema 字段均为 `volatile`，改完即时生效并写回 profile 配置，无需重启）。

> 手工改 `cordis.patch.yml` 后，DSH 一般会在下次加载/重启时读取；若改了没生效，完全重启一次 DSH。所有字段被归一化到安全范围（见 4.2），非法值回落默认。

### 4.2 字段表

| 字段 | 类型 | 默认值 | 允许范围（代码裁剪） | 作用 | 推荐值 / 什么时候改 |
|---|---|---|---|---|---|
| `enabled` | boolean | `true` | `true` / `false` | 总开关。`false` 时本插件不接管任何超窗；排号插件会回退到自己的处理逻辑 | 默认 `true`；排查问题、只想手动换会话时临时设 `false` |
| `maxChainAttempts` | number | `3` | 0–20 取整 | 同一任务链最多自动接手几次。A→B 算 1 次，B→C 算第 2 次。`0` 表示不新建 | 默认 `3`；普通任务 2–3 足够；需要很长多阶段任务可到 5，不建议超过 10 |
| `delayMs` | number | `1500` | 0–30000 取整（毫秒） | 检测到超窗后等多久再动手。给宿主落盘错误、也给用户先手动重试留窗口 | 默认 `1500`；机器慢可设 2500–3000；不要设 0（可能在宿主未稳定时抢建） |
| `maxTaskChars` | number | `1400` | 100–20000 取整 | 交接词里「原任务」的最大字符数（含「更早的交代」「后续补充」拼接） | 默认 `1400` 对绝大多数任务够用；任务含长规格时可设 3000–5000，太大反而占掉新会话预算 |
| `maxProgressChars` | number | `1200` | 100–20000 取整 | 「最后进展 / 交代」取最后一条 assistant 文本并截断到的字符数 | 默认 `1200`；如果助手最后一条总是在列长清单，可设 2000 |
| `maxUserMessages` | number | `3` | 1–10 取整 | 从原会话最后往前取多少条真实 user 消息作为任务来源 | 默认 `3`；任务需求分散在多轮时可设 5–6；不要设 10 以上（预算会被稀释） |

### 4.3 默认值下的行为示例

- 一条任务链最多建 3 个新会话（第 1、2、3 次接手）；
- 每个新会话在检测到后的 1.5 秒左右开始创建；
- 原任务最多 1400 字符、最后进展最多 1200 字符、最多 3 条真实用户消息；
- 状态文件与日志写入 `C:\Users\duma520\.dsh\dsh-overflow-resume\`；
- 不改写 profile 的其它插件配置。

### 4.4 怎么确认配置真的生效

- 看日志：`service started (v1.0.0, data=...)`；
- 触发一次超窗后，看 `detected overflow ... scheduled attempt 1/3 in 1500ms` 中的 `1/3` 和 `1500ms` 是否与你的配置一致；
- 重启 DSH 后配置仍应保持（配置来自 profile 持久化文件，而不是内存临时值）。

---

## 五、工作原理（技术参考）

### 5.1 模块划分

```text
lib/index.js     Cordis 入口：导出 name、Config（Schemastery）、apply(ctx, config)
lib/service.js   核心服务：事件订阅、去重、延迟调度、建会话、投递交接词、持久化、协同钩子
lib/overflow.js  纯函数：超窗分类、摘要提取、文本裁剪、交接提示词生成
lib/paths.js     数据目录 / 原子写 JSON / 日志滚动
```

### 5.2 事件流

```text
宿主 turn/end
   │  （session/event，参数 session, event）
   ├─ 本插件 onSessionEvent
   │     ├─ 只认 event.type === 'turn/end'
   │     ├─ classifyTurnEnd(event.data.reason) → cls.overflow?
   │     ├─ 顶层会话 & !queueOwnsSession(sid)
   │     ├─ handleOverflow → 立即 buildSnapshot（抓原任务/进展）
   │     ├─ pending.set(sid, entry)；stats.detected++；persist()
   │     └─ setTimeout(delayMs) → performHandover
   │           ├─ enabled? pending? 未处理过? 仍是顶层? 不在 running?
   │           ├─ agents.create({ meta:{cwd, agentPreset?}, setup? })
   │           ├─ 写 handled/chains/continuations → persist()
   │           ├─ sessionController.prompt(newSid, 交接词, mode:'queue')
   │           └─ 记 continued / prompt_failed，更新 recent 和 stats
   │
   └─ 排号插件 autoRecoverOnTurnEnd
         ├─ 若 sid 是排号 active → 排号自己处理（本插件 queueOwnsSession 已放过）
         └─ 若 sid 非排号 → 调本插件全局钩子 handleOverflow(sid, reason, {fromQueue:true})
                ├─ 返回 true → 排号记 delegated 后返回，不占排号次数
                └─ 返回 false/异常 → 排号走原有逻辑兜底
```

### 5.3 全局协同协议（不依赖静态 import）

两个插件之间通过 `globalThis` 上的 Symbol 键约定通信：

| Symbol 键 | 由谁注册 | 形状 | 用途 |
|---|---|---|---|
| `Symbol.for('duma520.dshQueue')` | `@duma520/dsh-queue` ≥ 0.8.1 | `{ version:1, plugin:'@duma520/dsh-queue', ownsSession(sid): boolean }` | 本插件判断会话是否属于排号，属于则不抢 |
| `Symbol.for('duma520.dshOverflowResume')` | 本插件 | `{ version:1, plugin:'@duma520/dsh-overflow-resume', handleOverflow(sid, reason, opts): boolean }` | 排号插件在对非排号超窗会话时委托本插件；返回 `true` 表示已接管（含排队 / 已处理 / 达上限），`false` 表示不归它管 |

两个插件在 `dispose()` 时都会先比对“当前全局对象是不是自己注册的那个”再删除，避免误删后来新注册的同名钩子。没有排号插件时，本插件照常工作（`queueOwnsSession` 返回 `false`）。

### 5.4 状态文件 `state.json` 字段

> 内部 schema 随版本演进；以下为 `1.0.0` 结构概述。文件在 `%USERPROFILE%\.dsh\dsh-overflow-resume\state.json`，写入使用“临时文件 + rename”的原子方式（Windows 占用时重试，最后退回 copyFile）。示例中的 id/时间为占位。

```json
{
  "version": 1,
  "handled": {
    "session-old": {
      "newSid": "session-new",
      "at": 1798732800000,
      "chainRoot": "session-old",
      "attempt": 1,
      "status": "continued",
      "reasonLabel": "上下文窗口溢出（422 / 超窗）",
      "deliveredAt": 1798732803100
    }
  },
  "chains": {
    "session-old": { "attempt": 1, "lastSessionId": "session-new", "updatedAt": 1798732803000 }
  },
  "continuations": {
    "session-new": {
      "fromSessionId": "session-old",
      "chainRoot": "session-old",
      "attempt": 1,
      "task": "……原任务（截断后）……",
      "progress": "……最后进展（截断后）……",
      "cwd": "C:\\Users\\duma520\\.dsh\\workspace\\default",
      "presetId": "……或 null……",
      "createdAt": 1798732803000
    }
  },
  "stats": { "detected": 1, "created": 1, "failed": 0, "skipped": 0 },
  "recent": [
    {
      "at": 1798732803200,
      "status": "continued",
      "sourceSessionId": "session-old",
      "newSid": "session-new",
      "chainRoot": "session-old",
      "attempt": 1,
      "maxAttempts": 3,
      "reasonLabel": "上下文窗口溢出（422 / 超窗）",
      "cwd": "C:\\Users\\duma520\\.dsh\\workspace\\default",
      "presetId": null,
      "durationMs": 1700
    }
  ]
}
```

字段说明：

- `handled`：旧会话 → 已创建的新会话，用于同一会话去重；`status` 可能是 `continued`（交接词已投递成功）、`prompt_failed`（新会话建好了但交接词没投递成功）、`created`（创建成功、投递尚未完成的短暂状态）。
- `chains`：链首会话 → 已使用接手次数；链首是第一次超窗的原会话，之后所有新会话都归到同一 `chainRoot`，用于 `maxChainAttempts` 判断。
- `continuations`：新会话 → 它的交接快照与来源，用于下一次超窗时保留「原任务」并继续累加。
- `stats`：`detected` 检测到的超窗次数、`created` 新建会话成功数、`failed` 创建失败 / 投递失败次数、`skipped` 跳过次数（运行中、子智能体、达上限等）。
- `recent`：最近 50 条结果，供排查和审计。`status` 可能为 `continued`、`failed`、`prompt_failed`、`skipped_running`、`skipped_subagent`、`exhausted`。同一旧会话、同一 attempt 的重复 `exhausted` 只记一次。

### 5.5 日志格式

`log.txt` 每行是 `ISO时间 空格 文本`，常见原文：

- `service started (v1.0.0, data=...)`
- `detected overflow for session-xxx (bili_gate_oversize_refusal_fallback): scheduled attempt 1/3 in 1500ms`
- `creating continuation for session-xxx: attempt 1/3 cwd=... preset=...`
- `continued session-xxx -> session-yyy (attempt 1/3, cwd=...)`
- `creating continuation ...` 后出现 `continued` 表示成功；出现 `agents.create failed for ...` 表示建会话失败；出现 `created ... but failed to deliver handover prompt: ...` 表示会话建好但投递失败。
- `chain exhausted for session-xxx: 3/3 handovers already used; not creating another session`
- `handoff skipped session-xxx: session is running again`
- `handoff skipped session-xxx: not a top-level session`
- `handoff skipped session-xxx: plugin disabled before handoff`
- `queue bridge query failed for ...` / `preset resolve warning for ...` 为不阻断流程的警告。

日志超过 2MB 会滚动为 `log.1.txt`（只保留一份旧归档）。

### 5.6 性能与边界

- 超窗后轻量操作：读取会话消息（可能在内存中）、生成字符串、调用一次 `agents.create` 和一次 `prompt`；不主动请求模型。新会话是否回复取决于 DSH 对它的调度。
- `delayMs` 默认 1.5s 只是等待，不会阻塞其它会话；实际创建耗时看 `agents.create` 与模型响应。
- 本插件不做全局并发池：同一时刻多个互不相关的会话同时超窗，会各自独立新建会话（每个都受自己的任务链次数限制）。批量长跑场景请控制同时长聊的会话数。
- 交接摘要有字符预算，原任务细节超过预算会被截断，并标注「…（已截断）」；新会话无法恢复旧会话的工具调用历史和完整中间推理，只拿到任务和最后一段文字。

---

## 六、排错手册（按症状查）

> 先查：`C:\Users\duma520\.dsh\dsh-overflow-resume\log.txt` 和 `state.json`。日志文件名和路径以你本机 profile 的数据目录为准。

| 症状 | 可能原因 | 解决 |
|---|---|---|
| 422 后没有新会话，会话列表毫无变化 | 旧会话反复报 422，但插件没加载；或报错文本不在超窗识别范围；或会话是子智能体、或由排号插件管理（排号那边也没触发）；或 `enabled=false` | 看 `log.txt` 是否有 `service started`。没有 → 检查 profile `package.json` 两处名字、`node_modules` 链接、是否完全重启 DSH。有启动但无 `detected overflow` → 确认报错文本包含 422/bili/oversize/context window 等特征；看是否是子智能体会话。有 `detected` 但达上限 → 看 `chain exhausted` |
| 有 `detected overflow` 但无 `continued` | `agents.create` 失败、`agents` 服务未就绪重试耗尽、或新会话建好后 `prompt` 未被接受 | 看后续日志：`agents.create failed for ...` → 看错误（工作区权限 / preset 解析 / agents 服务异常）；`prompt_failed` / `failed to deliver handover prompt` → 新会话已创建，可手动到该会话发一句「按交接内容继续」；`agents service not ready` → 30 秒内多次重试仍失败，检查 DSH `agents` 服务状态，之后重启 DSH 再触发 |
| 同一个 422 生成了俩新会话 | 同时装了旧版排号插件（< 0.8.1，没有 `dshQueue` 协同桥）和本插件，且两边各自处理了同一事件；或排号插件自带的超窗逻辑在旧版里没委托 | 升级 `@duma520/dsh-queue` 到 ≥ `0.8.1`（本仓库已改好 59 项回归）；确认 `log.txt` 里排号记录 `auto-recover delegated` 而不是两次 `auto-continue` |
| 排号中的会话超窗后，新会话没挂回队列 | 排号插件不是 ≥ 0.8.1，或排号插件加载顺序/进程未重启导致旧代码仍在跑 | 完全重启 DSH 加载 0.8.1；检查排号 `log.txt` 的 `auto-continue: new session ...`；本插件会放过 `queueOwnsSession`，不会代跑排号逻辑 |
| 新会话首条消息里「原任务」是空的或只有「继续」 | 原会话消息里真实 user 文本被过滤（例如全是自动注入的 skill/排号提示），或用户原话确实太短；或 `deriveMessages()` 在异常时会取不到历史 | 看 `log.txt` 是否 `deriveMessages failed`。正常情况下交接词会明确写「未能提取到用户任务文本，请先检查原会话记录或工作区现状」。可调大 `maxUserMessages`；这属于安全兜底，不是崩溃 |
| 新会话没带原 preset / 变成默认模型 | 原会话 `header.agentPreset` 为空且 `presets` 解析失败；或 `agentPresets.resolve` 超时（5s） | 看 `preset resolve warning`、`presetForSession warning`；`agents.create` 仍会尽量沿用原 id。确认该 preset 在 DSH 中仍存在并可被 `resolve` |
| 创建的新会话不在原工作区 | 原会话 `header.cwd` 为空且快照/进程 cwd 也拿不到；或 `agents.create` 忽略 `meta.cwd` | 正常会话 header 都带 cwd；看日志 `creating continuation ... cwd=...`。若 cwd 不对，检查原会话是否没有绑定工作区（或权限导致创建落到别处） |
| DSH 重启后旧任务又触发一次新会话 | 正常去重：本插件记住 `handled[旧]`，重启后不会再为同一个旧会话新建；但若同一任务链的新会话 B 再次超窗，属于新的一次接手（attempt+1） | 无需处理；如果不想继续，设 `maxChainAttempts` 为当前已用次数或 `enabled=false` |
| 改了配置没生效 | 改的是代码目录里的 `cordis.patch.yml`（只作包声明），而实际 profile 的 `cordis.patch.yml` 没有覆盖；或 DSH 未重新加载配置 | 把覆盖写进 `%USERPROFILE%\.dsh\profiles\<profile>\cordis.patch.yml` 顶层数组；字段名必须与 4.2 完全一致（大小写敏感）；必要时完全重启 DSH |
| 日志出现 `queue bridge query failed` | 排号插件桥接函数异常（比如旧版/未定义） | 本插件按“非排号”处理，不影响普通会话续跑；同时把 `@duma520/dsh-queue` 升到 0.8.1 并查排号日志 |
| 新会话本身又报 422 / 卡住 | 任务太长或模型窗口太小；或 `maxChainAttempts` 已用尽 | 看 `state.json.chains` / `recent` 的 `attempt`；达上限时 `exhausted` 是设计行为，需要手工拆小任务或换更大窗口模型。若是新会话连第一次都没开始就失败，看 DSH 模型/代理侧错误，不是原会话上下文的问题 |

---

## 七、FAQ（常见问题）

1. **它会帮我“重试”旧会话吗？**
   不会。旧会话上下文已超窗，重发只会继续 422。它在同工作区新建一个干净会话，把任务和进展交接过去；旧会话保留不动，方便你回看。

2. **新会话会记得旧会话的全部聊天历史和工具输出吗？**
   不会，也不可能（那些内容就是导致超窗的原因）。它只拿到：最近最多 `maxUserMessages` 条真实用户消息（受 `maxTaskChars` 预算限制）以及最后一条 assistant 文本（受 `maxProgressChars` 限制）。所以交接词要求它先检查工作区文件、git、测试结果再续做。

3. **为什么有时“原任务”是一段很长的需求，有时只剩最近一句？**
   因为摘要是从最近的真实用户消息往前收集，总长不超过 `maxTaskChars`。同一个任务链再次续跑时，会保留链首的「原任务」并把后续新交代用「后续补充」拼进来；预算不足会截断较早内容并标「（已截断）」。要保留更多背景，可适当调大 `maxTaskChars` / `maxUserMessages`。

4. **为什么 422 后不是立刻建会话？**
   默认等 `delayMs` = 1500ms。一是给宿主把错误状态落盘，二是给用户先手动点重试/中断的机会；定时器到点会再确认原会话没有重新运行。

5. **它在后台会不会一直悄悄建新会话、把我的额度花光？**
   有三重闸：同一旧会话只处理一次（`handled`）；一条任务链最多 `maxChainAttempts` 次（默认 3，可设 0）；只有识别为“上下文窗口溢出”的错误才触发。普通错误、用户中止、子智能体会话都不会触发。

6. **我同时在用排号叫号（dsh-queue），会不会打架？**
   不会（前提是排号插件 ≥ 0.8.1）。排号中的会话由排号自己建新会话并挂回队列；非排号的普通会话超窗时，排号会通过全局钩子交给本插件。两边都靠 `globalThis` 上的 Symbol 协议协调，不互相 import。

7. **没装排号插件能用吗？**
   能。本插件独立工作；`queueOwnsSession` 在没有排号桥时直接返回 `false`，按普通会话处理。

8. **怎么临时关掉它？**
   在 profile 的 `cordis.patch.yml` 覆盖 `enabled: false`（或在插件配置界面关闭），然后重启/等待配置热更新。注意：若你同时用排号插件，排号中的会话仍由排号自己的逻辑处理；普通会话不再自动续跑。

9. **怎么看它一共救了我多少次？**
   看 `C:\Users\duma520\.dsh\dsh-overflow-resume\state.json` 的 `stats.detected` / `created`，以及 `log.txt` 里 `continued` 的行数。`recent` 保留最近 50 条摘要。

10. **`state.json` 能删吗？删了会怎样？**
    可以删；删除后会忘记“已处理过的旧会话”和任务链次数，旧会话若再次触发 422 会被当成新任务重新建会话。通常不需要手动删；如需重置，先备份。

11. **子智能体超窗会被它救吗？**
    不会。只处理顶层会话（`origin !== 'subagent'` 且 `delegationDepth <= 0`）。子智能体的生命周期由父会话管理，自动再开顶层会话会打乱父任务。

12. **为什么有时新会话建出来了，却只看到一句交接词、没有继续干活？**
    交接词投递有 4 次重试；如果仍失败会记 `prompt_failed`，新会话停在空壳状态。检查日志 `failed to deliver handover prompt`；通常是那一瞬间 `sessionController` 还没就绪或新会话不可写。可到新会话手动发一句「按上面的交接内容继续」，或稍后重启 DSH 再触发原会话（如果它仍可触发）。

13. **它会把我的聊天内容发给第三方吗？**
    不会额外发给第三方。交接词只是作为新会话的用户消息交给同一个 DSH，后续请求仍走你配置的模型/网关，和你在新会话里手工贴内容等价。但摘录会以明文保存在本机 `state.json`，请按本机隐私要求保护该文件。

14. **能不能改成“自动 fork”或“只发一个摘要消息给旧会话”？**
    不能。fork 会继承旧上下文再次 422；旧会话已经超窗，发消息同样 422。换新会话是唯一可靠的路径。

15. **这个插件有没有自己的工具 / 菜单 / 进度条？**
    没有。它是纯后台事件插件，没有新的 `*_tool`，也没有界面。所以不存在「界面进度条」；进度看 `log.txt` 和 `state.json` 即可。

---

## 八、版本更新简介

| 版本 | 日期 | 一句话变更 |
|---|---|---|
| 1.0.0 | 2026-12-29 | 首个版本：识别顶层会话 422 / 上下文窗口溢出，原工作区新建会话交接原任务与最后进展；任务链上限、去重、原子账本；与排号叫号 0.8.1 协同（排号会话不抢，非排号会话由排号委托） |

---

## 九、已知限制与安全说明

### 9.1 已知限制

- **摘要不等于记忆**：交接只保留原任务和最后一条 assistant 文本；旧会话的中间推理、已读过的文件内容、工具输出不会带过去。新会话被要求先核实工作区现状再继续，但它可能仍需重新读取文件。
- **不能识别所有 422**：只识别上下文窗口 / 输出超长类错误（特征见 2.2）。如果某个网关返回的 422 文案里没有任何 `context` / `oversize` / `billion-context` / `too many tokens` 等关键字，本插件不会触发；请把报错原文发给维护者补充特征，或手工换会话。
- **不处理 `max-tokens`**：`reason.kind === 'max-tokens'` 是单轮输出上限，不是窗口溢出，本插件按设计略过；由 DSH 自身的续写机制或用户处理。
- **无全局并发控制**：多个非排号会话同时超窗会各自建新会话，可能在同一时刻触发多个模型请求；批量长跑请控制并行会话数量。
- **不保证投递一定成功**：`sessionController.prompt` 在某些异常时可能持续拒绝；此时会记录 `prompt_failed` 并留一个新会话，需要人工发一句继续。
- **任务链在 `state.json` 里只按 `chainRoot` 记数**：手工删除 `state.json`、换机器、换 `DSH_HOME` 会重置计数。
- **不写配置到代码目录**：所有数据在 `DSH_HOME/dsh-overflow-resume/`（可用环境变量 `DSH_OVERFLOW_RESUME_DIR` 临时改数据目录，主要给测试用）。

### 9.2 安全与隐私

- 本插件不发起任何网络请求，不读取凭据文件，不上传任何数据。
- 交接词和 `state.json` 会包含用户消息和助手回复的摘录（截断后最多约 1400 + 1200 字符）；它们是本机明文数据，请不要把 `state.json`、`log.txt` 提交到公开仓库。
- 不删除旧会话、不修改会话原始日志（`~/.dsh/sessions/` 下的文件），只阅读 `sessions.get(sid)` 的内存视图。
- 不修改其他插件配置或 profile；只通过 profile 登记加载自身。
- 插件默认 `private: true`，不从 npm 发布；MIT 许可。

---

## 十、目录结构、开发与测试、贡献与许可

### 10.1 仓库目录

```text
dsh-overflow-resume/
├─ package.json               @duma520/dsh-overflow-resume 1.0.0（Node ESM，private）
├─ cordis.patch.yml           bundle 声明与默认配置
├─ lib/
│  ├─ index.js                Cordis 入口（Schema + apply）
│  ├─ service.js              事件、调度、建会话、交接、账本、协同钩子
│  ├─ overflow.js             超窗识别、摘要、交接提示词（纯函数）
│  └─ paths.js                数据目录、原子写、日志滚动
├─ locale/zh.json             中文名称与描述
├─ scaffold/
│  ├─ overflow.spec.mjs       超窗分类 / 摘要 / 交接词离线测试
│  └─ service.spec.mjs        服务编排 / 去重 / 任务链 / 排号协同离线测试
├─ README.md                  本文件
├─ INSTALL.txt                三步安装与快速上手
├─ 软件升级迭代记录.md         版本记录与「下次改动模板」
├─ LICENSE                    MIT
└─ version/                   历史版本备份（不随 Release 发布）
```

### 10.2 开发与回归命令

要求 Node `^22.19.0 || >=24.0.0`（与 package.json 的 engines 一致）。

```bash
# 语法检查（lib 四个模块 + 两份测试脚本）
npm run typecheck

# 离线回归（node:test；不依赖真实 DSH / 模型，不会创建真实会话）
npm test
```

当前基线：`node --test scaffold/overflow.spec.mjs scaffold/service.spec.mjs` → **18/18 通过**（2026-12-29 本机）。

配套排号插件回归（在 `G:\DSH\dsh-plugins\dsh-queue`）：

```bash
node scaffold/test_queue.mjs   # 59/59 通过（2026-12-29 本机）
```

### 10.3 修改代码时注意

- 改 `lib/` 后必须**完全重启 DSH** 才生效（不是只刷新页面）。
- 新增配置字段需要同步：`lib/service.js` 的 `DEFAULTS` / `readConfig`、`lib/index.js` 的 `Config` Schema、`cordis.patch.yml`、本 README、`INSTALL.txt`、`软件升级迭代记录.md`。
- 改事件监听 / 建会话 / 交接流程时，必须补 `scaffold/service.spec.mjs` 的离线用例，并保证 `scaffold/overflow.spec.mjs` 通过。
- 每次改动提升版本号，备份相关文件到 `version/YYYYMMDD-vN/`，并在 `软件升级迭代记录.md` 追加一段（含版本号 / 变更说明 / 验证情况）。

### 10.4 贡献与许可

- 欢迎提交 Issue / PR 补充新的超窗报错特征（请给出报错原文，不要带凭据/隐私），或改进摘要策略。
- 许可证：MIT（见 `LICENSE`）。
- 维护者：duma520。
