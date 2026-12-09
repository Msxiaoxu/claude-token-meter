// Anthropic first-party list prices, US dollars per million tokens, for turning
// token counts into API-equivalent money. On a Claude subscription nobody pays
// these: they are a common scale for comparing messages, nothing more.
//
// The meter counts in these dollars throughout (the weekly-limit calibration is
// built from them), and `lib/money.ts` converts once, for display. DeepSeek
// prints its card in yuan, so those numbers go through `fromCny` on the way in
// and come back out as the exact figures on DeepSeek's page.
//
// Source: https://platform.claude.com/docs/en/about-claude/pricing (fetched
// 2026-11-16) and the fast-mode page. Cache writes are 1.25x input (5-minute
// lifetime) and 2x input (1-hour) on every model; cache reads are 0.1x input
// except where a row says otherwise (0.05x on Opus 5.5 and Sonnet 5.5, 0.025x
// on Fable/Mythos 5.1 and 5.2). Fast-mode cache rates apply the same
// multipliers to the fast card, as Claude Code's own cost table does.
// The cost formula follows Claude Code 2.1.321's own: writes with no lifetime
// split are priced at the 5-minute rate, inference_geo "us" adds 10%, and each
// web search adds $0.01.

import { fromCny } from './money.ts'
import type { PricedRates, PriceQuery, Rates } from './usage.ts'
import { isCnHoliday } from './holidays.ts'
export { holidayDataCovers, HOLIDAY_FIRST_YEAR, HOLIDAY_LAST_YEAR, HOLIDAY_PAPERS, HOLIDAY_SOURCE, CN_MAKEUP_WORKDAYS } from './holidays.ts'

type Entry = {
  /** The model id, normalized (see normalizeModel). */
  id: string
  label: string
  rates: Rates
  /** Fast-mode card (usage.speed === "fast"). */
  fast?: Rates
  /** The card for prompts past `over` tokens (input + cache reads + cache writes). */
  long?: { over: number; rates: Rates }
}

/** Writes at 1.25x / 2x input; reads at `readX` times input. */
function card(input: number, output: number, readX = 0.1): Rates {
  return { input, output, cacheWrite5m: input * 1.25, cacheWrite1h: input * 2, cacheRead: round(input * readX) }
}

function round(x: number): number {
  // Fine enough that a yuan figure divided by the rate and multiplied back lands
  // on the figure DeepSeek printed, to the fen.
  return Math.round(x * 1e9) / 1e9
}

