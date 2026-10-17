#!/usr/bin/env node
/**
 * 勘察脚本：解开 ~/.dsh/sessions 下的 .jsonl.zstd 会话日志，
 * 输出事件类型分布、usage 字段结构与模型字段位置。
 *
 * 用途：为 token 统计插件确定真实数据口径，属于开发辅助工具，不参与插件运行时。
 *
 * 运行：node scripts/inspect-sessions.mjs [--dump <n>]
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import zlib from 'node:zlib'

const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const SESSIONS = path.join(DSH_HOME, 'sessions')

/** 递归收集所有 .jsonl.zstd 会话文件 */
function walk(dir, out = []) {
  let entries = []
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const e of entries) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) walk(p, out)
    else if (e.name.endsWith('.jsonl.zstd')) out.push(p)
  }
  return out
}

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
const SKIP_MAGIC = Buffer.from([0x50, 0x2a, 0x4d, 0x18])

/** 找出所有 zstd 帧起点（普通帧 + skippable frame） */
function frameOffsets(buf) {
  const offsets = []
  let i = 0
  while (i < buf.length - 4) {
    const m = buf.indexOf(MAGIC, i)
    const s = buf.indexOf(SKIP_MAGIC, i)
    if (m < 0 && s < 0) break
    let next
    if (m < 0) next = s
    else if (s < 0) next = m
    else next = Math.min(m, s)
    offsets.push(next)
    i = next + 4
  }
  return offsets
}

/**
 * 解压会话日志。日志是 append-only 的多帧 zstd（官方后端自持的拼接帧容器），
 * 单个解压流只会吐出第一帧，因此按 magic 切帧逐段解码。
 */
async function readLog(file) {
  const buf = fs.readFileSync(file)
  const offs = frameOffsets(buf)
  const out = []
  let i = 0
  while (i < offs.length) {
    let ok = false
    for (let j = i + 1; j <= offs.length; j++) {
      const end = j < offs.length ? offs[j] : buf.length
      try {
        out.push(zlib.zstdDecompressSync(buf.subarray(offs[i], end)))
        i = j
        ok = true
        break
      } catch {
        /* 段内出现伪 magic，扩到下一段重试 */
      }
    }
    if (!ok) break
  }
  return Buffer.concat(out).toString('utf8')
}

/** 从任意对象里找出看起来像 usage 的节点，记录路径 */
function findUsage(node, pathStr, hits) {
  if (!node || typeof node !== 'object') return
  if (Array.isArray(node)) {
    node.forEach((v, i) => findUsage(v, `${pathStr}[${i}]`, hits))
    return
  }
  const keys = Object.keys(node)
  if (keys.some((k) => /token/i.test(k)) && keys.length <= 12) {
    hits.push({ path: pathStr, keys, sample: node })
  }
  for (const k of keys) findUsage(node[k], pathStr ? `${pathStr}.${k}` : k, hits)
}

async function main() {
  const files = walk(SESSIONS)
  console.log(`DSH_HOME = ${DSH_HOME}`)
  console.log(`会话文件数 = ${files.length}\n`)

  const typeCount = new Map()
  const usagePaths = new Map()
  const modelPaths = new Map()
  let totalEvents = 0

  for (const f of files) {
    let text = ''
    try {
      text = await readLog(f)
    } catch (err) {
      console.log(`!! 解压失败 ${f}: ${err.message}`)
      continue
    }
    const lines = text.split('\n').filter((l) => l.trim())
    console.log(`--- ${path.relative(SESSIONS, f)}  ${lines.length} 条记录  ${fs.statSync(f).size}B`)
    for (const line of lines) {
      let ev
      try {
        ev = JSON.parse(line)
      } catch {
        continue
      }
      totalEvents++
      const t = ev.type || ev.event || '(no type)'
      typeCount.set(t, (typeCount.get(t) || 0) + 1)

      const hits = []
      findUsage(ev, '', hits)
      for (const h of hits) {
        const key = `${t} :: ${h.path} :: ${h.keys.join(',')}`
        if (!usagePaths.has(key)) usagePaths.set(key, { count: 0, sample: h.sample })
        usagePaths.get(key).count++
      }

      const json = JSON.stringify(ev)
      for (const m of json.matchAll(/"(model|provider|modelId|providerId|modelName)"\s*:\s*"([^"]*)"/g)) {
        const key = `${t} :: ${m[1]} = ${m[2]}`
        modelPaths.set(key, (modelPaths.get(key) || 0) + 1)
      }
    }
  }

  console.log(`\n=== 事件类型分布（共 ${totalEvents} 条）===`)
  for (const [t, c] of [...typeCount].sort((a, b) => b[1] - a[1])) console.log(`${String(c).padStart(6)}  ${t}`)

  console.log('\n=== 含 token 字段的节点 ===')
  for (const [k, v] of [...usagePaths].sort((a, b) => b[1].count - a[1].count)) {
    console.log(`\n[${v.count}次] ${k}`)
    console.log('  sample:', JSON.stringify(v.sample).slice(0, 600))
  }

  console.log('\n=== model / provider 字段 ===')
  for (const [k, c] of [...modelPaths].sort((a, b) => b[1] - a[1])) console.log(`${String(c).padStart(6)}  ${k}`)

  // 原始首条记录，便于看清信封结构
  if (files.length) {
    const text = await readLog(files[0])
    const first = text.split('\n').filter((l) => l.trim()).slice(0, 3)
    console.log('\n=== 首文件前 3 条原始记录 ===')
    first.forEach((l, i) => console.log(`#${i} ${l.slice(0, 800)}`))
  }
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
