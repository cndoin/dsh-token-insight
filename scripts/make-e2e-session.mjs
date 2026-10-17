#!/usr/bin/env node
/**
 * 生成一份 v3 格式的测试会话（纯文本 JSONL），用于在旧运行时上做端到端验证。
 *
 * 背景：本机 ~/.dsh/sessions 里的真实会话是 v4 格式，而 ~/.dsh/profiles 里的
 * 运行时只认 v3（`stored Session uses newer format v4; this build writes v3`），
 * 所以官方持久化服务的 list() 会静默跳过它们。为了验证插件本身没问题，
 * 这里造一份 v3 会话，配合 --patch 把持久化根指过来跑真实链路。
 *
 * 生成的时间刻意落在今天上午 / 下午 / 晚间三个时段，便于核对分时段统计。
 *
 * 运行：node scripts/make-e2e-session.mjs
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.join(here, '..', 'scratch', 'sessions-v3')
const projectDir = path.join(root, '--C-e2e-token-insight--')
const sessionDir = path.join(projectDir, 'session-e2e-0001')

fs.rmSync(root, { recursive: true, force: true })
fs.mkdirSync(sessionDir, { recursive: true })

/** 今天的某个时刻。 */
function at(hour, minute = 0) {
  const d = new Date()
  d.setHours(hour, minute, 0, 0)
  return d.getTime()
}

const started = at(8, 55)
const header = {
  type: 'session',
  version: 3,
  id: 'session-e2e-0001',
  createdAt: started,
  cwd: 'C:\\e2e\\token-insight',
  isSeeded: false,
  delegationDepth: 0,
  agentPreset: 'standard',
}

const events = []

/**
 * 追加一轮：step/start + assistant/message + step/end。
 *
 * 注意 `surfaceOp: 'append'`：v3 里 assistant/message 属于 surface 事件，
 * 必须显式标记它如何进入会话表面；v4 才把这层标记去掉。
 * 少了这个字段，后端会把它当成撕裂尾部整条丢弃。
 */
function turn(seq, time, provider, model, usage, turnIndex) {
  events.push({ type: 'step/start', seq, time, data: { turn: turnIndex, step: 1 } })
  events.push({
    type: 'assistant/message',
    seq: seq + 1,
    time: time + 1200,
    surfaceOp: 'append',
    data: {
      turn: turnIndex,
      step: 1,
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'e2e fixture reply' }],
        source: { kind: 'model', provider, model },
        id: `msg-e2e-${turnIndex}`,
      },
      usage,
    },
  })
  events.push({ type: 'step/end', seq: seq + 2, time: time + 1500, data: { turn: turnIndex, step: 1 } })
  return seq + 3
}

let seq = 0
// 上午 09:12 —— 两次调用，命中缓存
seq = turn(seq, at(9, 12), 'deepseek-official', 'deepseek-chat', { inputTokens: 1200, outputTokens: 340, cacheReadTokens: 4800, cacheWriteTokens: 0, totalTokens: 6340 }, 1)
seq = turn(seq, at(9, 40), 'deepseek-official', 'deepseek-chat', { inputTokens: 800, outputTokens: 260, cacheReadTokens: 5200, cacheWriteTokens: 0, totalTokens: 6260 }, 2)
// 下午 14:30 —— 一次调用，无缓存
seq = turn(seq, at(14, 30), 'workbuddy', 'hy4-preview', { inputTokens: 9500, outputTokens: 1800, totalTokens: 11300 }, 3)
// 晚间 18:30 —— 一次调用
seq = turn(seq, at(18, 30), 'xiaomi-token-plan-cn', 'mimo-v2.6-pro', { inputTokens: 3000, outputTokens: 700, cacheReadTokens: 2000, cacheWriteTokens: 500, totalTokens: 6200 }, 4)

const lines = [JSON.stringify(header), ...events.map((e) => JSON.stringify(e))]
const file = path.join(sessionDir, 'session.v3.jsonl')
fs.writeFileSync(file, lines.join('\n') + '\n', 'utf8')

// 期望值，供验证脚本与人对账
const expected = {
  totalTokens: 6340 + 6260 + 11300 + 6200,
  calls: 4,
  buckets: {
    night: 0,
    morning: 6340 + 6260,
    afternoon: 11300,
    evening: 6200,
  },
  models: {
    'deepseek-official/deepseek-chat': 6340 + 6260,
    'workbuddy/hy4-preview': 11300,
    'xiaomi-token-plan-cn/mimo-v2.6-pro': 6200,
  },
}

fs.writeFileSync(path.join(root, 'expected.json'), JSON.stringify(expected, null, 2), 'utf8')

console.log('已生成 v3 测试会话：')
console.log('  root    ', root)
console.log('  file    ', file)
console.log('  记录数  ', lines.length)
console.log('  期望总量', expected.totalTokens)
console.log('  期望时段', JSON.stringify(expected.buckets))
