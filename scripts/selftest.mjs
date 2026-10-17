#!/usr/bin/env node
/**
 * 自测：验证 lib/core.js 的计量口径与分桶逻辑。
 *
 * 三条硬规矩（证据优先，不做「看起来对」的断言）：
 *  1. 不变式断言 —— 总量、分桶、模型三维必须自洽，且总和相等。
 *  2. 反向样本 —— 专门构造「不该计数」的输入，验证它们确实计为 0；
 *     否则一个「见 usage 就加」的退化实现也能让正向用例全绿。
 *  3. 边界样本 —— 时段边界、跨天边界必须精确，不允许差一小时。
 *
 * 运行：node scripts/selftest.mjs
 */
import assert from 'node:assert/strict'
import { readAllSessions } from './lib/read-sessions.mjs'
import {
  aggregate,
  extractCalls,
  normalizeUsage,
  normalizeBuckets,
  bucketOf,
  dateKey,
  DEFAULT_BUCKETS,
} from '../lib/core.js'

let passed = 0
let failed = 0
const failures = []

function check(name, fn) {
  try {
    fn()
    passed++
    console.log(`  ok   ${name}`)
  } catch (error) {
    failed++
    failures.push({ name, error })
    console.log(`  FAIL ${name}\n       ${error.message}`)
  }
}

/** 造一条最小可用的事件信封。 */
function ev(type, time, data, seq = 1) {
  return { type, seq, time, data }
}

/** 造一条带 usage 的 assistant/message。 */
function assistantMessage(time, provider, model, usage, seq = 1) {
  return ev('assistant/message', time, {
    message: { role: 'assistant', content: [], source: { kind: 'model', provider, model } },
    usage,
  }, seq)
}

/** 本地某个今天的 HH:mm 对应的时间戳。 */
function todayAt(hour, minute = 0) {
  const d = new Date()
  d.setHours(hour, minute, 0, 0)
  return d.getTime()
}

console.log('=== 1. 真实数据不变式 ===')
const sessions = readAllSessions()
const allCalls = []
for (const { events } of sessions) allCalls.push(...extractCalls(events))
console.log(`  扫描 ${sessions.length} 个会话，抽出 ${allCalls.length} 条计费调用`)

check('真实数据不是空的（退化实现守卫）', () => {
  assert.ok(allCalls.length > 0, '没有抽到任何调用，说明口径或数据读取错了')
  assert.ok(allCalls.every((c) => c.model && c.model !== 'unknown'), '存在模型归属为 unknown 的调用')
})

check('每条调用的 total 严格等于四桶之和', () => {
  const bad = allCalls.filter((c) => c.total !== c.input + c.output + c.cacheRead + c.cacheWrite)
  assert.equal(bad.length, 0, `${bad.length} 条调用的 total 与四桶之和不符`)
})

check('每条调用的 model 非空且不含 unknown', () => {
  const bad = allCalls.filter((c) => !c.model || c.model === 'unknown')
  assert.equal(bad.length, 0, `${bad.length} 条调用缺少模型归属`)
})

const now = Date.now()
const snapshot = aggregate(allCalls, { now })

check('totals 等于所有模型 all 之和', () => {
  const sum = snapshot.models.reduce((acc, m) => acc + m.all.total, 0)
  assert.equal(snapshot.totals.total, sum)
})

check('totals 等于所有调用之和', () => {
  const sum = allCalls.reduce((acc, c) => acc + c.total, 0)
  assert.equal(snapshot.totals.total, sum)
})

check('今日时段之和等于今日总量', () => {
  const sum = snapshot.today.buckets.reduce((acc, b) => acc + b.total, 0)
  assert.equal(sum, snapshot.today.total)
})

check('近 7 天逐日之和等于近 7 天总量', () => {
  const sum = snapshot.week.days.reduce((acc, d) => acc + d.total, 0)
  assert.equal(sum, snapshot.week.total)
  assert.equal(snapshot.week.days.length, 7)
})

