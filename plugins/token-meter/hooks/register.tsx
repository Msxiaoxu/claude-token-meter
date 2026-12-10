// token-meter: how much usage each message used, beside the chat.
//
// Live: every model request's usage as it lands (turn.step), the plan-limit
// readings around each turn (turn.start / turn.complete), compaction requests
// (session.compact). After each turn the session's transcript is read again
// (in-process when small, through Node when large) for the exact split: cache
// lifetimes, the advisor model's own tokens, agents' transcripts.
//
// Draws: a pane (one row per message, newest first: your message, Claude's
// reply, the cache, plan points), a one-line band above the prompt (the cache
// countdown and what the next message will cost to read), /token-meter.
//
// The weekly share ("≈0.12% of weekly"): every chat running the meter keeps its
// spend by the minute and the weekly readings it saw in $.store, one key per
// chat; the weekly window's steps, measured against what all the chats here
// spent between them, give the rate (lib/weekly.ts).

import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type {
  LimitReadingState,
  LiveExchange,
  LiveReq,
  LiveState,
  MeasureState,
  MeterReq,
  MeterRow,
  MeterUi,
  MeterView,
  WeeklyState,
  WorkspaceBucket,
  WorkspaceSession,
  WorkspaceView,
} from '../types/index.d.ts'
import type { MeterPart } from '../lib/chart.ts'
import {
  BEFORE_RESET_FILL,
  chartSlots,
  CLAUDE_COLOR,
  isColdRow,
  meterSvg,
  miniChartSvg,
  NEUTRAL_COLOR,
  OTHER_CHAT_FILLS,
  sparkline,
  splitBarSvg,
  stackedMeterSvg,
  THIS_CHAT_FILL,
  UNKNOWN_FILL,
  YOU_COLOR,
} from '../lib/chart.ts'
import { DEEPSEEK_NAMES, deepseekTierOf, holidayDataCovers, HOLIDAY_FIRST_YEAR, HOLIDAY_LAST_YEAR, isPeak, modelLabel, nextSwitch } from '../lib/pricing.ts'
import { activePlan, DEFAULT_PLAN, defaultPlanOf, isPlanKey, plansOf, PLANS, planName, priceActive, setActivePlan, vendorOf, VENDORS, type PlanKey, type Vendor } from '../lib/plan.ts'
import { agentIdFromPath, appEventOf, cleanPrompt, createTranscriptParser, forEachLine, runIdFromPath } from '../lib/transcript.ts'
import type { LimitDelta, LimitReading, Ttl } from '../lib/usage.ts'
import { bar, estimateNext, fmtDuration, fmtMillion, fmtMoney, fmtPoints, fmtTokens, limitDeltas, limitLabel, preview, ttlMs } from '../lib/usage.ts'
import { demoPane } from '../lib/demo.ts'
import { buildTranscriptView, chatSeriesFor, chatSpend, isCovered, liveHeld, reqOfLastMain, withLive } from '../lib/view.ts'
import type { ChatLedger, SeenRun, SpendSeries } from '../lib/weekly.ts'
import {
  calibrate,
  decodeEntry,
  encodeEntry,
  estimatedShare,
  fmtEstimate,
  fmtShare,
  KEEP_MS,
  LEDGER_PREFIX,
  MIN_POINTS,
  noteReading,
  overlaySpend,
  pruneLedger,
  RESET_DROP,
  SETTLE_MS,
  spendBetween,
  spendByDayHour,
  spendByMinute,
  weekByChat,
} from '../lib/weekly.ts'

const PANE = 'token-meter'
const TITLE = '用量统计'
/** $.fs.read takes files up to 4 MiB. */
const READ_LIMIT = 4_000_000
/** Past this much transcript text the Node helper does the reading. */
const IN_PROCESS_LIMIT = 16_000_000
/** Both lists show every row, paged — never a fixed cut-off. The view keeps up to 300 messages. */
const LIST_PAGE_SIZE = 20
/** Header wording for the list's own time filter. The calendar is separate. */
const LIST_SCOPE_NAMES: Record<string, string> = { today: '今天', yesterday: '昨天', week: '近 7 天' }
function listScopeName(k: string, picked: string): string {
  return k === 'all' ? '全部' : k === 'picked' ? `按日历 ${picked}` : LIST_SCOPE_NAMES[k] ?? k
}
/** Development aid: when set, every rebuild writes a summary of the view here. Off in the shipped mod. */
const SNAPSHOT_PATH: string = ''
/** The pane's notes toggle, kept with the expanded rows. */
const ABOUT = 'token-meter-about'
/** Said whenever the band is hidden, so it can be found again. */
const HIDE_HINT = '用量条已隐藏。输入 /token-meter show（或 /token-meter）可重新显示。'
/** A faint wash for a lit column or row, readable on light and dark surfaces. */
const LIT = 'rgba(137,135,129,0.16)'
/** The calendar's two states: today (warm, light) and picked (warm, deeper). */
const TODAY_BG = 'rgba(201,106,59,0.12)'
const SEL_BG = 'rgba(201,106,59,0.30)'
/** How long a message jumped to from the chart stays lit. */
const FLASH_MS = 6_000
/** A reprice that never reports back stops counting as "in flight" after this long, so the next render falls back to a pure re-read instead of showing stale figures forever. */
const PRICING_MS = 10_000

const VIEW = atom({ plugin: 'token-meter', key: 'view' } as const, null, { shape: 'view-2' })
const LIVE = atom({ plugin: 'token-meter', key: 'live' } as const, { exchanges: [], agentHome: {}, extras: [] }, { shape: 'live-2' })
const LIMIT_LOG = atom({ plugin: 'token-meter', key: 'limitLog' } as const, [], { shape: 'limits-1' })
const MEASURE = atom({ plugin: 'token-meter', key: 'measure' } as const, null, { shape: 'measure-1' })
const TRANSCRIPT = atom({ plugin: 'token-meter', key: 'transcript' } as const, null)
const UI = atom({ plugin: 'token-meter', key: 'ui' } as const, { expanded: [], bandHidden: false, notesHidden: false, plan: DEFAULT_PLAN, tf: null, msgMachine: false, msgTime: 'all' as const, msgPage: 0, pricing: null, fullMsgs: [] as string[], tab: 'session' as const, wsTime: 'all' as const, wsPage: 0 }, { shape: 'ui-8' })
const TICK = atom({ plugin: 'token-meter', key: 'tick' } as const, 0)
const WEEKLY = atom({ plugin: 'token-meter', key: 'weekly' } as const, null, { shape: 'weekly-1' })
const WORKSPACE = atom({ plugin: 'token-meter', key: 'workspace' } as const, null, { shape: 'workspace-2' })

/** The weekly ledger: this chat's entry is written within this long of a new request or reading (lib/weekly.ts's SETTLE_MS counts on it). */
const LEDGER_WRITE_MS = 30_000
/** The calibration is worked out again at most this often, unless a step was just seen. */
const CALIBRATE_MS = 60_000
/** Readings are polled after a request at most this often. */
const POLL_MS = 5_000

/// Module state: lost on a reload, rebuilt from the transcript.
/** The transcript's own view, as last read, and the path it was read from. */
let base: MeterView | null = null
let basePath: string | undefined
/** Bumped whenever the session's transcript changes (/clear, resume): a read begun before is dropped. */
let sessionGen = 0
/** The main-loop turn running now. */
let turn: { id: string; at: number; before: LimitReadingState[]; since?: number } | undefined
/** When a turn this load heard last ended: toasts are only for messages from then on. */
let seenTurnAt: number | undefined
/** When the plan-limit readings were last refreshed (they come with each API response). */
let lastReadingAt: number | undefined
/** The origin of the prompt about to start the next main turn, as prompt.submit stamped it. */
let pendingOrigin: { kind: string; at: number } | undefined
let refreshing = false
let refreshAgain = false
let lastBuild = 0
let buildPending = false
let toasted = ''
/** The Node helper failed once: do not keep trying it. */
let helperFailed = false
/** The pane was placed on a surface this load. */
let panePlaced = false

/// The weekly ledger: this chat's entry in $.store, beside every other chat's.
/** The weekly readings this chat saw, as runs (its stored ones folded in once per key). */
let ownSeen: SeenRun[] = []
/** The key whose stored entry has been folded in, and the spend that entry held. */
let ownLoadedKey: string | undefined
let ownStoredSpend: SpendSeries = []
/** What this chat is called, for the other chats' split by chat: its session title as the engine last gave it. */
let ownTitle: string | undefined
/** Something new to write; a write is already waiting on its timer. */
let ledgerDirty = false
let ledgerTimer = false
let lastCalibrationAt = -Infinity
let calibrating = false
let lastPollAt = -Infinity

// ---------------------------------------------------------------- small helpers

/** A line in the debug log only (claude --debug), never the transcript. */
function dbg($: EngineInterface, text: string): void {
  $.ui.log(`token-meter: ${text}`, { to: 'debug' })
}

function readings(list: readonly LimitReading[]): LimitReadingState[] {
  return list.map(x => (x.resetsAt ? { kind: x.kind, percentUsed: x.percentUsed, resetsAt: x.resetsAt } : { kind: x.kind, percentUsed: x.percentUsed }))
}

/** The rate fields a live usage object may carry besides its four token counts. */
function liveRateFields(u: unknown): Pick<LiveReq, 'fast' | 'geo' | 'webSearches'> {
  const o = u && typeof u === 'object' ? (u as Record<string, unknown>) : undefined
  const out: Pick<LiveReq, 'fast' | 'geo' | 'webSearches'> = {}
  if (o?.speed === 'fast') out.fast = true
  const geo = o?.inference_geo
  if (typeof geo === 'string' && geo && geo !== 'global') out.geo = geo
  const stu = o?.server_tool_use
  if (stu && typeof stu === 'object') {
    const ws = (stu as Record<string, unknown>).web_search_requests
    if (typeof ws === 'number' && ws > 0) out.webSearches = ws
  }
  return out
}

function clock(ms: number): string {
  const d = new Date(ms)
  return `${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`
}