const TABLE: Entry[] = [
  { id: 'claude-fable-5-2', label: 'Fable 5.2', rates: card(8, 40, 0.025), fast: card(16, 80, 0.025) },
  { id: 'claude-mythos-5-2', label: 'Mythos 5.2', rates: card(8, 40, 0.025), fast: card(16, 80, 0.025) },
  { id: 'claude-fable-5-1', label: 'Fable 5.1', rates: card(10, 50, 0.025) },
  { id: 'claude-mythos-5-1', label: 'Mythos 5.1', rates: card(10, 50, 0.025) },
  { id: 'claude-fable-5', label: 'Fable 5', rates: card(10, 50) },
  { id: 'claude-mythos-5', label: 'Mythos 5', rates: card(10, 50) },
  { id: 'claude-opus-5-5', label: 'Opus 5.5', rates: card(4, 20, 0.05), fast: card(8, 40, 0.05) },
  { id: 'claude-opus-5', label: 'Opus 5', rates: card(5, 25), fast: card(10, 50) },
  { id: 'claude-opus-4-8', label: 'Opus 4.8', rates: card(5, 25), fast: card(10, 50) },
  // Fast mode on 4.6 / 4.7 is gone; Claude Code still prices old fast rows at this legacy card.
  { id: 'claude-opus-4-7', label: 'Opus 4.7', rates: card(5, 25), fast: card(30, 150) },
  { id: 'claude-opus-4-6', label: 'Opus 4.6', rates: card(5, 25), fast: card(30, 150) },
  { id: 'claude-opus-4-5', label: 'Opus 4.5', rates: card(5, 25) },
  { id: 'claude-opus-4-1', label: 'Opus 4.1', rates: card(15, 75) },
  { id: 'claude-opus-4', label: 'Opus 4', rates: card(15, 75) },
  { id: 'claude-3-opus', label: 'Opus 3', rates: card(15, 75) },
  { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5', rates: card(2, 10, 0.05) },
  { id: 'claude-sonnet-5', label: 'Sonnet 5', rates: card(2, 10) },
  { id: 'claude-sonnet-4-6', label: 'Sonnet 4.6', rates: card(3, 15) },
  { id: 'claude-sonnet-4-5', label: 'Sonnet 4.5', rates: card(3, 15) },
  { id: 'claude-sonnet-4', label: 'Sonnet 4', rates: card(3, 15) },
  { id: 'claude-3-7-sonnet', label: 'Sonnet 3.7', rates: card(3, 15) },
  { id: 'claude-3-5-sonnet', label: 'Sonnet 3.5', rates: card(3, 15) },
  { id: 'claude-haiku-5-5', label: 'Haiku 5.5', rates: card(0.1, 0.5), long: { over: 100_000, rates: card(0.5, 2.5) } },
  { id: 'claude-haiku-4-5', label: 'Haiku 4.5', rates: card(1, 5) },
  { id: 'claude-3-5-haiku', label: 'Haiku 3.5', rates: card(0.8, 4) },
  { id: 'claude-3-haiku', label: 'Haiku 3', rates: card(0.25, 1.25) },
]

const BY_ID = new Map(TABLE.map(e => [e.id, e]))

// ---------------------------------------------- other vendors (fixed cards)
//
// The pane can also price a chat *as if* it had run on another vendor's model.
// Unlike `priceFor` these cards ignore the model that actually ran: every
// request in the transcript is poured into one fixed rate. That is the whole
// point of the vendor/model switch — "what would this conversation have cost
// on X?" — and it is why token counts never change when the plan changes.
//
// Figures are USD per million tokens internally. Kimi, MiniMax and GLM publish
// in yuan, so their numbers go through fromCny() just like DeepSeek's, and the
// pane converts the result back with the same pinned rate.
//
// Sources, fetched 2026-12-09:
//   OpenAI  https://developers.openai.com/zh-Hans/api/docs/pricing — the
//           "latest pricing" table. Its 30-minute / 12-hour cache writes map
//           to the meter's 5m / 1h write slots. Third-party aggregators still
//           show the pre-cut list prices (roughly double these).
//   Kimi    https://platform.moonshot.cn/docs/pricing/chat-k27-code — K3 and
//           K2 tables, in yuan. K2 is retired at the end of 2026-12.
//   MiniMax https://platform.minimax.cn/docs/pricing/overview — M4, M3.1-Flash
//           and the historical M3 / M2 cards, in yuan. M3 quotes its permanent
//           half-price tier for prompts of at most 512k input tokens.
//   GLM     https://open.bigmodel.cn/pricing plus the published MaaS reseller
//           card (doc.yunxin.163.com/maas-api/concept/DU1Nzk4Nzk) — GLM-5.3,
//           5.2, 5.1, 5 Turbo, 5, 5.3 Flash and 4.7, in yuan. Models with a
//           long-prompt tier use the <=32K bracket here; context-cache storage
//           is free, hits are the listed read price, and a write is input.
//
// Where a vendor lists no cache-write price, a write is simply input that
// missed, as DeepSeek bills it: no surcharge.

export type VendorCard = { rates: Rates; label: string }

function fixed(input: number, output: number, read: number, w5 = input, w1 = input): Rates {
  return { input, output, cacheRead: round(read), cacheWrite5m: round(w5), cacheWrite1h: round(w1) }
}

const cny = fromCny

/** Fixed rate cards, keyed by the plan id used in lib/plan.ts. */
export const VENDOR_CARDS: Record<string, VendorCard> = {
  // OpenAI / ChatGPT. USD per million tokens.
  'openai-gpt-6-astra': { label: 'GPT-6 Astra', rates: fixed(5, 25, 0.5, 6.25, 12.5) },
  'openai-gpt-6-1-sol': { label: 'GPT-6.1 Sol', rates: fixed(1, 5, 0.05, 1.25, 2.5) },
  'openai-gpt-6-1-terra': { label: 'GPT-6.1 Terra', rates: fixed(0.5, 2.5, 0.025, 0.625, 1.25) },
  'openai-gpt-6-luna': { label: 'GPT-6 Luna', rates: fixed(0.05, 0.25, 0.005, 0.0625, 0.125) },
  'openai-gpt-5-6-sol': { label: 'GPT-5.6 Sol', rates: fixed(2.5, 15, 0.25, 3.125, 6.25) },
  'openai-gpt-5-5': { label: 'GPT-5.5', rates: fixed(2.5, 15, 0.25) },
  'openai-gpt-5-5-pro': { label: 'GPT-5.5 Pro', rates: fixed(15, 90, 15) },
  'openai-gpt-5-2': { label: 'GPT-5.2', rates: fixed(0.875, 7, 0.0875) },

  // Moonshot / Kimi. Yuan per million tokens, including the 5m / 1h write fees.
  'kimi-k3-1-pro': { label: 'Kimi K3.1 Pro', rates: fixed(cny(13), cny(68), cny(1.3), cny(13), cny(26)) },
  'kimi-k3-1-pro-highspeed': { label: 'Kimi K3.1 Pro 高速', rates: fixed(cny(26), cny(136), cny(1.3), cny(26), cny(52)) },
  'kimi-k3': { label: 'Kimi K3', rates: fixed(cny(20), cny(100), cny(2), cny(20), cny(40)) },
  'kimi-k2-7-code': { label: 'Kimi K2.7 Code', rates: fixed(cny(6.5), cny(27), cny(1.3)) },
  'kimi-k2-6': { label: 'Kimi K2.6', rates: fixed(cny(6.5), cny(27), cny(1.1)) },

  // MiniMax. Yuan per million tokens. Only M2 publishes a separate cache-write
  // fee (1.25x input); the newer cards bill a write as ordinary input.
  'minimax-m4': { label: 'MiniMax M4', rates: fixed(cny(5), cny(20), cny(0.3)) },
  'minimax-m3-1-flash': { label: 'MiniMax M3.1 Flash', rates: fixed(cny(1), cny(4), cny(0.1)) },
  'minimax-m3': { label: 'MiniMax M3', rates: fixed(cny(2.1), cny(8.4), cny(0.42)) },
  'minimax-m2': { label: 'MiniMax M2', rates: fixed(cny(2.1), cny(8.4), cny(0.21), cny(2.625), cny(2.625)) },

  // Zhipu / GLM. Yuan per million tokens. Cache storage is free and a cache
  // write is billed as ordinary input; only cache reads get the hit price.
  'glm-5-3': { label: 'GLM-5.3', rates: fixed(cny(8), cny(28), cny(2)) },
  'glm-5-2': { label: 'GLM-5.2', rates: fixed(cny(8), cny(28), cny(2)) },
  'glm-5-1': { label: 'GLM-5.1', rates: fixed(cny(6), cny(24), cny(1.3)) },
  'glm-5-turbo': { label: 'GLM-5 Turbo', rates: fixed(cny(5), cny(22), cny(1.2)) },
  'glm-5': { label: 'GLM-5', rates: fixed(cny(4), cny(18), cny(1)) },
  'glm-5-3-flash': { label: 'GLM-5.3 Flash', rates: fixed(cny(0.8), cny(2.8), cny(0.23)) },
  'glm-4-7': { label: 'GLM-4.7', rates: fixed(cny(2), cny(8), cny(0.4)) },
}

/** Rates for a fixed-card plan, or undefined when the plan is not one. */
export function vendorRates(key: string): PricedRates | undefined {
  const card = VENDOR_CARDS[key]
  return card ? { ...card.rates, known: true, label: card.label } : undefined
}

/**
 * Model ids a transcript may report for these vendors, mapped to their card.
 * `priceFor` uses this too: a chat run through an Anthropic-compatible endpoint
 * should be priced by its own vendor, not silently as Opus 5.5.
 */
const VENDOR_MODEL_IDS: Record<string, string> = {
  'gpt-6-astra': 'openai-gpt-6-astra',
  'gpt-6.1-sol': 'openai-gpt-6-1-sol',
  'gpt-6.1-terra': 'openai-gpt-6-1-terra',
  'gpt-6-luna': 'openai-gpt-6-luna',
  'gpt-5.6-sol': 'openai-gpt-5-6-sol',
  'gpt-5.5': 'openai-gpt-5-5',
  'gpt-5.5-pro': 'openai-gpt-5-5-pro',
  'gpt-5.2': 'openai-gpt-5-2',
  'kimi-k3.1-pro': 'kimi-k3-1-pro',
  'kimi-k3.1-pro-highspeed': 'kimi-k3-1-pro-highspeed',
  'kimi-k3': 'kimi-k3',
  'kimi-k2.7-code': 'kimi-k2-7-code',
  'kimi-k2.6': 'kimi-k2-6',
  'minimax-m4': 'minimax-m4',
  'minimax-m3.1-flash': 'minimax-m3-1-flash',
  'minimax-m3.1': 'minimax-m3',
  'minimax-m3': 'minimax-m3',
  'minimax-m2': 'minimax-m2',
  'glm-5.3': 'glm-5-3',
  'glm-5.2': 'glm-5-2',
  'glm-5.1': 'glm-5-1',
  'glm-5-turbo': 'glm-5-turbo',
  'glm-5': 'glm-5',
  'glm-5.3-flash': 'glm-5-3-flash',
  'glm-4.7': 'glm-4-7',
}

/** Priced as Opus 5.5 (the default model) when the model is not in the table, and flagged. */
const FALLBACK: Entry = { id: '', label: '未知模型（按 Opus 5.5 计价）', rates: card(4, 20, 0.05) }

/**
 * Reduces a model id to the family id the table is keyed by: drops a "[1m]"
 * tag, provider prefixes (us./eu./global./anthropic.), Bedrock "-v1:0" and
 * Vertex "@date" suffixes, a trailing "-YYYYMMDD" date and Foundry's "-fast",
 * and maps Claude Code's "-0" catalog ids (claude-opus-4-0).
 */
export function normalizeModel(model: string): { id: string; fast: boolean } {
  let m = model.trim().toLowerCase()
  m = m.replace(/\[[^\]]*\]$/, '')
  m = m.replace(/^(?:us|eu|apac|jp|au|global)\./, '').replace(/^anthropic\./, '')
  m = m.replace(/@.*$/, '')
  m = m.replace(/-v\d+(?::\d+)?$/, '')
  // "-fast" may follow the date suffix (claude-opus-5-5-20260101-fast), so
  // strip it before the date and again after; "-latest" is an API alias.
  let fast = false
  if (m.endsWith('-fast')) {
    fast = true
    m = m.slice(0, -'-fast'.length)
  }
  m = m.replace(/-\d{8}$/, '')
  m = m.replace(/-latest$/, '')
  m = m.replace(/-\d{8}$/, '')
  m = m.replace(/^(claude-(?:opus|sonnet|haiku)-4)-0$/, '$1')
  return { id: m, fast }
}

