// A self-contained HTML report of one session: stat tiles, a stacked column per
// message (your message / Claude's reply), and the full table.
//
// Prompts are the person's own text and may hold anything: everything that
// reaches the page is escaped, and the tooltip script reads its data from a
// JSON block and writes it with textContent.

import type { ParsedTranscript } from '../lib/transcript.ts'
import type { ExchangeReport, SessionReport, Ttl } from '../lib/usage.ts'
import { estimateNext, fmtDuration, fmtMillion, fmtMoney, fmtTokens, promptTokens } from '../lib/usage.ts'
import { modelLabel, PRICES_AS_OF } from '../lib/pricing.ts'
import { activePlan, planName, priceActive } from '../lib/plan.ts'
import { RATE_NOTE, toCny } from '../lib/money.ts'
import type { SessionFile } from './sessions.ts'
import { projectName } from './sessions.ts'

export type HtmlInput = { file: SessionFile; parsed: ParsedTranscript; report: SessionReport; ttl: Ttl; generatedAt: number }

function esc(s: string): string {
  return s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)
}

function niceStep(max: number, ticks: number): number {
  const raw = max / Math.max(1, ticks)
  const pow = Math.pow(10, Math.floor(Math.log10(raw)))
  const f = raw / pow
  const nice = f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10
  return nice * pow
}

function tickLabel(v: number): string {
  // Axis values are dollars internally; the ticks are what the reader counts in.
  const yuan = toCny(v)
  if (yuan === 0) return '¥0'
  if (yuan < 1) return `¥${yuan.toFixed(3)}`
  if (yuan < 10) return `¥${yuan.toFixed(yuan % 1 ? 1 : 0)}`
  if (yuan < 10_000) return `¥${Math.round(yuan).toLocaleString('zh-CN')}`
  return `¥${Math.round(yuan / 1000)}K`
}

function cacheLabel(r: ExchangeReport): { icon: string; text: string; cls: string } {
  const c = r.cache
  switch (c.state) {
    case 'warm':
      return { icon: '●', text: '热', cls: 'good' }
    case 'cold':
      return {
        icon: '▲',
        text: c.reason === 'idle' ? '冷 · 超时' : c.reason === 'model-switch' ? '冷 · 换模型' : '冷 · 失效',
        cls: 'warn',
      }
    case 'partial':
      return { icon: '△', text: '部分', cls: 'warn' }
    case 'reset':
      return { icon: '↺', text: c.reason === 'compaction' ? '重建（压缩）' : '更短的上下文', cls: 'muted' }
    case 'first':
      return { icon: '○', text: '首条消息', cls: 'muted' }
    default:
      return { icon: '·', text: '-', cls: 'muted' }
  }
}

/** The cache lifetime in words. */
function ttlWords(ttl: string): string {
  return ttl === '1h' ? '1 小时' : '5 分钟'
}

/** Rounded-top bar segment path (data end rounded, baseline end square). */
function topRounded(x: number, y: number, w: number, h: number, r: number): string {
  const rr = Math.max(0, Math.min(r, w / 2, h))
  return `M${x},${y + h}V${y + rr}Q${x},${y} ${x + rr},${y}H${x + w - rr}Q${x + w},${y} ${x + w},${y + rr}V${y + h}Z`
}