check('近 30 天逐日之和等于近 30 天总量', () => {
  const sum = snapshot.month.days.reduce((acc, d) => acc + d.total, 0)
  assert.equal(sum, snapshot.month.total)
  assert.equal(snapshot.month.days.length, 30)
})

check('窗口嵌套关系：today ≤ week ≤ month ≤ all', () => {
  assert.ok(snapshot.today.total <= snapshot.week.total, '今日大于近 7 天')
  assert.ok(snapshot.week.total <= snapshot.month.total, '近 7 天大于近 30 天')
  assert.ok(snapshot.month.total <= snapshot.totals.total, '近 30 天大于总量')
})

check('模型维度的 week/month 不超过其 all', () => {
  for (const m of snapshot.models) {
    assert.ok(m.week.total <= m.all.total, `${m.model} week 超过 all`)
    assert.ok(m.month.total <= m.all.total, `${m.model} month 超过 all`)
    assert.ok(m.today.total <= m.week.total, `${m.model} today 超过 week`)
  }
})

check('时段覆盖 0–24 无空洞无重叠', () => {
  const buckets = snapshot.today.buckets
  assert.equal(buckets[0].fromHour, 0)
  assert.equal(buckets[buckets.length - 1].toHour, 24)
  for (let i = 1; i < buckets.length; i++) assert.equal(buckets[i].fromHour, buckets[i - 1].toHour)
})

console.log('\n=== 2. 反向样本（不该计入的输入必须计 0）===')

check('被取消的尝试（只有 attempt 的 stream usage）计入一次并标 aborted', () => {
  const events = [
    ev('step/start', todayAt(10), { turn: 1, step: 1 }),
    ev('assistant/attempt', todayAt(10), {
      turn: 1, step: 1,
      stream: [{ type: 'chunk', time: todayAt(10), chunk: { type: 'usage', usage: { inputTokens: 999, outputTokens: 888, totalTokens: 1887 } } }],
    }, 2),
    ev('step/end', todayAt(10), { turn: 1, step: 1 }, 3),
  ]
  // 官方 tokenUsage 投影对 assistant/attempt 也取样（它确实消耗了 token），
  // 缺失 message 时不能被丢掉，否则会少算「取消了但已计费」的那部分。
  const calls = extractCalls(events)
  assert.equal(calls.length, 1, '被取消的尝试应计一次')
  assert.equal(calls[0].kind, 'aborted')
  assert.equal(calls[0].total, 1887)
})

check('同一 step 的多次采样按替换归并，不按条数累加', () => {
  const mk = (i, o, seq) => ev('assistant/message', todayAt(10), {
    turn: 7, step: 3,
    message: { role: 'assistant', content: [], source: { kind: 'model', provider: 'p', model: 'm' } },
    usage: { inputTokens: i, outputTokens: o, totalTokens: i + o },
  }, seq)
  // 同一次调用上报了三次采样（流式中间值 → 最终值）
  const calls = extractCalls([mk(100, 10, 1), mk(500, 50, 2), mk(900, 90, 3)])
  assert.equal(calls.length, 1, '同一 step 只能算一次')
  assert.equal(calls[0].total, 990, '应以最后一次采样为准')
})

check('不同 step 不会互相吞并', () => {
  const mk = (turn, step, i, seq) => ev('assistant/message', todayAt(10), {
    turn, step,
    message: { role: 'assistant', content: [], source: { kind: 'model', provider: 'p', model: 'm' } },
    usage: { inputTokens: i, outputTokens: 0, totalTokens: i },
  }, seq)
  const calls = extractCalls([mk(1, 1, 100, 1), mk(1, 2, 200, 2), mk(2, 1, 300, 3)])
  assert.equal(calls.length, 3)
  assert.equal(calls.reduce((s, c) => s + c.total, 0), 600)
})

