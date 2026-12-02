#!/usr/bin/env node
/**
 * host 半部端到端测试。
 *
 * 用一个最小 cordis context 替身驱动 lib/index.js，验证的不是「代码能跑」，
 * 而是四类真实会出事的场景：
 *   1. 路由真的挂上了，且返回的数据与 core.js 独立直算的结果一致；
 *   2. 守卫真的挡得住非回环请求（DNS 重绑定 / 跨站页面）；
 *   3. 开关真的落盘并改变端点行为（不是只改了内存变量）；
 *   4. 依赖缺失时降级而不是崩（headless 组合没有 webServer 的情况）。
 *
 * 未注入的服务访问会抛错 —— 用 Proxy 模拟 cordis 的容器代理，
 * 因此本测试能抓出「偷读 ctx.sessions」这类会让插件加载失败的写法。
 *
 * 运行：node scripts/test-host.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { readAllSessions } from './lib/read-sessions.mjs'
import { aggregate, extractCalls, normalizeUsage } from '../lib/core.js'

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

async function checkAsync(name, fn) {
  try {
    await fn()
    passed++
    console.log(`  ok   ${name}`)
  } catch (error) {
    failed++
    failures.push({ name, error })
    console.log(`  FAIL ${name}\n       ${error.message}`)
  }
}

// ---------------------------------------------------------------- 测试替身

// 先读真实会话（在改写 DSH_HOME 之前），再切换到沙箱目录，
// 避免「读数据」和「写配置」用同一个被替换掉的 home。
const realHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const sandboxHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ti-test-'))
process.env.DSH_HOME = sandboxHome

const logs = []

/** 最小 cordis context：未通过 inject 拿到的服务，访问即抛错。 */
function createContext(services = {}) {
  const target = {
    logger: {
      info: () => {},
      warn: (...args) => logs.push(['warn', ...args]),
      error: (...args) => logs.push(['error', ...args]),
    },
    on: () => {},
    effect: (fn) => {
      const disposer = fn()
      return typeof disposer === 'function' ? disposer : () => {}
    },
    inject: (deps, callback) => {
      if (!deps.every((dep) => services[dep] !== undefined)) return
      callback(createContext({ ...services }))
    },
    ...services,
  }
  return new Proxy(target, {
    get(obj, prop) {
      if (prop in obj) return obj[prop]
      throw new Error(`不能直接访问 "${String(prop)}"：必须先声明 inject`)
    },
  })
}

/** 假响应。 */
function createResponse() {
  const res = {
    status: 0,
    headers: {},
    body: '',
    writeHead(status, headers) {
      res.status = status
      res.headers = headers || {}
    },
    end(body) {
      res.body = body ?? ''
    },
    json() {
      return JSON.parse(res.body)
    },
  }
  return res
}

/** 假请求（带 async 迭代器，供读取请求体使用）。 */
function createRequest({ method = 'GET', url = '/', headers = {}, body } = {}) {
  const req = {
    method,
    url,
    headers: { host: '127.0.0.1:3080', ...headers },
    async *[Symbol.asyncIterator]() {
      if (body !== undefined) yield Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))
    },
  }
  return req
}

/** 替身为第 index 个会话生成的 id。断言与替身共用这一处，避免两边格式漂移。 */
function persistenceId(index) {
  return `session-test-${index}`
}

/** 用真实会话构造持久化服务替身。 */
function createPersistence(sessions) {
  const store = new Map(
    sessions.map((s, index) => [
      persistenceId(index),
      { id: persistenceId(index), header: { id: persistenceId(index), createdAt: 1, delegationDepth: 0 }, events: s.events },
    ]),
  )
  return {
    async list() {
      return [...store.values()].map((entry) => entry.header)
    },
    async open(id) {
      const entry = store.get(String(id))
      if (!entry) throw new Error('not-found')
      return {
        header: entry.header,
        inheritedEventCount: 0,
        async read() {
          return { events: entry.events }
        },
        async close() {},
      }
    },
  }
}