function chart(reports: readonly ExchangeReport[]): string {
  const n = reports.length
  if (n === 0) return '<p class="muted">还没有消息。</p>'
  const W = 1000
  const plotTop = 18
  const plotH = 250
  const axisH = 34
  const left = 56
  const right = 8
  const plotW = W - left - right
  const max = Math.max(...reports.map(r => r.total.usd), 0.0001)
  const step = niceStep(max, 4)
  const top = Math.ceil(max / step) * step
  const y = (v: number) => plotTop + plotH - (v / top) * plotH
  const band = plotW / n
  const barW = Math.max(1.5, Math.min(24, band * 0.7))
  const gap = band > 6 ? 2 : 1
  const parts: string[] = []
  for (let t = 0; t <= top + step / 2; t += step) {
    const yy = y(t)
    parts.push(`<line class="grid" x1="${left}" x2="${W - right}" y1="${yy.toFixed(1)}" y2="${yy.toFixed(1)}"/>`)
    parts.push(`<text class="tick" x="${left - 8}" y="${(yy + 4).toFixed(1)}" text-anchor="end">${tickLabel(t)}</text>`)
  }
  const labelEvery = Math.max(1, Math.ceil(n / Math.floor(plotW / 34)))
  reports.forEach((r, i) => {
    const cx = left + band * i + band / 2
    const x = cx - barW / 2
    const yYou = y(r.you.usd)
    const hYou = plotTop + plotH - yYou
    const yTot = y(r.total.usd)
    const hClaude = Math.max(0, yYou - yTot - (hYou > 0 && r.claude.usd > 0 ? gap : 0))
    if (hYou > 0.3) {
      parts.push(
        r.claude.usd > 0 && hClaude > 0.3
          ? `<rect class="s1" x="${x.toFixed(2)}" y="${yYou.toFixed(2)}" width="${barW.toFixed(2)}" height="${hYou.toFixed(2)}"/>`
          : `<path class="s1" d="${topRounded(x, yYou, barW, hYou, 4)}"/>`,
      )
    }
    if (hClaude > 0.3) parts.push(`<path class="s2" d="${topRounded(x, yTot, barW, hClaude, 4)}"/>`)
    if (isColdExchange(r)) {
      parts.push(`<text class="flag" x="${cx.toFixed(1)}" y="${(yTot - 5).toFixed(1)}" text-anchor="middle">▲</text>`)
    }
    if (i % labelEvery === 0 || (i === n - 1 && i % labelEvery >= Math.ceil(labelEvery / 2) + 1)) {
      parts.push(`<text class="tick" x="${cx.toFixed(1)}" y="${plotTop + plotH + 18}" text-anchor="middle">${r.ex.n}</text>`)
    }
    parts.push(
      `<rect class="hit" data-i="${i}" tabindex="0" role="img" aria-label="消息 ${r.ex.n}：你 ${esc(fmtMoney(r.you.usd))}，Claude ${esc(fmtMoney(r.claude.usd))}" x="${(left + band * i).toFixed(2)}" y="${plotTop}" width="${band.toFixed(2)}" height="${plotH}"/>`,
    )
  })
  parts.push(`<line class="axis" x1="${left}" x2="${W - right}" y1="${plotTop + plotH}" y2="${plotTop + plotH}"/>`)
  parts.push(`<text class="tick" x="${left + plotW / 2}" y="${plotTop + plotH + axisH - 2}" text-anchor="middle">消息 #</text>`)
  return `<svg class="chart" viewBox="0 0 ${W} ${plotTop + plotH + axisH}" role="group" aria-label="每条消息的费用，堆叠：你的消息与 Claude 的回复">${parts.join('')}</svg>`
}

/** How many requests found a cache lapsed, in words. */
function coldNote(s: SessionReport): string {
  const parts: string[] = []
  const firstLapsed = s.reports.filter(r => (r.cache.state === 'cold' || r.cache.state === 'partial') && r.cache.penaltyUsd > 0)
  const yours = firstLapsed.filter(r => byPerson(r.ex.origin)).length
  const others = firstLapsed.length - yours
  if (yours) parts.push(`${yours} 条你的消息`)
  if (others) parts.push(`${others} 轮非你发起`)
  if (s.midTurnColdCount) parts.push(`${s.midTurnColdCount} 次轮内`)
  if (s.agentColdCount) parts.push(`${s.agentColdCount} 次在代理内`)
  return parts.length ? `冷启动：${parts.join('，')}` : '没有冷启动'
}

