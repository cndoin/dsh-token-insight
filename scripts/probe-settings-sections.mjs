/**
 * 勘察：官方设置页各分区的 id 与 order，用来决定本插件插在哪一节之后。
 *
 * 运行：node scripts/probe-settings-sections.mjs
 */
import fs from 'node:fs'
import path from 'node:path'

const root = 'C:/Users/35680/.dsh/profiles/node_modules/@deepseek-ai'

function walk(dir, out = []) {
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walk(full, out)
    else if (/\.(js|mjs)$/.test(entry.name)) out.push(full)
  }
  return out
}

const rows = []
for (const dir of fs.readdirSync(root).filter((n) => n.startsWith('dsh-client-ui-'))) {
  for (const file of walk(path.join(root, dir))) {
    const text = fs.readFileSync(file, 'utf8')
    if (!text.includes('settings.section')) continue
    // 找 register({ ... name: 'settings.section' ... }) 这一段
    const index = text.indexOf("settings.section")
    let cursor = index
    while (cursor >= 0) {
      const start = Math.max(0, text.lastIndexOf('{', cursor))
      const slice = text.slice(start, start + 400)
      const id = /id:\s*["']([^"']+)["']/.exec(slice)
      const order = /order:\s*(\d+)/.exec(slice)
      const label = /label:\s*(?:\(\)\s*=>\s*)?["']([^"']+)["']/.exec(slice)
      if (id) rows.push({ pkg: dir, id: id[1], order: order ? Number(order[1]) : null, label: label ? label[1] : '' })
      cursor = text.indexOf('settings.section', cursor + 1)
      if (rows.length > 100) break
    }
  }
}

rows.sort((a, b) => (a.order ?? 9999) - (b.order ?? 9999))
console.log('order  id                       label')
for (const row of rows) {
  console.log(String(row.order).padStart(5), ' ', row.id.padEnd(24), row.label, `(${row.pkg})`)
}
