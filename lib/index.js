/**
 * Token 用量洞察 —— DeepSeek Harness（DSH）插件 host 半部。
 *
 * 职责边界：
 *  - 只读。不修改任何会话、不参与 agent 循环、不上传任何数据。
 *  - 数据源是官方持久化服务（`ctx.sessionPersistence`）与活跃会话
 *    （`ctx.sessions.list()`），不自己解压 zstd、不猜存储路径。
 *  - 聚合口径集中在 `./core.js`，可被自测脚本独立验证。
 *
 * 为什么不做增量持久化计数器：
 *  分桶统计必须按「事件发生时间」而不是「处理时间」落桶。增量累积一旦漏掉
 *  一次事件（插件热重载、进程崩溃、并发写入），误差会永久留在账上且无法自愈。
 *  这里改为每次按需全量重算 + 短 TTL 缓存：数据永远等于日志真值，重启即自愈。
 *  实测本机 7 个会话 / 1 万事件的全量扫描在百毫秒级，代价可接受。
 *
 * @module dsh-token-insight
 */

import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { aggregate, extractCalls, normalizeBuckets, DEFAULT_CONFIG, DEFAULT_BUCKETS, formatTokens } from './core.js'
import { scanSessionRoot, hasZstdSupport } from './raw-sessions.js'

/** 插件身份，与 cordis.patch.yml 里的 id 对应。 */
export const name = 'token-insight'

/**
 * 不声明必需依赖：本插件全部能力都通过可选注入接入，
 * 缺少 webServer / sessionPersistence 时应当降级而不是整个插件加载失败。
 */
export const inject = []

const ROUTE_SNAPSHOT = '/plugins/dsh-token-insight/snapshot'
const ROUTE_CONFIG = '/plugins/dsh-token-insight/config'
const STORAGE_DIRNAME = 'dsh-token-insight'

/** 解析 DSH_HOME：环境变量优先，其次默认 ~/.dsh。 */
function resolveDshHome() {
  const fromEnv = process.env.DSH_HOME
  if (typeof fromEnv === 'string' && fromEnv.trim()) return fromEnv.trim()
  return path.join(os.homedir(), '.dsh')
}

/** 配置文件路径（放在 storages 下，与官方存储区并列）。 */
function configPath() {
  return path.join(resolveDshHome(), 'storages', STORAGE_DIRNAME, 'config.json')
}

/** 读取配置；任何损坏都回退默认值，绝不让插件因为一个坏 JSON 起不来。 */
function readConfig(logger) {
  try {
    const raw = fs.readFileSync(configPath(), 'utf8')
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return { ...DEFAULT_CONFIG }
    return sanitizeConfig({ ...DEFAULT_CONFIG, ...parsed }, logger)
  } catch (error) {
    if (error?.code !== 'ENOENT') logger?.warn?.('[token-insight] 读取配置失败，使用默认值: %s', error?.message)
    return { ...DEFAULT_CONFIG }
  }
}

/** 校验配置字段，防止面板写坏一个值导致统计口径漂移。 */
function sanitizeConfig(input, logger) {
  const out = { ...DEFAULT_CONFIG }
  out.enabled = input.enabled !== false
  out.showCache = input.showCache !== false
  out.showModels = input.showModels !== false
  out.includeSubagents = input.includeSubagents !== false
  // 默认 false：严格对齐官方 tokenUsage 口径（不计压缩调用）
  out.includeCompaction = input.includeCompaction === true
  const topN = Number(input.topN)
  out.topN = Number.isFinite(topN) && topN >= 1 && topN <= 50 ? Math.floor(topN) : DEFAULT_CONFIG.topN
  const ttl = Number(input.cacheTtlMs)
  out.cacheTtlMs = Number.isFinite(ttl) && ttl >= 0 && ttl <= 600000 ? Math.floor(ttl) : DEFAULT_CONFIG.cacheTtlMs
  // 时段必须完整覆盖 0–24：非法形状由 core 回退默认，绝不落库半套边界
  out.buckets = normalizeBuckets(input.buckets)
  if (logger && JSON.stringify(out.buckets) !== JSON.stringify(input.buckets ?? DEFAULT_BUCKETS)) {
    logger.info?.('[token-insight] 时段配置非法或不完整，已回退默认 0/6/12/18')
  }
  return out
}

