#!/usr/bin/env node
// Per-message usage for Claude Code conversations, from the transcripts on disk.
//
//   node cli/usage-report.ts                 the most recently active session
//   node cli/usage-report.ts <session-id>    a session by id (or a path to its .jsonl)
//   node cli/usage-report.ts --list          recent sessions with totals
//   node cli/usage-report.ts --all           every session, most lost to lapsed caches first
//   node cli/usage-report.ts --html out.html also write an HTML report
//
// Needs Node 22.18+ (runs TypeScript directly). No dependencies.

import { writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

import type { ExchangeReport, SessionReport } from '../lib/usage.ts'
import {
  analyzeSession,
  estimateNext,
  fmtDuration,
  fmtTokens,
  fmtMoney,
  promptTokens,
  requestCost,
} from '../lib/usage.ts'
import { modelLabel, PRICES_AS_OF } from '../lib/pricing.ts'
import { DEFAULT_PLAN, isPlanKey, PLANS, plansOf, priceActive, setActivePlan, VENDORS } from '../lib/plan.ts'
import type { SessionFile } from './sessions.ts'
import { listSessions, loadSession, projectName, projectSlug, projectsRoot } from './sessions.ts'
import { htmlReport } from './html-report.ts'

type Options = {
  target?: string
  list?: number
  all: boolean
  html?: string
  json: boolean
  limit?: number
  detail?: number
  project?: string
  color: boolean
  plan?: string
  planList: boolean
  help: boolean
}

function parseArgs(argv: string[]): Options {
  const o: Options = { all: false, json: false, help: false, planList: false, color: !!process.stdout.isTTY && !process.env.NO_COLOR }
  /** The value after a flag, when there is one that is not itself a flag. */
  const valueAfter = (i: number): string | undefined => {
    const v = argv[i + 1]
    return v !== undefined && !v.startsWith('-') ? v : undefined
  }
  const need = (flag: string, v: string | undefined): string => {
    if (v === undefined) {
      console.error(`${flag} 需要一个值。试试 --help。`)
      process.exit(2)
    }
    return v
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    if (a === '-h' || a === '--help') o.help = true
    else if (a === '--list') {
      const v = valueAfter(i)
      o.list = v && /^\d+$/.test(v) ? Number(v) : 15
      if (v && /^\d+$/.test(v)) i++
    } else if (a === '--all') o.all = true
    else if (a === '--html') {
      const v = valueAfter(i)
      o.html = v ?? 'usage-report.html'
      if (v) i++
    } else if (a === '--json') o.json = true
    else if (a === '--limit') o.limit = Number(need(a, valueAfter(i++)))
    else if (a === '--detail') o.detail = Number(need(a, valueAfter(i++)))
    else if (a === '--project') o.project = need(a, valueAfter(i++))
    else if (a === '--no-color') o.color = false
    else if (a === '--plan') o.plan = need(a, valueAfter(i++))
    else if (a === '--plan-list') o.planList = true
    else if (a === '--latest') o.target = undefined
    else if (!a.startsWith('-')) o.target = a
    else {
      console.error(`未知选项 ${a}。试试 --help。`)
      process.exit(2)
    }
  }
  return o
}

const HELP = `每条消息的用量，来自磁盘上的 Claude Code 会话转录。

  node cli/usage-report.ts [会话 id | 文件.jsonl] [选项]

  （无目标）         最近活跃的会话
  --project <目录>   只看在 <目录> 中运行的会话
  --list [n]         最近 n 个会话及合计（默认 15）
  --all              全部会话，缓存过期损失最多的在前
  --detail <n>       消息 #n 的每一次请求
  --limit <n>        只看最后 n 条消息
  --html <文件>      另外写出该会话的 HTML 报告
  --json             以 JSON 输出分析结果
  --no-color
  --plan <价目表 id> 按哪套价目把 token 折算成人民币，默认 deepseek-flash。
                     面板上「供应商 / 模型」的每一项都是一个 id，例如
                     openai-gpt-6-1-sol、kimi-k3-1-pro、minimax-m4、glm-5-3
  --plan-list        列出全部 ${PLANS.length} 个价目表 id

各列的含义：
  你       你的消息之后第一次请求的输入部分：读取到此为止的对话加上你的
           新文本（缓存热时很便宜）
  Claude   Claude 为回答所做的一切：它的输出、工具循环请求、子代理、
           工作流代理和顾问
  缓存     热：对话由提示缓存提供
           冷：缓存未能提供对话，只得重写。·超时：间隔超过了缓存寿命。
           ·换模型：模型切换了（每个模型有各自的缓存）。无后缀：
           对话前部有改动。
           部分：对话的一部分被重写
           已压缩、更短：有意重建，压缩之后或对话短了很多（回退）；无惩罚
           首条：会话的第一条消息
  人民币是按 API 标价折算的等价费用：比较消息的共同尺度，不是订阅实际收取的
  费用。价格为 ${PRICES_AS_OF}。
`

// ---------------------------------------------------------------- colors

let useColor = false
const paint = (code: string) => (s: string) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : s)
const dim = paint('2')
const bold = paint('1')
const blue = paint('38;2;57;135;229')
const orange = paint('38;2;235;104;52')
const warn = paint('38;2;250;178;25')
const good = paint('38;2;12;163;12')