export function findEntry(model: string): Entry | undefined {
  const { id } = normalizeModel(model)
  const exact = BY_ID.get(id)
  if (exact) return exact
  // A transcript run through a compatible endpoint reports the vendor's own
  // model id; price it by that vendor's card instead of the Claude fallback.
  const cardKey = VENDOR_MODEL_IDS[id]
  if (cardKey) {
    const card = VENDOR_CARDS[cardKey]!
    return { id, label: card.label, rates: card.rates }
  }
  // Aliases a session may report instead of an id.
  if (id === 'opus' || id === 'opusplan') return BY_ID.get('claude-opus-5-5')
  if (id === 'sonnet') return BY_ID.get('claude-sonnet-5-5')
  if (id === 'haiku') return BY_ID.get('claude-haiku-5-5')
  if (id === 'fable') return BY_ID.get('claude-fable-5-2')
  return undefined
}

/** The rates a request is billed at, by model, fast mode, prompt size and inference region. */
export function priceFor(model: string, q: PriceQuery = {}): PricedRates {
  // A chat that runs DeepSeek directly through the Anthropic-compatible API
  // reports DeepSeek ids: price those from DeepSeek's own card, not a fallback.
  const tier = deepseekTierOf(model)
  if (tier) return deepseekRates(tier, q.at ?? Date.now())
  const entry = findEntry(model)
  const e = entry ?? FALLBACK
  const fast = q.fast || normalizeModel(model).fast
  let rates = e.rates
  if (fast && e.fast) rates = e.fast
  else if (e.long && (q.promptTokens ?? 0) > e.long.over) rates = e.long.rates
  if (q.geo === 'us') {
    rates = {
      input: rates.input * 1.1,
      output: rates.output * 1.1,
      cacheRead: rates.cacheRead * 1.1,
      cacheWrite5m: rates.cacheWrite5m * 1.1,
      cacheWrite1h: rates.cacheWrite1h * 1.1,
    }
  }
  return { ...rates, known: entry !== undefined, label: e.label }
}

