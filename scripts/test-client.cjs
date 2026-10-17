#!/usr/bin/env node
/**
 * client 半部测试（CJS，用真实 React 静态渲染）。
 *
 * 为什么不用 jsdom 点按钮：面板的价值在于「每种状态下画出来的东西对不对」。
 * 静态渲染能把 loading / 停用 / 出错 / 正常四种状态逐一定死，
 * 顺带验证 slot 注册参数 —— 这是宿主能不能把页面挂到设置里去的唯一契约。
 *
 * 运行：
 *   NODE_PATH=<隔离 workspace 的 node_modules> node scripts/test-client.cjs
 */
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

// 先确认 react 可用，否则给出可操作的提示而不是一堆 undefined
let React, ReactDOMServer
try {
  React = require('react')
  ReactDOMServer = require('react-dom/server')
} catch (error) {
  console.error('缺少 react / react-dom。请先安装到隔离 workspace：')
  console.error('  cd ~/.workbuddy/binaries/node/workspace && npm install react@18 react-dom@18')
  console.error(String(error.message))
  process.exit(2)
}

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

// ---------------------------------------------------------- 载入插件半部

const clientPath = path.join(__dirname, '..', 'lib', 'client.js')
const code = fs.readFileSync(clientPath, 'utf8')

let captured = null
const sandbox = {
  window: {
    __ModuleLoader__: {
      load(definition) {
        captured = definition
      },
    },
  },
  console,
}
vm.runInNewContext(code, sandbox, { filename: 'lib/client.js' })

check('客户端文件以 __ModuleLoader__.load 形式注册', () => {
  assert.ok(captured, '没有调用 window.__ModuleLoader__.load')
  assert.equal(captured.id, 'dsh-token-insight', 'id 必须与包名一致，否则宿主伺服路径对不上')
  assert.equal(typeof captured.factory, 'function')
})

const plugin = captured.factory(require)

check('暴露 apply / inject', () => {
  assert.equal(typeof plugin.apply, 'function')
  // 跨 vm 上下文的数组原型不同，不能用 deepEqual 比较引用
  assert.equal(String(plugin.inject), 'slots')
})

const { TokenInsightView, fmt, weekday, shortDate } = plugin.__internal

// ------------------------------------------------------------ 造测试数据

/** 造一份结构完整的快照。 */
function makeSnapshot(overrides = {}) {
  const buckets = [
    { id: 'night', label: '凌晨', fromHour: 0, toHour: 6, total: 0, calls: 0 },
    { id: 'morning', label: '上午', fromHour: 6, toHour: 12, total: 1000, calls: 3, input: 900, output: 100, cacheRead: 0, cacheWrite: 0 },
    { id: 'afternoon', label: '下午', fromHour: 12, toHour: 18, total: 3000, calls: 5, input: 2000, output: 1000, cacheRead: 0, cacheWrite: 0 },
    { id: 'evening', label: '晚间', fromHour: 18, toHour: 24, total: 0, calls: 0 },
  ]
  const day = (date, total, calls) => ({ date, total, calls, input: total, output: 0, cacheRead: 0, cacheWrite: 0 })
  const weekDays = ['2026-10-17', '2026-10-16', '2026-10-15', '2026-10-14', '2026-10-13', '2026-10-12', '2026-10-11'].map((d, i) => day(d, i === 0 ? 4000 : 0, i === 0 ? 8 : 0)).reverse()
  const monthDays = Array.from({ length: 30 }, (_, i) => day('2026-10-' + String(i + 1).padStart(2, '0'), i === 29 ? 4000 : 0, 0))

  return {
    disabled: false,
    generatedAt: Date.now(),
    config: { enabled: true, showCache: true, showModels: true, includeSubagents: true, topN: 8, buckets },
    today: { date: '2026-10-17', total: 4000, input: 2900, output: 1100, cacheRead: 0, cacheWrite: 0, calls: 8, buckets },
    week: { days: weekDays, total: 4000, input: 2900, output: 1100, cacheRead: 0, cacheWrite: 0, calls: 8 },
    month: { days: monthDays, total: 4000, input: 2900, output: 1100, cacheRead: 0, cacheWrite: 0, calls: 8 },
    models: [
      { key: 'p1/model-alpha', provider: 'p1', model: 'model-alpha', today: { total: 3000 }, week: { total: 3000 }, month: { total: 3000 }, all: { total: 3000 }, cacheHitRate: 0.93 },
      { key: 'p2/model-beta', provider: 'p2', model: 'model-beta', today: { total: 1000 }, week: { total: 1000 }, month: { total: 1000 }, all: { total: 1000 }, cacheHitRate: null },
      { key: 'p3/model-gamma', provider: 'p3', model: 'model-gamma', today: { total: 0 }, week: { total: 0 }, month: { total: 0 }, all: { total: 0 }, cacheHitRate: 0 },
    ],
    totals: { total: 4000, input: 2900, output: 1100, cacheRead: 0, cacheWrite: 0, calls: 8 },
    cacheHitRate: 0.93,
    meta: { sessions: 7, persistedSessions: 7, liveSessions: 0, events: 10018, scanMs: 132, timezone: 'Asia/Shanghai' },
    ...overrides,
  }
}