/** 收集注册的路由。 */
function createWebServer() {
  const routes = new Map()
  return {
    routes,
    register(route) {
      routes.set(route.path, route.handler)
      return () => routes.delete(route.path)
    },
  }
}

async function bootPlugin(services) {
  const mod = await import('../lib/index.js')
  const ctx = createContext(services)
  mod.apply(ctx)
  return { mod, ctx }
}

const SNAPSHOT = '/plugins/dsh-token-insight/snapshot'
const CONFIG = '/plugins/dsh-token-insight/config'

// ------------------------------------------------------------------- 用例

console.log('=== 1. 插件骨架 ===')

const sessions = readAllSessions(realHome)
assert.ok(sessions.length > 0, `没有读到任何真实会话（${realHome}），测试无意义`)
console.log(`  真实会话 ${sessions.length} 个，事件 ${sessions.reduce((n, s) => n + s.events.length, 0)} 条`)

const webServer = createWebServer()
const persistence = createPersistence(sessions)
const { mod } = await bootPlugin({ webServer, sessionPersistence: persistence, sessions: { list: () => [] } })

await checkAsync('apply 后两条路由都已挂载', async () => {
  assert.ok(webServer.routes.has(SNAPSHOT), '快照路由未注册')
  assert.ok(webServer.routes.has(CONFIG), '配置路由未注册')
})

check('插件导出 name / inject / apply', () => {
  assert.equal(typeof mod.apply, 'function')
  assert.equal(mod.name, 'token-insight')
  assert.deepEqual(mod.inject, [], '顶层不应声明必需依赖，否则缺服务时整个插件加载失败')
})

check('默认导出形状正确（cordis 认 default）', () => {
  assert.equal(typeof mod.default.apply, 'function')
  assert.equal(mod.default.name, 'token-insight')
})

console.log('\n=== 2. 快照端点 ===')

let snapshot = null

await checkAsync('GET snapshot 返回 200 且 disabled=false', async () => {
  const res = createResponse()
  await webServer.routes.get(SNAPSHOT)(createRequest(), res)
  assert.equal(res.status, 200, res.body)
  snapshot = res.json()
  assert.equal(snapshot.disabled, false)
})

await checkAsync('快照总量与 core.js 独立直算完全一致', async () => {
  const allCalls = []
  for (const s of sessions) allCalls.push(...extractCalls(s.events))
  const expected = aggregate(allCalls, { now: snapshot.generatedAt })

  assert.equal(snapshot.totals.total, expected.totals.total, '总量不一致')
  assert.equal(snapshot.totals.calls, expected.totals.calls, '调用次数不一致')
  assert.equal(snapshot.today.buckets.length, expected.today.buckets.length, '时段数量不一致')
  for (let i = 0; i < expected.today.buckets.length; i++) {
    assert.equal(snapshot.today.buckets[i].label, expected.today.buckets[i].label)
    assert.equal(snapshot.today.buckets[i].total, expected.today.buckets[i].total)
  }
  assert.equal(snapshot.week.days.length, 7)
  assert.equal(snapshot.month.days.length, 30)
  assert.deepEqual(snapshot.models.map((m) => m.key), expected.models.map((m) => m.key))
})

await checkAsync('快照自洽：模型之和 = 总量，时段之和 = 今日', async () => {
  const modelSum = snapshot.models.reduce((acc, m) => acc + m.all.total, 0)
  assert.equal(modelSum, snapshot.totals.total)
  const bucketSum = snapshot.today.buckets.reduce((acc, b) => acc + b.total, 0)
  assert.equal(bucketSum, snapshot.today.total)
})

await checkAsync('快照带可核对的元信息（会话数 / 事件数 / 扫描耗时）', async () => {
  assert.equal(snapshot.meta.persistedSessions, sessions.length)
  assert.ok(snapshot.meta.events > 0)
  assert.equal(typeof snapshot.meta.scanMs, 'number')
  assert.ok(snapshot.meta.timezone)
  // 官方持久化可用时不应触发直读回退
  assert.equal(snapshot.meta.rawFallback, false)
})

