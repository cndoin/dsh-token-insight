#!/usr/bin/env node
/**
 * 聚焦勘察：确认 assistant/message 的信封结构、时间戳字段、模型来源。
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import zlib from 'node:zlib'

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
const SKIP = Buffer.from([0x50, 0x2a, 0x4d, 0x18])

function frameOffsets(buf) {
  const offsets = []
  let i = 0
  while (i < buf.length - 4) {
    const m = buf.indexOf(MAGIC, i)
    const s = buf.indexOf(SKIP, i)
    if (m < 0 && s < 0) break
    const next = m < 0 ? s : s < 0 ? m : Math.min(m, s)
    offsets.push(next)
    i = next + 4
  }
  return offsets
}
function decode(buf) {
  const offs = frameOffsets(buf)
  const out = []
  let i = 0
  while (i < offs.length) {
    let ok = false
    for (let j = i + 1; j <= offs.length; j++) {
      try {
        out.push(zlib.zstdDecompressSync(buf.subarray(offs[i], j < offs.length ? offs[j] : buf.length)))
        i = j
        ok = true
        break
      } catch {}
    }
    if (!ok) break
  }
  return Buffer.concat(out).toString('utf8')
}

const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
function walk(dir, out = []) {
  let es = []
  try {
    es = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const e of es) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) walk(p, out)
    else if (e.name.endsWith('.zstd')) out.push(p)
  }
  return out
}

/** 只打印对象骨架：类型名 + 键名，避免正文淹没输出 */
function skeleton(v, depth = 0, maxDepth = 3) {
  if (depth > maxDepth) return Array.isArray(v) ? '[…]' : '{…}'
  if (Array.isArray(v)) {
    if (!v.length) return '[]'
    return `[${v.length}× ${skeleton(v[0], depth + 1, maxDepth)}]`
  }
  if (v && typeof v === 'object') {
    const parts = Object.entries(v)
      .slice(0, 14)
      .map(([k, val]) => `${k}: ${typeof val === 'object' && val !== null ? skeleton(val, depth + 1, maxDepth) : typeof val}`)
    return `{ ${parts.join(', ')} }`
  }
  return typeof v
}

const files = walk(path.join(DSH_HOME, 'sessions'))
const events = []
for (const f of files) {
  for (const line of decode(fs.readFileSync(f)).split('\n')) {
    if (!line.trim()) continue
    try {
      events.push(JSON.parse(line))
    } catch {}
  }
}

console.log('=== 事件信封骨架（assistant/message）===')
const am = events.find((e) => e.type === 'assistant/message')
console.log(JSON.stringify(am).slice(0, 500))

console.log('\n=== assistant/message 的 data 骨架 ===')
console.log(skeleton(am.data))

console.log('\n=== model/selection ===')
const ms = events.filter((e) => e.type === 'model/selection').slice(0, 2)
ms.forEach((e) => console.log(JSON.stringify(e).slice(0, 400)))

console.log('\n=== request/header 的 config ===')
const rh = events.filter((e) => e.type === 'request/header' && e.data?.header?.config)
console.log('条数', rh.length)
rh.slice(0, 6).forEach((e) => console.log(JSON.stringify(e.data.header.config)))

console.log('\n=== request/header 顶层骨架 ===')
const rh0 = rh[0]
if (rh0) console.log(skeleton(rh0.data.header, 0, 2))

console.log('\n=== 时间字段候选 ===')
const timeKeys = new Set()
for (const e of events) for (const k of Object.keys(e)) if (/^(ts|time|timestamp|at|createdAt|date)$/i.test(k)) timeKeys.add(k)
console.log([...timeKeys], '样例:', timeKeys.size ? JSON.stringify(Object.fromEntries([...timeKeys].map((k) => [k, events.find((e) => k in e)?.[k]]))) : '无')

console.log('\n=== assistant/message 里是否带 model ===')
const withModel = events.filter((e) => e.type === 'assistant/message' && JSON.stringify(e.data).match(/"(provider|model)"/))
console.log('带 model/provider 的条数:', withModel.length)
if (withModel.length) console.log(JSON.stringify(withModel[0].data).slice(0, 400))

console.log('\n=== 所有 assistant/message 的 usage 键分布 ===')
const combos = new Map()
for (const e of events) {
  if (e.type !== 'assistant/message' || !e.data?.usage) continue
  const k = Object.keys(e.data.usage).sort().join(',')
  combos.set(k, (combos.get(k) || 0) + 1)
}
console.log([...combos])

console.log('\n=== step/start / assistant/attempt 骨架 ===')
const ss = events.find((e) => e.type === 'step/start')
console.log('step/start:', skeleton(ss.data))
const aa = events.find((e) => e.type === 'assistant/attempt')
console.log('assistant/attempt:', JSON.stringify(aa).slice(0, 400))

console.log('\n=== compaction/summary ===')
const cs = events.filter((e) => e.type === 'compaction/summary')
console.log('条数', cs.length)
if (cs[0]) console.log(JSON.stringify({ ...cs[0], data: skeleton(cs[0].data) }).slice(0, 500))