/** Whether a row was started by the person (typed, from a phone, queued) rather than a notification or another session. */
function byPerson(origin: string): boolean {
  return ['human', 'composer', 'bridge', 'sdk', 'queued'].includes(origin)
}

/** Your message, or a later request on the main thread, found the conversation's cache lapsed (cold or partial). */
function isColdExchange(r: ExchangeReport): boolean {
  return r.cache.state === 'cold' || r.cache.state === 'partial' || r.coldLater.some(c => c.thread === 'main' && (c.state === 'cold' || c.state === 'partial'))
}

function tile(label: string, value: string, note?: string, cls = ''): string {
  return `<div class="tile ${cls}"><div class="label">${esc(label)}</div><div class="value">${esc(value)}</div>${note ? `<div class="note">${esc(note)}</div>` : ''}</div>`
}

export function htmlReport(input: HtmlInput): string {
  const { file, parsed, report, ttl } = input
  const reps = report.reports
  const title = parsed.title ?? reps[0]?.ex.prompt ?? '未命名会话'
  const first = reps[0]?.ex.at
  const last = parsed.lastAt
  const when = first ? `${new Date(first).toLocaleString('zh-CN', { dateStyle: 'medium', timeStyle: 'short' })}${last ? ` – ${new Date(last).toLocaleString('zh-CN', { dateStyle: 'medium', timeStyle: 'short' })}` : ''}` : ''
  const maxTotal = Math.max(...reps.map(r => r.total.usd), 0.0001)
  const mainTtl = report.mainTtl ?? ttl
  // Which table the figures came from, said on the page itself.
  const plan = activePlan()
  const priceWords =
    plan === 'claude'
      ? ` Anthropic 官方标价（${PRICES_AS_OF}）`
      : ` DeepSeek 官方价（${planName(plan)}，忙时翻倍，缓存命中与未命中分档）`
  const next = estimateNext(report.lastMain, input.generatedAt, mainTtl, priceActive, parsed.compactedAt)
  const data = reps.map(r => {
    // The conversation's lapses (its first request, mid-turn) with their own figure; agents' apart.
    const mid = r.coldLater.filter(c => c.thread === 'main')
    const firstLapsed = r.cache.state === 'cold' || r.cache.state === 'partial'
    const rewritten = (firstLapsed ? r.cache.rewritten : 0) + mid.reduce((s, c) => s + c.rewritten, 0)
    const conversationPenalty = (firstLapsed ? r.cache.penaltyUsd : 0) + mid.reduce((s, c) => s + c.penaltyUsd, 0)
    const agentPenalty = r.coldLater.filter(c => c.thread === 'agent').reduce((s, c) => s + c.penaltyUsd, 0)
    return {
      n: r.ex.n,
      at: new Date(r.ex.at).toLocaleString('zh-CN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }),
      prompt: r.ex.prompt.slice(0, 160),
      you: fmtMoney(r.you.usd),
      claude: (r.estimatedRequests ? '≈' : '') + fmtMoney(r.claude.usd),
      total: (r.estimatedRequests ? '≈' : '') + fmtMoney(r.total.usd),
      cache: cacheLabel(r).text,
      cold: isColdExchange(r),
      rewritten: rewritten ? fmtTokens(rewritten) : '',
      penalty: conversationPenalty > 0 ? fmtMoney(conversationPenalty) : '',
      agentPenalty: agentPenalty > 0.005 ? fmtMoney(agentPenalty) : '',
      idle: r.cache.idleMs !== undefined ? fmtDuration(r.cache.idleMs) : '',
    }
  })
  // Escapes for a <script> block: the less-than sign (so a closing script tag cannot end it) and the two JS line separators.
  const BS = String.fromCharCode(92)
  const json = JSON.stringify(data)
    .split('<').join(BS + 'u003c')
    .split(String.fromCharCode(0x2028)).join(BS + 'u2028')
    .split(String.fromCharCode(0x2029)).join(BS + 'u2029')

  const rows = reps
    .map(r => {
      const c = cacheLabel(r)
      const wTotal = (r.total.usd / maxTotal) * 100
      const wYou = r.total.usd > 0 ? (r.you.usd / r.total.usd) * wTotal : 0
      const extra: string[] = []
      if (r.claude.agentRequests) extra.push(`${r.claude.agentRequests} 于 ${r.claude.agents || 1} 代理`)
      if (r.claude.advisorRequests) extra.push(`${r.claude.advisorRequests} 顾问`)
      const notes: string[] = []
      if (r.cache.state === 'cold' && r.cache.rewritten) {
        notes.push(
          `<div class="why warn">▲ ${byPerson(r.ex.origin) ? '你的消息' : '本轮'}重写了 ${esc(fmtTokens(r.cache.rewritten))} 个 token 的对话${r.cache.reason === 'idle' ? (byPerson(r.ex.origin) ? `（离开 ${esc(fmtDuration(r.cache.idleMs ?? 0))} 后）` : `（在 Claude 上次请求 ${esc(fmtDuration(r.cache.idleMs ?? 0))} 后）`) : r.cache.reason === 'model-switch' ? '（模型切换）' : '（缓存失效）'}：+${esc(fmtMoney(r.cache.penaltyUsd))}（比热缓存多）</div>`,
        )
      }
      for (const m of r.coldLater.filter(x => x.thread === 'main')) {
        notes.push(
          `<div class="why warn">▲ 轮内重写了 ${esc(fmtTokens(m.rewritten))} 个 token${m.reason === 'idle' ? `（等待了 ${esc(fmtDuration(m.idleMs ?? 0))}：一个问题或权限提示在等待，或工具运行很久）` : m.reason === 'model-switch' ? '（模型切换）' : `（缓存在上次请求 ${esc(fmtDuration(m.idleMs ?? 0))} 后未命中）`}：+${esc(fmtMoney(m.penaltyUsd))}</div>`,
        )
      }
      const agentCold = r.coldLater.filter(x => x.thread === 'agent')
      if (agentCold.length) {
        notes.push(`<div class="why muted">△ ${agentCold.length} 次代理请求遇到代理的缓存过期：+${esc(fmtMoney(agentCold.reduce((s, x) => s + x.penaltyUsd, 0)))}</div>`)
      }
      const note = notes.join('')
      return `<tr>
  <td class="num">${r.ex.n}</td>
  <td class="nowrap">${esc(new Date(r.ex.at).toLocaleString('zh-CN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }))}</td>
  <td class="num">${r.cache.idleMs !== undefined ? esc(fmtDuration(r.cache.idleMs)) : '–'}</td>
  <td class="nowrap ${c.cls}">${c.icon} ${esc(c.text)}</td>
  <td class="num">${esc(fmtMoney(r.you.usd))}</td>
  <td class="num">${r.estimatedRequests ? '≈' : ''}${esc(fmtMoney(r.claude.usd))}</td>
  <td class="num muted">${esc(fmtMillion(promptTokens(r.total.tokens) + r.total.tokens.output))}</td>
  <td class="num strong">${r.estimatedRequests ? '≈' : ''}${esc(fmtMoney(r.total.usd))}</td>
  <td class="barcell"><div class="seg" style="width:${wTotal.toFixed(2)}%"><span class="b1" style="flex-basis:${wTotal > 0 ? ((wYou / wTotal) * 100).toFixed(2) : 0}%"></span><span class="b2"></span></div></td>
  <td class="nowrap">${r.claude.mainRequests}${extra.length ? ` + ${esc(extra.join(' + '))}` : ''}</td>
  <td class="prompt">${r.ex.origin !== 'human' ? `<span class="muted">[${esc(r.ex.origin)}]</span> ` : ''}${esc(r.ex.prompt)}${note}</td>
</tr>`
    })
    .join('\n')

  const sumTokens = promptTokens(report.total.tokens) + report.total.tokens.output
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>用量报告</title>
<style>
:root {
  color-scheme: light;
  --page: #f9f9f7; --surface: #fcfcfb; --ink: #0b0b0b; --ink-2: #52514e; --muted: #898781;
  --grid: #e1e0d9; --axis: #c3c2b7; --border: rgba(11,11,11,0.10);
  --s1: #2a78d6; --s2: #eb6834; --warn: #fab219; --warn-ink: #8a5a00; --good: #006300;
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    color-scheme: dark;
    --page: #0d0d0d; --surface: #1a1a19; --ink: #f0efec; --ink-2: #c3c2b7; --muted: #898781;
    --grid: #2c2c2a; --axis: #383835; --border: rgba(255,255,255,0.10);
    --s1: #3987e5; --s2: #d95926; --warn: #fab219; --warn-ink: #fab219; --good: #0ca30c;
  }
}
:root[data-theme="dark"] {
  color-scheme: dark;
  --page: #0d0d0d; --surface: #1a1a19; --ink: #f0efec; --ink-2: #c3c2b7; --muted: #898781;
  --grid: #2c2c2a; --axis: #383835; --border: rgba(255,255,255,0.10);
  --s1: #3987e5; --s2: #d95926; --warn: #fab219; --warn-ink: #fab219; --good: #0ca30c;
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--page); color: var(--ink); font: 14px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; }
main { max-width: 1180px; margin: 0 auto; padding: 24px 16px 48px; }
h1 { font-size: 22px; margin: 0 0 4px; font-weight: 600; }
h2 { font-size: 16px; margin: 32px 0 12px; font-weight: 600; }
.sub, .muted { color: var(--muted); }
.card { background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 16px; }
.tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 12px; margin-top: 20px; }
.tile .label { color: var(--ink-2); font-size: 13px; }
.tile .value { font-size: 26px; font-weight: 600; margin-top: 2px; }
.tile .note { color: var(--muted); font-size: 12px; margin-top: 2px; }
.tile.hero .value { font-size: 48px; line-height: 1.1; }
.tile.warn .value::before { content: "▲ "; color: var(--warn); font-size: 18px; vertical-align: 4px; }
.legend { display: flex; gap: 18px; align-items: center; color: var(--ink-2); font-size: 13px; margin-bottom: 8px; flex-wrap: wrap; }
.legend i { display: inline-block; width: 12px; height: 12px; border-radius: 3px; margin-right: 6px; vertical-align: -1px; }
.legend .k1 { background: var(--s1); } .legend .k2 { background: var(--s2); }
.legend .kw { color: var(--warn); font-style: normal; margin-right: 4px; }
.chartwrap { position: relative; }
svg.chart { width: 100%; height: auto; display: block; }
svg .grid { stroke: var(--grid); stroke-width: 1; }
svg .axis { stroke: var(--axis); stroke-width: 1; }
svg .tick { fill: var(--muted); font-size: 11px; font-variant-numeric: tabular-nums; }
svg .s1 { fill: var(--s1); } svg .s2 { fill: var(--s2); }
svg .flag { fill: var(--warn); font-size: 10px; }
svg .hit { fill: transparent; cursor: default; outline: none; }
svg .hit:hover, svg .hit:focus { fill: var(--ink); fill-opacity: 0.05; }
.tip { position: absolute; pointer-events: none; background: var(--surface); color: var(--ink); border: 1px solid var(--border);
  border-radius: 8px; padding: 8px 10px; font-size: 12px; box-shadow: 0 4px 16px rgba(0,0,0,0.12); max-width: 300px; display: none; z-index: 2; }
