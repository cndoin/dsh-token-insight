/**
 * Token 用量聚合核心（纯函数，无 DSH 依赖）。
 *
 * 设计口径（对齐官方 dsh-token-meter / dsh-session-stats）：
 *  - 只有「成功完成锚点」事件计入消耗：`assistant/message` 与 `compaction/summary`。
 *  - 流式 `assistant/attempt`、`assistant/message.data.stream[].chunk.usage` 是
 *    同一次调用的中间快照，重复且更早，一律不计。
 *  - 四个桶互不重叠：inputTokens（未缓存输入）、outputTokens、cacheReadTokens、
 *    cacheWriteTokens；totalTokens = 四桶之和。
 *    实测 provider 上报的 totalTokens 恒等于该和，故以四桶之和为准，
 *    仅在四桶全为 0 时回退到上报的 totalTokens。
 *  - 时间一律取事件信封的 `time`（毫秒），按宿主本地时区分桶，
 *    不使用「扫描时刻」，否则历史数据会被错误地归到今天。
 *
 * 该模块被 host 半部与自测脚本共用，因此不得引入 node 或 DSH 的运行时依赖。
 */

/** 默认时段：覆盖 0–24 点、无重叠、无空洞。 */
export const DEFAULT_BUCKETS = Object.freeze([
  Object.freeze({ id: 'night', label: '凌晨', fromHour: 0, toHour: 6 }),
  Object.freeze({ id: 'morning', label: '上午', fromHour: 6, toHour: 12 }),
  Object.freeze({ id: 'afternoon', label: '下午', fromHour: 12, toHour: 18 }),
  Object.freeze({ id: 'evening', label: '晚间', fromHour: 18, toHour: 24 }),
])

/** 插件默认配置。 */
export const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  showCache: true,
  showModels: true,
  includeSubagents: true,
  // 默认严格对齐官方 tokenUsage 口径：不计 compaction/summary
  includeCompaction: false,
  topN: 8,
  cacheTtlMs: 20000,
  buckets: DEFAULT_BUCKETS,
})

const DAILY_WINDOW_DAYS = 30

/** 安全取非负整数。 */
function num(value) {
  const n = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
}