/** Dollars per web search (usage.server_tool_use.web_search_requests). */
export const WEB_SEARCH_USD = 0.01

/** A short display name for a model id. */
/** A model's display name; one missing from the price table says how it was priced. */
export function modelLabel(model: string): string {
  const tier = deepseekTierOf(model)
  if (tier) return DEEPSEEK_NAMES[tier]
  const e = findEntry(model)
  if (e) return e.label
  return !model || model === 'mixed' ? (model === 'mixed' ? '多个模型' : model) : `${model}（不在价格表中：按 Opus 5.5 计价）`
}

export const PRICES_AS_OF = '2026 年 12 月 9 日'

// ---------------------------------------------------------------- DeepSeek

// DeepSeek's own list prices, in yuan per million tokens, off-peak. Peak is
// exactly double on every line, which is how DeepSeek publishes it. These are
// the numbers printed on the Chinese pricing page — no exchange rate is
// involved, because DeepSeek quotes in yuan in the first place.
//
// Source: https://api-docs.deepseek.com/zh-cn/quick_start/pricing/ (fetched
// 2026-12-02).
//
//                     缓存命中   缓存未命中   输出
//   V4.1 Flash 闲时     0.02       1         4
//   V4.1 Flash 忙时     0.04       2         8
//   V4 Pro     闲时     0.15       4.5      13.5
//   V4 Pro     忙时     0.30       9.0      27.0
//
// Cache hits are billed at the hit rate, everything else reading the prompt
// (cache misses, and the tokens a request writes into the cache) at the miss
// rate. DeepSeek has no separate cache-write charge: a write is simply input
// that missed.
//
// Peak hours are 09:00-12:00 and 14:00-18:00 Beijing time, Monday to Friday,
// excluding Chinese public holidays; every other hour, and whole weekends and
// holidays, are off-peak. In UTC that is 01:00-04:00 and 06:00-10:00, which is
// what `isPeak` tests.

