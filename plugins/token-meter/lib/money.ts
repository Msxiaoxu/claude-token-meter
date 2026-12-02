// Money as the pane shows it: renminbi, from a rate the user can see.
//
// Internally the meter counts in US dollars, because that is the currency of
// the one table everything else is measured against: Anthropic's list prices
// ($ per million tokens), and the weekly-limit calibration built from them.
// DeepSeek quotes in yuan, so its card is converted the other way (`fromCny`)
// and the pane converts the result back — the figure that reaches the screen is
// the number printed on DeepSeek's page, to the fen.
//
// The rate is a constant rather than a live feed: a mod must work offline, and
// a figure that drifts by a few cents is worse than one that is pinned and dated.

/**
 * Yuan per dollar. 6.7079 was the 2026-12-02 central parity rate published by
 * the China Foreign Exchange Trade System; rounded to 6.71. Edit this line to
 * track a different rate, and the date beside it.
 */
export const USD_CNY = 6.71
export const RATE_DATE = '2026-12-02'
export const RATE_NOTE = `1 美元 = ${USD_CNY} 元（${RATE_DATE} 中间价 6.7079）`

/** A dollars-per-million-tokens figure, in yuan. */
export function toCny(usd: number): number {
  return usd * USD_CNY
}

/** A yuan-per-million-tokens figure (DeepSeek's card), in the meter's dollars. */
export function fromCny(yuan: number): number {
  return yuan / USD_CNY
}

/**
 * Yuan, at a precision that fits the amount. DeepSeek's rates are low enough
 * that a whole conversation can cost a few fen, so small sums keep three
 * decimals instead of collapsing to "¥0.00".
 */
export function fmtMoney(usd: number): string {
  const v = toCny(usd)
  if (!Number.isFinite(v) || v <= 0) return '¥0'
  if (v < 0.001) return '<¥0.001'
  if (v < 1) return `¥${v.toFixed(3)}`
  if (v < 10) return `¥${v.toFixed(2)}`
  if (v < 1000) return `¥${v.toFixed(1)}`
  return `¥${Math.round(v).toLocaleString('zh-CN')}`
}

/** Yuan with a fixed number of decimals, for columns that must line up. */
export function fmtMoneyFixed(usd: number, digits = 3): string {
  const v = toCny(usd)
  if (!Number.isFinite(v) || v <= 0) return `¥${(0).toFixed(digits)}`
  return `¥${v.toFixed(digits)}`
}

/**
 * Tokens in millions: the unit the price cards are quoted in, so "1.92M" reads
 * straight against "1 元 / 百万 tokens" without the reader doing the division.
 */
export function fmtMillion(t: number): string {
  if (!Number.isFinite(t) || t <= 0) return '0M'
  const m = t / 1_000_000
  if (m < 0.01) return '<0.01M'
  if (m < 10) return `${m.toFixed(2)}M`
  if (m < 100) return `${m.toFixed(1)}M`
  return `${Math.round(m)}M`
}
