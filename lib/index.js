/**
 * @duma520/dsh-overflow-resume —— 自动续跑插件入口（1.1.0 起从「超窗续跑」扩展为全错误码恢复）。
 *
 * 监听顶层会话的 turn/end，按结束原因分类处置：
 *   - 上下文窗口溢出（422 / CONTEXT_WINDOW_EXCEEDED / bili_gate_oversize_refusal_fallback /
 *     prompt is too long 等）→ 在同一 cwd 新建会话，交接原任务与最后进展继续执行；
 *   - 暂时性错误（限流 / 5xx / 超时 / 传输中断 / 空响应 / 流提前关闭 / 工具参数无效等）→
 *     在原会话自动续跑（优先 DSH 原生「继续生成」，不行再发文本「继续」），指数退避；
 *   - max-tokens（输出达到上限）→ 在原会话发送文本「继续」接着写；
 *   - 鉴权 / 额度 / 内容拒绝 / 配置或模型不可用 / 请求无效等需要人工介入的错误 →
 *     不自动重试、不新建会话，把原因与处理建议写进状态账本和日志（needs_user）。
 *
 * 与 dsh-queue 通过全局 symbol 协同：排队中的会话不抢，普通会话由本插件接管。
 */

import Schema from '@deepseek-ai/schemastery'
import { createOverflowService, DEFAULTS } from './service.js'

export const name = 'dsh-overflow-resume'

/**
 * 所有字段都是 volatile：修改后立即生效，无需重启插件。
 * volatile 字段在 apply 里可能是取值器（有 .get()），service.readConfig 两种都兼容。
 */
export const Config = Schema.object({
  enabled: Schema.boolean().default(DEFAULTS.enabled).volatile().description('总开关。关闭后不自动续跑（含同会话继续与新建会话交接）；排号叫号插件会回退到自己的处理。'),
  maxChainAttempts: Schema.number()
    .default(DEFAULTS.maxChainAttempts)
    .volatile()
    .description('上下文溢出时，同一任务链最多自动新建会话接手几次（A→B 算 1 次，默认 3；0 表示不新建）。达到上限后停止，避免无限建会话。'),
  maxContinueAttempts: Schema.number()
    .default(DEFAULTS.maxContinueAttempts)
    .volatile()
    .description('同一会话同一段连续失败里，最多自动继续几次（默认 3；0 表示关闭同会话自动继续）。正常完成或用户接手后重新计数。'),
  delayMs: Schema.number()
    .default(DEFAULTS.delayMs)
    .volatile()
    .description('检测到可恢复错误后等多久再动手（毫秒，默认 1500；同会话继续按次数指数退避，并尊重服务端 Retry-After）。给宿主时间落盘错误，也让用户有机会先手动重试。'),
  maxTaskChars: Schema.number()
    .default(DEFAULTS.maxTaskChars)
    .volatile()
    .description('交接给新会话的「原任务」最大字符数（默认 1400）。'),
  maxProgressChars: Schema.number()
    .default(DEFAULTS.maxProgressChars)
    .volatile()
    .description('交接给新会话的「最后进展」最大字符数（默认 1200）。'),
  maxUserMessages: Schema.number()
    .default(DEFAULTS.maxUserMessages)
    .volatile()
    .description('提取原任务时最多取最近几条真实用户消息（默认 3）。'),
})

export function apply(ctx, config) {
  const service = createOverflowService(ctx, config)
  try {
    ctx.effect(
      () => () => {
        try {
          service.dispose()
        } catch {
          /* 卸载期间不抛错 */
        }
      },
      'dsh-overflow-resume:service',
    )
  } catch {
    /* 某些测试上下文没有 effect，靠 service.dispose 手动清理 */
  }
  // 注意（2027-01-02 修复）：Cordis 0.4.1 会把 apply 的返回值当作 effect 处理，
  // 返回普通对象（service）会抛 "Invalid effect" 导致插件 fiber 加载失败。
  // 服务实例只在本函数内使用，无需通过返回值暴露，故不再 return。
}