export type DeepSeekTier = 'flash' | 'pro'

const DEEPSEEK: Record<DeepSeekTier, { hit: number; miss: number; out: number }> = {
  // Written as yuan per million tokens, exactly as the page prints them; the
  // conversion is only so the arithmetic has one currency to work in.
  flash: { hit: fromCny(0.02), miss: fromCny(1), out: fromCny(4) },
  pro: { hit: fromCny(0.15), miss: fromCny(4.5), out: fromCny(13.5) },
}

export const DEEPSEEK_NAMES: Record<DeepSeekTier, string> = {
  flash: 'DeepSeek V4.1 Flash',
  pro: 'DeepSeek V4 Pro',
}

/** The version each tier is currently served by, as the pricing page lists it. */
export const DEEPSEEK_VERSIONS: Record<DeepSeekTier, string> = {
  flash: 'V4.1-Flash-1017',
  pro: 'V4-Pro-0813',
}

/** DeepSeek's model ids, for reading a transcript that ran one directly. */
const DEEPSEEK_IDS: Record<string, DeepSeekTier> = {
  'deepseek-flash': 'flash',
  'deepseek-chat': 'flash',
  'deepseek-v4-flash': 'flash',
  'deepseek-v4.1-flash': 'flash',
  'deepseek-v4-flash-vision-exp': 'flash',
  'deepseek-v4-pro': 'pro',
  'deepseek-reasoner': 'pro',
}