function stripAnsi(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/\x1b\[[0-9;]*m/g, '')
}

function width(s: string): number {
  let w = 0
  for (const ch of stripAnsi(s)) {
    const cp = ch.codePointAt(0) ?? 0
    // Full-width characters take two columns in every terminal.
    const wide =
      (cp >= 0x1100 && cp <= 0x115f) ||
      (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe30 && cp <= 0xfe4f) ||
      (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) ||
      (cp >= 0x1f300 && cp <= 0x1f64f) ||
      (cp >= 0x1f900 && cp <= 0x1f9ff) ||
      (cp >= 0x20000 && cp <= 0x3fffd)
    w += wide ? 2 : 1
  }
  return w
}

function pad(s: string, w: number, right = false): string {
  const gap = Math.max(0, w - width(s))
  return right ? ' '.repeat(gap) + s : s + ' '.repeat(gap)
}

function cut(s: string, w: number): string {
  if (width(s) <= w) return s
  let out = ''
  let used = 0
  for (const ch of [...s]) {
    const cw = width(ch)
    if (used + cw > w - 1) break
    out += ch
    used += cw
  }
  return `${out}…`
}

// ---------------------------------------------------------------- formatting

function timeOf(ms: number, withDate: boolean): string {
  const d = new Date(ms)
  const hm = d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
  if (!withDate) return hm
  return `${d.toLocaleDateString('zh-CN', { month: 'long', day: 'numeric' })} ${hm}`
}

/** The cache lifetime in words. */
function ttlWords(ttl: string): string {
  return ttl === '1h' ? '1 小时' : '5 分钟'
}

function cacheCell(r: ExchangeReport): string {
  const c = r.cache
  switch (c.state) {
    case 'warm':
      return good('热')
    case 'cold':
      return warn(c.reason === 'idle' ? '▲ 冷·超时' : c.reason === 'model-switch' ? '▲ 冷·换模型' : '▲ 冷')
    case 'partial':
      return warn('△ 部分')
    case 'reset':
      return dim(c.reason === 'compaction' ? '已压缩' : '更短')
    case 'first':
      return dim('首条')
    default:
      return dim('-')
  }
}

function requestsCell(r: ExchangeReport): string {
  const main = r.claude.mainRequests
  const extra: string[] = []
  if (r.claude.agentRequests) extra.push(`${r.claude.agentRequests} 于 ${r.claude.agents || 1} 代理`)
  if (r.claude.advisorRequests) extra.push(`${r.claude.advisorRequests} 顾问`)
  return extra.length ? `${main} + ${extra.join(' + ')}` : String(main)
}

function originMark(origin: string): string {
  if (origin === 'human') return ''
  if (origin === 'task-notification') return '[任务] '
  if (origin === 'app-event') return '[应用] '
  return `[${origin}] `
}

// ---------------------------------------------------------------- one session