/** 原子写配置：先写临时文件再 rename，避免半截 JSON。 */
function writeConfig(config) {
  const file = configPath()
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(config, null, 2), 'utf8')
  fs.renameSync(tmp, file)
}

/** 只信任回环地址：Host 与 Origin 都必须是回环，挡掉 DNS 重绑定页面。 */
function isLoopbackHost(host) {
  if (typeof host !== 'string' || !host) return false
  const hostname = host.startsWith('[') ? host.slice(0, host.indexOf(']') + 1) : host.split(':')[0]
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]' || hostname === '::1'
}

function isTrustedRequest(req) {
  if (!isLoopbackHost(req.headers.host)) return false
  const origin = req.headers.origin
  if (origin === undefined) return true // same-origin fetch 不带 Origin
  try {
    return isLoopbackHost(new URL(origin).host)
  } catch {
    return false
  }
}

function sendJson(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

/** 读取请求体（限制 64KB，防止被本地页面灌爆内存）。 */
async function readJsonBody(req, limit = 64 * 1024) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw new Error('payload-too-large')
    chunks.push(chunk)
  }
  if (!chunks.length) return {}
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

/**
 * 解析会话日志的磁盘根目录。
 *
 * 优先用持久化服务自己暴露的 `config.root`（用户可能通过 patch 改过位置），
 * 拿不到才回退官方默认 `$DSH_HOME/sessions`。
 */
function resolveSessionsRoot(services) {
  try {
    const root = services.persistence?.config?.root
    if (typeof root === 'string' && root.trim()) return root.trim()
  } catch {
    /* 代理拒绝或字段缺失，走默认值 */
  }
  return path.join(resolveDshHome(), 'sessions')
}

/**
 * 汇总本进程可见的全部会话事件。
 *
 * 数据源优先级：
 *  1. 官方持久化服务 `sessionPersistence.list()/open(id,'read')`
 *  2. 活跃会话 `sessions.list()` 的 `ownEvents()` —— 同 id 覆盖 1，且天然剔除 fork 前缀
 *  3. **直读回退**：仅当 1 与 2 都没拿到任何会话时才启用（见 raw-sessions.js 的说明）
 *
 * @param {object} services - 由可选注入填充的服务句柄（可能为空）
 */
async function collectCalls(services, config, logger) {
  const startedAt = Date.now()
  const collected = new Map() // sessionId -> { events, depth }
  let persistedCount = 0
  let persistenceError = null

  if (services.persistence) {
    try {
      const headers = await services.persistence.list()
      for (const item of headers) {
        const header = item && typeof item === 'object' && 'header' in item ? item.header : item
        if (!header?.id) continue
        try {
          const handle = await services.persistence.open(header.id, 'read')
          try {
            const { events } = await handle.read()
            collected.set(String(header.id), { events, depth: Number(header.delegationDepth) || 0 })
            persistedCount++
          } finally {
            await handle.close()
          }
        } catch (error) {
          // 单个会话损坏不应让整份统计失败
          logger?.warn?.('[token-insight] 跳过无法读取的会话 %s: %s', header.id, error?.message)
        }
      }
    } catch (error) {
      persistenceError = error?.message ?? String(error)
      logger?.warn?.('[token-insight] 会话持久化列表读取失败: %s', persistenceError)
    }
  }

  const sessions = services.sessions?.list?.() ?? []
  for (const session of sessions) {
    const id = String(session.id)
    const depth = Number(session.header?.delegationDepth) || 0
    let events
    try {
      events = session.ownEvents()
    } catch {
      events = session.snapshotEvents?.() ?? []
    }
    collected.set(id, { events, depth })
  }

  // ---- 直读回退 ----
  // 只有当官方两条路都没拿到任何会话时才启用。典型触发场景：磁盘会话格式版本
  // 高于本运行时支持版本，`list()` 会静默返回空数组（不报错），此时面板会显示 0。
  let rawFallback = false
  let rawStats = null
  if (collected.size === 0) {
    const root = resolveSessionsRoot(services)
    if (hasZstdSupport()) {
      try {
        const scanned = scanSessionRoot(root)
        rawStats = { root, files: scanned.files, failed: scanned.failed, cachedFiles: scanned.cachedFiles }
        if (scanned.sessions.length) {
          rawFallback = true
          for (const item of scanned.sessions) collected.set(item.id, { events: item.events, depth: item.depth })
          logger?.info?.('[token-insight] 官方数据源为空，已回退直读 %d 个会话日志（%s）', scanned.sessions.length, root)
        }
      } catch (error) {
        rawStats = { root, error: String(error?.message ?? error) }
        logger?.warn?.('[token-insight] 直读会话日志失败: %s', error?.message)
      }
    } else {
      rawStats = { root, error: 'zstd-unavailable' }
    }
  }

  const calls = []
  let eventCount = 0
  let skippedSubagentSessions = 0
  const extractOptions = { includeCompaction: config.includeCompaction === true }
  for (const { events, depth } of collected.values()) {
    eventCount += events.length
    if (!config.includeSubagents && depth > 0) {
      skippedSubagentSessions++
      continue
    }
    calls.push(...extractCalls(events, extractOptions))
  }

  return {
    calls,
    meta: {
      sessions: collected.size,
      persistedSessions: persistedCount,
      liveSessions: sessions.length,
      skippedSubagentSessions,
      events: eventCount,
      scanMs: Date.now() - startedAt,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      persistenceError,
      // 可观测性：区分「服务没注入」「注入了但列表为空」「回退直读」这几种完全不同的状态
      persistenceInjected: Boolean(services.persistence),
      sessionsInjected: Boolean(services.sessions),
      rawFallback,
      rawRoot: rawStats?.root ?? null,
      rawFiles: rawStats?.files ?? 0,
      rawFailed: rawStats?.failed ?? 0,
      rawError: rawStats?.error ?? null,
    },
  }
}