// Public holidays now live in lib/holidays.ts. They are regenerated from
// holiday-cn (MIT, no API key, transcribed from the State Council notices) by
// `node plugins/token-meter/scripts/fetch-holidays.mjs`. DeepSeek charges
// off-peak for the whole of every day off, weekends included in the blocks.
// Past the last published year the pane warns instead of silently guessing.

/** The Beijing calendar date of an instant, as YYYY-MM-DD. A bad transcript
 * timestamp falls back to the epoch instead of throwing out of the pricer. */
export function beijingDate(at: number): string {
  if (!Number.isFinite(at)) return '1970-01-01'
  const d = new Date(at + 8 * 3_600_000)
  return Number.isNaN(d.getTime()) ? '1970-01-01' : d.toISOString().slice(0, 10)
}

/** Whether DeepSeek bills this instant at its peak rate. */
export function isPeak(at: number): boolean {
  if (!Number.isFinite(at)) return false
  const d = new Date(at)
  if (Number.isNaN(d.getTime())) return false
  const day = d.getUTCDay()
  if (day === 0 || day === 6) return false
  if (isCnHoliday(beijingDate(at))) return false
  const h = d.getUTCHours()
  return (h >= 1 && h < 4) || (h >= 6 && h < 10)
}

/** When the next peak/off-peak switch happens, and which state begins then. */
export function nextSwitch(at: number): { at: number; peak: boolean } {
  const hour = 3_600_000
  if (!Number.isFinite(at)) return { at: 0, peak: false }
  const now = isPeak(at)
  let t = Math.floor(at / hour) * hour + hour
  // A Spring Festival block plus its weekends can run past 10 days (the 2027
  // one reaches +253h). Scan 20 days so a real switch is always found. If we
  // somehow still cannot find one, keep the current state instead of inventing
  // a flip: the caller shows this as a countdown, and a fabricated `peak` is
  // worse than an honest "no change known".
  for (let i = 0; i < 24 * 20; i++, t += hour) {
    if (isPeak(t) !== now) return { at: t, peak: !now }
  }
  return { at: at + 24 * 20 * hour, peak: now }
}

/** DeepSeek's rates for one request, at `at`: hit/miss input, output, doubled in peak hours. */
export function deepseekRates(tier: DeepSeekTier, at: number): PricedRates {
  const card = DEEPSEEK[tier]
  const peak = isPeak(at)
  const x = peak ? 2 : 1
  const miss = round(card.miss * x)
  return {
    input: miss,
    output: round(card.out * x),
    cacheRead: round(card.hit * x),
    // A cache write is input that missed: billed at the miss rate, no surcharge.
    cacheWrite5m: miss,
    cacheWrite1h: miss,
    known: true,
    label: `${DEEPSEEK_NAMES[tier]} · ${peak ? '忙时' : '闲时'}`,
  }
}

/** The DeepSeek tier a model id belongs to, if it is one. */
export function deepseekTierOf(model: string): DeepSeekTier | undefined {
  const id = normalizeModel(model).id
  return DEEPSEEK_IDS[id]
}