await checkAsync('snapshot 不允许 POST', async () => {
  const res = createResponse()
  await webServer.routes.get(SNAPSHOT)(createRequest({ method: 'POST' }), res)
  assert.equal(res.status, 405)
})

console.log('\n=== 3. 请求守卫 ===')

await checkAsync('非回环 Host 一律 403（防 DNS 重绑定）', async () => {
  const res = createResponse()
  await webServer.routes.get(SNAPSHOT)(createRequest({ headers: { host: 'evil.example.com' } }), res)
  assert.equal(res.status, 403)
  assert.equal(res.json().error, 'request-not-trusted')
})

await checkAsync('跨站 Origin 一律 403', async () => {
  const res = createResponse()
  await webServer.routes.get(SNAPSHOT)(createRequest({ headers: { origin: 'https://evil.example.com' } }), res)
  assert.equal(res.status, 403)
})

await checkAsync('回环 Origin 放行', async () => {
  const res = createResponse()
  await webServer.routes.get(SNAPSHOT)(createRequest({ headers: { origin: 'http://127.0.0.1:3080' } }), res)
  assert.equal(res.status, 200)
})

await checkAsync('localhost 也认作回环', async () => {
  const res = createResponse()
  await webServer.routes.get(SNAPSHOT)(createRequest({ headers: { host: 'localhost:3080' } }), res)
  assert.equal(res.status, 200)
})

console.log('\n=== 4. 开关（真实落盘）===')

const configFile = path.join(sandboxHome, 'storages', 'dsh-token-insight', 'config.json')

await checkAsync('GET config 返回默认值', async () => {
  const res = createResponse()
  await webServer.routes.get(CONFIG)(createRequest(), res)
  assert.equal(res.status, 200)
  const config = res.json()
  assert.equal(config.enabled, true)
  assert.equal(config.buckets.length, 4)
  // 面板开关状态全靠这个响应，字段漏了 UI 就永远显示「关」
  assert.equal(config.includeCompaction, false, 'publicConfig 漏了 includeCompaction')
})

await checkAsync('POST config 真的写进了磁盘', async () => {
  const res = createResponse()
  await webServer.routes.get(CONFIG)(createRequest({ method: 'POST', body: { enabled: false, topN: 5 } }), res)
  assert.equal(res.status, 200, res.body)
  assert.ok(fs.existsSync(configFile), '配置文件没有落盘')
  const onDisk = JSON.parse(fs.readFileSync(configFile, 'utf8'))
  assert.equal(onDisk.enabled, false)
  assert.equal(onDisk.topN, 5)
})

await checkAsync('关闭后 snapshot 返回 disabled（不再扫描日志）', async () => {
  const res = createResponse()
  await webServer.routes.get(SNAPSHOT)(createRequest(), res)
  assert.equal(res.status, 200)
  const body = res.json()
  assert.equal(body.disabled, true)
  assert.equal(body.totals, undefined, '停用后不应再产出统计数据')
})

await checkAsync('重新开启后统计恢复', async () => {
  const res = createResponse()
  await webServer.routes.get(CONFIG)(createRequest({ method: 'POST', body: { enabled: true } }), res)
  assert.equal(res.status, 200)

  const snapshotRes = createResponse()
  await webServer.routes.get(SNAPSHOT)(createRequest({ url: SNAPSHOT + '?refresh=1' }), snapshotRes)
  assert.equal(snapshotRes.json().disabled, false)
  assert.ok(snapshotRes.json().totals.total > 0)
})