check('llm/retry-started 断开结算槽：重试前那次单独计入', () => {
  const attempt = (i, seq) => ev('assistant/attempt', todayAt(10), {
    turn: 4, step: 2,
    stream: [{ type: 'chunk', time: todayAt(10), chunk: { type: 'usage', usage: { inputTokens: i, outputTokens: 0, totalTokens: i } } }],
  }, seq)
  const events = [
    attempt(100, 1),
    ev('llm/retry-started', todayAt(10), { turn: 4, step: 2 }, 2),
    attempt(700, 3),
  ]
  const calls = extractCalls(events)
  assert.equal(calls.length, 2, '重试前后是两次真实消耗')
  assert.equal(calls.reduce((s, c) => s + c.total, 0), 800)
})

check('compaction/summary 默认不计（对齐官方），显式开启后才计', () => {
  const events = [
    ev('assistant/message', todayAt(10), {
      turn: 1, step: 1,
      message: { role: 'assistant', content: [], source: { kind: 'model', provider: 'p', model: 'm' } },
      usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110 },
    }, 1),
    ev('compaction/summary', todayAt(11), {
      provider: 'p', model: 'm',
      usage: { inputTokens: 20, outputTokens: 5, totalTokens: 25 },
    }, 2),
  ]
  assert.equal(extractCalls(events).length, 1, '官方 tokenUsage 投影不计压缩调用')
  assert.equal(extractCalls(events).reduce((s, c) => s + c.total, 0), 110)
  const withCompaction = extractCalls(events, { includeCompaction: true })
  assert.equal(withCompaction.length, 2)
  assert.equal(withCompaction.reduce((s, c) => s + c.total, 0), 135)
})

check('assistant/message 内嵌的 stream chunk usage 不被重复计', () => {
  const events = [
    assistantMessage(todayAt(10), 'p', 'm', { inputTokens: 100, outputTokens: 10, totalTokens: 110 }, 1),
  ]
  // 同一事件里的 stream 是中间快照，extractCalls 只看 data.usage
  events[0].data.stream = [{ type: 'chunk', time: todayAt(10), chunk: { type: 'usage', usage: { inputTokens: 50, outputTokens: 5, totalTokens: 55 } } }]
  const calls = extractCalls(events)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].total, 110, '应当只取最终 data.usage')
})

check('失败尝试（无 usage 的 assistant/message）计 0', () => {
  const events = [ev('assistant/message', todayAt(10), { message: { role: 'assistant', content: [] } }, 1)]
  assert.equal(extractCalls(events).length, 0)
})

check('昨天的调用不计入今日', () => {
  const yesterday = new Date()
  yesterday.setDate(yesterday.getDate() - 1)
  yesterday.setHours(23, 59, 0, 0)
  const events = [assistantMessage(yesterday.getTime(), 'p', 'm', { inputTokens: 1000, outputTokens: 100, totalTokens: 1100 })]
  const snap = aggregate(extractCalls(events), { now })
  assert.equal(snap.today.total, 0, '昨天的调用被算进了今天')
  assert.equal(snap.week.total, 1000 + 100)
})

console.log('\n=== 3. 时段与边界样本 ===')

check('时段边界左闭右开：05:59→凌晨, 06:00→上午, 12:00→下午, 18:00→晚间, 23:59→晚间', () => {
  const buckets = DEFAULT_BUCKETS
  assert.equal(bucketOf(todayAt(5, 59), buckets).id, 'night')
  assert.equal(bucketOf(todayAt(6, 0), buckets).id, 'morning')
  assert.equal(bucketOf(todayAt(11, 59), buckets).id, 'morning')
  assert.equal(bucketOf(todayAt(12, 0), buckets).id, 'afternoon')
  assert.equal(bucketOf(todayAt(17, 59), buckets).id, 'afternoon')
  assert.equal(bucketOf(todayAt(18, 0), buckets).id, 'evening')
  assert.equal(bucketOf(todayAt(23, 59), buckets).id, 'evening')
  assert.equal(bucketOf(todayAt(0, 0), buckets).id, 'night')
})

check('一天 24 小时全部落进且只落进一个时段', () => {
  const seen = new Set()
  for (let h = 0; h < 24; h++) seen.add(bucketOf(todayAt(h, 30), DEFAULT_BUCKETS).id)
  assert.equal(seen.size, DEFAULT_BUCKETS.length, `只覆盖了 ${seen.size}/${DEFAULT_BUCKETS.length} 个时段`)
})

