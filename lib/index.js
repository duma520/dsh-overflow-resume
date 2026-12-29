/**
 * @duma520/dsh-overflow-resume —— 超窗续跑插件入口。
 *
 * 监听顶层会话的 turn/end：当结束原因是上下文窗口溢出（422 / CONTEXT_WINDOW_EXCEEDED /
 * bili_gate_oversize_refusal_fallback 等）时，在同一个 cwd 新建会话，把原任务与最后进展
 * 交接过去继续执行。与 dsh-queue 通过全局 symbol 协同：排队中的会话不抢，普通会话
 * 由本插件接管。
 */

import Schema from '@deepseek-ai/schemastery'
import { createOverflowService, DEFAULTS } from './service.js'

export const name = 'dsh-overflow-resume'

/**
 * 所有字段都是 volatile：修改后立即生效，无需重启插件。
 * volatile 字段在 apply 里可能是取值器（有 .get()），service.readConfig 两种都兼容。
 */
export const Config = Schema.object({
  enabled: Schema.boolean().default(DEFAULTS.enabled).volatile().description('总开关。关闭后不自动续跑；排号叫号插件会回退到自己的处理。'),
  maxChainAttempts: Schema.number()
    .default(DEFAULTS.maxChainAttempts)
    .volatile()
    .description('同一任务链最多自动接手几次（A→B 算 1 次，默认 3；0 表示不新建）。达到上限后停止，避免无限建会话。'),
  delayMs: Schema.number()
    .default(DEFAULTS.delayMs)
    .volatile()
    .description('检测到超窗后等多久再动手（毫秒，默认 1500）。给宿主时间落盘错误，也让用户有机会先手动重试。'),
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
  return service
}