/** 渲染成静态 HTML。 */
function render(props) {
  return ReactDOMServer.renderToStaticMarkup(React.createElement(TokenInsightView, props))
}

/** 默认的 handler 桩。 */
function handlers(extra = {}) {
  return { onRefresh: () => {}, onToggle: () => {}, onTopN: () => {}, ...extra }
}

/** 数某个标签出现次数。 */
function count(html, needle) {
  return html.split(needle).length - 1
}

// ------------------------------------------------------------------- 用例

console.log('=== 1. 四种状态 ===')

check('加载中：给出「正在统计」而不是空白', () => {
  const html = render({ data: null, loading: true, fetchError: null, saving: false, saveError: null, ...handlers() })
  assert.ok(html.includes('正在统计'), html)
  assert.ok(html.includes('data-state="loading"'))
})

check('取数失败：说明原因并提示重启宿主', () => {
  const html = render({ data: null, loading: false, fetchError: 'HTTP 404', saving: false, saveError: null, ...handlers() })
  assert.ok(html.includes('无法从宿主读取统计数据'))
  assert.ok(html.includes('HTTP 404'))
  assert.ok(html.includes('需要重启'), '应提示 host 半部要重启才生效')
})

check('已停用：给出恢复入口而不是空表格', () => {
  const html = render({ data: { disabled: true, reason: '插件统计已在面板中关闭' }, loading: false, fetchError: null, saving: false, saveError: null, ...handlers() })
  assert.ok(html.includes('Token 用量统计已关闭'))
  assert.ok(html.includes('重新启用'))
  assert.ok(html.includes('data-state="disabled"'))
  assert.ok(!html.includes('今日分时段'), '停用态不应渲染统计卡片')
})

check('正常态渲染四个核心区：概览 / 时段 / 趋势 / 模型', () => {
  const html = render({ data: makeSnapshot(), loading: false, fetchError: null, saving: false, saveError: null, ...handlers() })
  assert.ok(html.includes('data-state="ready"'))
  assert.ok(html.includes('概览'))
  assert.ok(html.includes('今日分时段'))
  assert.ok(html.includes('近 7 天'))
  assert.ok(html.includes('近 30 天'))
  assert.ok(html.includes('按模型'))
})

console.log('\n=== 2. 今日分时段 ===')

check('四个时段全部渲染，且带时间范围', () => {
  const html = render({ data: makeSnapshot(), loading: false, fetchError: null, saving: false, saveError: null, ...handlers() })
  for (const label of ['凌晨', '上午', '下午', '晚间']) assert.ok(html.includes(label), '缺少时段 ' + label)
  assert.ok(html.includes('00–06'))
  assert.ok(html.includes('06–12'))
  assert.ok(html.includes('12–18'))
  assert.ok(html.includes('18–24'))
})

