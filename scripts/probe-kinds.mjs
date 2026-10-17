#!/usr/bin/env node
/**
 * 最后一次口径勘察：确认 assistant/message 的 source.kind 分布，
 * 以及 compaction/summary 是否与 assistant/message 重复计费。
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import zlib from 'node:zlib'

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
const SKIP = Buffer.from([0x50, 0x2a, 0x4d, 0x18])

function frameOffsets(buf) {
  const o = []
  let i = 0
  while (i < buf.length - 4) {
    const m = buf.indexOf(MAGIC, i)
    const s = buf.indexOf(SKIP, i)
    if (m < 0 && s < 0) break
    const n = m < 0 ? s : s < 0 ? m : Math.min(m, s)
    o.push(n)
    i = n + 4
  }
  return o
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
const DSH = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
function walk(d, o = []) {
  let es = []
  try {
    es = fs.readdirSync(d, { withFileTypes: true })
  } catch {
    return o
  }
  for (const e of es) {
    const p = path.join(d, e.name)
    if (e.isDirectory()) walk(p, o)
    else if (e.name.endsWith('.zstd')) o.push(p)
  }
  return o
}

const kinds = new Map()
const evs = []
for (const f of walk(path.join(DSH, 'sessions'))) {
  for (const l of decode(fs.readFileSync(f)).split('\n')) {
    if (!l.trim()) continue
    try {
      evs.push(JSON.parse(l))
    } catch {}
  }
}

for (const e of evs) {
  if (e.type === 'assistant/message') {
    const k = e.data?.message?.source?.kind ?? '(none)'
    kinds.set(k, (kinds.get(k) || 0) + 1)
  }
}
console.log('assistant/message source.kind 分布:', [...kinds])

// source 为 replay 的样本：是否带 usage
const replay = evs.filter((e) => e.type === 'assistant/message' && e.data?.message?.source?.kind === 'replay')
console.log('replay 条数:', replay.length, '带 usage 的:', replay.filter((e) => e.data?.usage).length)
if (replay[0]) console.log('replay 样本 usage:', JSON.stringify(replay[0].data.usage))

// compaction/summary 与 assistant/message 的时间是否邻近（判断是否同一次调用）
const comp = evs.filter((e) => e.type === 'compaction/summary' && e.data?.usage)
console.log('\ncompaction/summary 带 usage:', comp.length)
for (const c of comp.slice(0, 3)) {
  const near = evs
    .filter((e) => e.type === 'assistant/message' && Math.abs(e.time - c.time) < 5000)
    .map((e) => ({ seq: e.seq, time: e.time, usage: e.data?.usage }))
  console.log('compaction seq', c.seq, 'time', c.time, 'usage', JSON.stringify(c.data.usage))
  console.log('  5s 内 assistant/message:', JSON.stringify(near))
}

// request/header 里 config 的 provider/model 出现频次
const cfg = new Map()
for (const e of evs) {
  if (e.type === 'request/header' && e.data?.header?.config?.model) {
    const k = `${e.data.header.config.provider}/${e.data.header.config.model}`
    cfg.set(k, (cfg.get(k) || 0) + 1)
  }
}
console.log('\nrequest/header 里的路由分布:', [...cfg])

// assistant/message 的 source 模型分布
const src = new Map()
for (const e of evs) {
  if (e.type === 'assistant/message' && e.data?.message?.source) {
    const s = e.data.message.source
    const k = `${s.provider}/${s.model}`
    src.set(k, (src.get(k) || 0) + 1)
  }
}
console.log('\nassistant/message source 模型分布:', [...src])