/**
 * 快照缓存：只缓存「聚合结果」，不缓存正确性判断。
 * 任何会话事件都会让缓存失效，因此活跃对话时数据仍然是实时的。
 */
function createSnapshotCache(ctx, services, logger) {
  let cached = null
  let inflight = null

  const invalidate = () => {
    cached = null
  }

  ctx.on?.('session/event', invalidate)
  ctx.on?.('session/created', invalidate)
  ctx.on?.('session/disposed', invalidate)

  return {
    invalidate,
    async get(config, force) {
      const now = Date.now()
      if (!force && cached && now - cached.at < config.cacheTtlMs) return cached.value
      if (inflight) return inflight

      inflight = (async () => {
        const { calls, meta } = await collectCalls(services, config, logger)
        const snapshot = aggregate(calls, { now: Date.now(), config, meta })
        cached = { at: Date.now(), value: snapshot }
        return snapshot
      })()

      try {
        return await inflight
      } finally {
        inflight = null
      }
    },
  }
}

/** 生成 `/tokens` 命令的纯文本摘要。 */
function formatSummary(snapshot) {
  const lines = [
    `Token 用量（${snapshot.today.date}）`,
    `今日 ${formatTokens(snapshot.today.total)} · 近 7 天 ${formatTokens(snapshot.week.total)} · 近 30 天 ${formatTokens(snapshot.month.total)}`,
    `累计 ${formatTokens(snapshot.totals.total)} tokens / ${snapshot.totals.calls} 次调用`,
  ]
  if (snapshot.today.total > 0) {
    const parts = snapshot.today.buckets.filter((b) => b.total > 0).map((b) => `${b.label} ${formatTokens(b.total)}`)
    if (parts.length) lines.push(`今日时段：${parts.join(' · ')}`)
  }
  for (const model of snapshot.models.slice(0, 5)) {
    lines.push(`  ${model.model}  今日 ${formatTokens(model.today.total)} / 7天 ${formatTokens(model.week.total)} / 30天 ${formatTokens(model.month.total)}`)
  }
  return lines.join('\n')
}

/**
 * 插件入口。所有依赖都走可选注入，缺什么都只是少一块能力，不会让整个
 * 组合加载失败。
 */