check('时段占比按今日总量正确计算（下午 3000/4000 = 75%）', () => {
  const html = render({ data: makeSnapshot(), loading: false, fetchError: null, saving: false, saveError: null, ...handlers() })
  assert.ok(html.includes('75%'), '下午应显示 75%')
  assert.ok(html.includes('25%'), '上午应显示 25%')
})

check('空白时段显示 — 而不是 0%，且不画进度条', () => {
  const html = render({ data: makeSnapshot(), loading: false, fetchError: null, saving: false, saveError: null, ...handlers() })
  assert.ok(html.includes('—'))
  assert.ok(html.includes('data-empty="true"'), '空时段应带 data-empty 标记')
})

check('今日总量为 0 时不出现 NaN / Infinity', () => {
  const snapshot = makeSnapshot()
  snapshot.today = { date: '2026-10-17', total: 0, calls: 0, buckets: snapshot.today.buckets.map((b) => ({ ...b, total: 0, calls: 0 })) }
  const html = render({ data: snapshot, loading: false, fetchError: null, saving: false, saveError: null, ...handlers() })
  assert.ok(!html.includes('NaN'))
  assert.ok(!html.includes('Infinity'))
})

console.log('\n=== 3. 趋势图 ===')

check('近 7 天画 7 根柱、近 30 天画 30 根柱', () => {
  const html = render({ data: makeSnapshot(), loading: false, fetchError: null, saving: false, saveError: null, ...handlers() })
  assert.equal(count(html, 'class="ti-bar"'), 7 + 30, '柱子总数应为 37')
  assert.equal(count(html, 'ti-chart" data-dense="true"'), 1, '30 天图应为密集模式')
})

check('今天那根柱有高亮标记', () => {
  const html = render({ data: makeSnapshot(), loading: false, fetchError: null, saving: false, saveError: null, ...handlers() })
  assert.ok(html.includes('data-today="true"'))
})

console.log('\n=== 4. 模型表与开关 ===')

check('模型表列出型号与 provider 路由', () => {
  const html = render({ data: makeSnapshot(), loading: false, fetchError: null, saving: false, saveError: null, ...handlers() })
  assert.ok(html.includes('model-alpha'))
  assert.ok(html.includes('model-beta'))
  assert.ok(html.includes('p1'), '应显示 provider 以便区分同名型号')
})

check('缓存命中率按模型显示，无命中率的显示 —', () => {
  const html = render({ data: makeSnapshot(), loading: false, fetchError: null, saving: false, saveError: null, ...handlers() })
  assert.ok(html.includes('93%'), 'model-alpha 命中率应为 93%')
  assert.ok(html.includes('—'), 'model-beta 无命中率应显示 —')
})

check('关闭「显示缓存明细」后不再出现缓存字段', () => {
  const snapshot = makeSnapshot()
  snapshot.config.showCache = false
  const html = render({ data: snapshot, loading: false, fetchError: null, saving: false, saveError: null, ...handlers() })
  assert.ok(!html.includes('data-cache-detail'), '缓存明细行不该渲染（开关说明文字不算）')
  assert.ok(!html.includes('缓存命中率'), '不该出现缓存命中率')
  assert.ok(html.includes('调用 8 次'), '应保留调用次数')
})

check('关闭「显示模型拆分」后整块消失', () => {
  const snapshot = makeSnapshot()
  snapshot.config.showModels = false
  const html = render({ data: snapshot, loading: false, fetchError: null, saving: false, saveError: null, ...handlers() })
  assert.ok(!html.includes('按模型'))
})

check('topN 生效：只渲染前 N 个型号', () => {
  const snapshot = makeSnapshot()
  snapshot.config.topN = 2
  const html = render({ data: snapshot, loading: false, fetchError: null, saving: false, saveError: null, ...handlers() })
  assert.ok(html.includes('model-alpha'))
  assert.ok(html.includes('model-beta'))
  assert.ok(!html.includes('model-gamma'), 'topN=2 时第三个型号不应出现')
})