function clockSeconds(ms: number): string {
  const d = new Date(ms)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`
}

/** The session id a transcript's file name carries (<id>.jsonl). */
function sessionOfPath(path: string): string | undefined {
  const name = path.replace(/\\/g, '/').split('/').pop() ?? ''
  return /\.jsonl$/i.test(name) ? name.replace(/\.jsonl$/i, '') : undefined
}

/** Two spellings of one file (slashes, drive-letter case) are the same file. */
function samePath(a: string, b: string): boolean {
  const k = (p: string) => {
    const s = p.replace(/[\\/]+/g, '/')
    return /^[A-Za-z]:\//.test(s) ? s.toLowerCase() : s
  }
  return k(a) === k(b)
}

function originOfText(text: string): string {
  if (/^\s*<task-notification>/.test(text)) return 'task-notification'
  if (appEventOf(text)) return 'app-event'
  return text.trim() ? 'human' : 'continue'
}

/** Who started a row: the person (typed, from a phone, queued), a machine (a notification, another session, the app), or unknown. */
function originClass(origin: string): 'person' | 'machine' | 'other' {
  if (['human', 'composer', 'bridge', 'sdk', 'queued'].includes(origin)) return 'person'
  if (['task-notification', 'scheduled-trigger', 'peer', 'peer-send-message', 'projects-relay', 'app-event'].includes(origin)) return 'machine'
  return 'other'
}

function originLabel(origin: string): string {
  switch (origin) {
    case 'task-notification':
      return '后台任务：'
    case 'queued':
      return 'Claude 工作时发送：'
    case 'continue':
      return '继续：'
    case 'peer':
    case 'peer-send-message':
      return '另一会话：'
    case 'scheduled-trigger':
      return '定时任务：'
    default:
      return ''
  }
}

/** Who woke Claude, for a sentence: "你", "后台任务的通知", ... */
function wakerWords(origin: string): string {
  switch (origin) {
    case 'task-notification':
      return '后台任务的通知'
    case 'peer':
    case 'peer-send-message':
      return '另一会话的消息'
    case 'scheduled-trigger':
      return '定时任务'
    case 'app-event':
      return '应用的通知'
    default:
      return '本轮'
  }
}

function ttlFallback(measure: MeasureState | null): Ttl {
  // Claude Code gives the main conversation the 1-hour cache on a subscription within its plan.
  return measure && measure.rateLimits.length ? '1h' : '5m'
}

function ttlWords(ttl: Ttl): string {
  return ttl === '1h' ? '1 小时' : '5 分钟'
}

function openLive(s: LiveState, ex: LiveExchange): LiveState {
  return { ...s, exchanges: [...s.exchanges.filter(x => x.id !== ex.id), ex].slice(-60) }
}

/** The live exchange for agents' steps that belong to no message being shown live. */
const BACKGROUND = 'background-agents'

/**
 * Files a live request under the exchange it belongs to: an agent's under the
 * exchange it was first seen in, a main-thread step under its own turn. An
 * agent first heard while a turn runs goes to that turn. Steps of an agent whose
 * message the transcript already holds, and steps heard with no turn running (a
 * turn already running when the meter loaded), go to a partial exchange that is
 * never "running" and is dropped once the transcript is read again.
 */
function addLive(s: LiveState, req: LiveReq, runningTurn: string | undefined, stepTurn: string): LiveState {
  const exchanges = [...s.exchanges]
  const agentHome = { ...s.agentHome }
  const home = req.agentId ? agentHome[req.agentId] : undefined
  let idx = -1
  if (home) idx = exchanges.findIndex(x => x.id === home)
  if (idx < 0 && req.kind === 'main') idx = exchanges.findIndex(x => x.id === stepTurn)
  if (idx < 0 && req.agentId && !home && runningTurn) idx = exchanges.findIndex(x => x.id === runningTurn)
  if (idx < 0) {
    const id = req.kind === 'main' ? stepTurn : BACKGROUND
    idx = exchanges.findIndex(x => x.id === id)
    if (idx < 0) {
      exchanges.push({
        id,
        at: req.at,
        prompt: req.kind === 'main' ? '（用量统计加载时已在运行的一轮）' : '后台代理仍在工作',
        origin: req.kind === 'main' ? 'continue' : 'background',
        open: false,
        partial: true,
        reqs: [],
      })
      idx = exchanges.length - 1
    }
  }
  const ex = exchanges[idx]!
  if (req.agentId && !agentHome[req.agentId]) agentHome[req.agentId] = ex.id
  exchanges[idx] = { ...ex, reqs: [...ex.reqs.filter(r => r.key !== req.key), req] }
  return { ...s, exchanges, agentHome }
}

/**
 * Where an agent the engine is starting belongs: a new subagent, and one a
 * SendMessage resumes, to the turn running now; one another agent starts, to
 * where that agent belongs; a workflow's agents, to the turn that launched or
 * resumed their run. With no turn running, the background row.
 */
function homeAgent(s: LiveState, agentId: string, e: { parentAgentId?: string; workflow?: { runId: string } }, running: string | undefined): LiveState {
  const agentHome = { ...s.agentHome }
  const runHome = { ...(s.runHome ?? {}) }
  let home: string
  if (e.workflow && e.workflow.runId) {
    home = runHome[e.workflow.runId] ?? running ?? BACKGROUND
    runHome[e.workflow.runId] = home
  } else if (e.parentAgentId) {
    home = agentHome[e.parentAgentId] ?? running ?? BACKGROUND
  } else {
    home = running ?? BACKGROUND
  }
  agentHome[agentId] = home
  return { ...s, agentHome, runHome }
}

function closeLive(s: LiveState, turnId: string, at: number): LiveState {
  return { ...s, exchanges: s.exchanges.map(x => (x.id === turnId ? { ...x, open: false, endAt: at } : x)) }
}

/** What a message's first request did with the cache, in a few words. */
function youWords(r: MeterRow): string {
  switch (r.cache) {
    case 'warm':
      return `从缓存读取 ${fmtTokens(r.youRead)}`
    case 'cold':
      return `缓存已过期：重写 ${fmtTokens(r.rewritten)}`
    case 'partial':
      return `缓存部分过期：重写 ${fmtTokens(r.rewritten)}`
    case 'reset':
      return r.reason === 'compaction'
        ? `压缩后重建上下文：写入 ${fmtTokens(r.youWrite)}`
        : `发送了更短的对话（回退或清除了工具结果）：写入 ${fmtTokens(r.youWrite)}`
    case 'first':
      return `首条消息：写入缓存 ${fmtTokens(r.youWrite)}`
    default:
      return r.youRead || r.youWrite ? `读取 ${fmtTokens(r.youRead)} · 写入 ${fmtTokens(r.youWrite)}` : '尚无请求'
  }
}

function claudeWords(r: MeterRow): string {
  const parts = [`${r.mainReqs} 次请求`]
  if (r.agentReqs) parts.push(`${r.agentReqs} 次来自 ${r.agents || 1} 个代理`)
  if (r.advisorReqs) parts.push(`顾问 ×${r.advisorReqs}`)
  parts.push(`写出 ${r.estimated ? '≈' : ''}${fmtTokens(r.out)}`)
  return parts.join(' · ')
}

/** Why the first request of a row found the cache lapsed, worded for whoever started the row. */
function coldWords(r: MeterRow, ttl: Ttl): string | undefined {
  if (r.cache !== 'cold' && r.cache !== 'partial') return undefined
  if (!r.rewritten) return undefined
  const penalty = r.penalty - r.midTurn.reduce((s, m) => s + m.penalty, 0) - r.agentCold.penalty
  const tail = `重写 ${fmtTokens(r.rewritten)} 个 token，比热缓存多 +${fmtMoney(penalty)}`
  if (r.reason === 'model-switch') return `▲ 模型切换了，每个模型有各自的缓存：${tail}`
  if (r.reason !== 'idle') return `▲ 缓存未命中：对话前部有改动（工具、插件或设置变更，或 Claude Code 更新）：${tail}`
  const gap = fmtDuration(r.idleMs ?? 0)
  switch (originClass(r.origin)) {
    case 'person':
      return `▲ 你离开了 ${gap}，超过了${ttlWords(ttl)}缓存：你的消息${tail}`
    case 'machine':
      return `▲ ${wakerWords(r.origin)}在 Claude 上次请求 ${gap} 后唤醒了它，超过了${ttlWords(ttl)}缓存：${tail}`
    default:
      return `▲ 本轮在 Claude 上次请求 ${gap} 后开始，超过了${ttlWords(ttl)}缓存：${tail}`
  }
}

/** A row's plan-limit change, labelled with what it covers. */
function limitWords(r: MeterRow): string | undefined {
  if (!r.limits || !r.limits.length) return undefined
  const since = r.limitsSince === undefined ? '' : r.limitsSince > 0 ? `，自 ${clock(r.limitsSince)}` : '，自上次读数'
  // A drop of RESET_DROP points or more is a reset inside the week (a Fable reset, say), also in
  // a change an older meter stored as a plain negative one.
  const each = r.limits.map(l =>
    l.didReset || l.delta <= -RESET_DROP ? `${l.label} 重置，现为 ${l.now ?? Math.max(0, l.delta)}%` : `${l.label} ${fmtPoints(l.delta)}`,
  )
  return `套餐（全部会话${since}）：${each.join(' · ')}`
}

/** A message's estimated share of the weekly limit, "≈0.12%", once the calibration is ready. */
function shareWords(r: MeterRow, calib: WeeklyState | null): string | undefined {
  const share = estimatedShare(r.subUsd, calib)
  return share === undefined ? undefined : `每周 ${fmtEstimate(share)}`
}

/** A time, with its weekday when it was not today. */
function dayClock(ms: number, now: number): string {
  const d = new Date(ms)
  if (d.toDateString() === new Date(now).toDateString()) return clock(ms)
  return `${['周日', '周一', '周二', '周三', '周四', '周五', '周六'][d.getDay()]} ${clock(ms)}`
}

/** The notes on the weekly share: what the estimate is based on, or, until it is ready, what the figure is and how far the calibration has got. */
function weeklyNote(w: WeeklyState | null, now: number): string {
  if (w && w.ready) {
    const chats = `${w.chats} 个对话`
    return `每周占比（≈）是估算：消息的人民币金额乘以你的每周限额在这台电脑上的对话花费时的变化率。每周限额的 1% ≈ 这里 ${fmtMoney(1 / w.pointsPerUsd)} 的用量，来自 ${dayClock(w.from ?? w.at, now)} 以来 ${chats} 花费 ${fmtMoney(w.usd)} 所测得的 ${w.points} 个点。`
  }
  const sofar = !w || !w.points ? '' : w.points < w.minPoints ? `（目前 ${w.points} 个）` : `（目前 ${w.points} 个，时间还不够接近）`
  return `每周占比是消息运行期间 Claude Code 自己的每周限额读数的变化。它覆盖整个账户，所以同时运行的其他对话也计入，且读数以整档变化，小消息会显示为不足一档。一旦在对话工作期间、时间相近的档变之间测到 ${MIN_POINTS} 个点${sofar}，每条消息就改用估算，标记为 ≈。`
}

const WEEK_MS = 7 * 24 * 3_600_000

/** The weekly window as the newest reading has it. `pct` is left out when the window has reset since that reading. */
type WeekWindow = { start: number; resets: number; pct?: number; at: number }

/**
 * The current weekly window, from the newest reading at hand: this chat's own,
 * or a later one another chat here saw (the calibration keeps it). A reading
 * whose window has since reset says only when the new week began.
 */
function weekWindow(measure: MeasureState | null, calib: { latest?: { pct: number; resets: number; at: number } } | null, now: number): WeekWindow | undefined {
  const seen: { pct: number; resets: number; at: number }[] = []
  const own = measure?.rateLimits.find(l => l.kind === 'seven_day')
  const resets = own?.resetsAt ? Date.parse(own.resetsAt) : NaN
  if (measure && own && Number.isFinite(resets)) seen.push({ pct: own.percentUsed, resets, at: measure.at })
  if (calib?.latest && Number.isFinite(calib.latest.resets)) seen.push(calib.latest)
  if (!seen.length) return undefined
  const r = seen.reduce((a, b) => (b.at > a.at ? b : a))
  if (r.resets > now) return { start: r.resets - WEEK_MS, resets: r.resets, pct: r.pct, at: r.at }
  let next = r.resets
  while (next <= now) next += WEEK_MS
  return { start: next - WEEK_MS, resets: next, at: r.at }
}

/**
 * The latest reset inside this week (the reading dropped: the whole limit's,
 * or one model's part of it, as a Fable reset), if it fell in the week and has
 * happened. The week's split by chat counts from it.
 */
function resetIn(reset: { at: number; pct: number } | undefined, wk: WeekWindow, now: number): { at: number; pct: number } | undefined {
  return reset && reset.at > wk.start && reset.at <= now ? reset : undefined
}

/** The weekly window's label; logs stored before the Chinese UI kept 'Weekly'. */
const isWeekly = (l: LimitDelta): boolean => l.label === '每周' || l.label === 'Weekly'

/**
 * What the weekly reading moved by while this chat's messages since `start`
 * ran: account-wide, in whole steps. Undefined when none of them was measured.
 */
function measuredWeek(rows: readonly MeterRow[], start: number): number | undefined {
  let sum: number | undefined
  for (const r of rows) {
    if (r.at < start) continue
    const w = r.limits?.find(isWeekly)
    if (!w || w.didReset) continue
    sum = (sum ?? 0) + Math.max(0, w.delta)
  }
  return sum
}

/** A reading of the weekly window: "41%", or "41.5%" where the account reports tenths. */
function fmtPct(p: number): string {
  return Number.isInteger(p) ? `${p}%` : `${p.toFixed(1)}%`
}

/** The one line shown beneath Claude's answer for the message that just finished. */
function noteLine(r: MeterRow, ttl: Ttl, calib: WeeklyState | null): string {
  const parts = [`用量：输入 ${fmtMoney(r.you)}（${youWords(r)}）`, `输出 ${r.estimated ? '≈' : ''}${fmtMoney(r.claude)}（${claudeWords(r)}）`]
  const share = shareWords(r, calib)
  if (share) parts.push(share)
  const plan = limitWords(r)
  if (plan) parts.push(plan)
  // Each lapse with its own figure: the first request's, mid-turn ones, agents'.
  const mid = r.midTurn.reduce((s, m) => s + m.penalty, 0)
  const first = r.penalty - mid - r.agentCold.penalty
  if (first > 0.005) {
    const why =
      r.reason === 'idle'
        ? originClass(r.origin) === 'person'
          ? `离开 ${fmtDuration(r.idleMs ?? 0)} 后，超过${ttlWords(ttl)}缓存`
          : `Claude 上次请求 ${fmtDuration(r.idleMs ?? 0)} 后，超过${ttlWords(ttl)}缓存`
        : r.reason === 'model-switch'
          ? '模型已切换'
          : '缓存未命中'
    parts.push(`▲ ${why}：+${fmtMoney(first)}`)
  }
  if (mid > 0.005) parts.push(`▲ 轮内等待：+${fmtMoney(mid)}`)
  if (r.agentCold.penalty > 0.005) parts.push(`△ 代理缓存：+${fmtMoney(r.agentCold.penalty)}`)
  return parts.join(' · ')
}

/**
 * A row's share of the weekly limit, shown beside its cost. Once the
 * calibration is ready, the estimate: "≈0.12%" (lib/weekly.ts). Until then,
 * the change Claude Code's own readings measured around its turn
 * (account-wide); they move in whole percents (or tenths), so no change reads
 * as less than one step.
 */
function weeklyShare(r: MeterRow, calib: WeeklyState | null): string | undefined {
  const est = estimatedShare(r.subUsd, calib)
  if (est !== undefined) return fmtEstimate(est)
  const w = r.limits?.find(isWeekly)
  if (!w || w.didReset || w.delta <= -RESET_DROP) return undefined
  if (w.delta > 0) return fmtPoints(w.delta)
  return Number.isInteger(w.now ?? 0) ? '<1%' : '<0.1%'
}

/** One short line for a row that paid for a lapsed cache; its details say more. */
function lapseWords(r: MeterRow): { text: string; warn: boolean } | undefined {
  if (r.penalty <= 0.005) return undefined
  const conversation = r.penalty - r.agentCold.penalty
  if (conversation <= 0.005) return { text: `△ 代理缓存过期：+${fmtMoney(r.agentCold.penalty)}`, warn: false }
  const first = r.cache === 'cold' || r.cache === 'partial'
  const why = !first
    ? '轮内等待'
    : r.reason === 'idle'
      ? originClass(r.origin) === 'person'
        ? `离开 ${fmtDuration(r.idleMs ?? 0)} 后`
        : `Claude 上次请求 ${fmtDuration(r.idleMs ?? 0)} 后`
      : r.reason === 'model-switch'
        ? '模型已切换'
        : '缓存未命中'
  return { text: `▲ 缓存已过期（${why}）：+${fmtMoney(r.penalty)}`, warn: true }
}

/** A later main-thread request of a row that found the cache lapsed, worded by why. */
function midTurnWords(m: MeterRow['midTurn'][number]): string {
  const tail = `重写 ${fmtTokens(m.rewritten)} 个 token，+${fmtMoney(m.penalty)}`
  switch (m.reason) {
    case 'idle':
      return `▲ 轮内等待 ${fmtDuration(m.idleMs)}（一个问题或权限提示，或一个长工具）：${tail}`
    case 'model-switch':
      return `▲ 轮内模型切换了（每个模型有各自的缓存）：${tail}`
    case undefined:
      return `▲ 轮内缓存已过期：${tail}`
    default:
      return `▲ 轮内缓存未命中，在上次请求 ${fmtDuration(m.idleMs)} 后（对话前部有改动）：${tail}`
  }
}

/** A request kind in words (the transcript's own kinds are English). */
function kindWords(kind: string): string {
  switch (kind) {
    case 'main':
      return '主线程'
    case 'agent':
      return '代理'
    case 'compact':
      return '压缩'
    case 'side':
      return '被拒绝的尝试'
    default:
      return kind
  }
}

function detailWords(q: MeterReq): string {
  if (q.count && q.count > 1) {
    return `${q.agent ?? kindWords(q.kind)} · ${q.count} 次请求 · ${q.model ? `${modelLabel(q.model)} · ` : ''}读 ${fmtTokens(q.read)} · 写 ${fmtTokens(q.write)}${uncachedWords(q)} · 输出 ${fmtTokens(q.out)} · ${fmtMoney(q.usd)}`
  }
  const who = q.kind === 'agent' ? (q.agent ? `代理 ${q.agent}` : '代理') : kindWords(q.kind)
  return `${clockSeconds(q.at)} ${who} · ${modelLabel(q.model)} · 读 ${fmtTokens(q.read)} · 写 ${fmtTokens(q.write)}${uncachedWords(q)} · 输出 ${fmtTokens(q.out)} · ${fmtMoney(q.usd)}`
}

/** Input sent without the cache, when it is worth a mention (an advisor run reads the whole conversation so). */
function uncachedWords(q: MeterReq): string {
  return q.uncached && q.uncached >= 1_000 ? ` · 未缓存 ${fmtTokens(q.uncached)}` : ''
}

/** A compact model name for a row; the price table's label without its long "not in table" tail. */
function shortModel(model: string | undefined): string {
  if (!model) return '未知模型'
  if (model === 'mixed') return '多个模型'
  const label = modelLabel(model)
  const cut = label.indexOf('（')
  return (cut > 0 ? label.slice(0, cut) : label) || model
}

/** Split a long prompt into rows of at most `width` terminal columns (CJK counts two),
 * so "show full message" can show everything without depending on a Text wrap mode. */
function fullTextLines(text: string, width: number): string[] {
  const out: string[] = []
  let line = ''
  let w = 0
  for (const ch of text.replace(/\r/g, '')) {
    if (ch === '\n') {
      if (line) out.push(line)
      line = ''
      w = 0
      continue
    }
    const cw = /[⺀-鿿＀-￯　-〿]/.test(ch) ? 2 : 1
    if (w + cw > width) {
      out.push(line)
      line = ''
      w = 0
    }
    line += ch
    w += cw
  }
  if (line) out.push(line)
  return out.length ? out : ['（无文本）']
}

// ---------------------------------------------------------------- building the view

/** Pure: the view as it stands, priced with the plan set on this module. No atom writes. */
async function buildView($: EngineInterface, now: number): Promise<MeterView> {
  const live = await read($, LIVE)
  const log = await read($, LIMIT_LOG)
  const measure = await read($, MEASURE)
  return withLive(base, live.exchanges, log, base?.ttl ?? ttlFallback(measure), now, live.extras ?? [], live.compactedAt)
}

async function rebuild($: EngineInterface): Promise<void> {
  lastBuild = await $.clock.now()
  const view = await buildView($, lastBuild)
  await update($, VIEW, () => view)
  if (SNAPSHOT_PATH) {
    // Development aid, off unless SNAPSHOT_PATH is set: a small summary of what the pane draws.
    const rows = view.rows.slice(-6).map(r => ({ n: r.n, id: r.id, prompt: r.prompt.slice(0, 40), origin: r.origin, live: !!r.live, open: !!r.open, you: r.you, claude: r.claude, cache: r.cache, reason: r.reason, mainReqs: r.mainReqs, agentReqs: r.agentReqs, limits: r.limits, limitsSince: r.limitsSince }))
    const snapshot = { at: lastBuild, source: view.source, ttl: view.ttl, totals: view.totals, compactedAt: view.compactedAt, estimatedRequests: view.estimatedRequests, rows, liveExchanges: live.exchanges.map(x => ({ id: x.id, origin: x.origin, open: x.open, partial: !!x.partial, reqs: x.reqs.length, agentReqs: x.reqs.filter(r => r.kind === 'agent').length })), agentHomes: live.agentHome, runHomes: live.runHome ?? {}, measure, transcript: await read($, TRANSCRIPT) }
    $.fs.write(SNAPSHOT_PATH, JSON.stringify(snapshot, null, 1)).catch(() => undefined)
  }
}

/**
 * Re-reads the transcript under the plan now selected: every row's money is
 * recomputed from its tokens, so the switch reaches old messages too. The pane
 * shows the old figures for one frame, then the rebuilt view lands.
 */
/** Pure: re-read this chat's transcript under the plan now selected. No atom writes, so a render hook may call it. */
async function repricePure($: EngineInterface): Promise<void> {
  // The transcript ref is an atom, so it survives a redraw; module-level
  // `basePath` may not. Read it here rather than trusting the last refresh.
  const ref = await read($, TRANSCRIPT)
  if (ref?.path) {
    try {
      const measure = await read($, MEASURE)
      const loaded = await loadTranscript($, ref.path, ttlFallback(measure))
      if (loaded) {
        base = loaded
        basePath = ref.path
      }
    } catch {
      // keep the base we have: the next refresh reloads it anyway
    }
  }
}

/** From a press handler: the same re-read, then persists the rebuilt view. */
async function reprice($: EngineInterface): Promise<void> {
  await repricePure($)
  await rebuild($)
}

// ------------------------------------------------------------- the time filter
// The pane's calendar: a month grid to pick a day (or a range of them) and a
// 24-hour band to pick which hours count, over this chat's whole spend — read
// from the per-minute ledger (`chatSeries`), not the pane's rows, which are
// truncated, so a filter built on them would undercount a long chat.

/** What the filter remembers between renders: the month shown, the days picked, the hours picked. */
type TimeFilter = {
  month: string // 'YYYY-MM': the month the grid shows
  dm: 'day' | 'range' // one day, or a range set by two presses
  d1: string | null // the picked day, or the range's first day
  d2: string | null // the range's second day, once placed
  hm: 'span' | 'pick' // a span between two hours, or hours picked one by one
  hs: number // span start, whole hour, inclusive
  he: number // span end, whole hour, inclusive
  hp: boolean // a span start is placed, waiting for its end
  picked: number[] // hours toggled on, in pick mode
}

/** The workspace session list has its own day filter, independent of the calendar above. */
type WsTime = 'today' | 'yesterday' | 'week' | 'all' | 'picked'

/** A day key in the machine's own time zone: the clock every timestamp is shown in. */
function dateKey(ms: number): string {
  const d = new Date(ms)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/** Local midnight of a day key. */
function keyDate(k: string): number {
  return Date.parse(`${k}T00:00:00`)
}

/** The filter a fresh pane opens with: today, every hour of it. */
function defaultTf(now: number): TimeFilter {
  const t = dateKey(now)
  return { month: t.slice(0, 7), dm: 'day', d1: t, d2: null, hm: 'span', hs: 0, he: 23, hp: false, picked: [] }
}

/** The month's days as keys, Monday first, `null` padding both ends to whole weeks. */
function monthCells(month: string): (string | null)[] {
  const [y, m] = month.split('-').map(Number) as [number, number]
  const first = new Date(y, m - 1, 1)
  const cells: (string | null)[] = Array.from({ length: (first.getDay() + 6) % 7 }, () => null)
  const len = new Date(y, m, 0).getDate()
  for (let d = 1; d <= len; d++) cells.push(`${month}-${String(d).padStart(2, '0')}`)
  while (cells.length % 7) cells.push(null)
  return cells
}

function shiftMonth(month: string, delta: number): string {
  const [y, m] = month.split('-').map(Number) as [number, number]
  const d = new Date(y, m - 1 + delta, 1)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
}

/** First and last day keys of a month, for the 本月 shortcut. */
function monthBounds(month: string): [string, string] {
  const [y, m] = month.split('-').map(Number) as [number, number]
  return [`${month}-01`, `${month}-${String(new Date(y, m, 0).getDate()).padStart(2, '0')}`]
}

function datesBetween(a: string, b: string): string[] {
  const out: string[] = []
  const [lo, hi] = a <= b ? [a, b] : [b, a]
  for (let t = keyDate(lo); t <= keyDate(hi); t += 86_400_000) out.push(dateKey(t))
  return out
}

/** Rebuilds at most once a second while requests stream in. */
async function scheduleRebuild($: EngineInterface): Promise<void> {
  const now = await $.clock.now()
  if (now - lastBuild >= 1_000) {
    await rebuild($)
    return
  }
  if (buildPending) return
  buildPending = true
  $.clock.after(1_000 - (now - lastBuild), () => {
    buildPending = false
    void rebuild($)
  })
}

async function agentFilesOf($: EngineInterface, sessionPath: string): Promise<{ path: string; size: number; agentId: string; runId?: string }[]> {
  const root = `${sessionPath.replace(/\.jsonl$/i, '')}/subagents`
  const out: { path: string; size: number; agentId: string; runId?: string }[] = []
  if (!(await $.fs.exists(root))) return out
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > 4) return
    let entries
    try {
      entries = await $.fs.list(dir)
    } catch {
      return
    }
    for (const e of entries) {
      const p = `${dir}/${e.name}`
      if (e.kind === 'dir') await walk(p, depth + 1)
      else if (e.kind === 'file' && /^agent-.+\.jsonl$/.test(e.name)) {
        const runId = runIdFromPath(p)
        out.push(runId ? { path: p, size: e.size, agentId: agentIdFromPath(p) ?? p, runId } : { path: p, size: e.size, agentId: agentIdFromPath(p) ?? p })
      }
    }
  }
  await walk(root, 0)
  return out
}

/** The transcript's view: read in-process when small, through the Node helper when large; null when neither works. */
async function loadTranscript($: EngineInterface, path: string, fallback: Ttl): Promise<MeterView | null> {
  let size = 0
  try {
    const st = await $.fs.stat(path)
    if (st.kind !== 'file') return null
    size = st.size
  } catch {
    return null
  }
  const now = await $.clock.now()
  const agents = await agentFilesOf($, path)
  const biggest = Math.max(size, ...agents.map(a => a.size))
  const total = size + agents.reduce((s, a) => s + a.size, 0)
  if (biggest <= READ_LIMIT && total <= IN_PROCESS_LIMIT) {
    try {
      const p = createTranscriptParser()
      forEachLine(await $.fs.read(path), l => p.line(l))
      for (const a of agents) {
        try {
          forEachLine(await $.fs.read(a.path), l => p.agentLine(l, a.agentId, a.runId))
        } catch {
          // an agent file that vanished or grew past the limit: skip it
        }
      }
      const parsed = p.result()
      dbg($, `read ${path} in-process (${size} bytes, ${agents.length} agent files): ${parsed.exchanges.length} messages`)
      return buildTranscriptView(parsed, fallback, now, sessionOfPath(path))
    } catch (err) {
      dbg($, `in-process read failed: ${(err as Error).message}`)
    }
  }
  if (helperFailed) return null
  try {
    const r = await $.process.run(['node', `${$.plugin.root}/scripts/summarize.ts`, path, '--ttl', fallback, '--plan', activePlan()], { timeoutMs: 180_000 })
    if (r.exitCode === 0 && !r.isStdoutTruncated && r.stdout.trim().startsWith('{')) {
      const view = JSON.parse(r.stdout) as MeterView
      dbg($, `read ${path} through Node (${total} bytes in all): ${view.rows.length} messages`)
      return view
    }
    dbg($, `Node helper exit ${r.exitCode}${r.isStdoutTruncated ? ' (output cut)' : ''}: ${r.stderr.slice(0, 300)}`)
    helperFailed = true
  } catch (err) {
    dbg($, `Node helper failed to start: ${(err as Error).message}`)
    helperFailed = true
  }
  return null
}

/**
 * Finds this session's transcript without waiting for a settings-hook event
 * (a mod loaded mid-session hears none until the next prompt):
 * <config>/projects/<the session's directory, every character outside [A-Za-z0-9-] made "-">/<session id>.jsonl,
 * else whichever project folder holds <session id>.jsonl.
 */
async function findTranscript($: EngineInterface): Promise<{ path: string; sessionId: string } | null> {
  let id = ''
  try {
    id = await $.session.id()
  } catch {
    return null
  }
  if (!id) return null
  const configDir = await $.env.get('CLAUDE_CONFIG_DIR')
  const userProfile = await $.env.get('USERPROFILE')
  const home = await $.env.get('HOME')
  // Joined with the root's own separator, so the path matches what the settings hooks report.
  const join = (a: string, ...rest: string[]) => {
    const sep = a.includes('\\') ? '\\' : '/'
    return [a.replace(/[\\/]+$/, ''), ...rest].join(sep)
  }
  const roots = configDir ? [configDir] : [userProfile, home].filter((x): x is string => !!x).map(h => join(h, '.claude'))
  const slug = (dir: string) => dir.replace(/[^A-Za-z0-9-]/g, '-')
  const dirs: string[] = []
  for (const get of [() => $.session.root(), () => $.session.cwd()]) {
    try {
      dirs.push(slug(await get()))
    } catch {
      // not known here
    }
  }
  for (const root of roots) {
    const projects = join(root, 'projects')
    for (const d of dirs) {
      const p = join(projects, d, `${id}.jsonl`)
      if (await $.fs.exists(p)) return { path: p, sessionId: id }
    }
    try {
      for (const entry of await $.fs.list(projects)) {
        if (entry.kind !== 'dir') continue
        const p = join(projects, entry.name, `${id}.jsonl`)
        if (await $.fs.exists(p)) return { path: p, sessionId: id }
      }
    } catch {
      // no projects folder under this root
    }
  }
  return null
}

/**
 * The project folder this chat's transcript lives in: the workspace the second
 * tab counts. The transcript's own path is the surest source (its parent folder
 * is the project's slug); a chat whose path is not known yet falls back to the
 * session's root or cwd, slugged the way Claude Code names the folder.
 */
async function workspaceDirOf($: EngineInterface): Promise<string | null> {
  const fromPath = (path: string): string | null => {
    const parts = path.split(/[\\/]/).filter(Boolean)
    return parts.length >= 2 ? parts[parts.length - 2]! : null
  }
  const ref = await read($, TRANSCRIPT)
  if (ref?.path) return fromPath(ref.path)
  const found = await findTranscript($)
  if (found) return fromPath(found.path)
  for (const get of [() => $.session.root(), () => $.session.cwd()]) {
    try {
      const dir = await get()
      if (dir) return dir.replace(/[^A-Za-z0-9-]/g, '-')
    } catch {
      // not known here
    }
  }
  return null
}

/** A readable tail for a project slug: `D--00-mycode-AI-----claude-token-meter` -> `claude-token-meter`. */
function workspaceTailOf(slug: string): string {
  const tail = slug.split(/-{2,}/).pop() ?? slug
  return tail || slug
}

/** Loose match: Claude's slug turns every separator into dashes, so compare letters/digits only. */
const slugLetters = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, '')

/**
 * The real local folder, when the chat's own directory matches the project slug.
 * Keeping the parent segment in the label makes it read as a path, not as a
 * cloud workspace id (`worktrees/elastic-cohen-9ffabc`).
 */
async function workspaceNameOf($: EngineInterface, slug: string): Promise<{ label: string; path?: string }> {
  for (const get of [() => $.session.root(), () => $.session.cwd()]) {
    try {
      const dir = await get()
      if (!dir || slugLetters(dir) !== slugLetters(slug)) continue
      const parts = dir.split(/[\\/]/).filter(Boolean)
      const tail = parts.pop() ?? ''
      const parent = parts.pop()
      return { label: parent ? `${parent}/${tail}` : tail || workspaceTailOf(slug), path: dir }
    } catch {
      // not known here
    }
  }
  return { label: workspaceTailOf(slug) }
}

let wsScanning = false

/**
 * Reads every session in this chat's folder and all child folders / worktrees through the Node helper and
 * keeps the snapshot in WORKSPACE. The helper is a separate process because the
 * mod's runtime cannot walk hundreds of transcripts; its JSON is small (spend
 * by hour, not every request), so the pane draws it without touching the disk.
 */
async function scanWorkspace($: EngineInterface, plan: PlanKey): Promise<void> {
  if (wsScanning) return
  wsScanning = true
  try {
    const dir = await workspaceDirOf($)
    if (!dir) {
      await update($, WORKSPACE, () => null)
      return
    }
    const r = await $.process.run(['node', `${$.plugin.root}/scripts/workspace.ts`, dir, '--plan', plan], { timeoutMs: 300_000 })
    if (r.exitCode !== 0 || r.isStdoutTruncated || !r.stdout.trim().startsWith('{')) {
      dbg($, `workspace scan exit ${r.exitCode}${r.isStdoutTruncated ? ' (output cut)' : ''}: ${r.stderr.slice(0, 300)}`)
      return
    }
    const view = JSON.parse(r.stdout) as WorkspaceView
    // A scan that started before the plan changed must not land as the new plan's.
    if (!view || view.dir !== dir || view.plan !== plan) return
    const named = await workspaceNameOf($, dir)
    if (!view.label) view.label = named.label
    if (!view.path) view.path = named.path
    await update($, WORKSPACE, () => view)
    dbg($, `workspace ${dir}: ${view.sessions.length} sessions, $${view.totals.usd.toFixed(4)}`)
  } catch (err) {
    // A transient read leaves the last snapshot standing: better an old figure than a blank tab.
    dbg($, `workspace scan failed: ${(err as Error).message}`)
  } finally {
    wsScanning = false
  }
}

/** Re-reads the transcript, folds what it now holds out of the live list, and redraws. */
async function refresh($: EngineInterface): Promise<void> {
  if (refreshing) {
    refreshAgain = true
    return
  }
  refreshing = true
  try {
    do {
      refreshAgain = false
      const gen = sessionGen
      let ref = await read($, TRANSCRIPT)
      if (!ref || !ref.path) {
        const found = await findTranscript($)
        if (found && gen === sessionGen) {
          await update($, TRANSCRIPT, () => found)
          dbg($, `found transcript ${found.path}`)
          ref = found
        }
      }
      const measure = await read($, MEASURE)
      if (ref && ref.path) {
        const path = ref.path
        const loaded = await loadTranscript($, path, ttlFallback(measure))
        if (gen !== sessionGen) {
          // A /clear or resume landed while this read ran: it was of the old session.
          refreshAgain = true
          continue
        }
        if (loaded) {
          base = loaded
          basePath = path
          // The transcript now holds every exchange whose first main request came
          // before its newest one; agents' steps heard with no turn of their own are
          // in it too, filed under the exchange that launched them.
          const mark = loaded.lastMain?.at ?? -Infinity
          await update($, LIVE, s => {
            // Keep a running turn, an exchange the transcript doesn't hold yet,
            // and one it holds only in part (its newer requests still count).
            const exchanges = s.exchanges.filter(x => (x.open ? true : x.partial ? false : !isCovered(x, mark) || !liveHeld(x, loaded)))
            const ids = new Set(exchanges.map(x => x.id))
            // An agent whose message the transcript now holds stays out of later messages.
            const agentHome: Record<string, string> = {}
            for (const [agent, ex] of Object.entries(s.agentHome).slice(-1_000)) agentHome[agent] = ids.has(ex) ? ex : BACKGROUND
            const runHome: Record<string, string> = {}
            for (const [run, ex] of Object.entries(s.runHome ?? {}).slice(-200)) runHome[run] = ids.has(ex) ? ex : BACKGROUND
            return { ...s, exchanges, agentHome, runHome }
          })
        } else if (basePath !== undefined && !samePath(basePath, path)) {
          // The session changed and its transcript is not written yet.
          base = null
          basePath = undefined
        }
        // The transcript gives this chat's spend exactly (the advisor's own run
        // included): share it with the other chats now.
        if (loaded) await writeLedger($)
      }
      await rebuild($)
      await toastIfCold($)
    } while (refreshAgain)
  } catch {
    // a failed refresh leaves the last view standing
  } finally {
    refreshing = false
  }
}

/** One toast for a message that just paid for a lapsed cache: only one from a turn this load saw end. */
async function toastIfCold($: EngineInterface): Promise<void> {
  const view = await read($, VIEW)
  if (!view || !view.rows.length) return
  const last = [...view.rows].reverse().find(r => r.origin !== 'background')
  if (!last || last.open || last.id === toasted) return
  if (seenTurnAt === undefined || last.at < seenTurnAt - 60_000) return
  // The conversation's own lapses (its first request and mid-turn ones): agents' caches are another matter.
  const usd = last.penalty - last.agentCold.penalty
  if (usd < 0.25 || !isColdRow(last)) return
  toasted = last.id
  const tokens = last.rewritten + last.midTurn.reduce((s, m) => s + m.rewritten, 0)
  const who = originClass(last.origin) === 'person' ? '那条消息' : wakerWords(last.origin).replace(/^本轮$/, '那一轮')
  const byTime = ((last.cache === 'cold' || last.cache === 'partial') && last.reason === 'idle') || last.midTurn.some(m => m.reason === 'idle')
  $.ui.toast(`${byTime ? '缓存已过期' : '缓存未命中'}：${who}重写了 ${fmtTokens(tokens)} 个 token 的对话（比热缓存多 +${fmtMoney(usd)}）。`, { timeoutMs: 8_000 })
}

/** Opens the pane beside the chat once a surface that docks panes is attached (not on a terminal: there it opens on /token-meter). */
async function openPaneUnasked($: EngineInterface): Promise<void> {
  if (panePlaced) return
  try {
    const surfaces = await $.session.surfaces()
    if (!surfaces.length || surfaces.every(s => s === 'terminal')) return
    const r = await $.ui.open({ id: PANE, title: TITLE })
    panePlaced = r.isPlaced
  } catch {
    // no surface yet: the next turn tries again
  }
}

async function notePath($: EngineInterface, path: string | undefined, sessionId: string | undefined): Promise<void> {
  if (!path) return
  const had = await read($, TRANSCRIPT)
  if (had && had.path === path) return
  if (had && samePath(had.path, path)) {
    // The same file spelled another way: keep the settings hooks' spelling, nothing else changes.
    await update($, TRANSCRIPT, () => ({ path, sessionId: sessionId ?? had.sessionId }))
    return
  }
  if (had) {
    // Another session (a /clear, a resume): start over at once, and drop any read
    // of the old one still running. The weekly ledger is per chat: the new session
    // key starts from what it stores itself, not from the old chat's readings.
    sessionGen += 1
    base = null
    basePath = undefined
    seenTurnAt = undefined
    turn = undefined
    ownSeen = []
    ownLoadedKey = undefined
    ownStoredSpend = []
    ownTitle = undefined
    await update($, LIVE, () => ({ exchanges: [], agentHome: {}, extras: [] }))
    await update($, LIMIT_LOG, () => [])
  }
  await update($, TRANSCRIPT, () => ({ path, sessionId: sessionId ?? '' }))
  dbg($, `transcript ${path}`)
  await rebuild($)
  $.clock.after(200, () => {
    void refresh($)
  })
}

// ---------------------------------------------------------------- the weekly ledger

/** This chat's key in the shared ledger: `ledger1:<session id>`. */
async function ledgerKey($: EngineInterface): Promise<string | undefined> {
  let id = (await read($, TRANSCRIPT))?.sessionId
  if (!id) {
    try {
      id = await $.session.id()
    } catch {
      // not known yet
    }
  }
  return id ? `${LEDGER_PREFIX}${id}` : undefined
}

/**
 * Folds this chat's stored entry in, once per key: after a reload or a resume
 * it holds the readings seen before. False while the store can't be read:
 * nothing of this chat's is written then, so what it stored is not replaced.
 */
async function loadOwn($: EngineInterface, key: string): Promise<boolean> {
  if (ownLoadedKey === key) return true
  let stored: ChatLedger | undefined
  try {
    stored = decodeEntry(key, await $.store.get(key))
  } catch {
    return false
  }
  // Another call may have folded it in while this one read.
  if (ownLoadedKey !== key) {
    ownLoadedKey = key
    ownStoredSpend = stored?.spend ?? []
    if (stored) ownSeen = [...stored.seen, ...ownSeen].sort((a, b) => a.first - b.first)
    if (stored?.title && !ownTitle) ownTitle = stored.title
  }
  return true
}

/**
 * This chat's spend by the minute: its transcript's own requests, the live ones
 * the transcript doesn't hold yet, and compaction's. Before any transcript read
 * in this load, what was stored stands for the minutes before the live requests.
 */
function chatSeries(live: LiveState, ttl: Ttl, now: number): SpendSeries {
  const spend = chatSpend(base, live.exchanges, live.extras ?? [], ttl, now)
  if (base) return spend
  let first = Infinity
  for (const x of live.exchanges) for (const r of x.reqs) first = Math.min(first, r.at)
  for (const r of live.extras ?? []) first = Math.min(first, r.at)
  return overlaySpend(ownStoredSpend, spend, Number.isFinite(first) ? Math.floor(first / 60_000) : Infinity)
}

/** This chat's ledger as it stands: what its transcript and live requests cost, by the minute, and the readings it saw. */
async function ownLedger($: EngineInterface, key: string, now: number): Promise<ChatLedger> {
  const live = await read($, LIVE)
  const ttl = base?.ttl ?? ttlFallback(await read($, MEASURE))
  const ledger: ChatLedger = { id: key, at: now, spend: chatSeries(live, ttl, now), seen: ownSeen }
  // Its session title, else its first message: how the other chats name it.
  const title = ownTitle ?? (await read($, VIEW))?.rows.find(r => r.origin !== 'background' && r.prompt)?.prompt
  if (title) ledger.title = title
  return pruneLedger(ledger, now)
}

/**
 * Writes this chat's entry now. A chat that has never seen a weekly reading
 * writes none: off a subscription (an API key) its spend does not count
 * against the plan, so it must not dilute the other chats' rate.
 */
async function writeLedger($: EngineInterface): Promise<void> {
  try {
    const key = await ledgerKey($)
    if (!key || !(await loadOwn($, key))) return
    ledgerDirty = false
    if (!ownSeen.length) return
    const now = await $.clock.now()
    await $.store.set(key, encodeEntry(await ownLedger($, key, now)))
  } catch (err) {
    dbg($, `weekly ledger not written: ${(err as Error).message}`)
  }
}

/** The chat's title, when the engine gives one: kept for this chat's ledger entry, which is written again when it changes. */
function noteTitle($: EngineInterface, raw: string | undefined): void {
  const title = raw?.replace(/\s+/g, ' ').trim()
  if (!title || title === ownTitle) return
  ownTitle = title
  ledgerChanged($)
}

/** This chat's ledger has something new: it is written within LEDGER_WRITE_MS. */
function ledgerChanged($: EngineInterface): void {
  ledgerDirty = true
  if (ledgerTimer) return
  ledgerTimer = true
  $.clock.after(LEDGER_WRITE_MS, () => {
    ledgerTimer = false
    if (ledgerDirty) void writeLedger($)
  })
}

/**
 * Notes the weekly reading a response brought: the request was sent at
 * `start` and its response done at `end`, so the value held at some moment
 * between the two. Only fresh readings come here (never one read at a turn's
 * start, which may be hours old).
 */
async function noteWeekly($: EngineInterface, limits: readonly LimitReading[], start: number, end: number): Promise<void> {
  const w = limits.find(l => l.kind === 'seven_day')
  const resets = w?.resetsAt ? Date.parse(w.resetsAt) : NaN
  if (!w || !Number.isFinite(resets)) return
  const key = await ledgerKey($)
  if (key) await loadOwn($, key)
  const r = noteReading(ownSeen, { pct: w.percentUsed, resets, start, end })
  ownSeen = r.runs
  if (!r.changed) {
    ledgerChanged($)
    return
  }
  // The reading stepped: tell the other chats at once, and work the
  // calibration out again once the step has settled.
  await writeLedger($)
  $.clock.after(SETTLE_MS + 5_000, () => {
    void recalibrate($, true)
  })
}

/** Works the calibration out again from every chat's entry, at most once a minute unless `force`. Entries older than KEEP_MS are deleted. */
async function recalibrate($: EngineInterface, force = false): Promise<void> {
  if (calibrating) return
  calibrating = true
  try {
    const now = await $.clock.now()
    if (!force && now - lastCalibrationAt < CALIBRATE_MS) return
    lastCalibrationAt = now
    const key = await ledgerKey($)
    const ownLoaded = key ? await loadOwn($, key) : false
    const chats: ChatLedger[] = []
    for (const k of await $.store.keys()) {
      if (!k.startsWith(LEDGER_PREFIX) || k === key) continue
      const entry = decodeEntry(k, await $.store.get(k))
      if (!entry) continue
      if (entry.at < now - KEEP_MS) {
        // A chat gone for over a week: its data is past the horizon.
        await $.store.delete(k)
        continue
      }
      chats.push(entry)
    }
    // Off a subscription this chat's spend is not the plan's.
    if (key && ownLoaded && ownSeen.length) chats.push(await ownLedger($, key, now))
    const cal = calibrate(chats, now)
    // What each chat here spent this week, for the weekly section's split by chat.
    // Counted from the latest reset inside the week, if there was one.
    const wk = weekWindow(await read($, MEASURE), cal, now)
    const since = wk ? (resetIn(cal.reset, wk, now)?.at ?? wk.start) : 0
    const week = wk ? { start: wk.start, since, chats: weekByChat(chats, since) } : undefined
    dbg($, `weekly calibration: ${cal.points} points over $${cal.usd.toFixed(2)} from ${cal.chats} of ${chats.length} chats${cal.ready ? `, 1% per $${(1 / cal.pointsPerUsd).toFixed(2)}` : ', not ready'}`)
    await update($, WEEKLY, () => (week ? { ...cal, minPoints: MIN_POINTS, at: now, week } : { ...cal, minPoints: MIN_POINTS, at: now }))
  } catch (err) {
    dbg($, `weekly calibration failed: ${(err as Error).message}`)
  } finally {
    calibrating = false
  }
}

// ---------------------------------------------------------------- the module

/** Sample data for the workspace tab, to see its layout before real sessions land. */
function demoWorkspace(now: number, plan: PlanKey): WorkspaceView {
  const d = new Date(now)
  const k = `${dateKey(now)}T${String(d.getHours()).padStart(2, '0')}`
  return {
    dir: '__demo__',
    scope: 'tree',
    label: '示例项目',
    plan,
    builtAt: now,
    totals: { usd: 12.5, you: 10, claude: 2.5, tokens: 1_000_000, messages: 3, sessions: 2 },
    sessions: [
      {
        id: 'demo-1',
        title: '示例会话：改首页文案',
        last: now,
        msgs: 2,
        usd: 9,
        tokens: 800_000,
        buckets: [{ k, usd: 9, you: 7, claude: 2, tokens: 800_000, msgs: 2 }],
      },
      {
        id: 'demo-2',
        title: '示例会话：续聊分支',
        last: now - 3_600_000,
        msgs: 1,
        usd: 3.5,
        tokens: 200_000,
        copy: true,
        buckets: [{ k, usd: 3.5, you: 3, claude: 0.5, tokens: 200_000, msgs: 1 }],
      },
    ],
  }
}

type WorkspacePaneArgs = {
  Box: any
  Text: any
  Button: any
  Svg?: any
  W: number
  now: number
  planKey: PlanKey
  planShort: string
  ui: MeterUi
  ws: WorkspaceView | null
  tabs: any
  /** Writes the calendar/hour filter; `$` stays in the pane's own closure. */
  setTf: (patch: Partial<TimeFilter>) => void
  /** Writes the session list's independent controls; `$` stays in the pane's closure. */
  setWs: (patch: { wsPage?: number; wsTime?: WsTime }) => void
  /** Starts a fresh scan of the project folder. */
  scan: () => void
}

/**
 * The workspace tab: every session this project folder holds, folded into one
 * totals block, the same calendar and hour band the chat tab uses, and a list
 * of sessions by cost instead of a list of messages.
 *
 * It draws from a snapshot (WORKSPACE), not from the disk: scripts/workspace.ts
 * builds that snapshot in a separate process, because a project can hold
 * hundreds of transcripts the mod's own runtime must not read one by one.
 */
function WorkspacePane(a: WorkspacePaneArgs) {
  const { Box, Text, Button, Svg, W, now, planKey, planShort, ui, ws, tabs, setTf, setWs, scan } = a

  if (!ws) {
    return (
      <Box flexDirection="column" gap="xs">
        {tabs}
        <Text weight="semibold">当前目录及所有子目录</Text>
        <Text dimColor>正在统计这个目录和它下面的 worktree / 子目录里的所有会话…首次打开大项目可能要几秒。</Text>
        <Button key="ws-scan" plain dimColor label="重新统计" onPress={scan} />
      </Box>
    )
  }

  const t = ws.totals
  const name = ws.label ?? workspaceTailOf(ws.dir)
  const tf: TimeFilter = ui.tf ?? defaultTf(now)
  // The session list has its own day filter. The calendar above only changes
  // the readout; `按日历` is the one control that intentionally follows it.
  const wsTime: WsTime = ui.wsTime ?? 'all'
  const todayK = dateKey(now)
  const yesterdayK = dateKey(now - 86_400_000)
  const weekStart = keyDate(todayK) - 6 * 86_400_000
  const shortDay = (k: string): string => `${+k.slice(5, 7)}/${+k.slice(8)}`
  const pickedHi = tf.dm === 'range' && tf.d2 ? tf.d2 : tf.d1
  const [pickedLo, pickedUp] = tf.d1 && pickedHi ? (tf.d1 <= pickedHi ? [tf.d1, pickedHi] : [pickedHi, tf.d1]) : [null, null]
  const pickedName = !tf.d1 ? '先在日历选日期' : tf.dm === 'range' && tf.d2 ? `${shortDay(tf.d1)}–${shortDay(tf.d2)}` : shortDay(tf.d1)
  const sessionDays = (s: WorkspaceSession): string[] => [...new Set([...s.buckets.map(b => b.k.slice(0, 10)), dateKey(s.last)])]
  const inWsTime = (s: WorkspaceSession): boolean => {
    if (wsTime === 'all') return true
    const days = sessionDays(s)
    if (wsTime === 'today') return days.includes(todayK)
    if (wsTime === 'yesterday') return days.includes(yesterdayK)
    if (wsTime === 'picked') {
      if (!pickedLo || !pickedUp) return true
      return days.some(d => d >= pickedLo && d <= pickedUp)
    }
    return days.some(d => keyDate(d) >= weekStart)
  }

  if (!ws.sessions.length) {
    return (
      <Box flexDirection="column" gap="xs">
        {tabs}
        <Text weight="semibold">当前目录及所有子目录 · {name}</Text>
        <Text dimColor>这个目录和它下面的子目录 / worktree 里还没有可读的会话记录。</Text>
        <Button key="ws-scan" plain dimColor label="重新统计" onPress={scan} />
      </Box>
    )
  }

  const label = (key: string, title: string, note?: string) => (
    <Box key={key} flexDirection="row" justifyContent="space-between" alignItems="center" marginTop="lg">
      <Text size="caption" weight="medium" dimColor>
        {title}
      </Text>
      {note ? (
        <Text size="caption" dimColor>
          {note}
        </Text>
      ) : null}
    </Box>
  )

  const selDays = tf.d1 ? (tf.dm === 'range' && tf.d2 ? datesBetween(tf.d1, tf.d2) : [tf.d1]) : []
  const selHours = tf.hm === 'pick' ? [...new Set(tf.picked)].sort((x, y) => x - y) : Array.from({ length: tf.he - tf.hs + 1 }, (_, i) => tf.hs + i)

  // One profile per hour over the whole workspace, so the calendar and the band
  // read a project the same way the chat tab reads a single conversation.
  const byHour = new Map<string, WorkspaceBucket>()
  for (const s of ws.sessions) {
    for (const b of s.buckets) {
      const cur = byHour.get(b.k)
      if (!cur) {
        byHour.set(b.k, { ...b })
      } else {
        cur.usd += b.usd
        cur.you += b.you
        cur.claude += b.claude
        cur.tokens += b.tokens
        cur.msgs += b.msgs
      }
    }
  }
  const dayUsd = new Map<string, number>()
  const dayHours = new Map<string, number[]>()
  for (const [k, b] of byHour) {
    const d = k.slice(0, 10)
    const h = +k.slice(11)
    dayUsd.set(d, (dayUsd.get(d) ?? 0) + b.usd)
    let cells = dayHours.get(d)
    if (!cells) {
      cells = Array.from({ length: 24 }, () => 0)
      dayHours.set(d, cells)
    }
    cells[h]! += b.usd
  }

  const selDaySet = new Set(selDays)
  const selHourSet = new Set(selHours)
  const perSession = new Map<string, { usd: number; tokens: number; msgs: number }>()
  let selUsd = 0
  let selTokens = 0
  let selMsgs = 0
  let selSessions = 0
  for (const s of ws.sessions) {
    let usd = 0
    let tokens = 0
    let msgs = 0
    for (const b of s.buckets) {
      if (!selDaySet.has(b.k.slice(0, 10)) || !selHourSet.has(+b.k.slice(11))) continue
      usd += b.usd
      tokens += b.tokens
      msgs += b.msgs
    }
    perSession.set(s.id, { usd, tokens, msgs })
    selUsd += usd
    selTokens += tokens
    selMsgs += msgs
    if (usd > 0 || msgs > 0) selSessions += 1
  }
  const hourUsd = Array.from({ length: 24 }, () => 0)
  for (const d of selDays) {
    const cells = dayHours.get(d)
    if (cells) for (let h = 0; h < 24; h++) hourUsd[h]! += cells[h]!
  }
  const frac = t.usd > 0 ? selUsd / t.usd : 0

  const pickDay = (k: string) => (): void => {
    if (tf.dm === 'range') {
      if (!tf.d1 || tf.d2) setTf({ d1: k, d2: null })
      else setTf({ d2: k })
    } else {
      setTf({ d1: k })
    }
  }
  const pickHour = (h: number) => (): void => {
    if (tf.hm === 'pick') {
      setTf({ picked: tf.picked.includes(h) ? tf.picked.filter(x => x !== h) : [...tf.picked, h].sort((x, y) => x - y), hp: false })
    } else if (tf.hp) {
      setTf({ hs: Math.min(tf.hs, h), he: Math.max(tf.hs, h), hp: false })
    } else {
      setTf({ hs: h, he: h, hp: true })
    }
  }
  const PRESETS: [string, string, number, number][] = [
    ['ws-pre-all', '全天', 0, 23],
    ['ws-pre-am', '上午', 0, 11],
    ['ws-pre-pm', '下午', 12, 23],
    ['ws-pre-night', '夜间', 18, 23],
    ['ws-pre-work', '09–17', 9, 17],
  ]
  const hourLabel = (h: number): string => String(h).padStart(2, '0')
  const hourOn = (h: number): boolean => (tf.hm === 'pick' ? tf.picked.includes(h) : h >= tf.hs && h <= tf.he)
  const zhDay = (k: string): string => `${+k.slice(5, 7)} 月 ${+k.slice(8)} 日`
  const hourDesc =
    tf.hm === 'pick'
      ? selHours.length
        ? `${selHours.length} 个小时（${selHours.map(h => hourLabel(h)).join(' ')} 时）`
        : '点小时选择'
      : tf.hp
        ? `起点 ${hourLabel(tf.hs)}:00，点终点`
        : `${hourLabel(tf.hs)}:00 – ${tf.he === 23 ? '24:00' : `${tf.he + 1}:00`}`
  const curMonth = dateKey(now).slice(0, 7)
  const [monthFirst, monthLast] = monthBounds(curMonth)
  const wholeMonth = tf.dm === 'range' && tf.d1 === monthFirst && tf.d2 === monthLast
  const first = tf.d1 ?? ''
  const [rangeLo, rangeHi] = tf.d2 ? (first <= tf.d2 ? [first, tf.d2] : [tf.d2, first]) : [first, null]
  const dayDesc = !tf.d1 ? '点一个日期' : tf.dm === 'range' ? (rangeHi ? `${rangeLo.slice(5)} – ${rangeHi.slice(5)} · ${selDays.length} 天` : `${zhDay(tf.d1)}，点第二个日期（可翻月）`) : zhDay(tf.d1)

  const todayKey = dateKey(now)
  const grid = monthCells(tf.month)
  const weeks = Array.from({ length: grid.length / 7 }, (_, wi) =>
    grid.slice(wi * 7, wi * 7 + 7).map(k => {
      if (!k) return null
      return {
        k,
        hasUsd: (dayUsd.get(k) ?? 0) > 0,
        dayLabel: String(+k.slice(8)).padStart(2, '0'),
        bg: selDaySet.has(k) ? SEL_BG : k === todayKey ? TODAY_BG : undefined,
      }
    }),
  )

  const filter = (
    <Box key="ws-filter" flexDirection="column" gap="xs">
      {label('ws-tf-label', '读数时间范围')}
      <Box flexDirection="row" alignItems="center" gap="sm">
        <Button key="ws-tf-prev" plain dimColor label="‹" onPress={() => setTf({ month: shiftMonth(tf.month, -1) })} />
        <Text weight="medium" tabular>
          {tf.month.replace('-', ' 年 ')} 月
        </Text>
        <Button key="ws-tf-next" plain dimColor label="›" onPress={() => setTf({ month: shiftMonth(tf.month, 1) })} />
        <Box flexGrow={1} />
        <Button
          key="ws-tf-month"
          plain
          dimColor={!wholeMonth}
          label={wholeMonth ? '[本月]' : '本月'}
          onPress={() => setTf({ dm: 'range', d1: monthFirst, d2: monthLast, month: curMonth })}
        />
        <Button key="ws-tf-today" plain dimColor label="今天" onPress={() => setTf({ d1: dateKey(now), d2: null, month: tf.month })} />
      </Box>
      <Box flexDirection="row" alignItems="center" gap="sm">
        <Button key="ws-tf-dm-day" plain dimColor={tf.dm !== 'day'} label={tf.dm === 'day' ? '[单日]' : '单日'} onPress={() => setTf({ dm: 'day', d2: null })} />
        <Button key="ws-tf-dm-range" plain dimColor={tf.dm !== 'range'} label={tf.dm === 'range' ? '[区间]' : '区间'} onPress={() => setTf({ dm: 'range', d1: null, d2: null })} />
        <Box flexGrow={1} />
        <Text size="caption" dimColor wrap="truncate-end">
          暖色=今天 · 深色=选中 · 点日期只改读数
        </Text>
      </Box>
      <Box flexDirection="row" gap="xs">
        {['一', '二', '三', '四', '五', '六', '日'].map((w, ci) => (
          <Box key={`ws-col-${ci}`} flexGrow={1} minWidth={0} flexDirection="column" gap="xs">
            <Box key={`ws-wd-${w}`} alignItems="center">
              <Button key={`ws-weekday-${w}`} plain dimColor label={w} onPress={() => undefined} />
            </Box>
            {weeks.map((week, wi) => {
              const c = week[ci]
              return c ? (
                <Box key={`ws-d-${c.k}`} alignItems="center" {...(c.bg ? { backgroundColor: c.bg } : {})}>
                  <Button key={`ws-day-${c.k}`} plain dimColor={!c.hasUsd} label={c.dayLabel} onPress={pickDay(c.k)} />
                </Box>
              ) : (
                <Box key={`ws-e-${wi}-${ci}`} alignItems="center">
                  <Button key={`ws-empty-${wi}-${ci}`} plain dimColor label=" " onPress={() => undefined} />
                </Box>
              )
            })}
          </Box>
        ))}
      </Box>
      <Box flexDirection="row" justifyContent="space-between" alignItems="center" gap="sm" marginTop="xs">
        <Text size="caption" weight="medium" dimColor>
          当天时段
        </Text>
        <Box flexDirection="row" gap="xs">
          <Button key="ws-hm-span" plain dimColor={tf.hm !== 'span'} label={tf.hm === 'span' ? '[连续]' : '连续'} onPress={() => setTf({ hm: 'span', hp: false })} />
          <Button key="ws-hm-pick" plain dimColor={tf.hm !== 'pick'} label={tf.hm === 'pick' ? '[挑小时]' : '挑小时'} onPress={() => setTf({ hm: 'pick', hp: false })} />
        </Box>
      </Box>
      {tf.hm === 'span' ? (
        <Box flexDirection="row" alignItems="center" gap="xs">
          <Text size="caption" dimColor>
            快捷
          </Text>
          {PRESETS.map(([key, preset, a2, b2]) => (
            <Button
              key={key}
              plain
              dimColor={!(tf.hm === 'span' && tf.hs === a2 && tf.he === b2)}
              label={tf.hm === 'span' && tf.hs === a2 && tf.he === b2 && !tf.hp ? `[${preset}]` : preset}
              onPress={() => setTf({ hm: 'span', hs: a2, he: b2, hp: false })}
            />
          ))}
        </Box>
      ) : (
        <Text size="caption" dimColor>
          点小时可多选，再点一次取消
        </Text>
      )}
      {tf.hm === 'span' ? (
        <Box flexDirection="row" alignItems="center" gap="xs">
          <Text size="caption" dimColor>
            微调
          </Text>
          <Button key="ws-hs-dn" plain dimColor={tf.hs <= 0} label="起−" onPress={() => setTf({ hs: Math.max(0, tf.hs - 1) })} />
          <Button key="ws-hs-up" plain dimColor={tf.hs >= tf.he} label="起+" onPress={() => setTf({ hs: Math.min(tf.he, tf.hs + 1) })} />
          <Button key="ws-he-dn" plain dimColor={tf.he <= tf.hs} label="止−" onPress={() => setTf({ he: Math.max(tf.hs, tf.he - 1) })} />
          <Button key="ws-he-up" plain dimColor={tf.he >= 23} label="止+" onPress={() => setTf({ he: Math.min(23, tf.he + 1) })} />
        </Box>
      ) : null}
      {[0, 1].map(r => (
        <Box key={`ws-hr-${r}`} flexDirection="row" gap="xs">
          {Array.from({ length: 12 }, (_, i) => {
            const hr = r * 12 + i
            const lit = hourOn(hr)
            return (
              <Box key={`ws-hc-${hr}`} flexGrow={1} minWidth={0} alignItems="center" {...(lit ? { backgroundColor: SEL_BG } : {})}>
                <Button key={`ws-h-${hourLabel(hr)}`} plain dimColor={!lit && !(hourUsd[hr]! > 0)} label={hourLabel(hr)} onPress={pickHour(hr)} />
              </Box>
            )
          })}
        </Box>
      ))}
      <Box flexDirection="row" justifyContent="space-between" alignItems="flex-end" gap="sm">
        <Box flexDirection="row" alignItems="flex-end" gap="sm" flexShrink={1} minWidth={0}>
          <Text key="ws-amt" size="title" tabular>
            {fmtMoney(selUsd)}
          </Text>
          <Text weight="semibold" tabular>
            {fmtTokens(selTokens)} tokens
          </Text>
        </Box>
        <Text size="caption" dimColor wrap="truncate-end">
          {dayDesc} · {hourDesc} · {selMsgs} 条消息 · {selSessions} 个会话
        </Text>
      </Box>
      {Svg ? (
        <Svg source={meterSvg(frac, W, 4, CLAUDE_COLOR)} alt={`筛选 ${dayDesc} ${hourDesc}，${fmtMoney(selUsd)}，${fmtTokens(selTokens)} tokens，占工作区 ${Math.round(frac * 100)}%`} height={4} />
      ) : (
        <Text dimColor tabular>
          {bar(frac, 24)} {Math.round(frac * 100)}%
        </Text>
      )}
    </Box>
  )

  const head = (
    <Box key="ws-head" flexDirection="column" gap="xs">
      <Box flexDirection="row" justifyContent="space-between" alignItems="center" gap="sm">
        <Box flexShrink={1} minWidth={0}>
          <Text weight="medium" dimColor wrap="truncate-end">
            当前目录及所有子目录 · {name}
          </Text>
        </Box>
        <Box flexShrink={0}>
          <Text weight="semibold" tabular>
            {t.sessions} 个会话 · {t.messages} 条消息 · {fmtMillion(t.tokens)} tokens
          </Text>
        </Box>
      </Box>
      <Box flexDirection="row" alignItems="flex-end" gap="sm">
        <Text size="title" tabular>
          {fmtMoney(t.usd)}
        </Text>
        <Text dimColor>API 等价 · {planShort}</Text>
      </Box>
      {Svg ? <Svg source={splitBarSvg(t.you, t.claude, W, 8)} alt={`输入 ${fmtMoney(t.you)}，输出 ${fmtMoney(t.claude)}`} height={8} /> : null}
      <Box flexDirection="row" justifyContent="space-between" gap="xs">
        <Box flexDirection="row" gap="xs" flexShrink={1} minWidth={0}>
          <Text color={YOU_COLOR}>■</Text>
          <Text tabular wrap="truncate-end">
            输入 {fmtMoney(t.you)}
          </Text>
        </Box>
        <Box flexDirection="row" gap="xs" flexShrink={1} minWidth={0}>
          <Text color={CLAUDE_COLOR}>■</Text>
          <Text tabular wrap="truncate-end">
            输出 {fmtMoney(t.claude)}
          </Text>
        </Box>
      </Box>
      <Text size="caption" dimColor wrap="truncate-end">
        当前文件夹及其所有子目录 / worktree 下所有会话的合计，不随下面的筛选变化；续聊/分支重复的历史只算一次。
      </Text>
      <Text size="caption" dimColor wrap="truncate-end">
        按本地文件夹统计（不是云端工作区）：{ws.path ?? `~/.claude/projects/${ws.dir}/`}
      </Text>
      {ws.plan !== planKey ? (
        <Text size="caption" color="warning">
          价格表已换成 {planShort}，正在重新统计…
        </Text>
      ) : null}
    </Box>
  )

  // The calendar above never filters this list by itself: the fixed bar above
  // the list does, and `按日历` is the one mode that reads the calendar's days.
  // Every matching session is listed, paged — never cut off at a fixed count.
  const sortByPicked = wsTime === 'picked' && !!pickedLo
  const rows = ws.sessions
    .filter(inWsTime)
    .map(s => ({ s, w: perSession.get(s.id) ?? { usd: 0, tokens: 0, msgs: 0 } }))
    .sort((x, y) => (sortByPicked ? y.w.usd - x.w.usd : 0) || y.s.usd - x.s.usd || y.s.last - x.s.last)
  const pages = Math.max(1, Math.ceil(rows.length / LIST_PAGE_SIZE))
  const page = Math.min(Math.max(0, ui.wsPage ?? 0), pages - 1)
  const shownRows = rows.slice(page * LIST_PAGE_SIZE, (page + 1) * LIST_PAGE_SIZE)

  const rowNodes = shownRows.map(({ s, w }) => (
    <Box key={`ws-${s.id}`} flexDirection="column" gap="xs" marginTop="lg">
      <Box flexDirection="row" justifyContent="space-between" alignItems="center" gap="md">
        <Box flexDirection="row" flexGrow={1} flexShrink={1} minWidth={0}>
          <Text weight="medium" wrap="truncate-end">
            {s.title || '（无标题）'}
          </Text>
        </Box>
        <Box flexDirection="row" alignItems="center" gap="sm" flexShrink={0}>
          <Text size="caption" weight="semibold" tabular>
            {fmtMillion(s.tokens)} tokens
          </Text>
          <Text tabular>
            {fmtMoney(s.usd)}
          </Text>
        </Box>
      </Box>
      <Text size="caption" dimColor wrap="truncate-end">
        {dayClock(s.last, now)} · 共 {s.msgs} 条消息
        {w.usd > 0 || w.msgs > 0 ? ` · 日历时段 ${fmtMoney(w.usd)} / ${w.msgs} 条` : ' · 日历时段无记录'}
        {s.copy ? ' · 延续较早的会话，只计新增' : ''}
      </Text>
    </Box>
  ))

  const listFilter = (
    <Box key="ws-list-filter" flexDirection="column" gap="xs" marginTop="lg">
      <Box flexDirection="row" justifyContent="space-between" alignItems="center" gap="sm">
        <Text size="caption" weight="medium" dimColor>
          会话 · 每个会话用了多少
        </Text>
        <Text size="caption" dimColor tabular>
          列出 {rows.length} / {ws.sessions.length} 个 · {listScopeName(wsTime, pickedName)}
        </Text>
      </Box>
      <Box flexDirection="row" gap="xs" alignItems="center">
        <Text size="caption" dimColor>
          列表时间
        </Text>
        {([
          ['today', '今天'],
          ['yesterday', '昨天'],
          ['week', '近 7 天'],
          ['all', '全部'],
          ['picked', '按日历'],
        ] as const).map(([k, title]) => (
          <Button key={`ws-t-${k}`} plain dimColor={wsTime !== k} label={wsTime === k ? `[${title}]` : title} onPress={() => setWs({ wsTime: k })} />
        ))}
      </Box>
    </Box>
  )

  return (
    <Box flexDirection="column">
      {tabs}
      {head}
      {filter}
      {listFilter}
      {rows.length === 0 ? (
        <Box marginTop="lg">
          <Text size="caption" dimColor wrap="truncate-end">
            这个「列表时间」范围没有会话；点「全部」恢复显示所有会话。
          </Text>
        </Box>
      ) : null}
      {rowNodes}
      {pages > 1 ? (
        <Box key="ws-pager" flexDirection="row" alignItems="center" gap="sm" marginTop="lg">
          {page > 0 ? <Button key="ws-page-prev" plain dimColor label="‹ 上一页" onPress={() => setWs({ wsPage: page - 1 })} /> : null}
          <Text size="caption" dimColor tabular>
            第 {page + 1} / {pages} 页 · 共 {rows.length} 个会话
          </Text>
          {page < pages - 1 ? <Button key="ws-page-next" plain dimColor label="下一页 ›" onPress={() => setWs({ wsPage: page + 1 })} /> : null}
        </Box>
      ) : null}
      <Box flexDirection="row" gap="sm" marginTop="lg">
        <Button key="ws-refresh" plain dimColor label="重新统计" onPress={scan} />
      </Box>
      <Box marginTop="lg">
        <Text size="caption" dimColor wrap="truncate-end">
          统计范围：当前本地文件夹 + 它下面的所有子目录 / git worktree 的会话转录（不是云端工作区）。尚未写入转录的实时请求不计入；续聊/分支只计新增部分。
        </Text>
      </Box>
    </Box>
  )
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const r = await next(e)
    try {
      await $.command.register({
        name: 'token-meter',
        description: '查看每条消息用了多少用量（在对话旁打开面板）',
        argumentHint: '[show | hide | notes-off | notes-on | demo | workspace-demo]',
      })
    } catch {
      // a second registration after a reload is refused; the first stands
    }
    await openPaneUnasked($)
    $.clock.every(30_000, () => {
      void update($, TICK, n => (n % 1_000_000) + 1)
    })
    $.clock.after(100, () => {
      void refresh($)
    })
    // The workspace tab reads a snapshot, not the disk: a reload that lands on
    // it needs one, and a project gains sessions while the pane sits open.
    $.clock.after(3_000, () => {
      void (async () => {
        try {
          const ui = await read($, UI)
          if (ui.tab === 'workspace') await scanWorkspace($, isPlanKey(ui.plan) ? ui.plan : DEFAULT_PLAN)
        } catch {
          // the tab shows its own empty state
        }
      })()
    })
    $.clock.every(60_000, () => {
      void (async () => {
        try {
          const ui = await read($, UI)
          if (ui.tab !== 'workspace') return
          const plan = isPlanKey(ui.plan) ? ui.plan : DEFAULT_PLAN
          const ws = await read($, WORKSPACE)
          if (ws?.dir === '__demo__') return
          const at = await $.clock.now()
          if (ws && ws.scope === 'tree' && ws.plan === plan && at - ws.builtAt < 55_000) return
          await scanWorkspace($, plan)
        } catch {
          // keep the last snapshot
        }
      })()
    })
    // The weekly share: the other chats' ledgers may already be enough for an estimate.
    $.clock.after(1_500, () => {
      void recalibrate($, true)
    })
    $.clock.every(120_000, () => {
      void (async () => {
        if (ledgerDirty) await writeLedger($)
        await recalibrate($)
      })()
    })
    return r
  })

  // The transcript's path reaches a mod only on the settings-hook events.
  // The settings hooks' events carry the transcript's path and, at a session's
  // start and with each prompt, the chat's title: how the other chats' weekly
  // split names this one.
  on('classic.SessionStart', async ($, e, next) => {
    try {
      await notePath($, e.transcript_path, e.session_id)
      noteTitle($, e.session_title)
    } catch {
      // never stand in the session's way
    }
    return next(e)
  })

  on('classic.UserPromptSubmit', async ($, e, next) => {
    try {
      await notePath($, e.transcript_path, e.session_id)
      noteTitle($, e.session_title)
    } catch {
      // never stand in the prompt's way
    }
    return next(e)
  })

  on('classic.Stop', async ($, e, next) => {
    try {
      await notePath($, e.transcript_path, e.session_id)
    } catch {
      // never stand in the turn's way
    }
    return next(e)
  })

  // Who sent the prompt that starts the next turn (the engine stamps it): a person,
  // a background task's notification, another session...
  on('prompt.submit', async ($, e, next) => {
    try {
      const kind = e.origin?.kind
      if (kind) pendingOrigin = { kind: kind === 'composer' ? 'human' : kind, at: await $.clock.now() }
    } catch {
      // never stand in the prompt's way
    }
    return next(e)
  })

  on('turn.start', async ($, e, next) => {
    const r = await next(e)
    if (e.agentId !== undefined) return r
    try {
      const at = await $.clock.now()
      let before: LimitReadingState[] = []
      try {
        before = readings((await $.session.usage()).rateLimits)
      } catch {
        // no readings off a subscription
      }
      // The readings come with API responses: when the last one is long gone, the
      // turn's change also covers whatever else used the account in between.
      const since = lastReadingAt === undefined ? 0 : at - lastReadingAt > 120_000 ? lastReadingAt : undefined
      turn = since === undefined ? { id: e.turnId, at, before } : { id: e.turnId, at, before, since }
      await openPaneUnasked($)
      const text = e.text ?? ''
      // The app's notices come in as typed text, whatever the engine stamped.
      const origin = appEventOf(text) ? 'app-event' : pendingOrigin && at - pendingOrigin.at < 30_000 ? pendingOrigin.kind : originOfText(text)
      pendingOrigin = undefined
      await update($, LIVE, s => openLive(s, { id: e.turnId, at, prompt: preview(cleanPrompt(text) || '（继续）', 200), origin, open: true, reqs: [] }))
      await scheduleRebuild($)
    } catch {
      // the meter never breaks a turn
    }
    return r
  })

  on('turn.step', async function* ($, e, next) {
    const startedAt = await $.clock.now()
    const r = yield* next(e)
    try {
      const u = r.usage
      if (u) {
        const endedAt = await $.clock.now()
        lastReadingAt = endedAt
        const req: LiveReq = {
          key: `${e.turnId}#${e.index}`,
          at: startedAt,
          end: endedAt,
          model: u.model,
          input: u.input_tokens,
          output: u.output_tokens,
          read: u.cache_read_input_tokens,
          write: u.cache_creation_input_tokens,
          kind: e.agentId ? 'agent' : 'main',
        }
        Object.assign(req, liveRateFields(u))
        if (e.agentId) req.agentId = e.agentId
        dbg($, `step ${req.key}${e.agentId ? ` agent ${e.agentId}` : ''}: ${u.model} in ${u.input_tokens} read ${u.cache_read_input_tokens} write ${u.cache_creation_input_tokens} out ${u.output_tokens}`)
        await update($, LIVE, s => addLive(s, req, turn?.id, e.turnId))
        await scheduleRebuild($)
        // Every response, an agent's too, brings the account's readings: the
        // weekly one is fresh now. The request's spend goes to the ledger.
        if (endedAt - lastPollAt >= POLL_MS) {
          lastPollAt = endedAt
          try {
            await noteWeekly($, (await $.session.usage()).rateLimits, startedAt, endedAt)
          } catch {
            // no readings off a subscription
          }
        }
        ledgerChanged($)
      }
    } catch {
      // the meter never breaks a step
    }
    return r
  })

  on('turn.complete', async ($, e, next) => {
    const r = await next(e)
    if (e.agentId !== undefined) return r
    try {
      const at = await $.clock.now()
      if (turn && turn.id === e.turnId) {
        seenTurnAt = turn.at
        let after: LimitReadingState[] = []
        try {
          after = readings((await $.session.usage()).rateLimits)
        } catch {
          // no readings off a subscription
        }
        const startedAt = turn.at
        const since = turn.since
        const deltas = limitDeltas(turn.before, after).map(d => ({ label: d.label, delta: d.delta, didReset: d.didReset, now: d.after }))
        if (deltas.length) {
          await update($, LIMIT_LOG, log => [
            ...log.filter(x => x.at !== startedAt),
            since === undefined ? { at: startedAt, deltas } : { at: startedAt, deltas, since },
          ].slice(-400))
        }
      }
      turn = undefined
      await update($, LIVE, s => closeLive(s, e.turnId, at))
      await rebuild($)
      $.clock.after(400, () => {
        void refresh($)
      })
      // A line beneath Claude's answer: display only, the transcript is never rewritten.
      const ui = await read($, UI)
      if (!ui.notesHidden && r.text === e.answer) {
        await recalibrate($)
        const view = await read($, VIEW)
        const row = view?.rows.find(x => x.id === e.turnId)
        if (view && row && row.mainReqs > 0) return { ...r, text: noteLine(row, view.ttl, await read($, WEEKLY)) }
      }
    } catch {
      // the meter never breaks a turn
    }
    return r
  })

  on('session.measure', async ($, e, next) => {
    const r = await next(e)
    try {
      const at = await $.clock.now()
      lastReadingAt = at
      const m: MeasureState = { rateLimits: readings(e.rateLimits), at }
      if (e.cost) m.costUsd = e.cost.usd
      await update($, MEASURE, () => m)
      // A window moved (or a reading first arrived): it came with the response just received.
      if (e.changed.includes('rateLimits')) await noteWeekly($, e.rateLimits, at, at)
    } catch {
      // readings are a nicety
    }
    return r
  })

  // Each agent's home, as the engine starts it: the turn that spawned or resumed it.
  on('agent.spawn', async ($, e, next) => {
    const r = await next(e)
    try {
      const id = 'agentId' in r ? r.agentId : undefined
      if (id) {
        const running = turn?.id
        await update($, LIVE, s => homeAgent(s, id, e, running))
      }
    } catch {
      // the meter never stands in an agent's way
    }
    return r
  })

  // A workflow run resumed in a later turn: its agents from now on are that turn's.
  on('tool.call', async ($, e, next) => {
    try {
      const runId = (e as unknown as { resumeFromRunId?: unknown }).resumeFromRunId
      if (e.tool === 'Workflow' && e.agentId === undefined && typeof runId === 'string' && runId && turn) {
        const t = turn.id
        await update($, LIVE, s => ({ ...s, runHome: { ...(s.runHome ?? {}), [runId]: t } }))
      }
    } catch {
      // the meter never stands in a tool's way
    }
    return next(e)
  })

  // The summary request a compaction makes is never written to the transcript: keep it here.
  on('session.compact', async ($, e, next) => {
    const r = await next(e)
    try {
      if (!('skip' in r)) {
        const at = await $.clock.now()
        if (r.usage) {
          lastReadingAt = at
          const u = r.usage
          const req: LiveReq = {
            key: `compact@${at}`,
            at,
            end: at,
            model: (await $.session.model()) ?? 'unknown',
            input: u.input_tokens,
            output: u.output_tokens,
            read: u.cache_read_input_tokens,
            write: u.cache_creation_input_tokens,
            kind: 'compact',
          }
          Object.assign(req, liveRateFields(u))
          await update($, LIVE, s => ({ ...s, extras: [...(s.extras ?? []), req].slice(-100) }))
        }
        // The main conversation's compaction installs a summary: the next message
        // rebuilds from it. A subagent's or a fork's (agentId), and a summary only
        // prepared in advance ('precompute'), change nothing for the next message.
        if (e.agentId === undefined && e.trigger !== 'precompute') {
          await update($, LIVE, s => ({ ...s, compactedAt: at }))
        }
        await scheduleRebuild($)
      }
    } catch {
      // the meter never breaks a compaction
    }
    return r
  })

  on('command.run', { command: 'token-meter' }, async ($, e) => {
    const arg = String(e.args ?? '').trim().toLowerCase()
    if (arg === 'demo') {
      // Sample data in the pane, to see it whole before this chat's own data gets there.
      const turnOn = !(await read($, UI)).demo
      await update($, UI, u => {
        const { demo: _, ...rest } = u
        return turnOn ? { ...rest, demo: true } : rest
      })
      await $.ui.open({ id: PANE, title: TITLE })
      return { text: turnOn ? '面板显示示例数据。再次输入 /token-meter demo 回到本对话。' : '面板已切回本对话的用量。' }
    }
    if (arg === 'workspace-demo') {
      const ui = await read($, UI)
      const plan = isPlanKey(ui.plan) ? ui.plan : DEFAULT_PLAN
      const current = await read($, WORKSPACE)
      const showing = current?.dir !== '__demo__'
      const at = await $.clock.now()
      if (showing) {
        await update($, WORKSPACE, () => demoWorkspace(at, plan))
        await update($, UI, u => ({ ...u, tab: 'workspace' }))
      } else {
        await update($, WORKSPACE, () => null)
        await update($, UI, u => ({ ...u, tab: 'session' }))
      }
      await $.ui.open({ id: PANE, title: TITLE })
      return { text: showing ? '工作区显示示例数据。再次输入 /token-meter workspace-demo 关闭。' : '工作区示例已关闭。' }
    }
    if (arg === 'notes-off' || arg === 'notes-on') {
      await update($, UI, u => ({ ...u, notesHidden: arg === 'notes-off' }))
      return { text: arg === 'notes-off' ? '回复下方的用量行已关闭。' : '回复下方的用量行已开启。' }
    }
    if (arg === 'hide' || arg === 'hide-band') {
      await update($, UI, u => ({ ...u, bandHidden: true }))
      return { text: HIDE_HINT }
    }
    await update($, UI, u => ({ ...u, bandHidden: false }))
    if (arg === 'show' || arg === 'show-band') return { text: '用量条已显示在输入框上方。' }
    await $.ui.open({ id: PANE, title: TITLE })
    $.clock.after(50, () => {
      void refresh($)
    })
    return { text: '用量统计已打开。' }
  })

  // ---------------------------------------------------------------- the pane

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const ui = await read($, UI)
    const live = await read($, LIVE)
    await read($, TICK)
    const now = await $.clock.now()
    // `/token-meter demo`: sample data in place of this chat's, said so at the top.
    // The plan is module state (lib/plan.ts) and a redraw may reset it, so set
    // it on every render before anything reads a price from it.
    const planKey: PlanKey = isPlanKey(ui.plan) ? ui.plan : DEFAULT_PLAN
    setActivePlan(planKey)
    const demo = ui.demo ? demoPane(now) : undefined
    let view = demo ? demo.view : await read($, VIEW)
    // A model switch has two phases. The press switches the bracket and writes
    // `ui.pricing` at once; while that flag is live the background reprice is
    // running, and this frame must NOT block on re-reading the transcript —
    // otherwise the bracket only moves once the (slow) recalculation is done.
    // The background job persists a fresh VIEW, which redraws with new prices.
    // Once the flag is gone (or times out), fall back to a pure re-read here so
    // a dropped callback can never leave stale figures behind.
    const pricing = ui.pricing
    const pricingActive = !!pricing && pricing.plan === planKey && now - pricing.at < PRICING_MS
    // Every figure in the view is a snapshot priced with the plan it was built
    // under. Re-reading the transcript and folding the live rows are both pure,
    // so a render hook may do it — but only when no reprice is in flight.
    if (!demo && view && view.plan !== planKey && !pricingActive) {
      if (base?.plan !== planKey) await repricePure($)
      view = await buildView($, now)
    }
    const calib = demo ? demo.calib : await read($, WEEKLY)
    const measure = demo ? demo.measure : await read($, MEASURE)
    const els = $.ui.resolve(e)
    const { Box, Text, Button } = els
    // Graphics where the surface draws SVG; the terminal gets text.
    const Svg = e.surface === 'terminal' ? undefined : $.ui.resolve(e).Svg
    const cols = Math.max(24, e.props.bodyColumns)
    const W = Math.max(240, Math.min(560, cols * 8))

    // Two views of the same project: this chat, and every chat the project
    // folder holds. The choice lives in the UI atom, so it survives a reload.
    const tab: 'session' | 'workspace' = ui.tab === 'workspace' ? 'workspace' : 'session'
    const switchTab = (next: 'session' | 'workspace'): void => {
      if (next === tab) return
      void (async () => {
        await update($, UI, u => ({ ...u, tab: next }))
        // A press may start the scan; a draw may not, it has to stay a pure read.
        if (next === 'workspace') {
          const cached = await read($, WORKSPACE)
          if (!cached || cached.scope !== 'tree' || cached.plan !== planKey) await scanWorkspace($, planKey)
        }
      })()
    }
    const tabs = (
      <Box key="tabs" flexDirection="row" alignItems="center" gap="sm" marginBottom="sm">
        <Button key="tab-session" plain dimColor={tab !== 'session'} label={tab === 'session' ? '[本会话]' : '本会话'} onPress={() => switchTab('session')} />
        <Button key="tab-workspace" plain dimColor={tab !== 'workspace'} label={tab === 'workspace' ? '[工作区]' : '工作区'} onPress={() => switchTab('workspace')} />
      </Box>
    )

    if (tab === 'workspace') {
      const ws = await read($, WORKSPACE)
      const short = PLANS.find(p => p.key === planKey)?.short ?? planKey
      return WorkspacePane({
        Box,
        Text,
        Button,
        Svg,
        W,
        now,
        planKey,
        planShort: short,
        ui,
        ws,
        tabs,
        setTf: patch => void update($, UI, u => ({ ...u, tf: { ...(u.tf ?? defaultTf(now)), ...patch } })),
        setWs: patch => void update($, UI, u => ({ ...u, ...patch, ...(patch.wsTime ? { wsPage: 0 } : {}) })),
        scan: () => void scanWorkspace($, planKey),
      })
    }

    if (!view || !view.rows.length) {
      return (
        <Box flexDirection="column" gap="xs">
          {tabs}
          <Text weight="semibold">每条消息的用量</Text>
          <Text dimColor>等待本会话的第一条消息。你发送的每条消息都会连同它的用量显示在这里。</Text>
        </Box>
      )
    }

    const t = view.totals
    const ttl = view.ttl
    const est = estimateNext(reqOfLastMain(view.lastMain, ttl), now, ttl, priceActive, view.compactedAt)
    // Newest first. The list below filters this: only what you sent, by day,
    // and pages through every message the view holds.
    const allRows = view.rows.slice().reverse()
    const expanded = new Set(ui.expanded)
    const approx = view.estimatedRequests ? '≈' : ''

    // A quiet section label, with a note on the right.
    const label = (key: string, title: string, note?: string) => (
      <Box key={key} flexDirection="row" justifyContent="space-between" alignItems="center" marginTop="lg">
        <Text size="caption" weight="medium" dimColor>
          {title}
        </Text>
        {note ? (
          <Text size="caption" dimColor>
            {note}
          </Text>
        ) : null}
      </Box>
    )
    const toggle = (id: string) =>
      update($, UI, u => ({ ...u, expanded: u.expanded.includes(id) ? u.expanded.filter(x => x !== id) : [...u.expanded, id].slice(-20) }))
    // "显示更多消息" mirrors 详情's open/close behaviour but lives in its own
    // list, so opening the full prompt does not also force the cost breakdown
    // open (and vice versa). Both survive a remount through the UI atom.
    const fullMsgs = new Set(ui.fullMsgs ?? [])
    const toggleFull = (id: string) =>
      update($, UI, u => {
        const cur = u.fullMsgs ?? []
        return { ...u, fullMsgs: cur.includes(id) ? cur.filter(x => x !== id) : [...cur, id].slice(-20) }
      })

    // ------------------------------------------------ which prices
    // Two steps, the way a price is actually looked up: pick the vendor, then
    // pick that vendor's model. DeepSeek keeps its peak/off-peak and
    // cache-hit/miss split; Anthropic has "whatever model actually ran" plus
    // pinned cards for its main models; OpenAI / Kimi / MiniMax / GLM are fixed
    // cards that ignore the model that ran. The state lives in the UI atom so a
    // choice survives a reload.
    const planShort = PLANS.find(p => p.key === planKey)?.short ?? planKey
    const vendor = vendorOf(planKey)
    const models = plansOf(vendor)
    const peakNow = vendor === 'deepseek' && isPeak(now)
    const sw = nextSwitch(now)
    const choosePlan = async (key: PlanKey): Promise<void> => {
      if (key === planKey) return
      setActivePlan(key)
      const short = PLANS.find(p => p.key === key)?.short ?? key
      // Say so BEFORE any work starts. Recomputing the whole transcript can take
      // a moment; the toast and the bracket switch land on this very frame, and
      // the prices follow once the background reprice persists a fresh view.
      $.ui.toast(`正在按 ${short} 重新计算价格…`, { timeoutMs: 8_000 })
      await update($, UI, u => ({ ...u, plan: key, pricing: { plan: key, at: now } }))
      try {
        await reprice($)
        // The workspace tab draws the same money: re-scan it in the background
        // so a switch moves both tabs, not only the one on screen. Sample data
        // is left alone until a real scan is asked for.
        const ws = await read($, WORKSPACE)
        if (ws && ws.dir !== '__demo__') void scanWorkspace($, key)
        $.ui.toast(`已按 ${short} 更新价格`, { timeoutMs: 4_000 })
      } finally {
        // Clearing the flag redraws the pane with the finished figures. If this
        // callback is ever dropped, PRICING_MS makes the render re-read instead.
        await update($, UI, u => ({ ...u, pricing: null }))
      }
    }
    // Picking a vendor lands on the first model in that vendor's catalog.
    const chooseVendor = (v: Vendor) => {
      if (v === vendor) return
      void choosePlan(defaultPlanOf(v))
    }

    // The Pane has no flex-wrap: six vendors and up to eight models must be
    // laid out in explicit rows, or they run off the right edge of a narrow
    // desktop. A narrower pane gets fewer buttons per row.
    const perRow = W < 340 ? 2 : W < 460 ? 3 : 4
    const vendorRowCount = Math.ceil(VENDORS.length / perRow)
    const modelRowCount = Math.ceil(models.length / perRow)
    const noteWarn = vendor === 'deepseek' && peakNow
    const priceNote = planKey === 'claude'
      ? '按实际运行的模型 · Anthropic 标价'
      : vendor === 'deepseek'
        ? noteWarn
          ? `● 忙时 ×2 · ${fmtDuration(sw.at - now)}后转闲时`
          : `○ 闲时 · ${fmtDuration(sw.at - now)}后转忙时`
        : PLANS.find(p => p.key === planKey)?.note ?? '按所选模型的公开价目表'
    const priceBar = (
      <Box key="price" flexDirection="column" gap="xs" marginBottom="sm">
        {Array.from({ length: vendorRowCount }, (_, i) => (
          <Box key={`vendor-row-${i}`} flexDirection="row" gap="xs" alignItems="center">
            <Box minWidth={6} flexShrink={0}>
              <Text size="caption" dimColor>
                {i === 0 ? '供应商' : ''}
              </Text>
            </Box>
            {VENDORS.slice(i * perRow, (i + 1) * perRow).map(v => (
              <Button key={`vendor-${v.key}`} plain dimColor={v.key !== vendor} label={v.key === vendor ? `[${v.short}]` : v.short} onPress={() => chooseVendor(v.key)} />
            ))}
          </Box>
        ))}
        {Array.from({ length: modelRowCount }, (_, i) => (
          <Box key={`model-row-${i}`} flexDirection="row" gap="xs" alignItems="center">
            <Box minWidth={6} flexShrink={0}>
              <Text size="caption" dimColor>
                {i === 0 ? '模型' : ''}
              </Text>
            </Box>
            {models.slice(i * perRow, (i + 1) * perRow).map(p => (
              <Button key={p.key} plain dimColor={p.key !== planKey} label={p.key === planKey ? `[${p.short}]` : p.short} onPress={() => void choosePlan(p.key)} />
            ))}
          </Box>
        ))}
        <Box flexDirection="row" gap="xs" alignItems="center">
          <Box minWidth={6} flexShrink={0}>
            <Text size="caption" dimColor>
              价格
            </Text>
          </Box>
          {noteWarn ? (
            <Text size="caption" color="warning" wrap="truncate-end">
              {priceNote}
            </Text>
          ) : (
            <Text size="caption" dimColor wrap="truncate-end">
              {priceNote}
            </Text>
          )}
        </Box>
        {pricingActive ? (
          <Text key="pricing-hint" size="caption" color="warning">
            正在按 {planShort} 重新计算价格…（下面的金额还是切换前的，稍后自动更新）
          </Text>
        ) : null}
      </Box>
    )

    // ------------------------------------------------ this chat
    const session = (
      <Box key="session" flexDirection="column" gap="xs">
        <Box flexDirection="row" justifyContent="space-between" alignItems="center" gap="sm">
          <Text weight="medium" dimColor>
            本对话
          </Text>
          {/* Messages and tokens are the two headline counts: body size, not a caption. */}
          <Text weight="semibold" tabular>
            {t.messages} 条消息 · {fmtMillion(t.tokens)} tokens
          </Text>
        </Box>
        <Box flexDirection="row" alignItems="flex-end" gap="sm">
          <Text size="title" tabular>
            {approx}
            {fmtMoney(t.usd)}
          </Text>
          <Text dimColor>API 等价 · {planShort}</Text>
        </Box>
        {Svg ? <Svg source={splitBarSvg(t.you, t.claude, W, 8)} alt={`输入 ${fmtMoney(t.you)}，输出 ${fmtMoney(t.claude)}`} height={8} /> : null}
        <Box flexDirection="row" justifyContent="space-between" gap="xs">
          <Box flexDirection="row" gap="xs" flexShrink={1} minWidth={0}>
            <Text color={YOU_COLOR}>■</Text>
            <Text tabular wrap="truncate-end">
              输入 {fmtMoney(t.you)}
            </Text>
          </Box>
          <Box flexDirection="row" gap="xs" flexShrink={1} minWidth={0}>
            <Text color={CLAUDE_COLOR}>■</Text>
            <Text tabular wrap="truncate-end">
              输出 {approx}
              {fmtMoney(t.claude)}
            </Text>
          </Box>
        </Box>
        {t.penalty > 0.005 ? <Text color="warning">▲ 其中缓存过期重写多花 {fmtMoney(t.penalty)}（已含在上面两行）</Text> : null}
        <Text size="caption" dimColor wrap="truncate-end">
          蓝=输入（读取对话上下文），橙=输出（Claude 的回答、思考与工具调用）；两行相加即上面的合计
        </Text>
      </Box>
    )

    // ------------------------------------------------ the time filter
    // A month grid to pick a day (or a range), and a 24-hour band to pick which
    // hours count. The money comes from the per-minute ledger — the whole chat,
    // not the rows the pane keeps — so a long chat is never undercounted. In
    // demo mode the sample rows stand in for the ledger.
    const tf: TimeFilter = ui.tf ?? defaultTf(now)
    // The filter reads the chat's whole minute ledger, but priced with the plan
    // now selected, and counted in tokens as well. `chatSeries` stays at
    // Claude's own prices: it feeds the weekly-share ledger, which must never
    // change when the pane switches price table.
    const demoRows = demo?.view.rows.filter(r => r.origin !== 'background') ?? []
    const series: SpendSeries = demo
      ? spendByMinute(demoRows.filter(r => r.total > 0).map(r => ({ at: r.at, usd: r.total })))
      : chatSeriesFor(base, live.exchanges, live.extras ?? [], ttl, 'active')
    const tokenSeries: SpendSeries = demo
      ? spendByMinute(demoRows.map(r => ({ at: r.at, usd: r.tokens })))
      : chatSeriesFor(base, live.exchanges, live.extras ?? [], ttl, 'tokens')
    const { days: dayHours, total: spendTotal } = spendByDayHour(series)
    const { days: dayTokens } = spendByDayHour(tokenSeries)
    const dayUsd = new Map([...dayHours].map(([k, cells]) => [k, cells.reduce((s, x) => s + x, 0)]))

    // The days the filter counts: one, or the range between the two placed.
    const selDays = tf.d1 ? (tf.dm === 'range' && tf.d2 ? datesBetween(tf.d1, tf.d2) : [tf.d1]) : []
    // The hours it counts: a span (inclusive), or the toggled set. Nothing
    // picked in pick mode is an empty filter, said so in the readout.
    const selHours = tf.hm === 'pick' ? [...new Set(tf.picked)].sort((a, b) => a - b) : Array.from({ length: tf.he - tf.hs + 1 }, (_, i) => tf.hs + i)
    // Per hour across the picked days, for the band's lighting; and the filter's total.
    const hourUsd = Array.from({ length: 24 }, () => 0)
    let selUsd = 0
    let selTokens = 0
    for (const k of selDays) {
      const cells = dayHours.get(k)
      const toks = dayTokens.get(k)
      for (const hr of selHours) {
        selUsd += cells?.[hr] ?? 0
        selTokens += toks?.[hr] ?? 0
      }
      for (let hr = 0; hr < 24; hr++) hourUsd[hr] += cells?.[hr] ?? 0
    }
    const frac = spendTotal > 0 ? selUsd / spendTotal : 0
    const setTf = (patch: Partial<TimeFilter>): void => {
      void update($, UI, u => ({ ...u, tf: { ...(u.tf ?? defaultTf(now)), ...patch } }))
    }
    // A range of days or hours is placed with two presses. The press after a
    // finished range starts a new one: the old end is cleared, so no time
    // lingers from the previous selection.
    const pickDay = (k: string) => (): void => {
      if (tf.dm === 'range') {
        if (!tf.d1 || tf.d2) setTf({ d1: k, d2: null })
        else setTf({ d2: k })
      } else {
        setTf({ d1: k })
      }
    }
    const pickHour = (h: number) => (): void => {
      if (tf.hm === 'pick') {
        setTf({ picked: tf.picked.includes(h) ? tf.picked.filter(x => x !== h) : [...tf.picked, h].sort((a, b) => a - b), hp: false })
      } else if (tf.hp) {
        // Second press: the end. Pressed before the start, the two just swap.
        setTf({ hs: Math.min(tf.hs, h), he: Math.max(tf.hs, h), hp: false })
      } else {
        // First press, or the one after a finished span: a fresh start with the
        // old span erased, waiting for its end.
        setTf({ hs: h, he: h, hp: true })
      }
    }
    const PRESETS: [string, string, number, number][] = [
      ['tf-pre-all', '全天', 0, 23],
      ['tf-pre-am', '上午', 0, 11],
      ['tf-pre-pm', '下午', 12, 23],
      ['tf-pre-night', '夜间', 18, 23],
      ['tf-pre-work', '09–17', 9, 17],
    ]
    const hourLabel = (h: number): string => String(h).padStart(2, '0')
    const hourOn = (h: number): boolean => (tf.hm === 'pick' ? tf.picked.includes(h) : h >= tf.hs && h <= tf.he)
    const zhDay = (k: string): string => `${+k.slice(5, 7)} 月 ${+k.slice(8)} 日`
    const hourDesc =
      tf.hm === 'pick'
        ? selHours.length
          ? `${selHours.length} 个小时（${selHours.map(h => String(h).padStart(2, '0')).join(' ')} 时）`
          : '点小时选择'
        : tf.hp
          ? `起点 ${String(tf.hs).padStart(2, '0')}:00，点终点`
          : `${String(tf.hs).padStart(2, '0')}:00 – ${tf.he === 23 ? '24:00' : `${tf.he + 1}:00`}`
    // A shortcut for the real current month. It only changes which days are
    // picked (and pages the grid back so the whole selection is visible); the
    // hour window is left alone, so a chosen time band survives the switch.
    const curMonth = dateKey(now).slice(0, 7)
    const [monthFirst, monthLast] = monthBounds(curMonth)
    const wholeMonth = tf.dm === 'range' && tf.d1 === monthFirst && tf.d2 === monthLast
    // A range may cross months: its two ends can be clicked in either order,
    // and paging with ‹ › never drops the first day. Read it out in date order.
    const d1 = tf.d1 ?? ''
    const [rangeLo, rangeHi] = tf.d2 ? (d1 <= tf.d2 ? [d1, tf.d2] : [tf.d2, d1]) : [d1, null]
    const dayDesc = !tf.d1 ? '点一个日期' : tf.dm === 'range' ? (rangeHi ? `${rangeLo.slice(5)} – ${rangeHi.slice(5)} · ${selDays.length} 天` : `${zhDay(tf.d1)}，点第二个日期（可翻月）`) : zhDay(tf.d1)

    // One button per day, no figure under the date (the readout below shows
    // the day's money). Today and the selection are marked only by their
    // background wash — there is no dot beside the number any more.
    const todayKey = dateKey(now)
    const cells = monthCells(tf.month)
    const weeks = Array.from({ length: cells.length / 7 }, (_, wi) =>
      cells.slice(wi * 7, wi * 7 + 7).map(k => {
        if (!k) return null
        const isToday = k === todayKey
        const isSel = selDays.includes(k)
        const hasUsd = (dayUsd.get(k) ?? 0) > 0
        const num = String(+k.slice(8)).padStart(2, '0')
        return {
          k,
          hasUsd,
          dayLabel: num,
          bg: isSel ? SEL_BG : isToday ? TODAY_BG : undefined,
        }
      }),
    )

    const filter = (
      <Box key="filter" flexDirection="column" gap="xs">
        {label('tf-label', '读数时间范围')}
        <Box flexDirection="row" alignItems="center" gap="sm">
          <Button key="tf-prev" plain dimColor label="‹" onPress={() => setTf({ month: shiftMonth(tf.month, -1) })} />
          <Text weight="medium" tabular>
            {tf.month.replace('-', ' 年 ')} 月
          </Text>
          <Button key="tf-next" plain dimColor label="›" onPress={() => setTf({ month: shiftMonth(tf.month, 1) })} />
          <Box flexGrow={1} />
          <Button
            key="tf-month"
            plain
            dimColor={!wholeMonth}
            label={wholeMonth ? '[本月]' : '本月'}
            onPress={() => setTf({ dm: 'range', d1: monthFirst, d2: monthLast, month: curMonth })}
          />
          <Button key="tf-today" plain dimColor label="今天" onPress={() => setTf({ d1: dateKey(now), d2: null, month: tf.month })} />
        </Box>
        <Box flexDirection="row" alignItems="center" gap="sm">
          <Button key="tf-dm-day" plain dimColor={tf.dm !== 'day'} label={tf.dm === 'day' ? '[单日]' : '单日'} onPress={() => setTf({ dm: 'day', d2: null })} />
          <Button key="tf-dm-range" plain dimColor={tf.dm !== 'range'} label={tf.dm === 'range' ? '[区间]' : '区间'} onPress={() => setTf({ dm: 'range', d1: null, d2: null })} />
          <Box flexGrow={1} />
          <Text size="caption" dimColor wrap="truncate-end">
            暖色=今天 · 深色=选中 · 点日期只改读数
          </Text>
        </Box>
        {/* Seven vertical columns, not a header row plus one row per week.
            A row of seven boxes lays itself out independently of another row,
            so a full-width Chinese weekday and two digits never quite share a
            column edge. Here every weekday and ALL of the dates beneath it live
            inside the SAME column box and centre on the SAME axis: alignment is
            structural, whatever the font does. Each cell stretches to the full
            column width, so the pressed area and the today/selection wash cover
            the whole cell, not just the glyph. */}
        <Box flexDirection="row" gap="xs">
          {['一', '二', '三', '四', '五', '六', '日'].map((w, ci) => (
            <Box key={`tf-col-${ci}`} flexGrow={1} minWidth={0} flexDirection="column" gap="xs">
              <Box key={`tfw-${w}`} alignItems="center">
                <Button key={`tf-weekday-${w}`} plain dimColor label={w} onPress={() => undefined} />
              </Box>
              {weeks.map((week, wi) => {
                const c = week[ci]
                return c ? (
                  <Box key={`tf-d-${c.k}`} alignItems="center" {...(c.bg ? { backgroundColor: c.bg } : {})}>
                    <Button key={`tf-day-${c.k}`} plain dimColor={!c.hasUsd} label={c.dayLabel} onPress={pickDay(c.k)} />
                  </Box>
                ) : (
                  // A single blank space keeps the empty slot's row height and
                  // press target identical to a real day, without drawing a dot.
                  <Box key={`tf-e-${wi}-${ci}`} alignItems="center">
                    <Button key={`tf-empty-${wi}-${ci}`} plain dimColor label=" " onPress={() => undefined} />
                  </Box>
                )
              })}
            </Box>
          ))}
        </Box>
        {/* Hours own their mode switch, presets and fine tuning: nothing of the
            hour controls sits on the calendar row any more. */}
        <Box flexDirection="row" justifyContent="space-between" alignItems="center" gap="sm" marginTop="xs">
          <Text size="caption" weight="medium" dimColor>
            当天时段
          </Text>
          <Box flexDirection="row" gap="xs">
            <Button key="tf-hm-span" plain dimColor={tf.hm !== 'span'} label={tf.hm === 'span' ? '[连续]' : '连续'} onPress={() => setTf({ hm: 'span', hp: false })} />
            <Button key="tf-hm-pick" plain dimColor={tf.hm !== 'pick'} label={tf.hm === 'pick' ? '[挑小时]' : '挑小时'} onPress={() => setTf({ hm: 'pick', hp: false })} />
          </Box>
        </Box>
        {tf.hm === 'span' ? (
          <Box flexDirection="row" alignItems="center" gap="xs">
            <Text size="caption" dimColor>
              快捷
            </Text>
            {PRESETS.map(([key, name, a, b]) => (
              <Button
                key={key}
                plain
                dimColor={!(tf.hm === 'span' && tf.hs === a && tf.he === b)}
                label={tf.hm === 'span' && tf.hs === a && tf.he === b && !tf.hp ? `[${name}]` : name}
                onPress={() => setTf({ hm: 'span', hs: a, he: b, hp: false })}
              />
            ))}
          </Box>
        ) : (
          <Text size="caption" dimColor>
            点小时可多选，再点一次取消
          </Text>
        )}
        {tf.hm === 'span' ? (
          <Box flexDirection="row" alignItems="center" gap="xs">
            <Text size="caption" dimColor>
              微调
            </Text>
            <Button key="tf-hs-dn" plain dimColor={tf.hs <= 0} label="起−" onPress={() => setTf({ hs: Math.max(0, tf.hs - 1) })} />
            <Button key="tf-hs-up" plain dimColor={tf.hs >= tf.he} label="起+" onPress={() => setTf({ hs: Math.min(tf.he, tf.hs + 1) })} />
            <Button key="tf-he-dn" plain dimColor={tf.he <= tf.hs} label="止−" onPress={() => setTf({ he: Math.max(tf.hs, tf.he - 1) })} />
            <Button key="tf-he-up" plain dimColor={tf.he >= 23} label="止+" onPress={() => setTf({ he: Math.min(23, tf.he + 1) })} />
          </Box>
        ) : null}
        {[0, 1].map(r => (
          <Box key={`tf-hr-${r}`} flexDirection="row" gap="xs">
            {Array.from({ length: 12 }, (_, i) => {
              const hr = r * 12 + i
              const lit = hourOn(hr)
              return (
                <Box key={`tf-hc-${hr}`} flexGrow={1} minWidth={0} alignItems="center" {...(lit ? { backgroundColor: SEL_BG } : {})}>
                  <Button key={`tf-h-${hourLabel(hr)}`} plain dimColor={!lit && !(hourUsd[hr] > 0)} label={hourLabel(hr)} onPress={pickHour(hr)} />
                </Box>
              )
            })}
          </Box>
        ))}
        {/* The readout: money and tokens both move with the day and hour picked. */}
        <Box flexDirection="row" justifyContent="space-between" alignItems="flex-end" gap="sm">
          <Box flexDirection="row" alignItems="flex-end" gap="sm" flexShrink={1} minWidth={0}>
            <Text key="tf-amt" size="title" tabular>
              {fmtMoney(selUsd)}
            </Text>
            <Text weight="semibold" tabular>
              {fmtTokens(selTokens)} tokens
            </Text>
          </Box>
          <Text size="caption" dimColor wrap="truncate-end">
            {dayDesc} · {hourDesc}
          </Text>
        </Box>
        {Svg ? (
          <Svg source={meterSvg(frac, W, 4, CLAUDE_COLOR)} alt={`筛选 ${dayDesc} ${hourDesc}，${fmtMoney(selUsd)}，${fmtTokens(selTokens)} tokens，占本对话 ${Math.round(frac * 100)}%`} height={4} />
        ) : (
          <Text dimColor tabular>
            {bar(frac, 24)} {Math.round(frac * 100)}%
          </Text>
        )}
      </Box>
    )

    // ------------------------------------------------ the weekly limit
    // Only in a chat on a plan: one with a weekly reading of its own, now or earlier.
    const onPlan = !!demo || !!measure?.rateLimits.some(l => l.kind === 'seven_day') || ownSeen.length > 0
    const wk = onPlan ? weekWindow(measure, calib, now) : undefined
    let weekly = null
    if (wk) {
      const rate = calib && calib.ready && calib.pointsPerUsd > 0 ? calib.pointsPerUsd : undefined
      // After a reset inside the week (the reading dropped: the whole limit's, or one model's part,
      // as a Fable reset), everything counts from the reset, and what was used before it and still
      // counts is one part of its own: the meter can't tell whose that is.
      const reset = demo ? undefined : resetIn(calib?.reset ?? undefined, wk, now)
      const since = reset ? reset.at : wk.start
      const before = reset && wk.pct !== undefined ? Math.min(reset.pct, wk.pct) : 0
      // This chat's own spend since then (a fork's copied history left out).
      // (Up to Infinity: the minute running now counts whole, not the part of it gone by.)
      const ownUsd = demo ? demo.ownUsd : spendBetween(chatSeries(live, ttl, now), since, Infinity)
      const share = rate === undefined ? undefined : ownUsd * rate
      // Until then, the account-wide change measured around this chat's messages: never drawn as its slice.
      const measured = share === undefined ? measuredWeek(view.rows, since) : undefined
      // The other chats here, as the last calibration read their ledgers, for this same week and
      // from the same reset (readings keep whole seconds; a window or reset seen a minute apart
      // is the same one, but an hour would pair the week's start with a reset inside it).
      const ownKey = demo ? demo.ownKey : await ledgerKey($)
      const sameWeek =
        !!calib?.week && Math.abs(calib.week.start - wk.start) <= 60_000 && Math.abs((calib.week.since ?? calib.week.start) - since) <= 60_000
      const others = sameWeek ? calib!.week!.chats.filter(c => c.id !== ownKey && c.usd >= 0.005) : []
      // Up to four other chats by name (the biggest), else three and the rest together. Each
      // named chat keeps one color all week: they go in the order they first spent this week,
      // so a chat that grows past another doesn't take its color.
      const named = (others.length > 4 ? others.slice(0, 3) : others).slice().sort((a, b) => (a.from ?? 0) - (b.from ?? 0) || b.usd - a.usd)
      const rest = others.filter(c => !named.includes(c))
      const restUsd = rest.reduce((s, c) => s + c.usd, 0)
      // What the reading moved that no chat here accounts for (claude.ai, the phone, another
      // computer, a chat on an older meter); unknown itself when the other chats' week isn't at hand.
      const unknown =
        rate !== undefined && share !== undefined && wk.pct !== undefined && sameWeek
          ? Math.max(0, wk.pct - before - share - others.reduce((s, c) => s + c.usd * rate, 0))
          : undefined
      // Each part, in the bar's order and the list's: this chat, the others, the rest together, Unknown.
      const chatName = (c: { title?: string; from?: number }) => c.title ?? (c.from ? `另一对话（${dayClock(c.from, now)} 起）` : '另一对话')
      const byChat = [
        { key: 'own', color: THIS_CHAT_FILL, name: '本对话', usd: ownUsd, strong: true },
        ...named.map((c, i) => ({ key: c.id, color: OTHER_CHAT_FILLS[i]!, name: chatName(c), usd: c.usd, strong: false })),
        ...(rest.length ? [{ key: 'more', color: OTHER_CHAT_FILLS[3], name: `另外 ${rest.length} 个对话`, usd: restUsd, strong: false }] : []),
      ]
      // The bar: what was used before a reset first, then by chat once the rate is ready; until
      // then the rest of the account's use, in gray.
      const parts: MeterPart[] = []
      if (before) parts.push({ frac: before / 100, fill: BEFORE_RESET_FILL })
      if (rate !== undefined) {
        for (const c of byChat) parts.push({ frac: (c.usd * rate) / 100, fill: c.color })
        if (unknown) parts.push({ frac: unknown / 100, fill: UNKNOWN_FILL })
      } else if (wk.pct !== undefined) {
        parts.push({ frac: (wk.pct - before) / 100, fill: UNKNOWN_FILL })
      }
      // Its list: each chat's share (or, until the rate is ready, its dollars since the week or the
      // reset began), each in its color, in the bar's order.
      const amount = (usd: number) => (rate === undefined ? fmtMoney(usd) : usd * rate > 0 ? fmtEstimate(usd * rate) : '0%')
      const lines: { key: string; color: string; name: string; value: string; strong?: boolean }[] = []
      if (others.length || unknown || (rate !== undefined && before)) {
        // What the reading showed when a chat here first saw the reset: use from before then.
        if (reset && before && rate !== undefined) lines.push({ key: 'before', color: BEFORE_RESET_FILL, name: `${dayClock(reset.at, now)} 前已用`, value: fmtPct(before) })
        for (const c of byChat) lines.push({ key: c.key, color: c.color, name: c.name, value: amount(c.usd), strong: c.strong })
        if (unknown) lines.push({ key: 'unknown', color: UNKNOWN_FILL, name: '未知', value: `≈${fmtShare(unknown)}` })
      }
      const head =
        share !== undefined
          ? share > 0
            ? fmtEstimate(share)
            : '0%'
          : measured === undefined
            ? '–'
            : measured > 0
              ? fmtPoints(measured)
              : Number.isInteger(wk.pct ?? 0)
                ? '<1%'
                : '<0.1%'
      const words = share !== undefined ? '本对话' : measured !== undefined ? '本对话工作期间' : '尚未测得'
      const asOf = now - wk.at > 30 * 60_000 ? `（截至 ${dayClock(wk.at, now)}）` : ''
      const firstAt = view.rows[0]?.at
      const caption =
        wk.pct === undefined
          ? `自 ${dayClock(wk.start, now)} 每周重置以来还没有读数。`
          : share === undefined
            ? `估算就绪前为粗略值：读数以整档变化，且计入同时运行的其他对话。${reset ? `较深部分是 ${dayClock(reset.at, now)} 某个对话首次看到重置时已用的 ${fmtPct(before)}。` : ''}`
            : !reset && firstAt !== undefined && firstAt < wk.start
              ? `仅本周：自 ${dayClock(wk.start, now)} 重置起。`
              : undefined
      weekly = (
        <Box key="weekly" flexDirection="column" gap="xs">
          {label('weekly-label', '每周限额', `${dayClock(wk.resets, now)} 重置`)}
          <Box flexDirection="row" justifyContent="space-between" alignItems="flex-end" gap="md">
            <Box flexDirection="row" alignItems="flex-end" gap="sm" flexShrink={1} minWidth={0}>
              <Text size="title" weight="semibold" tabular>
                {head}
              </Text>
              <Text dimColor wrap="truncate-end">
                {words}
              </Text>
            </Box>
            {wk.pct !== undefined ? (
              <Box flexDirection="row" alignItems="flex-end" gap="xs" flexShrink={0}>
                <Text weight="semibold" tabular>
                  {fmtPct(wk.pct)}
                </Text>
                <Text dimColor>已用{asOf}</Text>
              </Box>
            ) : null}
          </Box>
          {Svg ? (
            <Svg
              source={stackedMeterSvg(parts, W, 8)}
              alt={`每周限额：${wk.pct === undefined ? '本周还没有读数' : `已用 ${fmtPct(wk.pct)}`}${lines.length ? `；${lines.map(l => `${l.name} ${l.value}`).join('，')}` : share !== undefined ? `，本对话 ${head}` : ''}`}
              height={8}
            />
          ) : (
            <Text dimColor>{bar((wk.pct ?? 0) / 100, 24)}</Text>
          )}
          {lines.length ? (
            <Box flexDirection="column">
              {rate === undefined ? (
                <Text size="caption" dimColor>
                  {reset ? '自重置以来' : '本周'}按对话的 API 等价费用：
                </Text>
              ) : null}
              {lines.map(l => (
                <Box key={`wk-${l.key}`} flexDirection="row" justifyContent="space-between" alignItems="center" gap="md">
                  <Box flexDirection="row" alignItems="center" gap="sm" flexShrink={1} minWidth={0}>
                    <Text size="caption" color={l.color}>
                      ■
                    </Text>
                    {l.strong ? (
                      <Text size="caption" wrap="truncate-end">
                        {l.name}
                      </Text>
                    ) : (
                      <Text size="caption" dimColor wrap="truncate-end">
                        {l.name}
                      </Text>
                    )}
                  </Box>
                  <Text size="caption" tabular>
                    {l.value}
                  </Text>
                </Box>
              ))}
            </Box>
          ) : null}
          {caption ? (
            <Text size="caption" dimColor>
              {caption}
            </Text>
          ) : null}
        </Box>
      )
    }

    // ------------------------------------------------ the cache
    let cache = null
    if (est.state !== 'none') {
      const left = est.state === 'warm' ? est.msLeft / ttlMs(ttl) : 0
      cache = (
        <Box key="cache" flexDirection="column" gap="xs">
          {label('cache-label', '缓存', `${ttlWords(ttl)}有效期`)}
          <Box flexDirection="row" justifyContent="space-between" alignItems="center">
            {est.state === 'warm' ? (
              <Text>◷ 缓存有效，还剩 {fmtDuration(est.msLeft)}</Text>
            ) : est.state === 'cold' ? (
              <Text color="warning">▲ 已于 {fmtDuration(est.idleMs - ttlMs(ttl))}前过期</Text>
            ) : (
              <Text>↺ 已压缩</Text>
            )}
            {est.state === 'compacted' ? null : (
              <Text dimColor tabular>
                {fmtTokens(est.contextTokens)} tokens
              </Text>
            )}
          </Box>
          {est.state === 'warm' ? (
            Svg ? (
              <Svg source={meterSvg(left, W, 4, NEUTRAL_COLOR)} alt={`${ttlWords(ttl)}缓存还剩 ${fmtDuration(est.msLeft)}`} height={4} />
            ) : (
              <Text dimColor>{bar(left, 24)}</Text>
            )
          ) : null}
          {est.state === 'warm' ? (
            <Text dimColor>你的下一条消息约 {fmtMoney(est.warmUsd)} 重读对话</Text>
          ) : est.state === 'cold' ? (
            <Text color="warning">
              你的下一条消息将重写缓存 ≈ {fmtMoney(est.coldUsd)}（热缓存：{fmtMoney(est.warmUsd)}）
            </Text>
          ) : (
            <Text dimColor>自上次请求后已压缩：你的下一条消息将根据摘要重建缓存</Text>
          )}
        </Box>
      )
    }

    // ------------------------------------------------ cost per message
    const shown = Math.min(40, view.rows.length)
    // Brings a message's row to the top of the pane, then makes sure its Details
    // button shows (`nearest` moves nothing when it already does), in case a
    // Box's key is no target. Its column and row stay lit for a few seconds
    // after, so a press that landed can be told from one that didn't.
    const jump = async (row: MeterRow): Promise<void> => {
      const tryScroll = async (args: Parameters<typeof $.ui.scroll>[0]): Promise<string | undefined> => {
        try {
          return (await $.ui.scroll(args)).deny
        } catch (err) {
          return (err as Error).message
        }
      }
      try {
        const box = await tryScroll({ to: { key: row.id }, in: PANE, block: 'start' })
        const button = row.origin === 'background' ? box : await tryScroll({ to: { key: `toggle-${row.id}` }, in: PANE, block: 'nearest' })
        dbg($, `jump to #${row.n}: row ${box ?? 'scrolled'}, details ${button ?? 'scrolled'}`)
        if (box && button) $.ui.toast(`无法滚动到消息 #${row.n}：${box}`, { timeoutMs: 6_000 })
      } finally {
        await update($, UI, u => ({ ...u, flash: row.id }))
        $.clock.after(FLASH_MS, () => {
          void update($, UI, u => {
            if (u.flash !== row.id) return u
            const { flash: _, ...rest } = u
            return rest
          })
        })
      }
    }
    let plot
    let peek = null
    if (Svg && e.surface === 'desktop') {
      // One Svg per message, each in a column of its own that is its own hover
      // target. Hovering lights the column, puts the message's number, cost and
      // words beside the section's title, and shows ↓ under the bar: a button
      // in the layout, since the pointer passes through an absolutely placed
      // box to whatever is beneath it.
      const parts = chartSlots(view.rows, W, 92)
      plot = (
        <Box flexDirection="row" alignItems="flex-start">
          <Svg source={parts.axis} alt="图表刻度" width={parts.axisWidth} height={parts.height} />
          {parts.slots.map(s => (
            <Box
              key={`bar-${s.row.id}`}
              flexDirection="column"
              alignItems="center"
              {...(ui.flash === s.row.id ? { backgroundColor: LIT } : {})}
              hover={{ scope: `bar-${s.row.id}`, backgroundColor: LIT }}
            >
              <Svg source={s.svg} alt={`#${s.row.n}: ${fmtMillion(s.row.tokens)} tokens，${fmtMoney(s.row.total)}`} width={s.width} height={parts.height} />
              {/* A row kept for the button, so showing it moves nothing: no width of its
                  own, so a ↓ wider than a narrow column spills over both sides, centered,
                  instead of widening the column and pushing the bars after it. */}
              <Box height={1} width={0} overflow="visible" flexDirection="row" justifyContent="center">
                <Box display="none" hover={{ display: 'flex' }}>
                  <Button key={`jump-${s.row.id}`} plain label="↓" onPress={() => void jump(s.row)} />
                </Box>
              </Box>
            </Box>
          ))}
        </Box>
      )
      peek = parts.slots.map(s => (
        <Box key={`peek-${s.row.id}`} display="none" flexShrink={1} minWidth={0} hover={{ scope: `bar-${s.row.id}`, display: 'flex' }}>
          <Text size="caption" wrap="truncate-end">
            #{s.row.n} · {fmtMillion(s.row.tokens)} · {s.row.estimated ? '≈' : ''}
            {fmtMoney(s.row.total)}
            {isColdRow(s.row) ? ' · ▲' : ''} · {preview(s.row.prompt || '（无文本）', 30)}
          </Text>
        </Box>
      ))
    } else if (Svg) {
      plot = <Svg source={miniChartSvg(view.rows, W, 104)} alt={`最近 ${shown} 条消息的费用：输入与输出，堆叠显示`} height={104} isInteractive />
    }
    const chart = plot ? (
      <Box key="chart" flexDirection="column" gap="xs">
        {/* One line, hovered or not: the title and the note keep their width, and the readout gives way. */}
        <Box key="chart-label" flexDirection="row" justifyContent="space-between" alignItems="center" gap="md" marginTop="lg">
          <Box flexDirection="row" alignItems="center" gap="sm" flexShrink={1} minWidth={0}>
            <Box flexShrink={0}>
              <Text size="caption" weight="medium" dimColor wrap="truncate-end">
                每条消息的费用
              </Text>
            </Box>
            {peek}
          </Box>
          <Box flexShrink={0}>
            <Text size="caption" dimColor wrap="truncate-end">
              最近 {shown}
            </Text>
          </Box>
        </Box>
        {plot}
        <Box flexDirection="row" gap="sm">
          <Text size="caption" color={YOU_COLOR}>
            ■
          </Text>
          <Text size="caption" dimColor>
            输入
          </Text>
          <Text size="caption" color={CLAUDE_COLOR}>
            ■
          </Text>
          <Text size="caption" dimColor>
            输出
          </Text>
          <Text size="caption" color="warning">
            ▲
          </Text>
          <Text size="caption" dimColor>
            缓存过期
          </Text>
        </Box>
      </Box>
    ) : (
      <Box key="spark" flexDirection="column" gap="xs">
        {label('spark-label', '每条消息的费用', `最近 ${Math.min(30, view.rows.length)}`)}
        <Text dimColor>{sparkline(view.rows)}</Text>
      </Box>
    )

    // ------------------------------------------------ messages
    const msgMachine = ui.msgMachine === true
    const msgTime = ui.msgTime ?? 'all'
    type MsgTime = 'today' | 'yesterday' | 'week' | 'all' | 'picked'
    const setMsg = (patch: { msgMachine?: boolean; msgTime?: MsgTime; msgPage?: number }): void => {
      void update($, UI, u => ({ ...u, ...patch, ...(patch.msgTime ? { msgPage: 0 } : {}) }))
    }
    const person = (r: MeterRow): boolean => originClass(r.origin) === 'person'
    const todayK = dateKey(now)
    const yesterdayK = dateKey(now - 86_400_000)
    const weekStart = keyDate(todayK) - 6 * 86_400_000
    const shortDay = (k: string): string => `${+k.slice(5, 7)}/${+k.slice(8)}`
    // "按日历" follows the calendar above: one day, or the whole range when
    // the calendar is in range mode. Nothing picked yet means no restriction.
    const pickedName = !tf.d1 ? '先在日历选日期' : tf.dm === 'range' && tf.d2 ? `${shortDay(tf.d1)}–${shortDay(tf.d2)}` : shortDay(tf.d1)
    const inMsgTime = (r: MeterRow): boolean => {
      if (msgTime === 'all') return true
      const k = dateKey(r.at)
      if (msgTime === 'today') return k === todayK
      if (msgTime === 'yesterday') return k === yesterdayK
      if (msgTime === 'picked') {
        if (!tf.d1) return true
        const hi = tf.dm === 'range' && tf.d2 ? tf.d2 : tf.d1
        const [lo, up] = tf.d1 <= hi ? [tf.d1, hi] : [hi, tf.d1]
        return k >= lo && k <= up
      }
      return keyDate(k) >= weekStart
    }
    // Notices an app event or a background task wrote are not messages you sent:
    // they stay out unless asked for. Their spend is still in the totals above.
    const listed = allRows.filter(r => r.origin !== 'background' && (msgMachine || person(r)) && inMsgTime(r))
    const pages = Math.max(1, Math.ceil(listed.length / LIST_PAGE_SIZE))
    const page = Math.min(Math.max(0, ui.msgPage ?? 0), pages - 1)
    const shownRows = listed.slice(page * LIST_PAGE_SIZE, (page + 1) * LIST_PAGE_SIZE)
    const machineCount = allRows.filter(r => r.origin !== 'background' && !person(r)).length

    const rowNodes = shownRows.map(row => {
      if (row.origin === 'background') {
        return (
          <Box key={row.id} flexDirection="row" justifyContent="space-between" alignItems="center" gap="md" marginTop="lg" {...(ui.flash === row.id ? { backgroundColor: LIT } : {})}>
            <Box flexDirection="row" flexGrow={1} flexShrink={1} minWidth={0}>
              <Text size="caption" dimColor wrap="truncate-end">
                {clock(row.at)} · {row.prompt}
              </Text>
            </Box>
            <Box flexDirection="row" alignItems="center" gap="sm" flexShrink={0}>
              <Text size="caption" dimColor tabular>
                {fmtMillion(row.tokens)}
              </Text>
              <Text size="caption" dimColor tabular>
                {fmtMoney(row.total)}
              </Text>
            </Box>
          </Box>
        )
      }
      const isOpen = expanded.has(row.id)
      const isFull = fullMsgs.has(row.id)
      const origin = originLabel(row.origin).replace(/：$/, '')
      // The model that actually ran this exchange, on every row, independent of
      // the price table chosen above. Kept near the front so a truncated meta
      // line (narrow pane) still shows it.
      const meta = [`#${row.n}`, clock(row.at), shortModel(row.model), origin, row.open ? '进行中' : row.live ? '实时' : ''].filter(Boolean).join(' · ')
      const weekly = weeklyShare(row, calib)
      const lapse = lapseWords(row)
      const cold = coldWords(row, ttl)
      const plan = limitWords(row)
      return (
        <Box key={row.id} flexDirection="column" gap="xs" marginTop="lg" {...(ui.flash === row.id ? { backgroundColor: LIT } : {})}>
          <Box flexDirection="row" justifyContent="space-between" alignItems="center" gap="md">
            <Box flexDirection="row" flexGrow={1} flexShrink={1} minWidth={0}>
              <Text weight="medium" wrap="truncate-end">
                {row.prompt || '（无文本）'}
              </Text>
            </Box>
            <Box flexDirection="row" alignItems="center" gap="sm" flexShrink={0}>
              {/* Millions, the unit the price cards are quoted in, so the two
                  figures on this line multiply out to a rate the reader knows. */}
              <Text size="caption" weight="semibold" tabular>
                {fmtMillion(row.tokens)}
              </Text>
              <Text size="caption" tabular>
                {row.estimated ? '≈' : ''}
                {fmtMoney(row.total)}
              </Text>
            </Box>
          </Box>
          {/* Meta keeps its own row so the model name is never squeezed out by
              the action buttons below, even in the narrowest pane. */}
          <Box flexDirection="row" justifyContent="space-between" alignItems="center" gap="md">
            <Box flexDirection="row" alignItems="center" gap="sm" flexGrow={1} flexShrink={1} minWidth={0}>
              <Text size="caption" dimColor wrap="truncate-end">
                {meta}
              </Text>
            </Box>
            {weekly ? (
              <Box flexDirection="row" alignItems="center" gap="xs" flexShrink={0}>
                <Text weight="semibold" tabular>
                  {weekly}
                </Text>
                <Text dimColor>每周</Text>
              </Box>
            ) : null}
          </Box>
          <Box flexDirection="row" alignItems="center" gap="md">
            <Button key={`toggle-${row.id}`} plain dimColor label={isOpen ? '收起详情' : '详情'} onPress={() => toggle(row.id)} />
            <Button key={`toggle-full-${row.id}`} plain dimColor label={isFull ? '收起更多消息' : '显示更多消息'} onPress={() => toggleFull(row.id)} />
          </Box>
          {lapse ? (
            lapse.warn ? (
              <Text size="caption" color="warning">
                {lapse.text}
              </Text>
            ) : (
              <Text size="caption" dimColor>
                {lapse.text}
              </Text>
            )
          ) : null}
          {isOpen ? (
            <Box flexDirection="column" gap="xs" marginTop="xs">
              <Box flexDirection="row" gap="sm">
                <Text color={YOU_COLOR}>■</Text>
                <Text tabular>输入 {fmtMoney(row.you)}</Text>
                <Text dimColor wrap="truncate-end">
                  {youWords(row)}
                </Text>
              </Box>
              {cold ? <Text color="warning">{cold}</Text> : null}
              <Box flexDirection="row" gap="sm">
                <Text color={CLAUDE_COLOR}>■</Text>
                <Text tabular>
                  输出 {row.estimated ? '≈' : ''}
                  {fmtMoney(row.claude)}
                </Text>
                <Text dimColor wrap="truncate-end">
                  {claudeWords(row)}
                </Text>
              </Box>
              {row.midTurn.map((m, i) => (
                <Text key={`mid-${i}`} color="warning">
                  {midTurnWords(m)}
                </Text>
              ))}
              {row.agentCold.count ? (
                <Text dimColor>
                  △ {row.agentCold.count} 次代理请求遇到代理的 5 分钟缓存过期：+{fmtMoney(row.agentCold.penalty)}
                </Text>
              ) : null}
              {plan ? (
                <Text size="caption" dimColor>
                  {plan}
                </Text>
              ) : null}
              {(row.detail ?? []).map((q, i) => (
                <Text key={`d-${row.id}-${i}`} size="caption" dimColor wrap="truncate-end">
                  {detailWords(q)}
                </Text>
              ))}
            </Box>
          ) : null}
          {/* The full prompt text, split into terminal-width lines here because
              the Pane Text has no word-wrap mode. Independent of 详情 above. */}
          {isFull ? (
            <Box key={`full-${row.id}`} flexDirection="column" gap="xs" marginTop="xs">
              {fullTextLines(row.prompt || '（无文本）', Math.max(24, cols - 4)).map((line, i) => (
                <Text key={`full-${row.id}-${i}`} wrap="truncate-end">
                  {line}
                </Text>
              ))}
            </Box>
          ) : null}
        </Box>
      )
    })

    // ------------------------------------------------ notes
    const about = expanded.has(ABOUT)
    const notes = (
      <Box key="foot" flexDirection="column" gap="xs" marginTop="lg">
        {!holidayDataCovers(now) ? (
          <Box flexDirection="column" gap="xs">
            <Text size="caption" color="warning">
              节假日数据覆盖 {HOLIDAY_FIRST_YEAR}–{HOLIDAY_LAST_YEAR} 年：当前日期的忙闲时可能算错。
            </Text>
            <Text size="caption" dimColor>
              更早的旧会话或国务院尚未公布的年份会提示；运行 node plugins/token-meter/scripts/fetch-holidays.mjs 可刷新。
            </Text>
          </Box>
        ) : null}
        {/* Every matching message is paged above, never cut off at a fixed count. */}
        {!msgMachine && machineCount > 0 ? (
          <Text size="caption" dimColor>
            另有 {machineCount} 条后台任务/应用通知，不是你发的消息，默认不列出（用量已计入合计）。
          </Text>
        ) : null}
        {view.hiddenRows > 0 ? (
          <Text size="caption" dimColor>
            另有 {view.hiddenRows} 条更早的消息不在面板里（转录只保留最近 {view.rows.length} 条；命令行报告会列出全部）。
          </Text>
        ) : null}
        {view.source === 'live' ? (
          <Text size="caption" dimColor>
            实时统计中：尚未读取转录文件。
          </Text>
        ) : null}
        <Button key="token-meter-about" plain dimColor label={about ? '收起说明' : '关于这些数字'} onPress={() => toggle(ABOUT)} />
        {about ? (
          <Box flexDirection="column" gap="xs">
            <Text size="caption" dimColor>
              输入：读取对话上下文加上你的新消息的费用。输出：Claude 为回答所做的一切，思考、写作、工具、代理和顾问。
            </Text>
            <Text size="caption" dimColor>
              人民币是按 API 标价折算的等价费用，仅供比较；订阅不会实际收取。汇率见「关于这些数字」。
            </Text>
            <Text size="caption" dimColor>
              忙闲时的节假日来自 holiday-cn（MIT、免密钥、按国务院公告转录），已收录 {HOLIDAY_FIRST_YEAR}–{HOLIDAY_LAST_YEAR} 年。
            </Text>
            <Text size="caption" dimColor>
              超过该年份面板会提示，可用 node plugins/token-meter/scripts/fetch-holidays.mjs 刷新。
            </Text>
            <Text size="caption" dimColor>
              {weeklyNote(calib, now)}
            </Text>
            <Text size="caption" dimColor>
              当用量统计看不到的东西也在使用你的账户时，估算会偏高：claude.ai、手机、另一台电脑，或这台电脑上尚未加载此版本用量统计的对话（在那里运行 /reload-plugins）。每条消息实测的变化在其详情中。
            </Text>
            <Text size="caption" dimColor>
              每周限额按对话拆分你的一周：本对话、这台电脑上运行此版本用量统计的其他每个对话（按标题），以及未知——读数移动了但没有任何对话能解释的部分：未加载此版本的其他对话（在那里运行 /reload-plugins）、claude.ai、手机、另一台电脑。估算就绪前，改为列出每个对话本周的金额。
            </Text>
            {view.estimatedRequests ? (
              <Text size="caption" dimColor>
                ≈ {view.estimatedRequests} 次代理请求在转录中的输出计数不完整：其输出为估算值，可能偏低。
              </Text>
            ) : null}
          </Box>
        ) : null}
      </Box>
    )

    return (
      <Box flexDirection="column">
        {tabs}
        {demo ? (
          <Box key="demo" flexDirection="row" gap="sm" marginBottom="sm">
            <Text size="caption" weight="medium" color="suggestion">
              示例数据
            </Text>
            <Text size="caption" dimColor>
              再次输入 /token-meter demo 显示本对话
            </Text>
          </Box>
        ) : null}
        {priceBar}
        {session}
        {filter}
        {weekly}
        {cache}
        {chart}
        <Box key="messages-label" flexDirection="column" gap="xs" marginTop="lg">
          <Box flexDirection="row" justifyContent="space-between" alignItems="center" gap="sm">
            <Text size="caption" weight="medium" dimColor>
              消息 · 最新的在前
            </Text>
            <Box flexDirection="row" gap="xs">
              <Button key="msg-machine" plain dimColor={!msgMachine} label={msgMachine ? '[含后台通知]' : '含后台通知'} onPress={() => setMsg({ msgMachine: !msgMachine })} />
            </Box>
          </Box>
          <Box flexDirection="row" justifyContent="space-between" alignItems="center" gap="sm">
            <Text size="caption" dimColor tabular>
              列出 {listed.length} 条 · {listScopeName(msgTime, pickedName)}
            </Text>
            <Text size="caption" dimColor tabular>
              {pages > 1 ? `第 ${page + 1} / ${pages} 页` : ''}
            </Text>
          </Box>
          <Box flexDirection="row" gap="xs" alignItems="center">
            <Text size="caption" dimColor>
              列表时间
            </Text>
            {([
              ['today', '今天'],
              ['yesterday', '昨天'],
              ['week', '近 7 天'],
              ['all', '全部'],
              ['picked', '按日历'],
            ] as const).map(([k, name]) => (
              <Button key={`msg-t-${k}`} plain dimColor={msgTime !== k} label={msgTime === k ? `[${name}]` : name} onPress={() => setMsg({ msgTime: k })} />
            ))}
          </Box>
        </Box>
        {rowNodes}
        {pages > 1 ? (
          <Box key="msg-pager" flexDirection="row" alignItems="center" gap="sm" marginTop="lg">
            {page > 0 ? <Button key="msg-page-prev" plain dimColor label="‹ 上一页" onPress={() => setMsg({ msgPage: page - 1 })} /> : null}
            <Text size="caption" dimColor tabular>
              第 {page + 1} / {pages} 页 · 共 {listed.length} 条消息
            </Text>
            {page < pages - 1 ? <Button key="msg-page-next" plain dimColor label="下一页 ›" onPress={() => setMsg({ msgPage: page + 1 })} /> : null}
          </Box>
        ) : null}
        {notes}
      </Box>
    )
  })

  // ---------------------------------------------------------------- the band above the prompt

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)
    const ui = await read($, UI)
    if (ui.bandHidden) return next(e)
    const view = await read($, VIEW)
    if (!view || !view.rows.length) return next(e)
    await read($, TICK)
    const now = await $.clock.now()
    const { Box, Text, Button } = $.ui.resolve(e)
    const ttl = view.ttl
    const est = estimateNext(reqOfLastMain(view.lastMain, ttl), now, ttl, priceActive, view.compactedAt)
    const last = [...view.rows].reverse().find(r => r.origin !== 'background')
    let line: string
    let warn = false
    if (e.props.isWorking && last && last.open) {
      const n = last.mainReqs + last.agentReqs
      line = `● 本条消息截至目前：输入 ${fmtMoney(last.you)} · 输出 ${fmtMoney(last.claude)} · ${n} 次请求`
    } else if (est.state === 'cold') {
      warn = true
      line = `▲ 缓存已于 ${fmtDuration(est.idleMs - ttlMs(ttl))}前过期：下一条消息将重写 ${fmtTokens(est.contextTokens)} tokens ≈ ${fmtMoney(est.coldUsd)}（热缓存：${fmtMoney(est.warmUsd)}）`
    } else if (est.state === 'compacted') {
      line = '↺ 对话已压缩：你的下一条消息将根据摘要重建缓存'
    } else if (est.state === 'warm') {
      line = `◷ 缓存有效，还剩 ${fmtDuration(est.msLeft)} · 下一条消息约 ${fmtMoney(est.warmUsd)} 重读 ${fmtTokens(est.contextTokens)}${last ? ` · 上一条：输入 ${fmtMoney(last.you)}，输出 ${last.estimated ? '≈' : ''}${fmtMoney(last.claude)}` : ''}`
    } else {
      return next(e)
    }
    const below = await next(e)
    const hide = async (): Promise<void> => {
      await update($, UI, u => ({ ...u, bandHidden: true }))
      $.ui.toast(HIDE_HINT, { timeoutMs: 8_000 })
    }
    return (
      <Box flexDirection="column">
        {below}
        <Box flexDirection="row" alignItems="center" justifyContent="space-between" gap="md" paddingX="sm">
          <Box flexDirection="row" flexGrow={1} flexShrink={1} minWidth={0}>
            {warn ? (
              <Text color="warning" wrap="truncate-end">
                {line}
              </Text>
            ) : (
              <Text dimColor wrap="truncate-end">
                {line}
              </Text>
            )}
          </Box>
          <Box flexDirection="row" alignItems="center" gap="sm" flexShrink={0}>
            <Button key="token-meter-open" plain label="用量" onPress={() => $.ui.open({ id: PANE, title: TITLE })} />
            <Button key="token-meter-hide" plain label="隐藏" onPress={hide} />
          </Box>
        </Box>
      </Box>
    )
  })
}