export function apply(ctx) {
  const logger = ctx.logger

  // 服务句柄由可选注入填充。cordis 的容器代理会拒绝访问未在 inject 里声明的
  // 服务，所以这里一律经 ctx.inject 取得，绝不直接读 ctx.sessions / ctx.sessionPersistence。
  const services = { sessions: null, persistence: null }
  const cache = createSnapshotCache(ctx, services, logger)

  ctx.inject(['sessions'], (sessionCtx) => {
    services.sessions = sessionCtx.sessions
    cache.invalidate()
  })

  ctx.inject(['sessionPersistence'], (persistenceCtx) => {
    services.persistence = persistenceCtx.sessionPersistence
    cache.invalidate()
    primeRawFallback()
  })

  /**
   * 预热直读回退。
   *
   * 冷扫本机 7 个会话 / 1 万事件约 1.6s，且 zstd 解压是同步的，会占住宿主事件循环。
   * 这件事不该发生在用户点开设置面板的瞬间（那正好可能是一次模型输出中）。
   * 所以启动后先安静地问一次官方数据源：真为空（典型是运行时版本旧于会话格式）
   * 才把直读结果算好放进记忆里，之后面板取数是毫秒级。
   */
  function primeRawFallback() {
    const timer = setTimeout(async () => {
      try {
        if (!services.persistence) return
        const headers = await services.persistence.list()
        if (headers.length) return // 官方能读，不需要回退
        scanSessionRoot(resolveSessionsRoot(services))
        logger?.info?.('[token-insight] 已预热会话日志直读缓存')
      } catch {
        /* 预热失败不影响正常取数，下次请求会再试 */
      }
    }, 2500)
    // 不要因为这个定时器拖住宿主退出
    timer.unref?.()
  }

  // ---- HTTP 路由：面板的数据来源 ----
  ctx.inject(['webServer'], (webCtx) => {
    webCtx.effect(
      () => webCtx.webServer.register({
        kind: 'exact',
        path: ROUTE_SNAPSHOT,
        handler: async (req, res) => {
          if (!isTrustedRequest(req)) return sendJson(res, 403, { error: 'request-not-trusted' })
          if (req.method !== 'GET') return sendJson(res, 405, { error: 'method-not-allowed' })

          const config = readConfig(logger)
          if (!config.enabled) {
            return sendJson(res, 200, {
              disabled: true,
              generatedAt: Date.now(),
              config: { enabled: false },
              reason: '插件统计已在面板中关闭',
            })
          }

          try {
            const url = new URL(req.url ?? '/', 'http://localhost')
            const force = url.searchParams.get('refresh') === '1'

            // 排障入口：当统计为 0 时，需要区分「服务没注入 / 注入但根目录读不到 / 会话格式不兼容」
            if (url.searchParams.get('debug') === '1') {
              return sendJson(res, 200, await describeServices(services, logger))
            }

            // 时段边界以插件配置为准，形状非法时 core 会回退默认
            const snapshot = await cache.get(config, force)
            return sendJson(res, 200, { disabled: false, ...snapshot })
          } catch (error) {
            logger?.warn?.('[token-insight] 生成快照失败: %s', error?.stack ?? error)
            return sendJson(res, 500, { error: 'snapshot-failed', message: String(error?.message ?? error) })
          }
        },
      }),
      'token-insight: snapshot route',
    )

    webCtx.effect(
      () => webCtx.webServer.register({
        kind: 'exact',
        path: ROUTE_CONFIG,
        handler: async (req, res) => {
          if (!isTrustedRequest(req)) return sendJson(res, 403, { error: 'request-not-trusted' })

          if (req.method === 'GET') {
            const config = readConfig(logger)
            return sendJson(res, 200, publicConfig(config))
          }
          if (req.method !== 'POST') return sendJson(res, 405, { error: 'method-not-allowed' })

          try {
            const patch = await readJsonBody(req)
            const next = sanitizeConfig({ ...readConfig(logger), ...patch }, logger)
            writeConfig(next)
            cache.invalidate()
            logger?.info?.('[token-insight] 配置已更新: enabled=%s showCache=%s topN=%d', next.enabled, next.showCache, next.topN)
            return sendJson(res, 200, publicConfig(next))
          } catch (error) {
            const status = error?.message === 'payload-too-large' ? 413 : 400
            return sendJson(res, status, { error: 'config-write-failed', message: String(error?.message ?? error) })
          }
        },
      }),
      'token-insight: config route',
    )

    logger?.info?.('[token-insight] 已挂载 %s 与 %s', ROUTE_SNAPSHOT, ROUTE_CONFIG)
  })

  // ---- /tokens 命令：不打开面板也能看一眼 ----
  ctx.inject(['commands'], (commandCtx) => {
    commandCtx.effect(
      () => commandCtx.commands.register({
        name: 'tokens',
        description: '查看今日 / 近 7 天 / 近 30 天的 token 消耗与模型分布',
        handler: async () => {
          const config = readConfig(logger)
          if (!config.enabled) return { kind: 'success', text: 'Token 用量统计已在设置面板中关闭。' }
          const snapshot = await cache.get(config, false)
          return { kind: 'success', text: formatSummary(snapshot) }
        },
      }),
      'token-insight: /tokens command',
    )
  })
}

