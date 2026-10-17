#!/usr/bin/env node
/**
 * 用真实数据离屏渲染一份面板预览（`node scripts/make-preview.cjs`）。
 *
 * 目的有两个：
 *  1. 验证展示组件在**真实体量的数据**（7 个模型 / 30 天 / 亿级 token）下排版不塌；
 *     test-client.cjs 用的是小数值样本，位数一多才会暴露截断、换行、对齐问题。
 *  2. 产出一份可以直接打开看的静态页，不必启动 dsh。
 *
 * 数据取自本机 ~/.dsh/sessions（只读），渲染用的是**真实组件**，不是另画一份。
 *
 * 运行：
 *   NODE_PATH=<隔离 workspace 的 node_modules> node scripts/make-preview.cjs
 */
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

let React, ReactDOMServer
try {
  React = require('react')
  ReactDOMServer = require('react-dom/server')
} catch (error) {
  console.error('缺少 react / react-dom，跳过预览生成：' + error.message)
  process.exit(2)
}

const { createElement: h } = React

async function main() {
  // ---- 1. 取真实数据 ----
  const { scanSessionRoot } = await import('../lib/raw-sessions.js')
  const core = await import('../lib/core.js')

  const realRoot = path.join(require('node:os').homedir(), '.dsh', 'sessions')
  let snapshot
  if (fs.existsSync(realRoot)) {
    const scanned = scanSessionRoot(realRoot)
    const calls = scanned.sessions.flatMap((s) => core.extractCalls(s.events))
    snapshot = core.aggregate(calls, {
      now: Date.now(),
      config: core.DEFAULT_CONFIG,
      meta: {
        sessions: scanned.sessions.length,
        persistedSessions: 0,
        liveSessions: 0,
        events: scanned.sessions.reduce((n, s) => n + s.events.length, 0),
        scanMs: 12,
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        rawFallback: true,
        rawFiles: scanned.files,
        rawFailed: 0,
        rawError: null,
      },
    })
    console.log(`真实数据：${scanned.sessions.length} 个会话 / ${snapshot.totals.calls} 次调用 / ${snapshot.totals.total} tokens`)
  } else {
    console.log('未找到本机会话，改为渲染空数据形态（用于检查 0 值排版）')
    snapshot = core.aggregate([], {
      now: Date.now(),
      config: core.DEFAULT_CONFIG,
      meta: { sessions: 0, events: 0, scanMs: 0, timezone: 'Asia/Shanghai' },
    })
  }

  const payload = { disabled: false, ...snapshot, generatedAt: Date.now() }

  // ---- 2. 用真实组件渲染 ----
  const code = fs.readFileSync(path.join(__dirname, '..', 'lib', 'client.js'), 'utf8')
  let captured = null
  vm.runInNewContext(
    code,
    { window: { __ModuleLoader__: { load: (d) => (captured = d) } }, console },
    { filename: 'lib/client.js' },
  )
  const plugin = captured.factory(require)
  const { TokenInsightView, CSS } = plugin.__internal

  const html = ReactDOMServer.renderToStaticMarkup(
    h(TokenInsightView, {
      data: payload,
      loading: false,
      fetchError: null,
      saving: false,
      saveError: null,
      onRefresh() {},
      onToggle() {},
      onTopN() {},
    }),
  )

  // ---- 3. 套上 DSH 的浅色外观变量 ----
  const page = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Token 用量洞察 · 面板预览</title>
<style>
:root{
  --dsw-text-primary:#111827; --dsw-text-secondary:#4b5563; --dsw-text-tertiary:#9ca3af;
  --dsw-border-color:rgba(17,24,39,.12); --dsw-accent-color:#4f8cff;
  --dsw-fill-quaternary:rgba(17,24,39,.04); --dsw-fill-tertiary:rgba(17,24,39,.06);
}
body{margin:0;padding:32px;background:#f7f8fa;font:14px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;color:#111827}
.wrap{max-width:720px;margin:0 auto;background:#fff;border:1px solid rgba(17,24,39,.08);border-radius:14px;padding:20px 22px 18px;box-shadow:0 1px 2px rgba(17,24,39,.04),0 8px 24px rgba(17,24,39,.06)}
.cap{max-width:720px;margin:0 auto 12px;font-size:12px;color:#6b7280}
.cap b{color:#111827;font-weight:600}
${CSS}
</style>
</head>
<body>
<div class="cap"><b>Token 用量洞察</b> — 用本机真实会话数据、由插件真实组件渲染。这是静态快照，非实时。</div>
<div class="wrap">${html}</div>
</body>
</html>`

  const out = path.join(__dirname, '..', 'scratch', 'preview.html')
  fs.mkdirSync(path.dirname(out), { recursive: true })
  fs.writeFileSync(out, page, 'utf8')
  console.log('已写出 ' + out)
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
