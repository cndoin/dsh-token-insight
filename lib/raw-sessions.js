/**
 * 会话日志直读回退（host 半部的第二数据源）。
 *
 * 为什么需要它：
 *   官方 `ctx.sessionPersistence.list()` 在遇到「磁盘上的会话格式版本高于本运行时
 *   支持版本」时会**静默跳过** —— `listArtifacts()` 捕获 `SessionFormatUnsupportedError`
 *   后直接 `continue`，既不上报错误也不降级。实测本机就命中这一情形：
 *     persistenceConfig.root = ~/.dsh/sessions（7 个会话）
 *     listResult             = 0
 *   面板于是显示 0 token，看起来像插件坏了，实际是运行时版本旧于会话格式。
 *
 * 因此这里保留一条只读兜底：直接按官方目录约定扫描 `sessions/**\/session.v*.jsonl[.zstd]`，
 * 自己解多帧 zstd、自己解析事件信封。
 *
 * 边界与风险控制：
 *  - **只在正式数据源完全拿不到会话时才启用**（`rawFallback`），不抢官方口径。
 *  - 只认 `type` 与 `data.usage` 两个稳定字段；版本升级细节（surfaceOp、seq 重排等）
 *    一概不依赖 —— 事件信封的 `type/time/data` 在 v3→v4 之间没有变化。
 *  - 按 `size+mtime` 记忆解码结果，未变化的文件不重复解压。
 *  - 单个文件损坏只跳过该文件，不影响其他会话。
 *
 * @module dsh-token-insight/raw-sessions
 */

import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'

/** zstd 帧 magic（RFC 8878）。 */
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
/** skippable frame magic（0x184D2A5?）。 */
const SKIPPABLE_MAGIC = Buffer.from([0x50, 0x2a, 0x4d, 0x18])

/** 单个会话文件的大小上限：超过就跳过，避免被异常文件拖死。 */
const MAX_FILE_BYTES = 512 * 1024 * 1024

/** 解码缓存上限（按文件条数）。 */
const MEMO_LIMIT = 256

/** file -> { size, mtimeMs, events, id, depth } */
const memo = new Map()

/** 运行时是否具备 zstd 解压能力（node >= 22.15 / 23.8）。 */
export function hasZstdSupport() {
  return typeof zlib.zstdDecompressSync === 'function'
}

/**
 * 找出所有 zstd 帧起点。
 *
 * 多帧 zstd 无法用 `createZstdDecompress` 一次性读完（流在第一个帧结束就收尾），
 * 所以必须先按 magic 切帧再逐段解压。
 */
function frameOffsets(buf) {
  const offsets = []
  let i = 0
  while (i < buf.length - 4) {
    const a = buf.indexOf(ZSTD_MAGIC, i)
    const b = buf.indexOf(SKIPPABLE_MAGIC, i)
    let next
    if (a < 0 && b < 0) break
    if (a < 0) next = b
    else if (b < 0) next = a
    else next = Math.min(a, b)
    offsets.push(next)
    i = next + 4
  }
  return offsets
}

/**
 * 逐帧解压。压缩数据内部可能出现伪 magic，因此解压失败时把段尾扩到下一帧重试。
 */
function decodeZstdFrames(buf) {
  const offsets = frameOffsets(buf)
  if (!offsets.length) return ''
  const chunks = []
  let i = 0
  while (i < offsets.length) {
    let ok = false
    for (let j = i + 1; j <= offsets.length; j++) {
      const end = j < offsets.length ? offsets[j] : buf.length
      try {
        chunks.push(zlib.zstdDecompressSync(buf.subarray(offsets[i], end)))
        i = j
        ok = true
        break
      } catch {
        /* 段内伪 magic，继续扩段 */
      }
    }
    // 尾巴撕裂（进程被杀时正在写）时放弃剩余部分，已解出的仍然有效
    if (!ok) break
  }
  return Buffer.concat(chunks).toString('utf8')
}

/** 把文件字节解成文本：压缩则多帧解压，未压缩则直接 UTF-8。 */
export function decodeSessionText(buf) {
  if (buf.length >= 4 && buf[0] === 0x28 && buf[1] === 0xb5 && buf[2] === 0x2f && buf[3] === 0xfd) {
    return decodeZstdFrames(buf)
  }
  return buf.toString('utf8')
}