await checkAsync('「计入压缩调用」开关精确改变统计口径', async () => {
  const readTotals = async () => {
    const res = createResponse()
    await webServer.routes.get(SNAPSHOT)(createRequest({ url: SNAPSHOT + '?refresh=1' }), res)
    return res.json().totals.total
  }
  const baseline = await readTotals()

  // 独立算一遍压缩用量，不复用被测代码
  let expected = 0
  for (const session of sessions) {
    for (const event of session.events) {
      if (event?.type !== 'compaction/summary' || !event.data?.usage) continue
      expected += normalizeUsage(event.data.usage).total
    }
  }
  assert.ok(expected > 0, '真实数据里应有压缩调用，否则这条测试没有意义')

  const post = createResponse()
  await webServer.routes.get(CONFIG)(createRequest({ method: 'POST', body: { includeCompaction: true } }), post)
  assert.equal(post.status, 200)

  // 开关状态必须能透传到面板，否则 UI 会永远显示「关」
  const stateRes = createResponse()
  await webServer.routes.get(SNAPSHOT)(createRequest({ url: SNAPSHOT + '?refresh=1' }), stateRes)
  assert.equal(stateRes.json().config.includeCompaction, true, 'config 白名单漏了 includeCompaction')

  assert.equal((await readTotals()) - baseline, expected, '开启后应精确加上压缩用量')

  // 恢复官方默认口径，避免影响后续用例
  await webServer.routes.get(CONFIG)(createRequest({ method: 'POST', body: { includeCompaction: false } }), createResponse())
  assert.equal(await readTotals(), baseline, '关闭后应回到官方口径')
})

await checkAsync('非法 topN 被夹回默认值，不会把配置写坏', async () => {
  const res = createResponse()
  await webServer.routes.get(CONFIG)(createRequest({ method: 'POST', body: { topN: 9999 } }), res)
  assert.equal(res.status, 200)
  assert.equal(JSON.parse(fs.readFileSync(configFile, 'utf8')).topN, 8)
})

await checkAsync('损坏的配置文件不会让插件崩（回退默认）', async () => {
  fs.writeFileSync(configFile, '{ this is not json', 'utf8')
  const res = createResponse()
  await webServer.routes.get(CONFIG)(createRequest(), res)
  assert.equal(res.status, 200)
  assert.equal(res.json().enabled, true)
})

await checkAsync('超大请求体被拒绝（413）', async () => {
  const huge = { pad: 'x'.repeat(70 * 1024) }
  const res = createResponse()
  await webServer.routes.get(CONFIG)(createRequest({ method: 'POST', body: huge }), res)
  assert.equal(res.status, 413)
})

console.log('\n=== 5. 缺依赖降级 ===')

await checkAsync('没有 webServer 服务时 apply 不抛错（headless 组合）', async () => {
  const ctx = createContext({ sessions: { list: () => [] } })
  mod.apply(ctx)
})

await checkAsync('只有 webServer、没有持久化时，快照为 0 而不是报错', async () => {
  const soloWeb = createWebServer()
  const { } = await bootPlugin({ webServer: soloWeb })
  const res = createResponse()
  await soloWeb.routes.get(SNAPSHOT)(createRequest(), res)
  assert.equal(res.status, 200)
  const body = res.json()
  assert.equal(body.disabled, false)
  assert.equal(body.totals.total, 0)
  assert.equal(body.today.total, 0)
})

await checkAsync('某个会话读不出来时跳过它，其余照常统计', async () => {
  // 替身为每个会话造的 id 是 `session-test-${index}`，所以「以 0 结尾」会命中
  // 0、10、20… 这类下标，数量随真实会话数变化，不是固定 1 个。
  // 期望值必须用同一个谓词算出来，否会出现「夹具一变，断言就错」的假失败。
  const breaksSession = (id) => String(id).endsWith('0')
  const brokenCount = sessions.filter((_, index) => breaksSession(persistenceId(index))).length
  // 守住前提：真弄坏了会话才叫「跳过」测试。若一个都没坏，本用例就失去意义。
  assert.ok(brokenCount > 0, '夹具里没有任何会话匹配「以 0 结尾」，本用例没有真正制造读取失败')

  const brokenWeb = createWebServer()
  const partial = createPersistence(sessions)
  const originalOpen = partial.open
  partial.open = async (id) => {
    if (breaksSession(id)) throw new Error('corrupt-session')
    return originalOpen(id)
  }
  const { } = await bootPlugin({ webServer: brokenWeb, sessionPersistence: partial })
  const res = createResponse()
  await brokenWeb.routes.get(SNAPSHOT)(createRequest(), res)
  // 读失败的会话被跳过，但不能连累其他会话
  assert.equal(res.status, 200)
  const body = res.json()
  assert.equal(body.meta.persistedSessions, sessions.length - brokenCount)
  assert.ok(body.totals.total > 0)
})