/** One-line explanation of why a cache lapsed. */
/** Whether a row was started by the person (typed, from a phone, queued) rather than by a notification or another session. */
function byPerson(origin: string): boolean {
  return ['human', 'composer', 'bridge', 'sdk', 'queued'].includes(origin)
}

function whyCold(c: { reason?: string; idleMs?: number }, ttl: string, midTurn = false, origin = 'human'): string {
  if (c.reason === 'idle') {
    if (midTurn) return `轮内等待了 ${fmtDuration(c.idleMs ?? 0)}（一个问题或权限提示在等待，或工具运行很久），超过了${ttlWords(ttl)}缓存`
    return byPerson(origin)
      ? `你离开了 ${fmtDuration(c.idleMs ?? 0)}，超过了${ttlWords(ttl)}缓存`
      : `在 Claude 上次请求 ${fmtDuration(c.idleMs ?? 0)} 后开始，超过了${ttlWords(ttl)}缓存`
  }
  if (c.reason === 'model-switch') return '模型切换了，每个模型有各自的缓存'
  if (midTurn) return `缓存在上次请求 ${fmtDuration(c.idleMs ?? 0)} 后未命中：对话前部有改动`
  return '对话前部有改动：工具、MCP 服务器或插件变更、快速模式、旧模型上的力度调整、Claude Code 更新或应用重启'
}

