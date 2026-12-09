// Which price table the pane converts tokens with.
//
// The meter's own unit stays the US dollar (every API publishes dollars per
// million tokens, and the weekly-limit calibration is in Claude dollars). A
// plan only decides which table a request's token counts are poured into:
//
//   deepseek-*   DeepSeek V4.1 Flash / V4 Pro, peak/off-peak, cache hit/miss
//   claude       Anthropic's own list prices for the model that actually ran
//   claude-*-*   Anthropic's card for one fixed Claude model
//   openai-*     OpenAI / ChatGPT fixed cards (GPT-6 / 5.6 / 5.5 / 5.2)
//   kimi-*       Moonshot Kimi fixed cards (K3 / K2)
//   minimax-*    MiniMax fixed cards (M4 / M3.1 / M3 / M2)
//   glm-*        Zhipu GLM fixed cards (GLM-5.3 / 5 / 4.7)
//
// A fixed card ignores the model that ran: it answers "what would this
// conversation have cost on X?". Claude's own prices are what the plan limits
// are measured against, so the weekly share keeps calling `priceFor` directly
// no matter what is selected here: switching plans changes what a message
// *would* have cost elsewhere, never how much of the subscription it used.

import type { Pricer } from './usage.ts'
import type { DeepSeekTier } from './pricing.ts'
import { deepseekRates, priceFor, vendorRates } from './pricing.ts'

/**
 * The id of one price table. New vendors get a prefix; `isPlanKey` still
 * checks the actual catalog at runtime, so a stale saved id is never trusted.
 */
export type PlanKey =
  | 'deepseek-flash' | 'deepseek-pro' | 'claude'
  | `claude-${string}` | `openai-${string}` | `kimi-${string}` | `minimax-${string}` | `glm-${string}`

/** The vendor line above the model: pick a vendor first, then one of its models. */
export type Vendor = 'deepseek' | 'openai' | 'claude' | 'kimi' | 'minimax' | 'glm'

/** DeepSeek first: it is what most chats here run on. */
export const DEFAULT_PLAN: PlanKey = 'deepseek-flash'

export const VENDORS: readonly { key: Vendor; name: string; short: string }[] = [
  { key: 'deepseek', name: 'DeepSeek', short: 'DeepSeek' },
  { key: 'openai', name: 'OpenAI · ChatGPT', short: 'ChatGPT' },
  { key: 'claude', name: 'Anthropic · Claude', short: 'Claude' },
  { key: 'kimi', name: 'Moonshot · Kimi', short: 'Kimi' },
  { key: 'minimax', name: 'MiniMax', short: 'MiniMax' },
  { key: 'glm', name: '智谱 · GLM', short: 'GLM' },
]

