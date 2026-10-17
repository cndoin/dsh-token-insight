#!/usr/bin/env node
/**
 * 多帧 zstd 解压试验：DSH 会话日志是 append-only 的多帧 zstd 文件，
 * 单个 createZstdDecompress 流只会吐出第一帧，因此按 magic 切帧逐段解压。
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import zlib from 'node:zlib'

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
const SKIP_MAGIC = Buffer.from([0x50, 0x2a, 0x4d, 0x18])

/** 找出所有帧起点：普通帧 magic 与 skippable frame magic */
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

/** 逐帧解压；任一帧失败就把它并到下一段重试 */
function decodeAll(buf) {
  const offs = frameOffsets(buf)
  if (!offs.length) throw new Error('no zstd frame found')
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
        /* 尝试更长的段 */
      }
    }
    if (!ok) break
  }
  return Buffer.concat(out)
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

const files = walk(path.join(DSH_HOME, 'sessions'))
for (const f of files) {
  const buf = fs.readFileSync(f)
  try {
    const dec = decodeAll(buf)
    const lines = dec.toString('utf8').split('\n').filter((l) => l.trim())
    console.log(`${path.basename(path.dirname(f))}  帧数=${frameOffsets(buf).length}  解出=${dec.length}B  记录=${lines.length}`)
  } catch (e) {
    console.log(`${path.basename(path.dirname(f))}  FAIL ${e.message}`)
  }
}
