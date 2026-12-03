#!/usr/bin/env node
// Refresh lib/holidays.ts from holiday-cn (MIT, no API key, no account).
//
//   node plugins/token-meter/scripts/fetch-holidays.mjs
//
// The State Council publishes its holiday rota one year ahead. Each year's JSON
// lives at <cdn>/<year>.json; unpublished years return 404. We walk forward
// from 2024 until the first missing year and rewrite only the generated block,
// so the pricing code, comments and tests stay untouched. 2024 is a deliberate
// conservative start: no Claude Code transcript predates it. The upstream repo
// has 2018+ if an older start is ever needed.
// Both the first and last loaded years go into the table, so the pane's
// coverage check follows the data instead of a hardcoded assumption.
//
// Requires Node 22+ (global fetch). A failed fetch leaves the file untouched:
// this machine's proxy is often unavailable, and stale-but-correct data beats a
// half-written table.

import { readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const TARGET = join(HERE, '..', 'lib', 'holidays.ts')
const CDN = 'https://cdn.jsdelivr.net/gh/NateScarlet/holiday-cn@master'
const FIRST_YEAR = 2024
const MAX_YEAR = 2035 // a hard stop, so a future CDN that never 404s cannot loop forever
const START = '// --- BEGIN generated (scripts/fetch-holidays.mjs) ---'
const END = '// --- END generated ---'

async function fetchYear(year) {
  const url = `${CDN}/${year}.json`
  const res = await fetch(url, { signal: AbortSignal.timeout(15_000) })
  if (res.status === 404) return null
  if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`)
  const json = await res.json()
  if (!Array.isArray(json.days)) throw new Error(`${url} -> no days[] in response`)
  return json
}

function quote(s) {
  return `'${String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`
}

function chunk(items, perLine, indent) {
  const out = []
  for (let i = 0; i < items.length; i += perLine) {
    out.push(`${indent}${items.slice(i, i + perLine).map(quote).join(', ')},`)
  }
  return out.join('\n')
}

const years = []
let published = 0
for (let y = FIRST_YEAR; y <= MAX_YEAR; y++) {
  const data = await fetchYear(y)
  if (data === null) {
    console.log(`${y}: not published yet (404), stopping`)
    break
  }
  years.push({ year: y, data })
  published = y
  console.log(`${y}: ${data.days.length} 天, ${(data.papers ?? []).length} 份公告`)
}
if (!years.length) throw new Error('no published years found; lib/holidays.ts left untouched')

const off = new Set()
const makeup = new Set()
const papers = new Set()
for (const { data } of years) {
  for (const p of data.papers ?? []) papers.add(p)
  for (const d of data.days) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d.date)) throw new Error(`bad date in upstream data: ${d.date}`)
    ;(d.isOffDay ? off : makeup).add(d.date)
  }
}
const offList = [...off].sort()
const makeupList = [...makeup].sort()
const paperList = [...papers].sort()

const block = [
  `/** First year loaded into the table; older dates are not covered. */`,
  `export const HOLIDAY_FIRST_YEAR = ${years[0].year}`,
  ``,
  `/** Last year the State Council has published and that is included below. */`,
  `export const HOLIDAY_LAST_YEAR = ${published}`,
  ``,
  `/** The State Council notices the data was transcribed from. */`,
  `export const HOLIDAY_PAPERS: readonly string[] = [`,
  chunk(paperList, 1, '  '),
  `]`,
  ``,
  `/** isOffDay: true — days off, billed off-peak all day. */`,
  `const OFF_DAYS: readonly string[] = [`,
  chunk(offList, 7, '  '),
  `]`,
  ``,
  `/** isOffDay: false — 调休补班日 (see the note above: not used by isPeak). */`,
  `const MAKEUP_WORKDAYS: readonly string[] = [`,
  chunk(makeupList, 7, '  '),
  `]`,
  ``,
].join('\n')

const src = await readFile(TARGET, 'utf8')
const i = src.indexOf(START)
const j = src.indexOf(END)
if (i < 0 || j < 0 || j < i) throw new Error('generated block markers not found in lib/holidays.ts')
const today = new Date().toISOString().slice(0, 10)
const next = `${src.slice(0, i)}${START}\n${block}${src.slice(j)}`.replace(
  /fetched: '\d{4}-\d{2}-\d{2}'/,
  `fetched: '${today}'`,
)
if (next !== src) {
  await writeFile(TARGET, next)
  console.log(`\nupdated ${TARGET}`)
  console.log(`放假日 ${offList.length} 天 · 补班日 ${makeupList.length} 天 · 覆盖 ${years[0].year}–${published} 年`)
  console.log('now run: npm test && claude plugin test plugins/token-meter')
} else {
  console.log('\n数据无变化，文件未改动')
}