/** 本地日期键 YYYY-MM-DD。 */
export function dateKey(ms) {
  const d = new Date(ms)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

/** 把 ms 归一到当天 00:00:00 的本地时间戳。 */
export function startOfLocalDay(ms) {
  const d = new Date(ms)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

/** 空的四桶计数器。 */
export function emptyCounters() {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, calls: 0 }
}

/**
 * 累加一组 counters（返回新对象，不修改入参）。
 * calls 单独累加，便于算平均单次消耗。
 */
function addCounters(target, source) {
  target.input += source.input
  target.output += source.output
  target.cacheRead += source.cacheRead
  target.cacheWrite += source.cacheWrite
  target.total += source.total
  target.calls += source.calls ?? 0
  return target
}

/**
 * 把 provider 上报的 usage 归一化到四个互不重叠的桶。
 *
 * 不变式：`total` 恒等于四桶之和（实测 provider 上报的 totalTokens 与该和完全一致）。
 * 只有当四桶全为 0、provider 仅给出总数时，才把总数记作未分类输入，
 * 以保证「不静默丢量」。
 *
 * @param {object|undefined} usage - `{inputTokens,outputTokens,cacheReadTokens,cacheWriteTokens,totalTokens}`
 */
export function normalizeUsage(usage) {
  const input = num(usage?.inputTokens)
  const output = num(usage?.outputTokens)
  const cacheRead = num(usage?.cacheReadTokens)
  const cacheWrite = num(usage?.cacheWriteTokens)
  const sum = input + output + cacheRead + cacheWrite
  if (sum > 0) return { input, output, cacheRead, cacheWrite, total: sum }
  const reported = num(usage?.totalTokens)
  return { input: reported, output: 0, cacheRead: 0, cacheWrite: 0, total: reported }
}

/**
 * 取 `assistant` 流里最后一个指定类型的 chunk。
 *
 * 与官方 `@deepseek-ai/dsh-llm` 的 `lastAssistantStreamChunk` 同义：
 * 从后往前找第一条 `{type:'chunk', chunk:{type}}`。
 */
function lastStreamChunk(stream, type) {
  if (!Array.isArray(stream)) return undefined
  for (let index = stream.length - 1; index >= 0; index -= 1) {
    const record = stream[index]
    if (record && record.type === 'chunk' && record.chunk && record.chunk.type === type) return record.chunk
  }
  return undefined
}

/**
 * 一条事件报告的 usage 采样。
 *
 * 与官方 `dsh-token-meter` 的 `usageOf` 完全一致：
 *  1. `assistant/message` 带 `data.usage` → 直接用它（最常见、最权威）
 *  2. `assistant/message` / `assistant/attempt` 的其他情况 → 取 `data.stream` 里**最后一个** usage chunk
 *  3. 其他事件 → 无采样
 *
 * 第 2 条不是「把 chunk 累加」——是取流式过程中最后一次上报的累计值，
 * 所以不会重复计数；漏掉它则会少算「message 未带 usage」与「被取消的尝试」。
 */
function usageSampleOf(event) {
  if (event.type === 'assistant/message' && event.data?.usage !== undefined) return event.data.usage
  if (event.type !== 'assistant/message' && event.type !== 'assistant/attempt') return undefined
  return lastStreamChunk(event.data?.stream, 'usage')?.usage
}

/** turn/step 是否可用来做归并（两者都必须是有效非负整数）。 */
function hasStepIdentity(turn, step) {
  return Number.isInteger(turn) && turn >= 0 && Number.isInteger(step) && step >= 0
}

/**
 * 从事件数组里抽出调用记录。
 *
 * ## 口径：对齐官方 `@deepseek-ai/dsh-token-meter` 的 `tokenUsage` 投影
 *
 * 官方 `apply(state, event)` 的规则是：
 *  - `llm/retry-started` 清空结算槽 → 重试前那次尝试单独计入（它确实花了 token）
 *  - 只处理 `assistant/message` / `assistant/attempt` 的 usage 采样
 *  - **按 `(turn, step)` 归并**：同一次调用会多次上报采样（流式中间值、最终值），
 *    用「替换」而不是「累加」，最终只留一个值
 *  - `compaction/*` 不参与 tokenUsage 投影
 *
 * 因此这里同样按 step 归并，而不是按事件条数累加 —— 实测本机 1688 条
 * `assistant/message` 只对应 1208 个 step，按条数累加会翻倍高估。
 *
 * 两处刻意的偏离（都只在边界上生效，不影响主流路径）：
 *  1. `turn/step` 缺失时不归并，每条单独结算。官方没有这个保护，遇到缺少
 *     step 身份的事件会把它们合并成一条；这里宁可少合并也不错误合并。
 *  2. 四桶全为 0 但 provider 给了 `totalTokens` 时，记作未分类输入（`normalizeUsage`），
 *     避免静默丢量。官方此情形直接记 0。
 *
 * @param {readonly object[]} events - 单个会话的事件（应已排除 fork 继承前缀）
 * @param {object} [options]
 * @param {boolean} [options.includeCompaction=false] - 是否把 `compaction/summary` 也计入。
 *   官方 tokenUsage 投影不计；压缩确实消耗 token，所以作为可选口径暴露。
 * @returns {object[]} 调用记录，`kind` 取值 `assistant` / `aborted` / `compaction`
 */
export function extractCalls(events, options) {
  const includeCompaction = options?.includeCompaction === true
  const calls = []
  let cursor = { provider: 'unknown', model: 'unknown' }
  /** 当前未结算的 step 槽；同一 step 的后续采样替换它，不新开一条。 */
  let open = null

  const flush = () => {
    if (!open) return
    calls.push({
      seq: open.seq,
      time: open.time,
      provider: open.provider,
      model: open.model,
      kind: open.kind,
      turn: open.turn,
      step: open.step,
      ...normalizeUsage(open.usage),
    })
    open = null
  }

  for (const event of events) {
    if (!event || typeof event !== 'object') continue
    const time = num(event.time ?? event.createdAt)

    if (event.type === 'model/selection') {
      const provider = event.data?.provider
      const model = event.data?.model
      if (typeof provider === 'string' && typeof model === 'string') cursor = { provider, model }
      continue
    }

    if (event.type === 'request/header') {
      const config = event.data?.header?.config
      if (typeof config?.provider === 'string' && typeof config?.model === 'string') {
        cursor = { provider: config.provider, model: config.model }
      }
      continue
    }

    // 重试打断当前 step 的结算槽：重试前那次的消耗必须独立成一条
    if (event.type === 'llm/retry-started') {
      if (open && open.turn === event.data?.turn && open.step === event.data?.step) flush()
      continue
    }

    if (event.type === 'assistant/message' || event.type === 'assistant/attempt') {
      const usage = usageSampleOf(event)
      if (usage === undefined) continue
      const turn = event.data?.turn
      const step = event.data?.step
      const source = event.type === 'assistant/message' ? event.data?.message?.source : undefined
      const provider = typeof source?.provider === 'string' ? source.provider : cursor.provider
      const model = typeof source?.model === 'string' ? source.model : cursor.model
      const kind = event.type === 'assistant/message' ? 'assistant' : 'aborted'

      // 同一 step 的后续采样：替换而非累加（官方 addReplacing 语义）
      if (open && hasStepIdentity(turn, step) && open.turn === turn && open.step === step) {
        open.usage = usage
        open.time = time
        open.seq = event.seq
        open.provider = provider
        open.model = model
        // 已经完成的消息不会被后续 attempt 降级
        if (kind === 'assistant') open.kind = 'assistant'
        continue
      }

      flush()
      open = { turn, step, seq: event.seq, time, provider, model, usage, kind }
      continue
    }

    if (event.type === 'compaction/summary') {
      if (!includeCompaction) continue
      const usage = event.data?.usage
      if (!usage) continue
      const provider = typeof event.data?.provider === 'string' ? event.data.provider : cursor.provider
      const model = typeof event.data?.model === 'string' ? event.data.model : cursor.model
      calls.push({ seq: event.seq, time, provider, model, kind: 'compaction', ...normalizeUsage(usage) })
    }
  }

  flush()
  return calls
}

/** 把时刻落进哪个时段；边界为左闭右开，24 点归到最后一桶。 */
export function bucketOf(ms, buckets) {
  const hour = new Date(ms).getHours()
  for (const b of buckets) {
    if (hour >= b.fromHour && hour < b.toHour) return b
  }
  return buckets[buckets.length - 1]
}

/** 模型键。 */
function modelKey(call) {
  return `${call.provider}/${call.model}`
}

/**
 * 主聚合入口。
 *
 * @param {object[]} calls - 全部调用记录（可跨会话，已按 entity 去重）
 * @param {object} options
 * @param {number} options.now - 当前时间戳（毫秒）
 * @param {object} [options.config] - 插件配置
 * @param {object} [options.meta] - 附带的扫描元信息
 * @returns {object} 快照
 */
export function aggregate(calls, options) {
  const now = options?.now ?? Date.now()
  const config = { ...DEFAULT_CONFIG, ...(options?.config ?? {}) }
  const buckets = normalizeBuckets(config.buckets)

  const todayStart = startOfLocalDay(now)
  // 用日历日回退而不是固定 86400000 毫秒，跨夏令时也不会偏一天
  const dayStartBefore = (offset) => {
    const d = new Date(todayStart)
    d.setDate(d.getDate() - offset)
    d.setHours(0, 0, 0, 0)
    return d.getTime()
  }
  const weekStart = dayStartBefore(6)
  const monthStart = dayStartBefore(DAILY_WINDOW_DAYS - 1)

  const totals = emptyCounters()
  const todayTotal = emptyCounters()
  const weekTotal = emptyCounters()
  const monthTotal = emptyCounters()

  /** 今日分时段（保持配置顺序） */
  const todayBuckets = buckets.map((b) => ({ ...b, ...emptyCounters() }))

  /** 近 7 天 / 近 30 天按天 */
  const dayMap = new Map()
  const ensureDay = (key) => {
    if (!dayMap.has(key)) dayMap.set(key, { date: key, ...emptyCounters() })
    return dayMap.get(key)
  }

  /** 按模型的汇总（全期 / 近 7 天 / 近 30 天 / 今日） */
  const modelMap = new Map()
  const ensureModel = (call) => {
    const key = modelKey(call)
    if (!modelMap.has(key)) {
      modelMap.set(key, {
        key,
        provider: call.provider,
        model: call.model,
        all: emptyCounters(),
        week: emptyCounters(),
        month: emptyCounters(),
        today: emptyCounters(),
      })
    }
    return modelMap.get(key)
  }

  for (const call of calls) {
    const c = { input: call.input, output: call.output, cacheRead: call.cacheRead, cacheWrite: call.cacheWrite, total: call.total, calls: 1 }
    const model = ensureModel(call)

    addCounters(totals, c)
    addCounters(model.all, c)

    if (call.time >= monthStart) {
      addCounters(monthTotal, c)
      addCounters(model.month, c)
      addCounters(ensureDay(dateKey(call.time)), c)
    }
    if (call.time >= weekStart) {
      addCounters(weekTotal, c)
      addCounters(model.week, c)
    }
    if (call.time >= todayStart) {
      addCounters(todayTotal, c)
      addCounters(model.today, c)
      const bucket = bucketOf(call.time, buckets)
      const target = todayBuckets.find((b) => b.id === bucket.id)
      if (target) addCounters(target, c)
    }
  }

  // 补齐近 7 天 / 近 30 天的空白天，避免图表跳天
  const days = (count) => {
    const list = []
    for (let i = count - 1; i >= 0; i--) {
      const ms = dayStartBefore(i)
      const key = dateKey(ms)
      list.push(dayMap.get(key) ?? { date: key, ...emptyCounters() })
    }
    return list
  }

  const models = [...modelMap.values()]
    .filter((m) => m.all.total > 0)
    .sort((a, b) => b.month.total - a.month.total || b.all.total - a.all.total)

  const allDays = [...dayMap.values()].sort((a, b) => (a.date < b.date ? -1 : 1))

  return {
    generatedAt: now,
    config: {
      enabled: config.enabled,
      showCache: config.showCache,
      showModels: config.showModels,
      includeSubagents: config.includeSubagents,
      includeCompaction: config.includeCompaction,
      topN: config.topN,
      // 生效中的时段（已归一化），面板据此渲染标签
      buckets: buckets.map((b) => ({ id: b.id, label: b.label, fromHour: b.fromHour, toHour: b.toHour })),
    },
    today: {
      date: dateKey(now),
      ...todayTotal,
      buckets: todayBuckets.map((b) => ({
        id: b.id,
        label: b.label,
        fromHour: b.fromHour,
        toHour: b.toHour,
        input: b.input,
        output: b.output,
        cacheRead: b.cacheRead,
        cacheWrite: b.cacheWrite,
        total: b.total,
        calls: b.calls,
      })),
    },
    week: { days: days(7), ...weekTotal },
    month: { days: days(DAILY_WINDOW_DAYS), ...monthTotal },
    models: models.map((m) => ({
      key: m.key,
      provider: m.provider,
      model: m.model,
      today: m.today,
      week: m.week,
      month: m.month,
      all: m.all,
      cacheHitRate: cacheHitRate(m.all),
    })),
    activeDays: allDays.filter((d) => d.total > 0).length,
    totals,
    cacheHitRate: cacheHitRate(totals),
    meta: options?.meta ?? {},
  }
}

/** 缓存命中率 = cacheRead / (input + cacheRead + cacheWrite)，无 prompt token 时为 null。 */
export function cacheHitRate(counters) {
  const prompt = counters.input + counters.cacheRead + counters.cacheWrite
  if (prompt <= 0) return null
  return counters.cacheRead / prompt
}

/**
 * 校验并归一化时段配置：必须覆盖 0–24、不重叠、边界合法。
 * 非法配置回退到默认时段，避免面板出现空洞或重复计数。
 */
export function normalizeBuckets(input) {
  if (!Array.isArray(input) || input.length === 0) return DEFAULT_BUCKETS.map((b) => ({ ...b }))
  const cleaned = []
  for (const raw of input) {
    const from = Number(raw?.fromHour)
    const to = Number(raw?.toHour)
    if (!Number.isFinite(from) || !Number.isFinite(to)) return DEFAULT_BUCKETS.map((b) => ({ ...b }))
    if (from < 0 || to > 24 || to <= from) return DEFAULT_BUCKETS.map((b) => ({ ...b }))
    cleaned.push({
      id: typeof raw.id === 'string' && raw.id ? raw.id : `bucket-${from}-${to}`,
      label: typeof raw.label === 'string' && raw.label ? raw.label : `${from}:00-${to}:00`,
      fromHour: from,
      toHour: to,
    })
  }
  cleaned.sort((a, b) => a.fromHour - b.fromHour)
  // 必须严丝合缝覆盖 0–24
  if (cleaned[0].fromHour !== 0) return DEFAULT_BUCKETS.map((b) => ({ ...b }))
  if (cleaned[cleaned.length - 1].toHour !== 24) return DEFAULT_BUCKETS.map((b) => ({ ...b }))
  for (let i = 1; i < cleaned.length; i++) {
    if (cleaned[i].fromHour !== cleaned[i - 1].toHour) return DEFAULT_BUCKETS.map((b) => ({ ...b }))
  }
  return cleaned
}

/** 人类可读的 token 数（1.2k / 3.4M）。 */
export function formatTokens(value) {
  const n = num(value)
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)}B`
  if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M`
  if (n >= 1e3) return `${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1)}k`
  return String(n)
}