check('上午/下午/晚间各一条时，三个时段分别命中', () => {
  const events = [
    assistantMessage(todayAt(9), 'p', 'm', { inputTokens: 100, outputTokens: 10, totalTokens: 110 }, 1),
    assistantMessage(todayAt(14), 'p', 'm', { inputTokens: 200, outputTokens: 20, totalTokens: 220 }, 2),
    assistantMessage(todayAt(21), 'p', 'm', { inputTokens: 300, outputTokens: 30, totalTokens: 330 }, 3),
  ]
  const snap = aggregate(extractCalls(events), { now })
  const byId = Object.fromEntries(snap.today.buckets.map((b) => [b.id, b.total]))
  assert.equal(byId.morning, 110)
  assert.equal(byId.afternoon, 220)
  assert.equal(byId.evening, 330)
  assert.equal(byId.night, 0)
  assert.equal(snap.today.total, 660)
})

check('非法时段配置回退到默认（不允许出现空洞）', () => {
  const fallen = normalizeBuckets([{ fromHour: 8, toHour: 10 }, { fromHour: 10, toHour: 30 }])
  assert.deepEqual(fallen.map((b) => b.fromHour), DEFAULT_BUCKETS.map((b) => b.fromHour))
  const overlapped = normalizeBuckets([{ fromHour: 0, toHour: 13 }, { fromHour: 12, toHour: 24 }])
  assert.deepEqual(overlapped.map((b) => b.toHour), DEFAULT_BUCKETS.map((b) => b.toHour))
})

check('日期键按本地时区，不带时区偏移', () => {
  const key = dateKey(todayAt(23, 0))
  assert.match(key, /^\d{4}-\d{2}-\d{2}$/)
  assert.equal(key, dateKey(todayAt(0, 0)), '同一天的早晚应得到同一个日期键')
})

console.log('\n=== 4. usage 归一化 ===')

check('四桶之和不依赖 provider 上报的 totalTokens', () => {
  const n = normalizeUsage({ inputTokens: 10, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 40, totalTokens: 999 })
  assert.equal(n.total, 100)
})

check('只有 totalTokens 时不丢量，退化记为未分类输入', () => {
  const n = normalizeUsage({ totalTokens: 777 })
  assert.equal(n.total, 777)
  assert.equal(n.input, 777)
})

check('缺失 usage 全为 0', () => {
  const n = normalizeUsage(undefined)
  assert.equal(n.total, 0)
})

console.log(`\n=== 结果：${passed} 通过 / ${failed} 失败 ===`)
if (failed > 0) {
  for (const f of failures) console.log(`\n${f.name}\n${f.error.stack}`)
  process.exit(1)
}
console.log('\n真实数据摘要：')
console.log(`  总量        ${snapshot.totals.total.toLocaleString()} tokens / ${snapshot.totals.calls} 次调用`)
console.log(`  今日        ${snapshot.today.total.toLocaleString()} tokens`)
console.log(`  近 7 天     ${snapshot.week.total.toLocaleString()} tokens`)
console.log(`  近 30 天    ${snapshot.month.total.toLocaleString()} tokens`)
console.log(`  缓存命中率  ${snapshot.cacheHitRate === null ? 'n/a' : (snapshot.cacheHitRate * 100).toFixed(1) + '%'}`)
console.log('  今日时段：')
for (const b of snapshot.today.buckets) console.log(`    ${b.label} ${String(b.fromHour).padStart(2, '0')}-${String(b.toHour).padStart(2, '0')}  ${b.total.toLocaleString()}`)
console.log('  模型：')
for (const m of snapshot.models.slice(0, 10)) {
  console.log(`    ${m.model.padEnd(30)} 今日 ${String(m.today.total).padStart(10)}  7天 ${String(m.week.total).padStart(10)}  30天 ${String(m.month.total).padStart(10)}  总计 ${String(m.all.total).padStart(10)}`)
}
