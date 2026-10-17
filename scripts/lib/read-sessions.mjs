/**
 * 开发辅助：直接读取本机 DSH 会话日志（多帧 zstd）为事件数组。
 *
 * 插件运行时不用这个模块 —— 它走官方 `ctx.sessionPersistence` 服务。
 * 这里只服务于自测与勘察脚本。
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import zlib from 'node:zlib'

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
const SKIP = Buffer.from([0x50, 0x2a, 0x4d, 0x18])

/** 找出所有 zstd 帧起点。 */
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

/** 逐帧解压；段内出现伪 magic 时扩到下一段重试。 */
function decodeFrames(buf) {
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
        /* 继续扩段 */
      }
    }
    if (!ok) break
  }
  return Buffer.concat(out).toString('utf8')
}

/** 递归收集会话日志文件。 */
export function findSessionFiles(root) {
  const out = []
  const walk = (dir) => {
    let entries = []
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      const p = path.join(dir, e.name)
      if (e.isDirectory()) walk(p)
      else if (e.name.endsWith('.jsonl.zstd')) out.push(p)
    }
  }
  walk(root)
  return out.sort()
}

/** 读取一个会话文件的全部事件。 */
export function readSessionEvents(file) {
  const text = decodeFrames(fs.readFileSync(file))
  const events = []
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    try {
      events.push(JSON.parse(line))
    } catch {
      /* 跳过撕裂尾部 */
    }
  }
  return events
}

/** 读取本机全部会话。 */
export function readAllSessions(dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')) {
  const files = findSessionFiles(path.join(dshHome, 'sessions'))
  return files.map((file) => ({ file, events: readSessionEvents(file) }))
}