.tip .row { display: flex; gap: 8px; align-items: center; }
.tip .row b { min-width: 52px; text-align: right; font-variant-numeric: tabular-nums; }
.tip .key { width: 12px; height: 2px; display: inline-block; }
.tip .head { color: var(--ink-2); margin-bottom: 4px; }
.tip .p { color: var(--muted); margin-top: 4px; }
.tip .w { color: var(--warn-ink); margin-top: 4px; }
.tablewrap { overflow-x: auto; }
table { border-collapse: collapse; width: 100%; font-size: 13px; }
th { text-align: left; color: var(--ink-2); font-weight: 500; padding: 6px 8px; border-bottom: 1px solid var(--axis); white-space: nowrap; }
td { padding: 6px 8px; border-bottom: 1px solid var(--grid); vertical-align: top; }
td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
td.strong { font-weight: 600; }
td.nowrap { white-space: nowrap; }
td.prompt { min-width: 240px; color: var(--ink-2); }
td.barcell { width: 120px; min-width: 90px; padding-top: 11px; }
.seg { display: flex; gap: 2px; height: 8px; min-width: 2px; }
.seg span { display: block; height: 8px; border-radius: 4px; }
.seg .b1 { background: var(--s1); flex: 0 0 auto; } .seg .b2 { background: var(--s2); flex: 1 1 auto; }
.good { color: var(--good); }
.warn { color: var(--warn-ink); }
.why { margin-top: 3px; font-size: 12px; }
.explain { columns: 2 320px; column-gap: 32px; color: var(--ink-2); }
.explain p { margin: 0 0 10px; break-inside: avoid; }
code { font-size: 12px; }
</style>
</head>
<body>
<main>
  <h1>${esc(title)}</h1>
  <div class="sub">${esc(projectName(file.project))} · 会话 ${esc(file.id)} · ${esc(when)} · ${esc(parsed.models.map(modelLabel).join(', ') || '没有模型调用')} · ${esc(ttlWords(mainTtl))}缓存</div>
  ${parsed.preamble.length ? `<div class="sub">包含首条消息前的 ${parsed.preamble.length} 次请求，已计入会话合计。</div>` : ''}

  <div class="tiles">
    ${tile('会话，API 等价费用', (parsed.estimatedOutputs ? '≈' : '') + fmtMoney(report.total.usd), `${fmtTokens(sumTokens)} tokens，共 ${report.total.requests} 次请求`, 'card hero')}
    ${tile('你的消息', fmtMoney(report.you.usd), '读取对话 + 你的文本', 'card')}
    ${tile('Claude 的回复', (parsed.estimatedOutputs ? '≈' : '') + fmtMoney(report.claude.usd), '输出、工具、代理、顾问', 'card')}
    ${tile('冷缓存损失', fmtMoney(report.penaltyUsd), coldNote(report), `card${report.penaltyUsd > 0 ? ' warn' : ''}`)}
    ${next.state === 'compacted' ? tile('下一条消息，输入部分', '重建', '上次请求后已压缩：缓存将根据摘要重建', 'card') : next.state !== 'none' ? tile('下一条消息，输入部分', fmtMoney(next.usd), next.state === 'warm' ? `缓存还可保持 ${fmtDuration(next.msLeft)}` : `缓存过期：将重写 ${fmtTokens(next.contextTokens)} 个 token`, `card${next.state === 'cold' ? ' warn' : ''}`) : ''}
  </div>

  <h2>每条消息的费用</h2>
  <div class="card">
    <div class="legend"><span><i class="k1"></i>你的消息</span><span><i class="k2"></i>Claude 的回复</span><span><em class="kw">▲</em>缓存已过期（冷启动）</span></div>
    <div class="chartwrap">${chart(reps)}<div class="tip" id="tip" role="status"></div></div>
  </div>

  <h2>每条消息</h2>
  <div class="card tablewrap">
    <table>
      <thead><tr><th class="num">#</th><th>时间</th><th class="num">间隔</th><th>缓存</th><th class="num">你</th><th class="num">Claude</th><th class="num">tokens</th><th class="num">合计</th><th>拆分</th><th>请求</th><th>消息</th></tr></thead>
      <tbody>