export const PLANS: readonly { key: PlanKey; vendor: Vendor; name: string; short: string; note: string }[] = [
  // DeepSeek: quoted in yuan, with peak/off-peak doubling.
  { key: 'deepseek-flash', vendor: 'deepseek', name: 'DeepSeek V4.1 Flash', short: 'Flash', note: '闲时 1 元 · 忙时 2 元（未命中，每百万 tokens）' },
  { key: 'deepseek-pro', vendor: 'deepseek', name: 'DeepSeek V4 Pro', short: 'Pro', note: '闲时 4.5 元 · 忙时 9 元（未命中，每百万 tokens）' },

  // Anthropic: the first entry prices whatever model the chat actually ran;
  // the rest pin one Claude model, using the same table as `priceFor`.
  { key: 'claude', vendor: 'claude', name: 'Claude 原价（实际模型）', short: '实际模型', note: '按实际运行的模型，Anthropic 标价' },
  { key: 'claude-opus-5-5', vendor: 'claude', name: 'Claude Opus 5.5', short: 'Opus 5.5', note: '$4 / $20 每百万 tokens' },
  { key: 'claude-sonnet-5-5', vendor: 'claude', name: 'Claude Sonnet 5.5', short: 'Sonnet 5.5', note: '$2 / $10 每百万 tokens' },
  { key: 'claude-haiku-5-5', vendor: 'claude', name: 'Claude Haiku 5.5', short: 'Haiku 5.5', note: '$0.1 / $0.5 每百万 tokens' },
  { key: 'claude-fable-5-2', vendor: 'claude', name: 'Claude Fable 5.2', short: 'Fable 5.2', note: '$8 / $40 每百万 tokens' },
  { key: 'claude-mythos-5-2', vendor: 'claude', name: 'Claude Mythos 5.2', short: 'Mythos 5.2', note: '$8 / $40 每百万 tokens' },

  // OpenAI / ChatGPT: USD per million tokens, official "latest pricing" card.
  { key: 'openai-gpt-6-1-sol', vendor: 'openai', name: 'GPT-6.1 Sol', short: '6.1 Sol', note: '$1 / $5 每百万 tokens' },
  { key: 'openai-gpt-6-astra', vendor: 'openai', name: 'GPT-6 Astra', short: 'Astra', note: '$5 / $25 每百万 tokens' },
  { key: 'openai-gpt-6-1-terra', vendor: 'openai', name: 'GPT-6.1 Terra', short: '6.1 Terra', note: '$0.5 / $2.5 每百万 tokens' },
  { key: 'openai-gpt-6-luna', vendor: 'openai', name: 'GPT-6 Luna', short: 'Luna', note: '$0.05 / $0.25 每百万 tokens' },
  { key: 'openai-gpt-5-6-sol', vendor: 'openai', name: 'GPT-5.6 Sol', short: '5.6 Sol', note: '$2.5 / $15 每百万 tokens' },
  { key: 'openai-gpt-5-5', vendor: 'openai', name: 'GPT-5.5', short: '5.5', note: '$2.5 / $15 每百万 tokens' },
  { key: 'openai-gpt-5-5-pro', vendor: 'openai', name: 'GPT-5.5 Pro', short: '5.5 Pro', note: '$15 / $90 每百万 tokens' },
  { key: 'openai-gpt-5-2', vendor: 'openai', name: 'GPT-5.2', short: '5.2', note: '$0.875 / $7 每百万 tokens' },

  // Moonshot / Kimi: yuan per million tokens. K2 is retired end of 2026-12.
  { key: 'kimi-k3-1-pro', vendor: 'kimi', name: 'Kimi K3.1 Pro', short: 'K3.1 Pro', note: '¥13 / ¥68 每百万 tokens' },
  { key: 'kimi-k3', vendor: 'kimi', name: 'Kimi K3', short: 'K3', note: '¥20 / ¥100 每百万 tokens' },
  { key: 'kimi-k3-1-pro-highspeed', vendor: 'kimi', name: 'Kimi K3.1 Pro 高速', short: 'K3.1 高速', note: '¥26 / ¥136 每百万 tokens' },
  { key: 'kimi-k2-7-code', vendor: 'kimi', name: 'Kimi K2.7 Code', short: 'K2.7 Code', note: '¥6.5 / ¥27 每百万 tokens · 即将下线' },
  { key: 'kimi-k2-6', vendor: 'kimi', name: 'Kimi K2.6', short: 'K2.6', note: '¥6.5 / ¥27 每百万 tokens · 即将下线' },

  // MiniMax: yuan per million tokens. M3 uses its permanent half-price tier.
  { key: 'minimax-m4', vendor: 'minimax', name: 'MiniMax M4', short: 'M4', note: '¥5 / ¥20 每百万 tokens' },
  { key: 'minimax-m3-1-flash', vendor: 'minimax', name: 'MiniMax M3.1 Flash', short: 'M3.1 Flash', note: '¥1 / ¥4 每百万 tokens' },
  { key: 'minimax-m3', vendor: 'minimax', name: 'MiniMax M3', short: 'M3', note: '¥2.1 / ¥8.4 每百万 tokens' },
  { key: 'minimax-m2', vendor: 'minimax', name: 'MiniMax M2', short: 'M2', note: '¥2.1 / ¥8.4 每百万 tokens · 历史型号' },

  // Zhipu / GLM: yuan per million tokens. Cards with a long-prompt tier use
  // the <=32K bracket; cache reads are a fraction of input, writes are billed
  // as ordinary input (GLM charges no separate cache-write fee).
  { key: 'glm-5-3', vendor: 'glm', name: 'GLM-5.3', short: '5.3', note: '¥8 / ¥28 每百万 tokens · 缓存命中 ¥2' },
  { key: 'glm-5-2', vendor: 'glm', name: 'GLM-5.2', short: '5.2', note: '¥8 / ¥28 每百万 tokens · 缓存命中 ¥2' },
  { key: 'glm-5-1', vendor: 'glm', name: 'GLM-5.1', short: '5.1', note: '¥6 / ¥24 每百万 tokens（≤32K）· 缓存命中 ¥1.3' },
  { key: 'glm-5-turbo', vendor: 'glm', name: 'GLM-5 Turbo', short: '5 Turbo', note: '¥5 / ¥22 每百万 tokens（≤32K）· 缓存命中 ¥1.2' },
  { key: 'glm-5', vendor: 'glm', name: 'GLM-5', short: '5', note: '¥4 / ¥18 每百万 tokens（≤32K）· 缓存命中 ¥1' },
  { key: 'glm-5-3-flash', vendor: 'glm', name: 'GLM-5.3 Flash', short: '5.3 Flash', note: '¥0.8 / ¥2.8 每百万 tokens · 缓存命中 ¥0.23' },
  { key: 'glm-4-7', vendor: 'glm', name: 'GLM-4.7', short: '4.7', note: '¥2 / ¥8 每百万 tokens（≤32K，短输出）· 缓存命中 ¥0.4' },
]