console.log('\n=== 6. 直读回退（运行时读不了磁盘会话格式时）===')

/** 造一个只有磁盘会话、官方 list() 返回空的 home。 */
function makeRawHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ti-rawhome-'))
  const file = path.join(home, 'sessions', '--proj--', 'session-aaa', 'session.v4.jsonl.zstd')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const usage = { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 300, cacheWriteTokens: 0, totalTokens: 1500 }
  const now = Date.now()
  const lines = [
    { type: 'session', version: 4, id: 'session-aaa', createdAt: now, delegationDepth: 0 },
    // 干扰项：同一步的流式中间快照，必须被 assistant/message 的最终值替换掉
    { type: 'assistant/attempt', time: now - 3000, data: { turn: 1, step: 1, stream: [{ type: 'chunk', time: now - 3000, chunk: { type: 'usage', usage: { inputTokens: 9, outputTokens: 9, cacheReadTokens: 9, cacheWriteTokens: 9, totalTokens: 36 } } }] } },
    { type: 'assistant/message', time: now - 2000, data: { turn: 1, step: 1, usage, message: { source: { provider: 'p', model: 'm' } } } },
  ].map((line) => JSON.stringify(line) + '\n')
  // 多帧 zstd：真实日志就是 append-only 多帧，单帧解压只会吐第一帧
  fs.writeFileSync(file, Buffer.concat(lines.map((line) => zlib.zstdCompressSync(Buffer.from(line, 'utf8')))))
  return home
}

await checkAsync('官方 list() 为空且磁盘有会话时，改用直读并出数', async () => {
  const home = makeRawHome()
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const emptyPersistence = {
      async list() {
        return []
      },
      async open() {
        throw new Error('官方也打不开')
      },
    }
    const rawWeb = createWebServer()
    await bootPlugin({ webServer: rawWeb, sessionPersistence: emptyPersistence, sessions: { list: () => [] } })
    const res = createResponse()
    await rawWeb.routes.get(SNAPSHOT)(createRequest({ url: SNAPSHOT + '?refresh=1' }), res)
    assert.equal(res.status, 200, res.body)
    const body = res.json()
    assert.equal(body.meta.rawFallback, true, '应标记为直读回退')
    assert.equal(body.meta.rawFiles, 1)
    assert.equal(body.totals.total, 1500, '应只计 assistant/message 的 1500，不含中间快照的 36')
    assert.equal(body.totals.calls, 1)
  } finally {
    process.env.DSH_HOME = prev
    fs.rmSync(home, { recursive: true, force: true })
  }
})

await checkAsync('官方数据源正常时不启用直读（不抢官方口径）', async () => {
  const okWeb = createWebServer()
  await bootPlugin({ webServer: okWeb, sessionPersistence: createPersistence(sessions) })
  const res = createResponse()
  await okWeb.routes.get(SNAPSHOT)(createRequest({ url: SNAPSHOT + '?refresh=1' }), res)
  const body = res.json()
  assert.equal(body.meta.rawFallback, false)
  assert.ok(body.meta.persistedSessions > 0)
})

console.log(`\n=== 结果：${passed} 通过 / ${failed} 失败 ===`)
if (failed > 0) {
  for (const f of failures) console.log(`\n${f.name}\n${f.error.stack}`)
  process.exit(1)
}

// 清理临时目录（只删自己创建的 sandbox）
try {
  fs.rmSync(sandboxHome, { recursive: true, force: true })
} catch {
  /* 忽略 */
}