${rows}
      </tbody>
    </table>
  </div>

  <h2>如何解读</h2>
  <div class="card explain">
    <p><b>你</b>是 Claude 行动之前你的消息的费用：它之后的第一次请求会重发整个对话加上你的新文本。缓存热时大部分从缓存读取，很便宜。</p>
    <p><b>Claude</b> 是 Claude 为回答所做的一切：思考与写作、每一次工具往返（每次都重发对话）、子代理和工作流代理、顾问。</p>
    <p><b>冷启动（▲）</b>：提示缓存在每次请求后会把对话保留一段时间（这里是 ${esc(ttlWords(mainTtl))}）。超过这段时间才回来，或改动了对话前部，下一次请求就会把整个对话按缓存写入价重新写入，而不是低得多的缓存读取价。</p>
    ${parsed.estimatedOutputs ? `<p><b>≈</b> 标记包含估算输出的数字：${parsed.estimatedOutputs} 次请求在转录中只有部分输出计数（多为 Claude Code 2.1.219 至 2.1.293 下的代理）。估算来自它们写出的文本，可能偏低，因为思考内容不在文件里。</p>` : ''}
    <p><b>人民币</b>是按${esc(priceWords)}应用于转录中的 token 数（DeepSeek 价本身就是官方人民币价；Claude 标价按 ${esc(RATE_NOTE)} 折算）。订阅不会实际收取；这是比较消息的共同尺度。套餐限额百分比不在此计算：限额如何映射到 token 未公开。</p>
  </div>
  <p class="muted">由 token-meter 生成于 ${esc(new Date(input.generatedAt).toLocaleString('zh-CN'))}，来源 ${esc(file.path)}。</p>