function printSession(file: SessionFile, o: Options): void {
  const { parsed } = loadSession(file)
  const ttl = parsed.ttl ?? '1h'
  const report = analyzeSession(parsed.exchanges, { price: priceActive, ttl }, parsed.preamble)
  const mainTtl = report.mainTtl ?? ttl
  if (o.html) {
    const out = resolve(o.html)
    writeFileSync(out, htmlReport({ file, parsed, report, ttl, generatedAt: Date.now() }), 'utf8')
    // On stderr, so it never mixes into --json output.
    console.error(`已写入 ${out}`)
  }
  if (o.json) {
    console.log(JSON.stringify({ session: file, title: parsed.title, ttl, report: jsonReport(report) }, null, 2))
    return
  }
  const cols = Math.max(100, process.stdout.columns ?? 120)
  const first = parsed.exchanges[0]
  const multiDay = first && parsed.lastAt ? new Date(first.at).toDateString() !== new Date(parsed.lastAt).toDateString() : false
  console.log('')
  console.log(bold(parsed.title ?? '（未命名会话）') + dim(`  ·  ${projectName(file.project)}  ·  ${file.id}`))
  console.log(
    dim(
      `${first ? `开始于 ${timeOf(first.at, true)}` : '没有消息'}  ·  ${report.reports.length} 条消息  ·  ` +
        `${ttlWords(ttl)}缓存  ·  模型：${parsed.models.map(modelLabel).join(', ') || '-'}`,
    ),
  )
  console.log('')

  let rows = report.reports
  if (o.limit && o.limit > 0) rows = rows.slice(-o.limit)
  const maxUsd = Math.max(...rows.map(r => r.total.usd), 0.000001)
  const fixed = 4 + 1 + (multiDay ? 14 : 6) + 1 + 10 + 1 + 12 + 1 + 8 + 1 + 8 + 1 + 9 + 1 + 12 + 1 + 22 + 1
  const msgW = Math.max(16, cols - fixed)
  const header =
    pad('#', 4, true) + ' ' + pad('时间', multiDay ? 14 : 6) + ' ' + pad('间隔', 10, true) + ' ' + pad('缓存', 12) + ' ' +
    pad('你', 8, true) + ' ' + pad('Claude', 8, true) + ' ' + pad('合计', 9, true) + ' ' + pad('', 12) + ' ' +
    pad('请求', 22) + ' ' + '消息'
  console.log(dim(header))
  for (const r of rows) {
    const gap = r.cache.idleMs !== undefined ? fmtDuration(r.cache.idleMs) : '-'
    const youFrac = r.total.usd > 0 ? r.you.usd / r.total.usd : 0
    const barW = Math.max(1, Math.round((r.total.usd / maxUsd) * 12))
    const youW = Math.min(barW, Math.round(barW * youFrac))
    const barStr = blue('█'.repeat(youW)) + orange('█'.repeat(barW - youW))
    console.log(
      pad(String(r.ex.n), 4, true) + ' ' +
        pad(timeOf(r.ex.at, multiDay), multiDay ? 14 : 6) + ' ' +
        pad(gap, 10, true) + ' ' +
        pad(cacheCell(r), 12) + ' ' +
        pad(blue(fmtMoney(r.you.usd)), 8, true) + ' ' +
        pad(orange((r.estimatedRequests ? '≈' : '') + fmtMoney(r.claude.usd)), 8, true) + ' ' +
        pad(bold((r.estimatedRequests ? '≈' : '') + fmtMoney(r.total.usd)), 9, true) + ' ' +
        pad(barStr, 12) + ' ' +
        pad(requestsCell(r), 22) + ' ' +
        cut(originMark(r.ex.origin) + r.ex.prompt, msgW),
    )
    if (r.cache.state === 'cold' && r.cache.rewritten > 0) {
      const who = byPerson(r.ex.origin) ? '你的消息' : '本轮'
      console.log(
        ' '.repeat(5) +
          warn(`▲ ${who}重写了 ${fmtTokens(r.cache.rewritten)} 个 token 的对话`) +
          dim(`（${whyCold(r.cache, mainTtl, false, r.ex.origin)}）：`) +
          warn(`+${fmtMoney(r.cache.penaltyUsd)}`) +
          dim('（比热缓存多）'),
      )
    }
    const midTurn = r.coldLater.filter(c => c.thread === 'main')
    for (const c of midTurn) {
      console.log(
        ' '.repeat(5) +
          warn(`▲ 轮内重写了 ${fmtTokens(c.rewritten)} 个 token`) +
          dim(`（${whyCold(c, mainTtl, true)}）：`) +
          warn(`+${fmtMoney(c.penaltyUsd)}`),
      )
    }
    const inAgents = r.coldLater.filter(c => c.thread === 'agent')
    if (inAgents.length) {
      const usd = inAgents.reduce((s, c) => s + c.penaltyUsd, 0)
      console.log(' '.repeat(5) + dim(`△ ${inAgents.length} 次代理请求遇到代理的 5 分钟缓存过期：+${fmtMoney(usd)}`))
    }
  }
  console.log('')
  console.log(
    `${bold('会话')} ${bold((parsed.estimatedOutputs ? '≈' : '') + fmtMoney(report.total.usd))} ${dim('API 等价费用')}  ·  ` +
      `${blue('你')} ${fmtMoney(report.you.usd)}  ·  ${orange('Claude')} ${(parsed.estimatedOutputs ? '≈' : '') + fmtMoney(report.claude.usd)}  ·  ` +
      `${fmtTokens(sumTokens(report))} tokens，共 ${report.total.requests} 次请求`,
  )
  if (report.penaltyUsd > 0) {
    const parts: string[] = []
    // A turn's first request: a message of yours, or a turn a notification or another session started.
    const firstLapsed = report.reports.filter(r => (r.cache.state === 'cold' || r.cache.state === 'partial') && r.cache.penaltyUsd > 0)
    const yours = firstLapsed.filter(r => byPerson(r.ex.origin)).length
    const others = firstLapsed.length - yours
    if (yours) parts.push(`${yours} 条你的消息`)
    if (others) parts.push(`${others} 轮非你发起`)
    if (report.midTurnColdCount) parts.push(`${report.midTurnColdCount} 次轮内`)
    if (report.agentColdCount) parts.push(`${report.agentColdCount} 次在代理内`)
    console.log(warn(`▲ 过期缓存（${parts.join('，')}）比热缓存多花了 ${fmtMoney(report.penaltyUsd)}。`))
  }
  if (parsed.preamble.length) console.log(dim(`（首条消息前的 ${parsed.preamble.length} 次请求没有对应行；其费用已计入会话合计。）`))
  if (parsed.estimatedOutputs) {
    console.log(dim(`≈ ${parsed.estimatedOutputs} 次代理请求在转录中的输出计数不完整（Claude Code 2.1.219-2.1.293）：其输出按写出的文本估算，可能偏低。`))
  }
  const next = estimateNext(report.lastMain, Date.now(), mainTtl, priceActive, parsed.compactedAt)
  if (next.state !== 'none') {
    console.log(
      next.state === 'warm'
        ? dim(`缓存还可保持 ${fmtDuration(next.msLeft)}：下一条消息重读 ${fmtTokens(next.contextTokens)} 个 token，约 ${fmtMoney(next.warmUsd)}。`)
        : next.state === 'compacted'
          ? dim('会话在上次请求后已压缩：下一条消息将根据摘要重建缓存。')
          : warn(`缓存已于 ${fmtDuration(next.idleMs - (mainTtl === '5m' ? 300_000 : 3_600_000))} 前过期：下一条消息将重写 ${fmtTokens(next.contextTokens)} 个 token，约 ${fmtMoney(next.coldUsd)}（热缓存：${fmtMoney(next.warmUsd)}）。`),
    )
  }
  console.log(dim('你 = 读取对话 + 你的消息。Claude = 它的输出、工具调用、代理、顾问。--help 有说明。'))

  if (o.detail !== undefined) printDetail(report, o.detail, ttl)
}

