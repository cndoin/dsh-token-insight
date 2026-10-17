/**
 * Token 用量洞察 —— DeepSeek Harness（DSH）插件浏览器半部。
 *
 * 载体格式：DSH 客户端插件不是普通 ESM，而是「懒 CJS 模块表」——
 * 必须调用 `window.__ModuleLoader__.load({ id, factory })`，由 boot 图在首次
 * require 时执行工厂。id 必须与包名一致，否则 host 半部伺服
 * `/plugins/<id>/client.js` 时对不上。
 *
 * 依赖只从 loader 的共享模块表里取（react），不自带 React 副本 ——
 * 否则会出现两套 React 实例、hooks 直接抛错。
 *
 * 结构上刻意拆成两层：
 *   TokenInsightView  —— 纯展示组件，只吃 props，可被静态渲染器直接测；
 *   TokenInsightPanel —— 容器，负责取数、轮询、写配置。
 * 这样「面板在每种状态下渲染成什么」是可断言的，而不是只能靠肉眼。
 */
window.__ModuleLoader__.load({
  id: 'dsh-token-insight',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const react = require('react')
    const h = react.createElement

    /** 设置页 slot 的注册 id。 */
    const SECTION_ID = 'token-insight'
    const STYLE_ID = 'dsh-token-insight-styles'
    const SNAPSHOT_URL = '/plugins/dsh-token-insight/snapshot'
    const CONFIG_URL = '/plugins/dsh-token-insight/config'

    /** 面板打开时的轮询间隔。 */
    const POLL_MS = 15000

    // ---------------------------------------------------------------- 工具函数

    /** 与 host 半部一致的紧凑数字格式。 */
    function fmt(value) {
      const n = Number(value) || 0
      if (n >= 1e9) return (n / 1e9).toFixed(1) + 'B'
      if (n >= 1e6) return (n / 1e6).toFixed(n >= 1e7 ? 0 : 1) + 'M'
      if (n >= 1e3) return (n / 1e3).toFixed(n >= 1e4 ? 0 : 1) + 'k'
      return String(n)
    }

    /** 完整千分位，用于 tooltip 与明细。 */
    function full(value) {
      return (Number(value) || 0).toLocaleString('zh-CN')
    }

    function pct(value, total) {
      if (!total) return 0
      return Math.round((value / total) * 100)
    }

    /** YYYY-MM-DD → MM-DD */
    function shortDate(dateKey) {
      const parts = String(dateKey || '').split('-')
      return parts.length === 3 ? parts[1] + '-' + parts[2] : String(dateKey || '')
    }

    /** YYYY-MM-DD → 周几 */
    function weekday(dateKey) {
      const parts = String(dateKey || '').split('-').map(Number)
      if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) return ''
      return '日一二三四五六'[new Date(parts[0], parts[1] - 1, parts[2]).getDay()]
    }

    function clockOf(ts) {
      const d = new Date(Number(ts) || Date.now())
      return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0')
    }

    // ------------------------------------------------------------------ 样式表

    /**
     * 全部颜色走 DSH 主题变量（--dsw-*），明暗主题自动跟随；
     * fallback 选中性值，即便变量缺失也不会出现「白底黑字糊在暗色界面上」。
     */
    const CSS = `
.ti-root{display:flex;flex-direction:column;gap:18px;width:100%;min-width:0;font-size:13px;line-height:1.5;color:inherit}
.ti-dim{color:var(--dsw-text-secondary,#8b8f96);font-size:12px}
.ti-row{display:flex;align-items:center;gap:12px;min-width:0}

.ti-card{box-sizing:border-box;width:100%;min-width:0;border:1px solid var(--dsw-border-color,rgba(128,128,128,.22));border-radius:12px;padding:16px 18px}
.ti-card-head{display:flex;align-items:baseline;justify-content:space-between;gap:12px;margin-bottom:14px;min-width:0}
.ti-card-title{margin:0;font-size:13px;font-weight:600;letter-spacing:.01em}
.ti-card-sub{margin:0;font-size:11px;color:var(--dsw-text-tertiary,#9ca3af);white-space:nowrap}

/* 关键数字 */
.ti-kpis{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:14px}
.ti-kpi{display:flex;flex-direction:column;gap:3px;min-width:0}
.ti-kpi-value{font-size:clamp(16px,1.6vw,21px);font-weight:650;line-height:1.15;letter-spacing:-.02em;font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ti-kpi-label{font-size:11px;color:var(--dsw-text-secondary,#8b8f96);white-space:nowrap}
.ti-kpi-primary .ti-kpi-value{font-size:clamp(20px,2vw,26px)}

/* 今日分时段 */
.ti-buckets{display:flex;flex-direction:column;gap:9px}
.ti-bucket{display:grid;grid-template-columns:56px minmax(0,1fr) 72px 44px;align-items:center;gap:10px;min-width:0}
.ti-bucket-name{display:flex;align-items:baseline;gap:4px;font-size:12px;color:var(--dsw-text-secondary,#8b8f96);white-space:nowrap;overflow:hidden}
.ti-bucket-range{font-size:10px;color:var(--dsw-text-tertiary,#9ca3af)}
.ti-bucket-track{position:relative;height:9px;border-radius:5px;background:var(--dsw-fill-quaternary,rgba(128,128,128,.16));overflow:hidden}
.ti-bucket-fill{position:absolute;inset:0 auto 0 0;border-radius:5px;background:var(--dsw-accent-color,#4d8df6);transition:width .3s ease}
.ti-bucket-value{font-size:12px;font-variant-numeric:tabular-nums;text-align:right;white-space:nowrap}
.ti-bucket-share{font-size:11px;color:var(--dsw-text-tertiary,#9ca3af);text-align:right;font-variant-numeric:tabular-nums}

/* 柱状图 */
.ti-chart{display:flex;align-items:flex-end;gap:3px;height:72px;width:100%;min-width:0}
.ti-chart[data-dense='true']{gap:2px}
.ti-bar{position:relative;flex:1 1 0;min-width:0;height:100%;display:flex;align-items:flex-end;cursor:default}
.ti-bar-inner{width:100%;border-radius:3px 3px 0 0;background:var(--dsw-accent-color,#4d8df6);opacity:.85;transition:height .3s ease,opacity .15s ease}
.ti-bar:hover .ti-bar-inner{opacity:1}
.ti-bar[data-empty='true'] .ti-bar-inner{background:var(--dsw-fill-quaternary,rgba(128,128,128,.16));opacity:1;height:2px !important}
.ti-bar[data-today='true'] .ti-bar-inner{outline:1px solid var(--dsw-text-secondary,#8b8f96);outline-offset:1px}
.ti-bar-tip{position:absolute;bottom:calc(100% + 6px);left:50%;transform:translate(-50%,3px);z-index:5;padding:6px 8px;border-radius:6px;background:#111827;color:#fff;font-size:11px;line-height:1.45;white-space:nowrap;pointer-events:none;opacity:0;transition:opacity .12s ease,transform .12s ease}
.ti-bar:hover .ti-bar-tip{opacity:1;transform:translate(-50%,0)}
.ti-axis{display:flex;justify-content:space-between;margin-top:6px;font-size:10px;color:var(--dsw-text-tertiary,#9ca3af)}

/* 模型表 */
.ti-table{width:100%;border-collapse:collapse;font-size:12px}
.ti-table th{text-align:right;font-weight:500;font-size:11px;color:var(--dsw-text-tertiary,#9ca3af);padding:0 0 8px;white-space:nowrap}
.ti-table th:first-child{text-align:left}
.ti-table td{padding:7px 0;border-top:1px solid var(--dsw-border-color,rgba(128,128,128,.16));text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
.ti-table td:first-child{text-align:left;white-space:normal;padding-right:12px}
.ti-table tr:first-child td{border-top:0}
.ti-model-name{display:block;font-size:12px;font-weight:550;overflow:hidden;text-overflow:ellipsis}
.ti-model-route{display:block;font-size:10px;color:var(--dsw-text-tertiary,#9ca3af)}
.ti-hit{font-size:11px;color:var(--dsw-text-secondary,#8b8f96)}

/* 开关 */
.ti-switches{display:flex;flex-direction:column;gap:2px}
.ti-switch{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:9px 0;border-top:1px solid var(--dsw-border-color,rgba(128,128,128,.16))}
.ti-switch:first-child{border-top:0}
.ti-switch-text{display:flex;flex-direction:column;gap:1px;min-width:0}
.ti-switch-label{font-size:12px;font-weight:520}
.ti-switch-desc{font-size:11px;color:var(--dsw-text-tertiary,#9ca3af)}
.ti-toggle{position:relative;flex:0 0 auto;width:34px;height:20px;border:0;border-radius:10px;padding:0;background:var(--dsw-fill-quaternary,rgba(128,128,128,.3));cursor:pointer;transition:background .15s ease}
.ti-toggle[data-on='true']{background:var(--dsw-accent-color,#4d8df6)}
.ti-toggle::after{content:'';position:absolute;top:2px;left:2px;width:16px;height:16px;border-radius:50%;background:#fff;transition:transform .15s ease;box-shadow:0 1px 2px rgba(0,0,0,.25)}
.ti-toggle[data-on='true']::after{transform:translateX(14px)}
.ti-toggle:disabled{opacity:.5;cursor:not-allowed}

.ti-btn{border:1px solid var(--dsw-border-color,rgba(128,128,128,.3));border-radius:7px;padding:4px 11px;background:transparent;color:inherit;font-size:12px;cursor:pointer;transition:background .12s ease}
.ti-btn:hover:not(:disabled){background:var(--dsw-fill-quaternary,rgba(128,128,128,.14))}
.ti-btn:disabled{opacity:.5;cursor:not-allowed}

.ti-select{border:1px solid var(--dsw-border-color,rgba(128,128,128,.3));border-radius:7px;padding:3px 6px;background:transparent;color:inherit;font-size:12px;cursor:pointer}

.ti-error{margin-top:12px;padding:10px 12px;border-radius:8px;border:1px solid rgba(220,80,80,.4);background:rgba(220,80,80,.08);font-size:12px}
.ti-off{display:flex;flex-direction:column;gap:10px;padding:22px 0;align-items:center;text-align:center}
.ti-off-title{font-size:13px;font-weight:600}
.ti-footer{display:flex;flex-wrap:wrap;gap:6px 14px;font-size:10px;color:var(--dsw-text-tertiary,#9ca3af)}
.ti-note{color:var(--dsw-accent-color,#4f8cff);cursor:help;border-bottom:1px dotted currentColor}
@media (max-width:560px){.ti-kpis{grid-template-columns:repeat(2,minmax(0,1fr))}.ti-bucket{grid-template-columns:48px minmax(0,1fr) 60px}}
`

    /** 注入样式表；重复挂载时复用同一份。返回卸载器。 */
    function installStyles() {
      if (typeof document === 'undefined') return () => {}
      if (document.getElementById(STYLE_ID)) return () => {}
      const style = document.createElement('style')
      style.id = STYLE_ID
      style.textContent = CSS
      document.head.appendChild(style)
      return () => {
        style.remove()
      }
    }

    // ------------------------------------------------------------------ 数据层

    /**
     * 拉取快照。
     * force=true 绕过 host 侧缓存（手动刷新 / 改配置后用），
     * 轮询走缓存，避免每次轮询都重扫全部会话日志。
     */
    function useInsight() {
      const [state, setState] = react.useState({ status: 'loading', data: null, error: null })
      const [request, setRequest] = react.useState({ n: 0, force: false })

      react.useEffect(() => {
        let alive = true
        const controller = typeof AbortController !== 'undefined' ? new AbortController() : null
        const url = SNAPSHOT_URL + (request.force ? '?refresh=1' : '')

        fetch(url, { credentials: 'same-origin', signal: controller ? controller.signal : undefined })
          .then((response) => {
            if (!response.ok) throw new Error('HTTP ' + response.status)
            return response.json()
          })
          .then((data) => {
            if (alive) setState({ status: 'ready', data, error: null })
          })
          .catch((error) => {
            if (!alive) return
            if (controller && controller.signal.aborted) return
            setState((prev) => ({
              status: prev.data ? 'ready' : 'error',
              data: prev.data,
              error: String(error && error.message ? error.message : error),
            }))
          })

        return () => {
          alive = false
          if (controller) controller.abort()
        }
      }, [request.n, request.force])

      react.useEffect(() => {
        const timer = setInterval(() => setRequest((prev) => ({ n: prev.n + 1, force: false })), POLL_MS)
        return () => clearInterval(timer)
      }, [])

      const refresh = react.useCallback(() => setRequest((prev) => ({ n: prev.n + 1, force: true })), [])
      return [state, refresh]
    }

    /** 写配置，成功后回读一次。 */
    function useConfigWriter(refresh) {
      const [saving, setSaving] = react.useState(false)
      const [error, setError] = react.useState(null)

      const save = react.useCallback(
        (patch) => {
          setSaving(true)
          setError(null)
          fetch(CONFIG_URL, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(patch),
          })
            .then((response) => {
              if (!response.ok) throw new Error('HTTP ' + response.status)
              return response.json()
            })
            .then(() => refresh())
            .catch((err) => setError(String(err && err.message ? err.message : err)))
            .finally(() => setSaving(false))
        },
        [refresh],
      )

      return { save, saving, error }
    }

    // ------------------------------------------------------------------ 子组件

    /** 单个开关行。 */
    function Switch(props) {
      return h(
        'div',
        { className: 'ti-switch' },
        h(
          'div',
          { className: 'ti-switch-text' },
          h('span', { className: 'ti-switch-label' }, props.label),
          props.desc ? h('span', { className: 'ti-switch-desc' }, props.desc) : null,
        ),
        h('button', {
          type: 'button',
          className: 'ti-toggle',
          'data-on': props.checked ? 'true' : 'false',
          role: 'switch',
          'aria-checked': props.checked ? 'true' : 'false',
          'aria-label': props.label,
          disabled: Boolean(props.disabled),
          onClick: () => props.onChange(!props.checked),
        }),
      )
    }

    /** 今日分时段条。 */
    function TodayBuckets(props) {
      const { buckets, total } = props
      return h(
        'div',
        { className: 'ti-buckets' },
        buckets.map((bucket) => {
          const share = pct(bucket.total, total)
          return h(
            'div',
            { className: 'ti-bucket', key: bucket.id, 'data-empty': bucket.total === 0 ? 'true' : 'false' },
            h(
              'span',
              { className: 'ti-bucket-name', title: bucket.label },
              bucket.label,
              h('span', { className: 'ti-bucket-range' }, String(bucket.fromHour).padStart(2, '0') + '–' + String(bucket.toHour).padStart(2, '0')),
            ),
            h(
              'div',
              { className: 'ti-bucket-track', title: full(bucket.total) + ' tokens · ' + bucket.calls + ' 次调用' },
              h('div', { className: 'ti-bucket-fill', style: { width: (bucket.total === 0 ? 0 : Math.max(share, 2)) + '%' } }),
            ),
            h('span', { className: 'ti-bucket-value' }, fmt(bucket.total)),
            h('span', { className: 'ti-bucket-share' }, share > 0 ? share + '%' : '—'),
          )
        }),
      )
    }

    /** 近 N 天柱状图。 */
    function DayChart(props) {
      const { days, title, dense } = props
      const max = days.reduce((acc, day) => Math.max(acc, day.total), 0)
      const todayKey = days.length ? days[days.length - 1].date : ''
      const middle = days[Math.floor(days.length / 2)]
      return h(
        'div',
        { className: 'ti-card' },
        h(
          'div',
          { className: 'ti-card-head' },
          h('h3', { className: 'ti-card-title' }, title),
          h('span', { className: 'ti-card-sub' }, '峰值 ' + fmt(max)),
        ),
        h(
          'div',
          { className: 'ti-chart', 'data-dense': dense ? 'true' : 'false' },
          days.map((day) =>
            h(
              'div',
              {
                className: 'ti-bar',
                key: day.date,
                'data-empty': day.total === 0 ? 'true' : 'false',
                'data-today': day.date === todayKey ? 'true' : 'false',
              },
              h('div', {
                className: 'ti-bar-inner',
                style: { height: max > 0 ? Math.max((day.total / max) * 100, day.total > 0 ? 4 : 0) + '%' : '0%' },
              }),
              h('div', { className: 'ti-bar-tip' }, shortDate(day.date) + ' 周' + weekday(day.date) + ' · ' + fmt(day.total) + ' · ' + day.calls + ' 次'),
            ),
          ),
        ),
        h(
          'div',
          { className: 'ti-axis' },
          h('span', null, shortDate(days[0] ? days[0].date : '')),
          dense ? null : h('span', null, shortDate(middle ? middle.date : '')),
          h('span', null, '今天'),
        ),
      )
    }

    /** 按模型的用量表。 */
    function ModelTable(props) {
      const { models, topN, showCache } = props
      const visible = models.slice(0, topN)
      if (!visible.length) return h('p', { className: 'ti-dim' }, '还没有产生计费调用。')
      return h(
        'table',
        { className: 'ti-table' },
        h(
          'thead',
          null,
          h(
            'tr',
            null,
            h('th', null, '模型'),
            h('th', null, '今日'),
            h('th', null, '近 7 天'),
            h('th', null, '近 30 天'),
            h('th', null, showCache ? '缓存命中' : '累计'),
          ),
        ),
        h(
          'tbody',
          null,
          visible.map((model) =>
            h(
              'tr',
              { key: model.key },
              h(
                'td',
                null,
                h('span', { className: 'ti-model-name', title: model.model }, model.model),
                h('span', { className: 'ti-model-route' }, model.provider),
              ),
              h('td', null, fmt(model.today.total)),
              h('td', null, fmt(model.week.total)),
              h('td', null, fmt(model.month.total)),
              h(
                'td',
                { className: 'ti-hit' },
                showCache ? (model.cacheHitRate === null || model.cacheHitRate === undefined ? '—' : Math.round(model.cacheHitRate * 100) + '%') : fmt(model.all.total),
              ),
            ),
          ),
        ),
      )
    }

    // -------------------------------------------------------------- 展示组件

    /**
     * 纯展示组件：只吃 props，不发请求、不读全局状态。
     * 因此每种状态（加载中 / 停用 / 出错 / 正常）都能被静态渲染直接断言。
     */
    function TokenInsightView(props) {
      const { data, loading, fetchError, saving, saveError, onRefresh, onToggle, onTopN } = props

      // 插件被手动停用：给出明确原因与一键恢复，而不是一张空表格
      if (data && data.disabled) {
        return h(
          'div',
          { className: 'ti-root', 'data-state': 'disabled' },
          h(
            'div',
            { className: 'ti-off' },
            h('span', { className: 'ti-off-title' }, 'Token 用量统计已关闭'),
            h('span', { className: 'ti-dim' }, data.reason || '打开下方开关即可恢复统计。关闭期间不会扫描会话日志。'),
            h(
              'button',
              { type: 'button', className: 'ti-btn', disabled: saving, onClick: () => onToggle({ enabled: true }) },
              saving ? '正在恢复…' : '重新启用',
            ),
          ),
          saveError ? h('div', { className: 'ti-error' }, '保存失败：' + saveError) : null,
        )
      }

      if (!data) {
        if (loading) return h('div', { className: 'ti-root', 'data-state': 'loading' }, h('p', { className: 'ti-dim' }, '正在统计…'))
        return h(
          'div',
          { className: 'ti-root', 'data-state': 'error' },
          h('div', { className: 'ti-error' }, '无法从宿主读取统计数据：' + (fetchError || '未知错误')),
          h('p', { className: 'ti-dim' }, '请确认插件 host 半部已加载（运行中的 dsh web 需要重启才会生效）。'),
        )
      }

      const config = data.config || {}
      const showCache = config.showCache !== false
      const totals = data.totals || {}
      const today = data.today || { buckets: [], total: 0, date: '' }
      const week = data.week || { days: [], total: 0 }
      const month = data.month || { days: [], total: 0 }
      const models = data.models || []
      const meta = data.meta || {}

      const kpis = [
        { label: '今日', value: today.total, primary: true },
        { label: '近 7 天', value: week.total },
        { label: '近 30 天', value: month.total },
        { label: '累计', value: totals.total },
      ]

      return h(
        'div',
        { className: 'ti-root', 'data-state': 'ready' },

        // 概览
        h(
          'div',
          { className: 'ti-card' },
          h(
            'div',
            { className: 'ti-card-head' },
            h('h3', { className: 'ti-card-title' }, '概览'),
            h(
              'div',
              { className: 'ti-row' },
              h('span', { className: 'ti-card-sub' }, today.date + ' 周' + weekday(today.date)),
              h('button', { type: 'button', className: 'ti-btn', onClick: onRefresh, disabled: loading }, '刷新'),
            ),
          ),
          h(
            'div',
            { className: 'ti-kpis' },
            kpis.map((kpi) =>
              h(
                'div',
                { className: 'ti-kpi' + (kpi.primary ? ' ti-kpi-primary' : ''), key: kpi.label },
                h('span', { className: 'ti-kpi-value', title: full(kpi.value) + ' tokens' }, fmt(kpi.value)),
                h('span', { className: 'ti-kpi-label' }, kpi.label),
              ),
            ),
          ),
          showCache
            ? h(
                'div',
                { className: 'ti-row', 'data-cache-detail': 'true', style: { marginTop: 14, flexWrap: 'wrap', gap: '6px 18px' } },
                h('span', { className: 'ti-dim' }, '未缓存输入 ' + fmt(totals.input)),
                h('span', { className: 'ti-dim' }, '输出 ' + fmt(totals.output)),
                h('span', { className: 'ti-dim' }, '缓存读 ' + fmt(totals.cacheRead)),
                h('span', { className: 'ti-dim' }, '缓存写 ' + fmt(totals.cacheWrite)),
                h('span', { className: 'ti-dim' }, '缓存命中率 ' + (data.cacheHitRate === null || data.cacheHitRate === undefined ? '—' : Math.round(data.cacheHitRate * 100) + '%')),
                h('span', { className: 'ti-dim' }, '调用 ' + full(totals.calls) + ' 次'),
              )
            : h('div', { className: 'ti-row', style: { marginTop: 14, gap: 18 } }, h('span', { className: 'ti-dim' }, '调用 ' + full(totals.calls) + ' 次')),
          fetchError ? h('div', { className: 'ti-error' }, '刷新失败，显示的是上一次结果：' + fetchError) : null,
        ),

        // 今日分时段
        h(
          'div',
          { className: 'ti-card' },
          h(
            'div',
            { className: 'ti-card-head' },
            h('h3', { className: 'ti-card-title' }, '今日分时段'),
            h('span', { className: 'ti-card-sub' }, '合计 ' + fmt(today.total)),
          ),
          TodayBuckets({ buckets: today.buckets, total: today.total }),
        ),

        DayChart({ days: week.days, title: '近 7 天', dense: false }),
        DayChart({ days: month.days, title: '近 30 天', dense: true }),

        // 模型
        config.showModels === false
          ? null
          : h(
              'div',
              { className: 'ti-card' },
              h(
                'div',
                { className: 'ti-card-head' },
                h('h3', { className: 'ti-card-title' }, '按模型'),
                h('span', { className: 'ti-card-sub' }, models.length + ' 个型号'),
              ),
              ModelTable({ models, topN: config.topN || 8, showCache }),
            ),

        // 开关
        h(
          'div',
          { className: 'ti-card' },
          h('div', { className: 'ti-card-head' }, h('h3', { className: 'ti-card-title' }, '设置')),
          h(
            'div',
            { className: 'ti-switches' },
            Switch({
              label: '启用统计',
              desc: '关闭后不再扫描会话日志，端点直接返回停用状态',
              checked: config.enabled !== false,
              disabled: saving,
              onChange: (value) => onToggle({ enabled: value }),
            }),
            Switch({
              label: '显示缓存明细',
              desc: '展示未缓存输入 / 缓存读 / 缓存写与命中率',
              checked: showCache,
              disabled: saving,
              onChange: (value) => onToggle({ showCache: value }),
            }),
            Switch({
              label: '显示模型拆分',
              desc: '按 provider / 型号列出用量',
              checked: config.showModels !== false,
              disabled: saving,
              onChange: (value) => onToggle({ showModels: value }),
            }),
            Switch({
              label: '计入子代理会话',
              desc: '关闭后只统计主会话自身的调用',
              checked: config.includeSubagents !== false,
              disabled: saving,
              onChange: (value) => onToggle({ includeSubagents: value }),
            }),
            Switch({
              label: '计入压缩调用',
              desc: '官方 tokenUsage 口径不含 compaction/summary；开启后把这部分也算进总量',
              checked: config.includeCompaction === true,
              disabled: saving,
              onChange: (value) => onToggle({ includeCompaction: value }),
            }),
            h(
              'div',
              { className: 'ti-switch' },
              h(
                'div',
                { className: 'ti-switch-text' },
                h('span', { className: 'ti-switch-label' }, '模型显示条数'),
                h('span', { className: 'ti-switch-desc' }, '按近 30 天用量排序后取前 N'),
              ),
              h(
                'select',
                {
                  className: 'ti-select',
                  value: String(config.topN || 8),
                  disabled: saving,
                  onChange: (event) => onTopN(Number(event.target.value)),
                },
                [5, 8, 12, 20].map((n) => h('option', { value: String(n), key: n }, String(n))),
              ),
            ),
          ),
          saveError ? h('div', { className: 'ti-error' }, '保存失败：' + saveError) : null,
        ),

        // 数据来源（可核对的元信息）
        h(
          'div',
          { className: 'ti-footer' },
          h('span', null, '数据源：' + (meta.sessions || 0) + ' 个会话 / ' + full(meta.events || 0) + ' 条事件'),
          h('span', null, '持久化会话 ' + (meta.persistedSessions || 0)),
          // 直读回退要说明白：这不是异常，而是运行时读不了更新的会话格式时的兜底
          meta.rawFallback
            ? h('span', { className: 'ti-note', title: '官方持久化服务读不到会话（通常是会话格式版本高于当前运行时），已改为直接解析会话日志' }, '会话日志直读')
            : null,
          h('span', null, '扫描耗时 ' + (meta.scanMs || 0) + ' ms'),
          h('span', null, '时区 ' + (meta.timezone || '—')),
          h('span', null, '更新于 ' + clockOf(data.generatedAt)),
          meta.persistenceError ? h('span', null, '持久化读取失败：' + meta.persistenceError) : null,
          meta.rawError ? h('span', null, '日志直读失败：' + meta.rawError) : null,
        ),
      )
    }

    /** 容器：取数 + 写配置，把结果交给展示组件。 */
    function TokenInsightPanel() {
      const [state, refresh] = useInsight()
      const writer = useConfigWriter(refresh)
      return TokenInsightView({
        data: state.data,
        loading: state.status === 'loading',
        fetchError: state.error,
        saving: writer.saving,
        saveError: writer.error,
        onRefresh: refresh,
        onToggle: writer.save,
        onTopN: (topN) => writer.save({ topN }),
      })
    }

    // ------------------------------------------------------------ 插件注册

    /** 只依赖 slot 服务：没有 UI 框架时宿主半部依然可以工作。 */
    exports.inject = ['slots']

    exports.apply = function apply(ctx) {
      ctx.effect(() => installStyles(), 'token-insight: styles')

      // `settings.section` 是设置页的列表型 slot；
      // label 用函数形式，DSH 每次渲染导航时重新取值。
      //
      // order 取 12：官方分区为 general(0) / models(10) / plugins(15) /
      // agent-presets(20)，用量与「模型」最相关，就摆在模型之后、插件之前，
      // 既不会被挤到设置页最底部，也不抢「通用」的位置。
      ctx.effect(
        () =>
          ctx.slots.inject('settings.section', () =>
            ctx.slots.register(
              {
                name: 'settings.section',
                id: SECTION_ID,
                order: 12,
                label: () => 'Token 用量',
                inject: () => ({}),
              },
              TokenInsightPanel,
            ),
          ),
        'token-insight: settings section',
      )
    }

    // 仅用于静态渲染测试与离屏预览；cordis 只认 apply / inject，多余字段无害。
    exports.__internal = { TokenInsightView, TokenInsightPanel, fmt, weekday, shortDate, CSS }

    return module.exports
  },
})
