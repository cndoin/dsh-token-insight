/**
 * 直读回退模块的测试（`node scripts/test-raw.mjs`）。
 *
 * 关注点不是「能不能读出来」，而是这些容易悄悄出错的点：
 *  - 多帧 zstd 必须逐帧解（单帧解压只会吐第一帧，导致事件数看起来「正常但偏少」）
 *  - 尾行被写坏时不能整份丢弃
 *  - 同一会话同时存在 v3 / v4 两代文件时只能算一次，且必须取更新的那一代
 *  - 单个文件损坏不能连累其他会话
 *  - 四桶不变式：每条调用记录的 total 必须等于四桶之和
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import {
  scanSessionRoot,
  findSessionFiles,
  parseSessionText,
  decodeSessionText,
  readSessionFile,
  clearRawMemo,
  hasZstdSupport,
} from '../lib/raw-sessions.js'
import { extractCalls } from '../lib/core.js'
import { foldOfficial } from './lib/official-oracle.mjs'

let pass = 0
let fail = 0
const test = (name, fn) => {
  try {
    fn()
    pass++
    console.log(`  ok   ${name}`)
  } catch (error) {
    fail++
    console.log(`  FAIL ${name}\n       ${error.message}`)
  }
}

/** 造一个临时 DSH home。 */
function makeHome() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ti-raw-'))
  return dir
}

/** 一行事件。 */
const line = (value) => JSON.stringify(value) + '\n'

/** 生成一个会话的事件序列（含计费采样与应被剔除的干扰项）。 */
function sessionLines(id, { depth = 0, provider = 'p', model = 'm', time = 1792200000000 } = {}) {
  const usage = (i, o, r, w) => ({ inputTokens: i, outputTokens: o, cacheReadTokens: r, cacheWriteTokens: w, totalTokens: i + o + r + w })
  const source = { kind: 'model', provider, model }
  return [
    { type: 'session', version: 4, id, createdAt: time, delegationDepth: depth },
    { type: 'model/selection', time: time + 1, data: { provider, model } },
    // 不计：同一步的流式中间快照（随后被 assistant/message 的最终值替换掉）
    { type: 'assistant/attempt', time: time + 2, data: { turn: 1, step: 1, stream: [{ type: 'chunk', time: time + 2, chunk: { type: 'usage', usage: usage(999, 999, 999, 999) } }] } },
    // 计入：该 step 的最终结算值
    { type: 'assistant/message', time: time + 3, data: { turn: 1, step: 1, usage: usage(100, 20, 30, 0), message: { source } } },
    // 默认不计（官方 tokenUsage 投影不含压缩调用）
    { type: 'compaction/summary', time: time + 4, data: { usage: usage(10, 5, 0, 0), provider, model } },
  ]
}

/** 多帧 zstd（模拟 append-only 日志的真实形态）。 */
function writeMultiFrame(file, lines) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const frames = lines.map((l) => zlib.zstdCompressSync(Buffer.from(l, 'utf8')))
  fs.writeFileSync(file, Buffer.concat(frames))
}

const sessionFile = (root, project, id, gen = 4) =>
  path.join(root, project, `session-${id}`, `session.v${gen}.jsonl.zstd`)

console.log('raw-sessions 测试\n')

test('zstd 能力可用（否则回退无法工作，必须显式失败）', () => {
  assert.equal(hasZstdSupport(), true, '当前 node 缺少 zlib.zstdDecompressSync')
})