/** 解析 JSONL 文本为事件数组；解析不了的行（撕裂尾部）直接丢弃。 */
export function parseSessionText(text) {
  const events = []
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      events.push(JSON.parse(trimmed))
    } catch {
      /* 撕裂的半行，跳过 */
    }
  }
  return events
}

/** 递归收集会话日志文件（官方目录约定：<root>/<project>/<session>/session.vN.jsonl[.zstd]）。 */
export function findSessionFiles(root) {
  const out = []
  const walk = (dir, depth) => {
    if (depth > 4) return
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full, depth + 1)
      else if (/^session\.v\d+\.jsonl(\.zstd)?$/.test(entry.name)) out.push(full)
    }
  }
  walk(root, 0)
  // 同一会话目录里可能同时留着 v3 与 v4 两代文件（迁移后的旧代通常仍在）。
  // 先按目录分组，再让同一目录内的版本号**降序**，保证去重时保留最新一代。
  return out.sort((a, b) => {
    const da = path.dirname(a)
    const db = path.dirname(b)
    if (da !== db) return da < db ? -1 : 1
    return generationOf(b) - generationOf(a)
  })
}

/** 从文件名里取出 `session.vN.jsonl` 的 N。 */
function generationOf(file) {
  const m = /session\.v(\d+)\.jsonl/.exec(path.basename(file))
  return m ? Number(m[1]) : 0
}

/**
 * 读一个会话文件为 `{ id, depth, events }`（带 size+mtime 记忆）。
 *
 * @returns {{ id: string, depth: number, events: object[], cached: boolean }|null}
 */
export function readSessionFile(file) {
  let stat
  try {
    stat = fs.statSync(file)
  } catch {
    return null
  }
  if (!stat.isFile() || stat.size === 0 || stat.size > MAX_FILE_BYTES) return null

  const hit = memo.get(file)
  if (hit && hit.size === stat.size && hit.mtimeMs === stat.mtimeMs) {
    return { id: hit.id, depth: hit.depth, events: hit.events, cached: true }
  }

  let text
  try {
    text = decodeSessionText(fs.readFileSync(file))
  } catch {
    return null
  }
  const events = parseSessionText(text)
  if (!events.length) return null

  // 首行是会话头：{ type:'session', version, id, delegationDepth, ... }
  const header = events.find((e) => e && e.type === 'session') ?? events[0]
  let id = header?.id
  if (!id) {
    // 头缺失时回退到目录名（session-<uuid>），保证去重键稳定
    const dirName = path.basename(path.dirname(file))
    id = dirName || file
  }
  const depth = Number(header?.delegationDepth) || 0

  if (memo.size >= MEMO_LIMIT) memo.delete(memo.keys().next().value)
  memo.set(file, { size: stat.size, mtimeMs: stat.mtimeMs, events, id: String(id), depth })
  return { id: String(id), depth, events, cached: false }
}

/** 清空解码记忆（测试用）。 */
export function clearRawMemo() {
  memo.clear()
}

/**
 * 扫描一个 sessions 根目录。
 *
 * @param {string} root - 目录（不存在时返回空结果，不抛错）
 * @returns {{ sessions: {id:string,depth:number,events:object[]}[], files: number, failed: number, cachedFiles: number }}
 */
export function scanSessionRoot(root) {
  const empty = { sessions: [], files: 0, failed: 0, cachedFiles: 0 }
  if (typeof root !== 'string' || !root) return empty

  const files = findSessionFiles(root)
  if (!files.length) return empty

  const sessions = []
  const seen = new Set()
  let failed = 0
  let cachedFiles = 0

  for (const file of files) {
    let entry
    try {
      entry = readSessionFile(file)
    } catch {
      entry = null
    }
    if (!entry) {
      failed++
      continue
    }
    if (entry.cached) cachedFiles++
    // 去重口径见 findSessionFiles：同一 id 只取版本最高的那一代
    if (seen.has(entry.id)) continue
    seen.add(entry.id)
    sessions.push({ id: entry.id, depth: entry.depth, events: entry.events })
  }

  return { sessions, files: files.length, failed, cachedFiles }
}
