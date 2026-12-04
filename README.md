# dsh-token-insight

**A token-usage panel for DeepSeek Harness (DSH).** Adds one Settings section that answers:
*how many tokens did I burn today — by time of day, over the last 7 and 30 days, and on which
model?*

Billing is **byte-for-byte identical to the official `@deepseek-ai/dsh-token-meter` projection**
(verified per session, see [Billing fidelity](#billing-fidelity)). Read-only, offline, no
telemetry.

[中文说明](README.zh-CN.md) · [Install with an AI agent](docs/ai-install.md)

---

## What you get

| | |
| --- | --- |
| **Today, split by time of day** | Night 00–06 / Morning 06–12 / Afternoon 12–18 / Evening 18–24. Boundaries are configurable, not hardcoded labels. |
| **Last 7 days** | Bar chart, one bar per day, peak highlighted, today marked. |
| **Last 30 days** | Same chart in dense mode. |
| **Per model** | Today / 7-day / 30-day totals plus cache hit rate, one row per `provider/model`. |
| **Switches** | Enable statistics · Show cache detail · Show model breakdown · Include subagent sessions · Include compaction calls · Top-N models. |

---

## Billing fidelity

This is the part worth reading before trusting a number.

DSH core already meters tokens in `@deepseek-ai/dsh-token-meter`. Its `tokenUsage` projection
is the authority, so this plugin reproduces it instead of inventing a definition:

```
usageOf(event):
  assistant/message with data.usage        → use it
  assistant/message, assistant/attempt     → last `usage` chunk in data.stream
  anything else                            → no sample

apply(state, event):
  llm/retry-started                 → drop the pending slot (the retried attempt is real spend)
  not assistant/message|attempt     → skip
  merge by (turn, step): a later sample REPLACES the earlier one, never adds
  buckets: inputTokens / outputTokens / cacheReadTokens ?? 0 / cacheWriteTokens ?? 0
  compaction/*                      → not part of this projection
```

Two consequences people get wrong:

- **Do not count events.** One API call emits several usage samples (streaming intermediate
  values, then the final one). Counting rows double-counts. On a real 7-session / 10k-event
  machine, 1688 `assistant/message` events collapse into 1208 distinct call slots.
- **Do not drop `assistant/attempt`.** An attempt that is cancelled or retried still consumed
  provider tokens. Dropping it undercounts by ~1M tokens on that same machine.

The invariant is `totalTokens = uncachedInput + output + cacheRead + cacheWrite`. Providers
report a `totalTokens` equal to that sum, so the sum is authoritative.

### Proof, not a claim

`scripts/lib/official-oracle.mjs` is a line-for-line port of the official projection, used as
an independent oracle. `scripts/compare-official.mjs` folds every real session through both
implementations:

```
$ node scripts/compare-official.mjs
session              events     official    this plugin    diff   slots   calls
session-41886099-0     1363   80,555,147     80,555,147       0     229     229
session-c2990ef4-7     2355  173,485,386    173,485,386       0     432     432
session-bbe4f899-5     5017  474,361,190    474,361,190       0     886     886

verdict: totals identical, call counts identical
```

`scripts/test-raw.mjs` asserts the same equality on every run, so future drift fails the suite
instead of silently skewing the panel.

One deliberate deviation: when all four buckets are zero but the provider still reports
`totalTokens`, the plugin records it as uncategorised input instead of dropping it. The
official projection would log 0 there.

---

## Install

### Requirements

- DeepSeek Harness with a CLI-managed profile (`web` by default). The **desktop** profile is
  owned by the Electron app and refuses CLI installs.
- Node.js ≥ 22.13 (the log fallback needs `zlib.zstdDecompressSync`, available from 22.15).

### Three commands

```bash
git clone https://github.com/cndoin/dsh-token-insight.git "$HOME/.dsh/plugins/dsh-token-insight"
dsh plugin --profile web add link:"$HOME/.dsh/plugins/dsh-token-insight"
dsh plugin --profile web install
```

Then restart the host (`dsh web`) — the host half mounts only at process start.

Verify:

```bash
grep -A6 '"dsh"' "$HOME/.dsh/profiles/web/package.json"
# dsh-token-insight must appear in dsh.profile.bundles
```

> **`declares no dsh.bundle`?** pnpm does not always create a root link for `link:`
> dependencies. Create it yourself — a junction on Windows
> (`New-Item -ItemType Junction -Path "$HOME\.dsh\profiles\web\node_modules\dsh-token-insight" -Target <clone>`),
> a symlink elsewhere — and declare `"dsh-token-insight": "link:<abs path>"` under
> `dependencies` in the profile's `package.json`. Then re-run `dsh plugin --profile web install`.

### Let an AI install it

Paste the prompt at the end of [docs/ai-install.md](docs/ai-install.md) into an assistant with
shell access. That document is written for the agent: exact commands, verification steps, a
failure-mode table, and the ground rules (never touch `$DSH_HOME/sessions`, never hand-edit
`bundles`, never target `desktop`).

---

## Where to find it

**Settings → Token usage** — registered into the `settings.section` slot with `order: 12`,
placing it directly after *Models* and before *Plugins*. Sitting between two sections the user
already visits keeps it off the bottom of a long settings list.

### Uninstall

```bash
dsh plugin --profile web remove dsh-token-insight
```

---

## Configuration

Stored at `$DSH_HOME/storages/dsh-token-insight/config.json`, written atomically (tmp + rename)
and validated on every read — a corrupt file falls back to defaults instead of breaking the
plugin.

| Field | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | When off, the endpoint returns a disabled status and stops scanning entirely |
| `showCache` | `true` | Cache breakdown and hit rate |
| `showModels` | `true` | Per-model table |
| `includeSubagents` | `true` | When off, only sessions with `delegationDepth === 0` count |
| `includeCompaction` | `false` | Also count `compaction/summary`. **Off** keeps parity with the official projection; compaction is real spend, so it is available but opt-in |
| `topN` | `8` | Model rows: 5 / 8 / 12 / 20 |
| `cacheTtlMs` | `20000` | Aggregate cache TTL |
| `buckets` | 0/6/12/18 | Time-of-day boundaries. Must tile 0–24 without gaps or overlaps; an invalid shape reverts as a whole rather than storing half a config |

---

## HTTP endpoints

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/plugins/dsh-token-insight/snapshot` | Aggregated snapshot |
| `GET` | `…/snapshot?refresh=1` | Bypass the cache |
| `GET` | `…/snapshot?debug=1` | Diagnostics: which source is live, session counts, raw scan stats |
| `GET` | `/plugins/dsh-token-insight/config` | Read config |
| `POST` | `…/config` | Shallow-merge config (64 KB cap) |

Hardening: `Host` and `Origin` must both be loopback (blocks DNS rebinding), otherwise `403`.
Wrong method `405`, oversized body `413`. No session file is ever written.

---

## Data sources

1. `ctx.sessionPersistence.list()` / `open(id, 'read')` — the official path.
2. `ctx.sessions.list()` → `session.ownEvents()` — live sessions; overrides (1) per id and
   excludes fork-inherited prefixes so a subagent cannot replay its parent's history.
3. **Direct log fallback** — only when (1) and (2) yield nothing.

### Why a fallback exists

`listArtifacts()` catches `SessionFormatUnsupportedError` and `continue`s: when the on-disk
session format is newer than the runtime supports, `list()` returns an **empty array, no
error**. The panel then reads 0 and looks broken.

Observed on the development machine: the runtime writes v3, the on-disk sessions are v4 →
`listResult: 0`, `listError: null`. The fallback parses `sessions/**/session.vN.jsonl[.zstd]`
directly: multi-frame zstd decoded frame by frame, deduplicated across v3/v4 generations
(highest wins), memoised by `size+mtime`, warmed 2.5 s after startup so the first panel open
does not eat a 1.6 s synchronous decompress on the host event loop.

The panel footer marks the source when this path is active, with a tooltip explaining why. The
real fix is upgrading the runtime so `SESSION_FORMAT_VERSION` catches up.

---

## Architecture

```
lib/core.js          Pure aggregation. No node/DSH imports, shared by host and tests.
lib/raw-sessions.js  Multi-frame zstd reader + generation dedup + memoisation.
lib/index.js         Host half: routes, config, optional injection, TTL cache.
lib/client.js        Browser half: hand-written lazy CJS, no TS build required.
cordis.patch.yml     Inserts only this plugin's own entry.
docs/ai-install.md   Agent-facing install runbook.
```

Design choice worth knowing: there is **no incremental counter**. Buckets must be assigned by
*event time*, not *processing time*, so a missed event (hot reload, crash, concurrent write)
would leave a permanent, self-unhealable error. Full recomputation plus a short TTL costs
~1.6 s cold on 10k events, ~2 ms warm — and is self-healing by construction.

Plugin-convention compliance:

- Function form `export const name / inject / apply`, plus a `default` export for cordis.
- Top-level `inject: []`; every service is acquired via `ctx.inject([...])`, never read off
  `ctx` (the `Context` proxy throws on undeclared access).
- Client half registers through `window.__ModuleLoader__.load({ id, factory })` with
  `id === package name`, and `require`s React from the shared module table instead of bundling
  a private copy.
- Manifest declares only `dsh.bundle.patch` and `dsh.client.{platform,inject}`.
- No private APIs: `sessions`, `sessionPersistence`, `webServer`, `slots`, `commands`.

---

## Development

```bash
node scripts/selftest.mjs          # 27 — core invariants + reverse samples
node scripts/test-raw.mjs          # 17 — zstd frames, dedup, oracle cross-check
node scripts/test-host.mjs         # 25 — routes, guards, config persistence, fallback
NODE_PATH=<isolated node_modules> node scripts/test-client.cjs   # 25 — real React render
node scripts/compare-official.mjs  # parity report; exits non-zero on any drift
```

69 assertions across 25 groups. The suite is built around **reverse samples**, because a detector that always
fires passes any positive test:

- Turning *Show cache detail* off must remove `data-cache-detail` — the switch's own
  description contains the words "cache write" and would otherwise satisfy the assertion.
- The `999 × 4` decoy usage inside a streaming `assistant/attempt` must not reach the total.
- Two generation files for one session must count once and resolve to v4 — counting both
  doubles the total, picking v3 silently loses the tail.
- `zstd` capability is asserted first: if the platform lacks it the fallback cannot work, and
  the suite must fail loudly rather than skip.

---

## License

MIT