/** 对外只暴露可写字段，避免把内部默认值混进面板。 */
function publicConfig(config) {
  return {
    enabled: config.enabled,
    showCache: config.showCache,
    showModels: config.showModels,
    includeSubagents: config.includeSubagents,
    includeCompaction: config.includeCompaction,
    topN: config.topN,
    buckets: config.buckets,
  }
}

/**
 * 排障用的服务自检。
 *
 * 统计为 0 有三种完全不同的原因，必须能一眼分清：
 *   a) 服务没注入（组合里没挂持久化后端）；
 *   b) 注入成功但根目录扫不到会话（root 解析错位）；
 *   c) 根目录有会话但读取/解析失败（格式或权限）。
 * 这里把 a/b 直接摊开，c 由 meta.persistenceError 反映。
 */
async function describeServices(services, logger) {
  const report = {
    dshHome: resolveDshHome(),
    configFile: configPath(),
    sessionsInjected: Boolean(services.sessions),
    persistenceInjected: Boolean(services.persistence),
    persistenceConstructor: services.persistence?.constructor?.name ?? null,
    persistenceKeys: services.persistence ? Object.keys(services.persistence) : [],
    persistenceConfig: null,
    listResult: null,
    listError: null,
    sample: null,
  }

  // 服务实例上的私有 config 在 JS 里仍可读，用来确认 root 到底指向哪儿
  try {
    const raw = services.persistence?.config
    if (raw && typeof raw === 'object') {
      report.persistenceConfig = { root: raw.root ?? null, compression: raw.compression ?? null }
    }
  } catch (error) {
    report.persistenceConfig = { error: String(error?.message ?? error) }
  }

  if (services.persistence) {
    try {
      const headers = await services.persistence.list()
      report.listResult = headers.length
      const first = headers[0]
      const header = first && typeof first === 'object' && 'header' in first ? first.header : first
      report.sample = header ? { id: header.id, createdAt: header.createdAt, delegationDepth: header.delegationDepth } : null

      // 探针：read() 到底交回多少事件，以及前几条的类型。
      // 统计为 0 时，这一步能区分「读不到会话」和「读到了但没有计费事件」。
      if (header?.id) {
        const handle = await services.persistence.open(header.id, 'read')
        try {
          const result = await handle.read()
          report.readProbe = {
            eventCount: result.events.length,
            firstTypes: result.events.slice(0, 6).map((event) => `${event.type}#${event.seq}`),
            inheritedEventCount: handle.inheritedEventCount,
          }
        } finally {
          await handle.close()
        }
      }
    } catch (error) {
      report.listError = String(error?.message ?? error)
      logger?.warn?.('[token-insight] 自检读取失败: %s', report.listError)
    }
  }

  // 直读回退的自检：官方 list() 为空时，这条路径能否补上数据。
  // `listResult: 0` + `raw.sessions > 0` 就是「运行时版本旧于会话格式」的确定信号。
  const rawRoot = resolveSessionsRoot(services)
  try {
    const scanned = scanSessionRoot(rawRoot)
    let usageEvents = 0
    for (const item of scanned.sessions) {
      for (const event of item.events) if (event?.data?.usage) usageEvents++
    }
    report.raw = {
      root: rawRoot,
      zstd: hasZstdSupport(),
      files: scanned.files,
      sessions: scanned.sessions.length,
      failed: scanned.failed,
      cachedFiles: scanned.cachedFiles,
      usageEvents,
      firstIds: scanned.sessions.slice(0, 3).map((item) => item.id),
    }
  } catch (error) {
    report.raw = { root: rawRoot, error: String(error?.message ?? error) }
  }

  return report
}

export default { name, inject, apply }
