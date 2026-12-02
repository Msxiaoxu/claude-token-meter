// Which price table the pane converts tokens with.
//
// The meter's own unit stays the US dollar (every API publishes dollars per
// million tokens, and the weekly-limit calibration is in Claude dollars). A
// plan only decides which table a request's token counts are poured into:
//
//   deepseek-flash  DeepSeek V4.1 Flash, peak/off-peak and cache-hit/miss
//   deepseek-pro    DeepSeek V4 Pro, same shape
//   claude          Anthropic's own list prices for the model that ran
//
// Claude's own prices are what the plan limits are measured against, so the
// weekly share keeps calling `priceFor` directly no matter what is selected
// here: switching plans changes what a message *would* have cost elsewhere,
// never how much of the subscription it used.

import type { Pricer } from './usage.ts'
import type { DeepSeekTier } from './pricing.ts'
import { deepseekRates, priceFor } from './pricing.ts'

export type PlanKey = 'deepseek-flash' | 'deepseek-pro' | 'claude'

/** DeepSeek first: it is what most chats here run on. */
export const DEFAULT_PLAN: PlanKey = 'deepseek-flash'

export const PLANS: readonly { key: PlanKey; name: string; short: string }[] = [
  { key: 'deepseek-flash', name: 'DeepSeek V4.1 Flash', short: 'Flash' },
  { key: 'deepseek-pro', name: 'DeepSeek V4 Pro', short: 'Pro' },
  { key: 'claude', name: 'Claude 原价', short: 'Claude' },
]

export function isPlanKey(v: unknown): v is PlanKey {
  return v === 'deepseek-flash' || v === 'deepseek-pro' || v === 'claude'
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
  if (!tier) return priceFor
  return (_model, q) => deepseekRates(tier, q?.at ?? Date.now())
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
