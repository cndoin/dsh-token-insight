/**
 * 官方 `@deepseek-ai/dsh-token-meter` 的 `tokenUsage` 投影 —— 独立参照实现。
 *
 * 抄自 `dsh-token-meter/lib/index.js`（0.1.5-rc.2），保持逐行同构，
 * **不要为了「让测试通过」而改这里**。它的作用是当 oracle：
 * 一旦 `lib/core.js` 的口径漂移，交叉验证会立刻发现。
 *
 * 官方实现要点：
 *   usageOf(event)
 *     assistant/message 带 data.usage          → 用它
 *     assistant/message / assistant/attempt 其他情况 → 取 data.stream 里最后一个 usage chunk
 *     其他事件                                  → undefined
 *
 *   apply(state, event)
 *     llm/retry-started                        → 同 turn+step 则清空 last
 *     非 assistant/message / assistant/attempt  → 跳过
 *     按 (turn, step) 归并，同 step 用 addReplacing 替换上一条
 *     四桶：inputTokens / outputTokens / cacheReadTokens ?? 0 / cacheWriteTokens ?? 0
 *     compaction/* 不参与
 *
 * @module scripts/lib/official-oracle
 */

/** 官方 `lastAssistantStreamChunk`（来自 @deepseek-ai/dsh-llm）。 */
export function lastAssistantStreamChunk(stream, type) {
  if (!Array.isArray(stream)) return undefined
  for (let index = stream.length - 1; index >= 0; index -= 1) {
    const record = stream[index]
    if (record && record.type === 'chunk' && record.chunk && record.chunk.type === type) return record.chunk
  }
  return undefined
}

/** 官方 `usageOf`。 */
export function usageOf(event) {
  if (event.type === 'assistant/message' && event.data?.usage !== undefined) return event.data.usage
  if (event.type !== 'assistant/message' && event.type !== 'assistant/attempt') return undefined
  return lastAssistantStreamChunk(event.data?.stream, 'usage')?.usage
}

/** 官方 `bucketsFrom`。 */
export const bucketsFrom = (usage) => ({
  uncachedInputTokens: usage.inputTokens,
  outputTokens: usage.outputTokens,
  cacheReadTokens: usage.cacheReadTokens ?? 0,
  cacheWriteTokens: usage.cacheWriteTokens ?? 0,
})

export const FIELDS = ['uncachedInputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens']

/** 四桶之和（官方 `tokens()` 的口径）。 */
export const totalOf = (buckets) => FIELDS.reduce((sum, f) => sum + buckets[f], 0)

/**
 * 官方 `tokenUsage` 投影的单会话 fold。
 *
 * @param {readonly object[]} events
 * @returns {{ buckets: object, total: number, slots: number }}
 *   `slots` 是最终结算的 step 数（每次开新槽算一个，重试打断也算新槽）
 */
export function foldOfficial(events) {
  let totals = { uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
  let last = null
  let slots = 0
  let samples = 0
  let replacements = 0

  for (const event of events) {
    if (!event || typeof event !== 'object') continue

    if (event.type === 'llm/retry-started') {
      if (last && last.turn === event.data?.turn && last.step === event.data?.step) last = null
      continue
    }

    if (event.type !== 'assistant/message' && event.type !== 'assistant/attempt') continue
    const sample = usageOf(event)
    if (sample === undefined) continue

    const turn = event.data?.turn
    const step = event.data?.step
    const buckets = bucketsFrom(sample)
    samples++

    const previous = last !== null && last.turn === turn && last.step === step ? last.buckets : undefined
    if (previous !== undefined && FIELDS.every((f) => previous[f] === buckets[f])) continue
    if (previous !== undefined) {
      replacements++
    } else {
      slots++
    }
    for (const f of FIELDS) totals[f] = totals[f] - (previous?.[f] ?? 0) + buckets[f]
    last = { turn, step, buckets }
  }

  return { buckets: totals, total: totalOf(totals), slots, samples, replacements }
}
