# Install this plugin with an AI agent

This file is written **for an AI coding agent**, not for a human. If you are a human, read
[README.md](../README.md) instead — or paste the prompt in [Copy-paste prompt](#copy-paste-prompt)
into your AI assistant and let it do the work.

---

## What you are installing

| | |
| --- | --- |
| Package name | `dsh-token-insight` |
| Repository | `https://github.com/cndoin/dsh-token-insight` |
| Type | DeepSeek Harness (DSH) plugin — dual-face (Node host half + browser client half) |
| What it does | Adds a **Token usage** section to DSH Settings: today by time-of-day, last 7 days, last 30 days, per model |
| Writes to the system | Only its own config file under `$DSH_HOME/storages/dsh-token-insight/config.json` |
| Reads from the system | Session logs (read-only). Never modifies them. No network access. |

The plugin is **optional-dependency by design**: its top-level `inject` is `[]`, and every
capability (`sessions`, `sessionPersistence`, `webServer`, `slots`, `commands`) is acquired
through `ctx.inject([...])`. A missing service degrades one feature; it never breaks the
composite tree. Keep that property intact if you modify anything.

---

## Before you start

Confirm these, and stop if any is false:

1. A DSH installation exists. Find the CLI:

   ```bash
   # typical locations
   ~/.dsh/profiles/node_modules/@deepseek-ai/dsh/lib/bin.js
   which dsh
   ```

   If you only have the desktop app and no CLI, **you cannot install this from the shell** —
   the desktop profile is app-managed. Tell the user to install it from the app's own plugin
   entry, and stop.

2. `$DSH_HOME` is known (defaults to `~/.dsh`). Check that `$DSH_HOME/profiles` exists.

3. Pick a target profile. `web` is the CLI-managed one. **Do not target `desktop`:**

   ```
   $ dsh plugin --profile desktop install
   error: profile "desktop" is managed exclusively by the Electron application
   ```

---

## Install — 4 steps

### Step 1. Clone into a stable location

```bash
git clone https://github.com/cndoin/dsh-token-insight.git "$HOME/.dsh/plugins/dsh-token-insight"
```

Any absolute path works. Keep it stable: the profile will hold a link to this directory, so
moving or deleting it later breaks the plugin.

### Step 2. Link it into the profile

Try the supported command first:

```bash
dsh plugin --profile web add link:"$HOME/.dsh/plugins/dsh-token-insight"
```

If it succeeds, skip to Step 3.

**If it fails with `declares no dsh.bundle`**, that is a known pnpm hoisting issue: `link:`
dependencies do not always get a root link in the profile's `node_modules`. Create the link
yourself.

Windows (PowerShell) — use a junction, not a symlink, so no elevation is needed:

```powershell
New-Item -ItemType Junction `
  -Path "$HOME\.dsh\profiles\web\node_modules\dsh-token-insight" `
  -Target "$HOME\.dsh\plugins\dsh-token-insight"
```

macOS / Linux:

```bash
ln -s "$HOME/.dsh/plugins/dsh-token-insight" "$HOME/.dsh/profiles/web/node_modules/dsh-token-insight"
```

Then make sure the dependency is declared, because the next step reconciles from
`package.json`, not from `node_modules`:

```jsonc
// $DSH_HOME/profiles/web/package.json
{
  "dependencies": {
    "dsh-token-insight": "link:/absolute/path/to/dsh-token-insight"
  }
}
```

Use a **forward-slash absolute path** in the `link:` value, even on Windows.

### Step 3. Reconcile the bundle list

```bash
dsh plugin --profile web install
```

This is the step that actually registers the plugin. Verify the result:

```bash
cat "$HOME/.dsh/profiles/web/package.json"
# "dsh": { "profile": { "bundles": [ ...existing..., "dsh-token-insight" ] } }
```

`dsh-token-insight` **must** appear in `dsh.profile.bundles`. If it does not, the plugin will
not load and the UI section will never appear — go back to Step 2.

### Step 4. Restart the host

The host half mounts only at process start:

```bash
dsh web --port 39491 --no-open
```

Only one instance can own the port, so ask the user before killing anything they have running.

---

## Verify — do not skip this

### 1. Host routes are mounted

The startup log must contain:

```
[token-insight] 已挂载 /plugins/dsh-token-insight/snapshot 与 /plugins/dsh-token-insight/config
```

### 2. The HTTP endpoint answers with real data

```bash
# the token is printed in the startup URL
curl -s "http://127.0.0.1:39491/plugins/dsh-token-insight/snapshot?refresh=1"
```

Expected: `{"disabled":false, ..., "totals":{"total":<non-zero>,...}}`.

If `totals.total` is `0`, run the diagnostic and read `listResult` / `raw.sessions`:

```bash
curl -s "http://127.0.0.1:39491/plugins/dsh-token-insight/snapshot?debug=1"
```

| Diagnostic | Meaning | Fix |
| --- | --- | --- |
| `persistenceInjected: false` | Service not present | Ensure `@deepseek-ai/dsh-session-persistence-jsonl` is in the profile bundles |
| `listResult: 0` and `raw.sessions > 0` | Runtime older than the on-disk session format; the plugin already falls back to parsing logs directly | Nothing to do — the panel shows real numbers and marks the source as `会话日志直读` |
| `raw.files: 0` | Wrong root | Compare `persistenceConfig.root` with `raw.root` |

### 3. The client half is served and registered

```bash
curl -s "http://127.0.0.1:39491/?token=<token>" | grep -o 'dsh-token-insight'
```

The boot map must contain an entry with `"id":"dsh-token-insight"` and a
`/plugins/??dsh-token-insight/client.js&rev=...` URL. Then:

```bash
curl -s "http://127.0.0.1:39491/plugins/??dsh-token-insight/client.js" -G | head -c 200
```

Expected: `window.__ModuleLoader__.load({ id: 'dsh-token-insight', ... })`.

A `404` here while the boot entry exists means the module is registered but not servable —
that has only been observed with a source-overlay install, not with a bundle install.

### 4. It renders

Tell the user where to look: **Settings → Token 用量**, positioned between *Models* and
*Plugins* (`order: 12`, id `token-insight`). Do not claim you saw it rendered if you cannot
open a browser.

---

## Failure modes

| Symptom | Cause | Fix |
| --- | --- | --- |
| `declares no dsh.bundle` | pnpm did not create the root link for a `link:` dependency | Create the junction/symlink manually (Step 2) |
| Section never appears | Package linked but not in `dsh.profile.bundles` | Re-run `dsh plugin --profile web install` |
| `404` on `/plugins/dsh-token-insight/snapshot` | Host half not loaded — profile not restarted | Restart `dsh web` |
| `403 request-not-trusted` | Request sent with a non-loopback `Host` or `Origin` | Use `127.0.0.1` / `localhost` |
| `502` on the port | The instance you started has exited | Start it again and re-read the printed token |
| Panel shows 0 | See the diagnostic table above | — |

---

## Uninstall

```bash
dsh plugin --profile web remove dsh-token-insight
```

That removes the bundle entry and the dependency. Then delete the cloned directory and, if
present, `$DSH_HOME/profiles/web/node_modules/dsh-token-insight`. The plugin's own config
(`$DSH_HOME/storages/dsh-token-insight/`) can be deleted too; it is recreated on demand.

---

## Ground rules

- **Do not edit anything under `$DSH_HOME/sessions`.** The plugin only reads it. Rewriting a
  session log can corrupt the user's chat history.
- **Do not modify `dsh.profile.bundles` by hand** unless you also fix `dependencies`; the next
  `dsh plugin install` reconciles and will drop an entry it cannot resolve.
- **Do not patch `cordis.patch.yml` of the profile** to insert this plugin. The bundle layer
  already does it. Two inserts means two instances and a duplicated routes warning.
- **Ask before restarting** a running host the user is actively using.
- **Don't fabricate numbers.** If the endpoint returns 0, report 0 and the diagnostic output.

---

## Copy-paste prompt

Hand this to any AI assistant that has shell access to the machine:

> Install the DeepSeek Harness plugin `dsh-token-insight` from
> https://github.com/cndoin/dsh-token-insight
>
> Follow https://github.com/cndoin/dsh-token-insight/blob/main/docs/ai-install.md exactly.
> Target the `web` profile (`--profile web`); never the `desktop` profile, it is app-managed
> and the CLI will refuse. Clone to `~/.dsh/plugins/dsh-token-insight`, link it into the
> profile, then run `dsh plugin --profile web install` and confirm the package appears in
> `dsh.profile.bundles`. If linking fails with `declares no dsh.bundle`, create a junction on
> Windows (PowerShell `New-Item -ItemType Junction`) or a symlink elsewhere, and declare
> `"dsh-token-insight": "link:<abs path>"` in the profile's `package.json`.
> Restart the host, then verify `/plugins/dsh-token-insight/snapshot?refresh=1` returns a
> non-zero `totals.total`. Report the actual JSON you got, plus where the user can find the
> panel (Settings → Token 用量). Do not modify anything under `$DSH_HOME/sessions`.