</main>
<script type="application/json" id="data">${json}</script>
<script>
(() => {
  const data = JSON.parse(document.getElementById('data').textContent);
  const tip = document.getElementById('tip');
  const wrap = tip.parentElement;
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
  const row = (color, value, label) => {
    const r = el('div', 'row');
    const k = el('span', 'key'); k.style.background = color; r.append(k, el('b', '', value), el('span', '', label)); return r;
  };
  const show = (target) => {
    const d = data[Number(target.getAttribute('data-i'))];
    if (!d) return;
    tip.replaceChildren(
      el('div', 'head', '#' + d.n + ' · ' + d.at + (d.idle ? ' · 距上次 ' + d.idle : '')),
      row('var(--s1)', d.you, '你的消息'),
      row('var(--s2)', d.claude, 'Claude 的回复'),
      row('transparent', d.total, '合计'),
    );
    if (d.cold && d.penalty) tip.append(el('div', 'w', '▲ 缓存已过期：重写了 ' + d.rewritten + ' 个 token（+' + d.penalty + '）'));
    if (d.agentPenalty) tip.append(el('div', '', '△ 代理缓存过期：+' + d.agentPenalty));
    else tip.append(el('div', 'p', '缓存：' + d.cache));
    if (d.prompt) tip.append(el('div', 'p', d.prompt));
    tip.style.display = 'block';
    const b = target.getBoundingClientRect(), w = wrap.getBoundingClientRect();
    let x = b.left - w.left + b.width / 2 + 12;
    if (x + tip.offsetWidth > w.width) x = b.left - w.left + b.width / 2 - tip.offsetWidth - 12;
    tip.style.left = Math.max(0, x) + 'px';
    tip.style.top = '8px';
  };
  const hide = () => { tip.style.display = 'none'; };
  for (const h of document.querySelectorAll('svg .hit')) {
    h.addEventListener('pointerenter', () => show(h));
    h.addEventListener('focus', () => show(h));
    h.addEventListener('pointerleave', hide);
    h.addEventListener('blur', hide);
  }
})();
</script>
</body>
</html>
`
}