check('五个开关都渲染，且状态可读（aria-checked）', () => {
  const html = render({ data: makeSnapshot(), loading: false, fetchError: null, saving: false, saveError: null, ...handlers() })
  for (const label of ['启用统计', '显示缓存明细', '显示模型拆分', '计入子代理会话', '计入压缩调用']) {
    assert.ok(html.includes(label), '缺少开关 ' + label)
  }
  assert.equal(count(html, 'role="switch"'), 5)
  // 压缩调用默认关闭（严格对齐官方 tokenUsage 口径），其余四个默认开启
  assert.equal(count(html, 'aria-checked="true"'), 4, '默认应有 4 个开启、压缩调用关闭')
})

check('开启「计入压缩调用」后该开关变为选中态', () => {
  const snapshot = makeSnapshot()
  snapshot.config.includeCompaction = true
  const html = render({ data: snapshot, loading: false, fetchError: null, saving: false, saveError: null, ...handlers() })
  assert.equal(count(html, 'aria-checked="true"'), 5)
})

console.log('\n=== 5. 元信息与格式化 ===')

check('页脚给出可核对的数据来源（会话数 / 事件数 / 扫描耗时 / 时区）', () => {
  const html = render({ data: makeSnapshot(), loading: false, fetchError: null, saving: false, saveError: null, ...handlers() })
  assert.ok(html.includes('10018') || html.includes('10,018'), '应显示事件数')
  assert.ok(html.includes('132 ms'))
  assert.ok(html.includes('Asia/Shanghai'))
})

check('保存失败时给出提示，不静默吞掉', () => {
  const html = render({ data: makeSnapshot(), loading: false, fetchError: null, saving: false, saveError: 'HTTP 500', ...handlers() })
  assert.ok(html.includes('保存失败'))
  assert.ok(html.includes('HTTP 500'))
})

check('fmt 与 host 半部口径一致', () => {
  assert.equal(fmt(0), '0')
  assert.equal(fmt(999), '999')
  assert.equal(fmt(1500), '1.5k')
  assert.equal(fmt(15000), '15k')
  assert.equal(fmt(1500000), '1.5M')
  assert.equal(fmt(15000000), '15M')
  assert.equal(fmt(1200000000), '1.2B')
})

check('日期工具：MM-DD 与周几', () => {
  assert.equal(shortDate('2026-10-17'), '10-17')
  assert.equal(weekday('2026-10-17'), '六')
  assert.equal(weekday('bad'), '')
})

console.log('\n=== 6. slot 注册契约 ===')

check('apply 注册 settings.section，id / order / label 正确', () => {
  const registered = []
  const ctx = {
    effect: (fn) => fn(),
    slots: {
      inject: (name, cb) => cb(name),
      register: (options, Component) => {
        registered.push({ options, Component })
        return () => {}
      },
    },
  }
  plugin.apply(ctx)
  assert.equal(registered.length, 1, '应只注册一个设置页')
  const { options, Component } = registered[0]
  assert.equal(options.name, 'settings.section')
  assert.equal(options.id, 'token-insight')
  assert.equal(typeof options.order, 'number')
  assert.equal(options.label(), 'Token 用量')
  assert.equal(typeof Component, 'function')
})

check('slot 注册失败会冒泡到 effect 而不是静默（便于排查组合冲突）', () => {
  const ctx = {
    effect: (fn) => fn(),
    slots: {
      inject: (name, cb) => cb(name),
      register: () => {
        throw new Error('duplicate-slot-id')
      },
    },
  }
  assert.throws(() => plugin.apply(ctx), /duplicate-slot-id/)
})

console.log(`\n=== 结果：${passed} 通过 / ${failed} 失败 ===`)
if (failed > 0) {
  for (const f of failures) console.log(`\n${f.name}\n${f.error.stack}`)
  process.exit(1)
}