function sumTokens(s: SessionReport): number {
  const t = s.total.tokens
  return promptTokens(t) + t.output
}

function printDetail(report: SessionReport, n: number, ttl: '5m' | '1h'): void {
  const r = report.reports.find(x => x.ex.n === n)
  if (!r) {
    console.log(`\n没有消息 #${n}。`)
    return
  }
  console.log(`\n${bold(`消息 #${n}`)}：${r.ex.prompt}`)
  console.log(dim(pad('时间', 9) + pad('类型', 9) + pad('模型', 12) + pad('未缓存', 10, true) + pad('缓存读', 12, true) + pad('缓存写', 13, true) + pad('输出', 9, true) + pad('费用', 10, true)))
  for (const q of [...r.ex.reqs].sort((a, b) => a.at - b.at)) {
    const t = q.tokens
    const kind = q.kind === 'agent' ? '代理' : q.kind === 'main' ? '主线程' : q.kind === 'compact' ? '压缩' : q.kind === 'side' ? '被拒尝试' : q.kind
    console.log(
      pad(new Date(q.at).toLocaleTimeString('zh-CN', { hour12: false }), 9) +
        pad(kind, 9) +
        pad(modelLabel(q.model), 12) +
        pad(fmtTokens(t.input), 10, true) +
        pad(fmtTokens(t.cacheRead), 12, true) +
        pad(fmtTokens(t.cacheWrite5m + t.cacheWrite1h + t.cacheWriteUnknown), 13, true) +
        pad(fmtTokens(t.output), 9, true) +
        pad(fmtMoney(requestCost(q, priceActive)), 10, true),
    )
  }
}

function jsonReport(s: SessionReport) {
  return {
    totalUsd: s.total.usd,
    youUsd: s.you.usd,
    claudeUsd: s.claude.usd,
    penaltyUsd: s.penaltyUsd,
    coldCount: s.coldCount,
    exchanges: s.reports.map(r => ({
      n: r.ex.n,
      at: new Date(r.ex.at).toISOString(),
      origin: r.ex.origin,
      prompt: r.ex.prompt,
      you: { usd: r.you.usd, tokens: r.you.tokens },
      claude: { usd: r.claude.usd, tokens: r.claude.tokens, mainRequests: r.claude.mainRequests, agentRequests: r.claude.agentRequests, agents: r.claude.agents, advisorRequests: r.claude.advisorRequests },
      totalUsd: r.total.usd,
      cache: r.cache,
      coldLater: r.coldLater,
      penaltyUsd: r.penaltyUsd,
      estimatedRequests: r.estimatedRequests,
      unknownModels: r.unknownModels,
    })),
  }
}

// ---------------------------------------------------------------- many sessions

function printList(files: SessionFile[], o: Options, sortByPenalty: boolean, limit?: number): void {
  type Row = {
    f: SessionFile
    title: string
    msgs: number
    usd: number
    /** Dollars of requests no earlier session file holds (a resumed or forked session repeats its parent's). */
    ownUsd: number
    ownPenalty: number
    penalty: number
    cold: number
    last: number
    isCopy: boolean
    /** Lapses inside agents, among the penalty. */
    agentCold: number
    /** Requests of this file's own whose output was estimated. */
    estimated: number
  }
  const rows: Row[] = []
  const seen = new Set<string>()
  // Oldest first, so a request belongs to the first session file that holds it:
  // by creation time (resumed and forked copies are created later than their
  // original, and keep its timestamps inside), else by last change.
  const born = (f: SessionFile) => (f.birthtimeMs > 0 ? f.birthtimeMs : f.mtimeMs)
  for (const f of [...files].sort((a, b) => born(a) - born(b) || a.mtimeMs - b.mtimeMs || a.id.localeCompare(b.id))) {
    try {
      const { parsed } = loadSession(f)
      const ttl = parsed.ttl ?? '1h'
      const rep = analyzeSession(parsed.exchanges, { price: priceActive, ttl }, parsed.preamble)
      let ownUsd = 0
      let ownPenalty = 0
      let ownCount = 0
      let ownMsgs = 0
      let ownCold = 0
      let ownAgentCold = 0
      let ownEstimated = 0
      let count = 0
      // Requests made before the first message have no row, but their cost is
      // part of the session's: count each once, like the rows' requests.
      for (const q of parsed.preamble) {
        count += 1
        if (seen.has(q.key)) continue
        seen.add(q.key)
        ownUsd += requestCost(q, priceActive)
        ownCount += 1
        if (q.estimated) ownEstimated += 1
      }
      for (const r of rep.reports) {
        // The requests no earlier file holds. A lapse counts only where the request
        // that found the cache lapsed is one of them: a resumed copy repeats its
        // original's lapses along with its history.
        const fresh = new Set<string>()
        for (const q of r.ex.reqs) {
          count += 1
          if (seen.has(q.key)) continue
          seen.add(q.key)
          fresh.add(q.key)
          ownUsd += requestCost(q, priceActive)
          if (q.estimated) ownEstimated += 1
        }
        ownCount += fresh.size
        if (fresh.size > 0) ownMsgs += 1
        if (r.firstKey && fresh.has(r.firstKey)) {
          ownPenalty += r.cache.penaltyUsd
          if (r.cache.state === 'cold') ownCold += 1
        }
        for (const c of r.coldLater) {
          if (!fresh.has(c.key)) continue
          ownPenalty += c.penaltyUsd
          if (c.thread === 'main') ownCold += 1
          else ownAgentCold += 1
        }
      }
      rows.push({
        f,
        title: parsed.title ?? parsed.exchanges[0]?.prompt ?? '（空）',
        msgs: ownMsgs,
        usd: ownUsd,
        ownUsd,
        ownPenalty,
        penalty: ownPenalty,
        cold: ownCold,
        last: parsed.lastAt ?? f.mtimeMs,
        isCopy: count > 0 && ownCount < count,
        agentCold: ownAgentCold,
        estimated: ownEstimated,
      })
    } catch (err) {
      console.error(dim(`跳过 ${f.path}：${(err as Error).message}`))
    }
  }
  if (sortByPenalty) rows.sort((a, b) => b.ownPenalty - a.ownPenalty || b.ownUsd - a.ownUsd)
  else rows.sort((a, b) => b.last - a.last)
  const shown = limit !== undefined ? rows.slice(0, Math.max(1, limit)) : rows
  if (o.json) {
    console.log(
      JSON.stringify(
        shown.map(r => ({ id: r.f.id, project: r.f.project, title: r.title, messages: r.msgs, usd: r.usd, ownUsd: r.ownUsd, penaltyUsd: r.penalty, ownPenaltyUsd: r.ownPenalty, coldStarts: r.cold, agentLapses: r.agentCold, estimatedRequests: r.estimated, isResumedCopy: r.isCopy, lastActive: new Date(r.last).toISOString() })),
        null,
        2,
      ),
    )
    return
  }
  const cols = Math.max(100, process.stdout.columns ?? 120)
  const titleW = Math.max(20, cols - (10 + 1 + 18 + 1 + 14 + 1 + 5 + 1 + 9 + 1 + 9 + 1 + 6 + 2))
  console.log(dim(pad('会话', 10) + ' ' + pad('项目', 18) + ' ' + pad('最近活跃', 14) + ' ' + pad('消息', 5, true) + ' ' + pad('合计', 9, true) + ' ' + pad('损失', 9, true) + ' ' + pad('冷启动', 6, true) + '  标题'))
  let usd = 0
  let penalty = 0
  let cold = 0
  let agentCold = 0
  let copies = 0
  let estimatedSessions = 0
  for (const r of shown) {
    usd += r.usd
    penalty += r.penalty
    cold += r.cold
    agentCold += r.agentCold
    if (r.isCopy) copies += 1
    if (r.estimated) estimatedSessions += 1
    console.log(
      pad(r.f.id.slice(0, 8), 10) + ' ' + pad(cut(projectName(r.f.project), 18), 18) + ' ' + pad(timeOf(r.last, true), 14) + ' ' +
        pad(String(r.msgs), 5, true) + ' ' + pad(bold((r.estimated ? '≈' : '') + fmtMoney(r.usd)), 9, true) + ' ' +
        pad(r.penalty > 0 ? warn(fmtMoney(r.penalty)) : dim('-'), 9, true) + ' ' + pad(r.cold ? String(r.cold) : dim('-'), 6, true) + '  ' +
        (r.isCopy ? dim('（延续较早的会话） ') : '') + cut(r.title, titleW),
    )
  }
  const scope = limit !== undefined && rows.length > shown.length ? `${shown.length}/${rows.length}` : String(shown.length)
  console.log('')
  console.log(
    `${scope} 个会话  ·  ${bold(fmtMoney(usd))} API 等价费用  ·  过期缓存损失 ${warn(fmtMoney(penalty))}：对话内 ${cold} 次冷启动，代理内 ${agentCold} 次` +
      dim(copies ? `\n${copies} 个会话延续了更早的会话（恢复或分支）：重复了其历史，因此行中只计新增部分。` : '') +
      dim(estimatedSessions ? `\n≈ ${estimatedSessions} 个会话包含转录记录不完整的代理输出（Claude Code 2.1.219 至 2.1.293）：按写出的文本估算，可能偏低。` : ''),
  )
}

// ---------------------------------------------------------------- main

function main(): void {
  const o = parseArgs(process.argv.slice(2))
  useColor = o.color
  setActivePlan(isPlanKey(o.plan) ? o.plan : DEFAULT_PLAN)
  if (o.help) {
    console.log(HELP)
    return
  }
  if (o.planList) {
    for (const v of VENDORS) {
      console.log(`${v.name} (${v.short}):`)
      for (const p of plansOf(v.key)) console.log(`  ${p.key.padEnd(30)} ${p.name} — ${p.note}`)
    }
    return
  }
  const root = projectsRoot()
  const onlyProject = o.project ? projectSlug(o.project) : undefined
  const sessions = listSessions(root, onlyProject)
  if (o.all || o.list !== undefined) {
    if (sessions.length === 0) {
      console.log(`在 ${root} 下没有转录文件${onlyProject ? `（项目 ${o.project}）` : ''}。`)
      return
    }
    // Every session is read even for --list: a resumed or forked copy repeats its
    // parent's history, and only the parent's own file may count those requests.
    printList(sessions, o, o.all, o.all ? undefined : (o.list ?? 15))
    return
  }
  let target: SessionFile | string | undefined
  if (o.target) {
    if (/\.jsonl$/i.test(o.target)) target = resolve(o.target)
    else target = listSessions(root).find(s => s.id === o.target || s.id.startsWith(o.target!))
    if (!target) {
      console.error(`在 ${root} 下没有会话 ${o.target}。`)
      process.exit(1)
    }
  } else target = sessions[0]
  if (!target) {
    console.log(`在 ${root} 下没有转录文件。`)
    return
  }
  printSession(typeof target === 'string' ? loadSession(target).file : target, o)
}

main()
