// Money as the pane shows it: renminbi, from a rate the user can see.
//
// Every rate in the tables is in US dollars per million tokens (Claude and
// DeepSeek both publish them that way), so costs are computed in dollars and
// turned into yuan here, once, at the edge. The rate is a constant rather than
// a live feed: a mod must work offline, and a figure that drifts by a few cents
// is worse than one that is pinned and dated.

/**
 * Yuan per dollar. 6.7079 was the 2026-12-02 central parity rate published by
 * the China Foreign Exchange Trade System; rounded to 6.71. Edit this line to
 * track a different rate, and the date beside it.
 */
export const USD_CNY = 6.71
export const RATE_DATE = '2026-12-02'
export const RATE_NOTE = `1 美元 = ${USD_CNY} 元（${RATE_DATE} 中间价 6.7079）`

export function toCny(usd: number): number {
  return usd * USD_CNY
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