test('多帧 zstd 逐帧解压，事件数不能只出第一帧', () => {
  const dir = makeHome()
  const lines = sessionLines('s1').map(line)
  const file = sessionFile(dir, 'proj', 's1')
  writeMultiFrame(file, lines)
  const text = decodeSessionText(fs.readFileSync(file))
  assert.equal(text.split('\n').filter(Boolean).length, lines.length, '解出的行数应等于写入的帧数')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('尾行撕裂时丢弃坏行，保留前面的有效行', () => {
  const events = parseSessionText('{"a":1}\n{"b":2}\n{"c":3')
  assert.equal(events.length, 2)
  assert.equal(events[1].b, 2)
})

test('未压缩 JSONL 也能读（compression 可能被配成 none）', () => {
  const text = decodeSessionText(Buffer.from('{"a":1}\n', 'utf8'))
  assert.equal(text, '{"a":1}\n')
})

test('findSessionFiles 只认 session.vN.jsonl[.zstd]', () => {
  const dir = makeHome()
  fs.mkdirSync(path.join(dir, 'p', 's'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'p', 's', 'session.v4.jsonl.zstd'), '')
  fs.writeFileSync(path.join(dir, 'p', 's', 'session.v4.jsonl'), '')
  fs.writeFileSync(path.join(dir, 'p', 's', 'other.jsonl'), '')
  const files = findSessionFiles(dir)
  assert.equal(files.length, 2)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('同一会话的 v3/v4 两代文件只算一次，且保留 v4', () => {
  const dir = makeHome()
  const v3 = sessionFile(dir, 'p', 's1', 3)
  const v4 = sessionFile(dir, 'p', 's1', 4)
  writeMultiFrame(v3, sessionLines('s1').map(line)) // 旧代：只有 1 条计费
  writeMultiFrame(v4, [
    ...sessionLines('s1').map((l) => (l.type === 'session' ? { ...l, version: 4 } : l)),
    { type: 'assistant/message', time: 1792200000009, data: { turn: 2, step: 1, usage: { inputTokens: 7, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 7 }, message: { source: { provider: 'p', model: 'm' } } } },
  ].map(line))
  clearRawMemo()
  const result = scanSessionRoot(dir)
  assert.equal(result.sessions.length, 1, '同一 id 只能出现一次')
  const calls = extractCalls(result.sessions[0].events)
  assert.equal(calls.length, 2, '应取 v4（2 个结算 step），而不是 v3（1 个）')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('多会话汇总：只结算 assistant 采样，压缩调用默认不计', () => {
  const dir = makeHome()
  writeMultiFrame(sessionFile(dir, 'p', 'a'), sessionLines('a').map(line))
  writeMultiFrame(sessionFile(dir, 'q', 'b', 4), sessionLines('b', { provider: 'p2', model: 'm2' }).map(line))
  clearRawMemo()
  const result = scanSessionRoot(dir)
  assert.equal(result.sessions.length, 2)
  const calls = result.sessions.flatMap((s) => extractCalls(s.events))
  assert.equal(calls.length, 2, '每个会话 1 个结算 step，共 2 条')
  // 反向保护：同 step 的流式中间快照若被累加，总量会暴涨到 (150+999*4) 量级
  const total = calls.reduce((sum, c) => sum + c.total, 0)
  assert.equal(total, 150 * 2, '总量必须排除中间快照的 999*4')

  // 显式开启压缩口径后，每个会话再多一条
  const withCompaction = result.sessions.flatMap((s) => extractCalls(s.events, { includeCompaction: true }))
  assert.equal(withCompaction.length, 4, '开启后应含 compaction/summary')
  assert.equal(withCompaction.reduce((sum, c) => sum + c.total, 0), (150 + 15) * 2)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('四桶不变式：每条记录的 total 等于四桶之和', () => {
  const dir = makeHome()
  writeMultiFrame(sessionFile(dir, 'p', 'x'), sessionLines('x').map(line))
  clearRawMemo()
  const calls = scanSessionRoot(dir).sessions.flatMap((s) => extractCalls(s.events))
  assert.ok(calls.length > 0)
  for (const c of calls) {
    assert.equal(c.total, c.input + c.output + c.cacheRead + c.cacheWrite)
  }
  fs.rmSync(dir, { recursive: true, force: true })
})

test('单个文件损坏不影响其他会话', () => {
  const dir = makeHome()
  const broken = sessionFile(dir, 'p', 'bad')
  fs.mkdirSync(path.dirname(broken), { recursive: true })
  fs.writeFileSync(broken, Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x01, 0x02, 0x03])) // 假 magic
  writeMultiFrame(sessionFile(dir, 'q', 'good'), sessionLines('good').map(line))
  clearRawMemo()
  const result = scanSessionRoot(dir)
  assert.equal(result.failed, 1, '损坏文件应被计为 failed')
  assert.equal(result.sessions.length, 1, '健康会话仍需被读出')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('目录不存在时返回空结果而不是抛错', () => {
  const result = scanSessionRoot(path.join(os.tmpdir(), 'ti-does-not-exist-xyz'))
  assert.deepEqual(result.sessions, [])
  assert.equal(result.files, 0)
})

test('root 为空/null 时安全返回', () => {
  assert.equal(scanSessionRoot(null).files, 0)
  assert.equal(scanSessionRoot('').files, 0)
})

test('size+mtime 未变时命中记忆，不重复解压', () => {
  const dir = makeHome()
  writeMultiFrame(sessionFile(dir, 'p', 'memo'), sessionLines('memo').map(line))
  clearRawMemo()
  const first = scanSessionRoot(dir)
  assert.equal(first.cachedFiles, 0)
  const second = scanSessionRoot(dir)
  assert.equal(second.cachedFiles, second.files, '第二次扫描应全部命中记忆')
  assert.equal(second.sessions.length, first.sessions.length)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('文件内容变化后记忆失效', () => {
  const dir = makeHome()
  const file = sessionFile(dir, 'p', 'grow')
  writeMultiFrame(file, sessionLines('grow').map(line))
  clearRawMemo()
  const before = scanSessionRoot(dir).sessions[0].events.length
  // 追加一帧（append-only 的真实增长方式）
  fs.appendFileSync(file, zlib.zstdCompressSync(Buffer.from(line({ type: 'step/start', time: 1792200000100 }), 'utf8')))
  const after = scanSessionRoot(dir).sessions[0].events.length
  assert.equal(after, before + 1, '追加帧后必须重新解码')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('子代理会话的 delegationDepth 被正确带出', () => {
  const dir = makeHome()
  writeMultiFrame(sessionFile(dir, 'p', 'parent'), sessionLines('parent', { depth: 0 }).map(line))
  writeMultiFrame(sessionFile(dir, 'p', 'child'), sessionLines('child', { depth: 1 }).map(line))
  clearRawMemo()
  const sessions = scanSessionRoot(dir).sessions
  const depths = sessions.map((s) => s.depth).sort()
  assert.deepEqual(depths, [0, 1], 'includeSubagents=false 依赖这个字段过滤')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('readSessionFile 对不存在/空文件返回 null', () => {
  assert.equal(readSessionFile(path.join(os.tmpdir(), 'nope-xyz.jsonl.zstd')), null)
  const dir = makeHome()
  const empty = path.join(dir, 'p', 's', 'session.v4.jsonl.zstd')
  fs.mkdirSync(path.dirname(empty), { recursive: true })
  fs.writeFileSync(empty, '')
  assert.equal(readSessionFile(empty), null)
  fs.rmSync(dir, { recursive: true, force: true })
})

// ---- 与真实本机会话对照（存在才算，不强依赖） ----
const realRoot = path.join(os.homedir(), '.dsh', 'sessions')
if (fs.existsSync(realRoot)) {
  test('真实会话：与官方 tokenUsage 参照实现逐会话完全一致', () => {
    clearRawMemo()
    const { sessions } = scanSessionRoot(realRoot)
    assert.ok(sessions.length > 0)
    let checkedTotal = 0
    for (const session of sessions) {
      const official = foldOfficial(session.events)
      const mine = extractCalls(session.events)
      const mineTotal = mine.reduce((acc, c) => acc + c.total, 0)
      // 官方 tokenUsage 投影不含 compaction/*，所以只比 assistant 结算
      const mineCalls = mine.filter((c) => c.kind !== 'compaction').length
      assert.equal(mineTotal, official.total, `会话 ${session.id} 的 token 总量与官方不一致`)
      assert.equal(mineCalls, official.slots, `会话 ${session.id} 的调用数与官方结算槽数不一致`)
      checkedTotal += mineTotal
    }
    assert.ok(checkedTotal > 0, '交叉验证的样本总量为 0，说明数据没读进来')
    console.log(`       交叉验证 ${sessions.length} 个会话，合计 ${checkedTotal.toLocaleString('en-US')} tokens 与官方一致`)
  })

  test('真实会话：事件里带 usage 的只有两类计费采样', () => {
    clearRawMemo()
    const { sessions } = scanSessionRoot(realRoot)
    assert.ok(sessions.length > 0, '真实 home 应有会话')
    const usageTypes = new Set()
    let withUsage = 0
    for (const s of sessions) {
      for (const e of s.events) {
        if (e?.data?.usage) {
          withUsage++
          usageTypes.add(e.type)
        }
      }
    }
    assert.ok(withUsage > 0, '真实数据应至少有一条 usage')
    assert.deepEqual([...usageTypes].sort(), ['assistant/message', 'compaction/summary'].sort(),
      `带 usage 的事件类型只有计费锚点，实际为 ${[...usageTypes].join(',')}`)
  })
}

console.log(`\n${pass} 项通过，${fail} 项失败`)
process.exit(fail === 0 ? 0 : 1)
