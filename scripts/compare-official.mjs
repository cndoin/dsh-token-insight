/**
 * 口径对照：本插件的聚合 vs 官方 `@deepseek-ai/dsh-token-meter` 的 `tokenUsage` 投影。
 *
 * 用真实会话分别跑两套实现，逐会话对比。这是「是否与官方一致」的可复核证据，
 * 也是口径漂移的回归门禁：任何一处算错都会让差值非 0。
 *
 * 运行：node scripts/compare-official.mjs
 */

import os from 'node:os'
import path from 'node:path'
import { scanSessionRoot } from '../lib/raw-sessions.js'
import { extractCalls } from '../lib/core.js'
import { foldOfficial } from './lib/official-oracle.mjs'

const root = path.join(os.homedir(), '.dsh', 'sessions')
const { sessions } = scanSessionRoot(root)
if (!sessions.length) {
  console.error(`未在 ${root} 找到会话`)
  process.exit(1)
}

const fmt = (n) => n.toLocaleString('en-US')
const sum = { official: 0, mine: 0, officialSlots: 0, mineCalls: 0, samples: 0, replacements: 0 }
const rows = []

for (const session of sessions) {
  const official = foldOfficial(session.events)
  const calls = extractCalls(session.events)
  const mineTotal = calls.reduce((acc, c) => acc + c.total, 0)
  // 只算 assistant 结算，排除可选口径的压缩调用，才对得上官方
  const mineCalls = calls.filter((c) => c.kind !== 'compaction').length

  sum.official += official.total
  sum.mine += mineTotal
  sum.officialSlots += official.slots
  sum.mineCalls += mineCalls
  sum.samples += official.samples
  sum.replacements += official.replacements

  rows.push({
    id: session.id.slice(0, 18),
    events: session.events.length,
    official: official.total,
    mine: mineTotal,
    diff: mineTotal - official.total,
    officialSlots: official.slots,
    mineCalls,
  })
}

console.log('\n=== 逐会话对比 ===')
console.log('会话                事件   官方 tokenUsage     本插件              差值   官方槽  本插件')
for (const r of rows) {
  console.log(
    `${r.id.padEnd(18)} ${String(r.events).padStart(6)} ${fmt(r.official).padStart(16)} ${fmt(r.mine).padStart(16)} ${fmt(r.diff).padStart(10)} ${String(r.officialSlots).padStart(6)} ${String(r.mineCalls).padStart(6)}`,
  )
}

console.log('\n=== 合计 ===')
console.log(`官方 tokenUsage 口径 : ${fmt(sum.official)}`)
console.log(`本插件口径           : ${fmt(sum.mine)}`)
console.log(`差值                 : ${fmt(sum.mine - sum.official)}`)
console.log(`\n采样事件数           : ${fmt(sum.samples)}`)
console.log(`同 step 被替换的采样  : ${fmt(sum.replacements)}`)
console.log(`官方结算槽数         : ${fmt(sum.officialSlots)}`)
console.log(`本插件调用数         : ${fmt(sum.mineCalls)}`)

const totalDiff = sum.mine - sum.official
const slotDiff = sum.mineCalls - sum.officialSlots
console.log(`\n结论：token 总量${totalDiff === 0 ? '完全一致' : `差 ${fmt(totalDiff)}`}，调用次数${slotDiff === 0 ? '完全一致' : `差 ${slotDiff}`}`)
process.exit(totalDiff === 0 && slotDiff === 0 ? 0 : 1)
