# Token 用量洞察（dsh-token-insight）

DeepSeek Harness（DSH）插件。在「设置」里加一节 Token 用量面板，回答一个问题：
**今天烧了多少 token —— 分时段、近 7 天、近 30 天，分别落在哪个模型上？**

计费口径与官方 `@deepseek-ai/dsh-token-meter` 的 `tokenUsage` 投影**逐会话完全一致**
（见[计费口径](#计费口径)）。只读、离线、不上传任何数据。

[English](README.md) · [让 AI 帮你装](docs/ai-install.md)

---

## 功能

| | |
| --- | --- |
| **今日分时段** | 凌晨 00–06 / 上午 06–12 / 下午 12–18 / 晚间 18–24，边界可配置，不只是标签 |
| **近 7 天** | 逐日柱状图，标峰值与今天 |
| **近 30 天** | 同一张图的密集模式 |
| **按模型型号** | 今日 / 7 天 / 30 天 + 缓存命中率，按 `provider/model` 分行 |
| **开关** | 启用统计 · 显示缓存明细 · 显示模型拆分 · 计入子代理会话 · 计入压缩调用 · 模型显示条数 |

---

## 计费口径

先看这一节再信数字。

DSH 核心已经在 `@deepseek-ai/dsh-token-meter` 里做了计量，它的 `tokenUsage` 投影就是权威口径。所以本插件是**复刻**它，而不是自己发明一套：

```
usageOf(event):
  assistant/message 带 data.usage          → 用它
  assistant/message、assistant/attempt     → 取 data.stream 里最后一个 usage chunk
  其他事件                                  → 无采样

apply(state, event):
  llm/retry-started                 → 丢弃未结算的槽（重试前那次是真实消耗）
  非 assistant/message|attempt      → 跳过
  按 (turn, step) 归并：后面的采样【替换】前面的，绝不累加
  四桶：inputTokens / outputTokens / cacheReadTokens ?? 0 / cacheWriteTokens ?? 0
  compaction/*                      → 不属于这个投影
```

两个最容易搞错的地方：

- **不能按事件条数计。** 一次 API 调用会依次上报多个 usage 采样（流式中间值 → 最终值）。按条数累加就是重复计费。本机真实数据里 1688 条 `assistant/message` 只对应 1208 个不同的调用槽。
- **不能丢掉 `assistant/attempt`。** 被取消、被重试的尝试同样花了 provider 的 token。丢掉它在这台机器上会少算约 100 万 token。

不变式：`totalTokens = 未缓存输入 + 输出 + 缓存读 + 缓存写`。provider 上报的 `totalTokens` 恒等于该和，所以以和为准。

### 用证据说话

`scripts/lib/official-oracle.mjs` 是官方投影的逐行移植，作为独立的参照实现。`scripts/compare-official.mjs` 把每个真实会话同时喂给两套实现：

```
$ node scripts/compare-official.mjs
会话                事件   官方 tokenUsage     本插件              差值   官方槽  本插件
session-41886099-0   1363       80,555,147       80,555,147          0    229    229
session-c2990ef4-7   2355      173,485,386      173,485,386          0    432    432
session-bbe4f899-5   5017      474,361,190      474,361,190          0    886    886

结论：token 总量完全一致，调用次数完全一致
```

`scripts/test-raw.mjs` 每次运行都断言同样的相等关系 —— 口径一旦漂移，测试红，而不是悄悄把面板数字改掉。

一处刻意的偏离：四桶全为 0 但 provider 仍上报 `totalTokens` 时，插件把它记作未分类输入而不是丢掉。官方投影在这种情形会记 0。

---

## 安装

### 要求

- 有 CLI 管理的 profile（默认 `web`）。**`desktop` profile 归 Electron 应用独占，CLI 会拒绝写入。**
- Node.js ≥ 22.13（直读回退需要 `zlib.zstdDecompressSync`，22.15 起提供）。

### 三条命令

```bash
git clone https://github.com/cndoin/dsh-token-insight.git "$HOME/.dsh/plugins/dsh-token-insight"
dsh plugin --profile web add link:"$HOME/.dsh/plugins/dsh-token-insight"
dsh plugin --profile web install
```

然后重启宿主（`dsh web`）。host 半部只在进程启动时挂载。

验证：

```bash
grep -A6 '"dsh"' "$HOME/.dsh/profiles/web/package.json"
# dsh-token-insight 必须出现在 dsh.profile.bundles 里
```

> **报 `declares no dsh.bundle`？** pnpm 不一定会为 `link:` 依赖建根链接。自己补一个：
> Windows 用 junction（`New-Item -ItemType Junction -Path "$HOME\.dsh\profiles\web\node_modules\dsh-token-insight" -Target <克隆目录>`），
> 其他系统用软链；并在 profile 的 `package.json` 的 `dependencies` 里写上
> `"dsh-token-insight": "link:<绝对路径>"`，再跑一次 `dsh plugin --profile web install`。

### 让 AI 替你装

把 [docs/ai-install.md](docs/ai-install.md) 末尾那段 prompt 复制给有 shell 权限的 AI 助手即可。那份文档是写给 agent 看的：精确命令、验证步骤、故障对照表，以及红线（不许碰 `$DSH_HOME/sessions`、不许手改 `bundles`、不许装到 `desktop`）。

---

## 在哪查看

**设置 → Token 用量**。注册进 `settings.section` 槽位，`order: 12` —— 排在「模型」之后、「插件」之前。夹在两个用户本来就会点进去的分区之间，不会被挤到设置页最底部。

### 卸载

```bash
dsh plugin --profile web remove dsh-token-insight
```

---

## 配置

落盘在 `$DSH_HOME/storages/dsh-token-insight/config.json`，原子写（tmp + rename），每次读取都校验 —— 文件损坏时回退默认值，而不是让插件起不来。

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 关掉后端点直接返回停用状态，完全停止扫描 |
| `showCache` | `true` | 缓存明细与命中率 |
| `showModels` | `true` | 按型号拆分表 |
| `includeSubagents` | `true` | 关掉后只统计 `delegationDepth === 0` 的会话 |
| `includeCompaction` | `false` | 是否计入 `compaction/summary`。**默认关**以对齐官方投影；压缩是真实花费，所以做成可选而不是删掉 |
| `topN` | `8` | 型号显示条数：5 / 8 / 12 / 20 |
| `cacheTtlMs` | `20000` | 聚合结果缓存 TTL |
| `buckets` | 0/6/12/18 | 时段边界。必须完整覆盖 0–24、不重叠；非法形状整体回退，绝不落库半套配置 |

---

## HTTP 端点

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| `GET` | `/plugins/dsh-token-insight/snapshot` | 聚合快照 |
| `GET` | `…/snapshot?refresh=1` | 绕过缓存 |
| `GET` | `…/snapshot?debug=1` | 排障：当前数据源、会话数、直读统计 |
| `GET` | `/plugins/dsh-token-insight/config` | 读配置 |
| `POST` | `…/config` | 浅合并配置（64KB 上限） |

安全约束：`Host` 与 `Origin` 都必须是回环（挡 DNS 重绑定），否则 `403`；方法不对 `405`，请求体超限 `413`。任何会话文件都不会被写入。

---

## 数据来源

1. `ctx.sessionPersistence.list()` / `open(id, 'read')` —— 官方路径。
2. `ctx.sessions.list()` → `session.ownEvents()` —— 活跃会话，同 id 覆盖路径 1，并剔除 fork 继承前缀，避免子任务重复计入父会话历史。
3. **直读日志回退** —— 仅当 1、2 都拿不到任何会话时启用。

### 为什么需要回退

`listArtifacts()` 捕获 `SessionFormatUnsupportedError` 后直接 `continue`：磁盘会话格式比运行时新时，`list()` 返回**空数组且不报错**。面板于是显示 0，看起来像插件坏了。

本机实测：运行时只写 v3，磁盘会话是 v4 → `listResult: 0`、`listError: null`。回退直接解析 `sessions/**/session.vN.jsonl[.zstd]`：多帧 zstd 逐帧解、v3/v4 两代按版本去重（取新版）、按 `size+mtime` 记忆、启动后 2.5 秒预热 —— 避免用户点开面板的瞬间在宿主事件循环上做 1.6 秒同步解压。

走这条路径时面板页脚会标出数据源并带悬浮说明。根治办法仍是升级运行时，让 `SESSION_FORMAT_VERSION` 追上磁盘会话版本。

---

## 结构

```
lib/core.js          纯聚合。不 import node / DSH，host 与测试共用。
lib/raw-sessions.js  多帧 zstd 读取 + 代际去重 + 记忆化。
lib/index.js         host 半部：路由、配置、可选注入、TTL 缓存。
lib/client.js        浏览器半部：手写懒 CJS，无需 TS 构建。
cordis.patch.yml     只 insert 自己的条目。
docs/ai-install.md   面向 agent 的安装手册。
```

一个值得知道的设计取舍：**没有增量计数器**。分桶必须按「事件发生时间」而不是「处理时间」，增量一旦漏一次事件（热重载、崩溃、并发写）误差会永久留在账上且无法自愈。全量重算 + 短 TTL 冷扫约 1.6 秒（1 万事件）、热扫 2 毫秒，天然自愈。

插件规范合规性：

- 函数式 `export const name / inject / apply`，另给 cordis 一个 `default` 导出。
- 顶层 `inject: []`；所有服务都经 `ctx.inject([...])` 取得，绝不直接读 `ctx`（cordis 的 `Context` 代理对未声明访问会抛错）。
- client 半部通过 `window.__ModuleLoader__.load({ id, factory })` 注册，`id` 等于包名，React 从共享模块表 `require`，不自带副本。
- manifest 只声明 `dsh.bundle.patch` 与 `dsh.client.{platform,inject}`。
- 只用公开服务：`sessions`、`sessionPersistence`、`webServer`、`slots`、`commands`。

---

## 开发

```bash
node scripts/selftest.mjs          # 27 项 —— 核心不变式 + 反向样本
node scripts/test-raw.mjs          # 17 项 —— zstd 多帧、去重、官方参照交叉验证
node scripts/test-host.mjs         # 25 项 —— 路由、守卫、配置落盘、直读回退
NODE_PATH=<隔离 node_modules> node scripts/test-client.cjs   # 25 项 —— 真实 React 渲染
node scripts/compare-official.mjs  # 口径对照报告；任何漂移都返回非 0
```

共 69 项断言（25 个测试组）。测试围绕**反向样本**设计，因为「永远报警」的检测器能通过任何正向测试：

- 关掉「显示缓存明细」后必须不出现 `data-cache-detail` —— 开关自己的说明文案里有「缓存写」，否则断言会被它满足。
- 流式 `assistant/attempt` 里的 `999 × 4` 诱饵值不得进入总量。
- 一个会话的两代文件只能算一次，且必须取 v4 —— 都算会翻倍，取 v3 会静默丢尾巴。
- 先断言 `zstd` 能力存在：平台不支持时回退无法工作，测试必须直接失败而不是跳过。

---

## 许可

MIT