/** The vendor a plan belongs to. */
export function vendorOf(key: PlanKey): Vendor {
  return PLANS.find(p => p.key === key)?.vendor ?? 'deepseek'
}

/** The models a vendor offers. */
export function plansOf(vendor: Vendor): readonly (typeof PLANS)[number][] {
  return PLANS.filter(p => p.vendor === vendor)
}

/** The plan a vendor starts on when it is picked. */
export function defaultPlanOf(vendor: Vendor): PlanKey {
  return plansOf(vendor)[0]!.key
}

export function isPlanKey(v: unknown): v is PlanKey {
  return typeof v === 'string' && PLANS.some(p => p.key === v)
}

export function planName(key: PlanKey): string {
  return PLANS.find(p => p.key === key)?.name ?? key
}

function tierOf(key: PlanKey): DeepSeekTier | undefined {
  if (key === 'deepseek-flash') return 'flash'
  if (key === 'deepseek-pro') return 'pro'
  return undefined
}

/**
 * A pricer for one plan. A request with no `at` is priced for now: live rows
 * and estimates carry their own time, and a missing one can only be "now".
 */
export function pricerOf(plan: PlanKey): Pricer {
  const tier = tierOf(plan)
  if (tier) return (_model, q) => deepseekRates(tier, q?.at ?? Date.now())
  // A fixed card from another vendor: ignore the model that actually ran.
  const card = vendorRates(plan)
  if (card) return () => card
  // A fixed Claude model, priced from the same table as `priceFor` (fast mode,
  // long prompts and inference region still apply), but pinned to this model.
  if (plan.startsWith('claude-')) return (_model, q) => priceFor(plan, q)
  return priceFor
}

const CACHE = new Map<PlanKey, Pricer>()

/** The same, kept: the view builds hundreds of rows per rebuild. */
export function pricerCached(plan: PlanKey): Pricer {
  let p = CACHE.get(plan)
  if (!p) {
    p = pricerOf(plan)
    CACHE.set(plan, p)
  }
  return p
}

// ---------------------------------------------------------------- the selected plan
//
// A module variable rather than an argument threaded through every call: the
// mod renders one chat at a time on one thread, and the view is rebuilt through
// `setActivePlan` whenever the selection changes. `lib/view.ts` reads `active()`
// for each row; the weekly calibration never does.

let active: PlanKey = DEFAULT_PLAN

export function activePlan(): PlanKey {
  return active
}

/** Returns true when the plan actually changed (the caller then rebuilds the view). */
export function setActivePlan(plan: PlanKey): boolean {
  if (plan === active) return false
  active = plan
  return true
}

/** Prices a request under the selected plan. */
export function priceActive(model: string, q?: Parameters<Pricer>[1]): ReturnType<Pricer> {
  return pricerCached(active)(model, q)
}
