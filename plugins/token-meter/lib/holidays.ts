// Chinese public holidays, used only to decide DeepSeek's peak/off-peak rate.
//
// The data comes from holiday-cn (MIT, no API key, no account), which transcribes
// the State Council's annual 节假日安排 notices into static JSON:
//   https://github.com/NateScarlet/holiday-cn
//   https://cdn.jsdelivr.net/gh/NateScarlet/holiday-cn@master/<year>.json
//
// It is baked in as a static table rather than fetched per call: `isPeak` is a
// synchronous pure function on the pricing hot path, driven by the transcript
// reader, the CLI report and the Node summarizer subprocess. None of those can
// await a network request, and this machine's proxy is often unavailable.
// Refresh instead with:
//   node plugins/token-meter/scripts/fetch-holidays.mjs
//
// Semantics of the upstream `isOffDay` flag:
//   true  — a day off (a holiday, or a weekend inside a holiday block).
//           DeepSeek bills the whole day off-peak.
//   false — a 调休补班日, a weekend turned into a workday by the State Council.
//           DeepSeek keys peak hours off the calendar weekday, not the rota,
//           so these stay ordinary weekends here. Kept only so the table can
//           be checked against the notice.
//
// The State Council publishes one year ahead; 2028+ is not out yet (the CDN
// returns 404), and the loaded table starts at 2024. `holidayDataCovers`
// checks BOTH ends so the pane warns rather than silently doubling a holiday
// it does not know — whether that date is in an old transcript or a future one.
// The bounds are generated from the years actually fetched, never hardcoded.

export const HOLIDAY_SOURCE = {
  name: 'holiday-cn',
  repo: 'https://github.com/NateScarlet/holiday-cn',
  cdn: 'https://cdn.jsdelivr.net/gh/NateScarlet/holiday-cn@master',
  license: 'MIT',
  fetched: '2026-12-03',
} as const

// --- BEGIN generated (scripts/fetch-holidays.mjs) ---
/** First year loaded into the table; older dates are not covered. */
export const HOLIDAY_FIRST_YEAR = 2024

/** Last year the State Council has published and that is included below. */
export const HOLIDAY_LAST_YEAR = 2027

/** The State Council notices the data was transcribed from. */
export const HOLIDAY_PAPERS: readonly string[] = [
  'https://www.gov.cn/zhengce/zhengceku/202310/content_6911528.htm',
  'https://www.gov.cn/zhengce/zhengceku/202411/content_6986383.htm',
  'https://www.gov.cn/zhengce/zhengceku/202511/content_7047091.htm',
  'https://www.gov.cn/zhengce/zhengceku/202611/content_7085102.htm',
]

/** isOffDay: true — days off, billed off-peak all day. */
const OFF_DAYS: readonly string[] = [
  '2024-01-01', '2024-02-10', '2024-02-11', '2024-02-12', '2024-02-13', '2024-02-14', '2024-02-15',
  '2024-02-16', '2024-02-17', '2024-04-04', '2024-04-05', '2024-04-06', '2024-05-01', '2024-05-02',
  '2024-05-03', '2024-05-04', '2024-05-05', '2024-06-10', '2024-09-15', '2024-09-16', '2024-09-17',
  '2024-10-01', '2024-10-02', '2024-10-03', '2024-10-04', '2024-10-05', '2024-10-06', '2024-10-07',
  '2025-01-01', '2025-01-28', '2025-01-29', '2025-01-30', '2025-01-31', '2025-02-01', '2025-02-02',
  '2025-02-03', '2025-02-04', '2025-04-04', '2025-04-05', '2025-04-06', '2025-05-01', '2025-05-02',
  '2025-05-03', '2025-05-04', '2025-05-05', '2025-05-31', '2025-06-01', '2025-06-02', '2025-10-01',
  '2025-10-02', '2025-10-03', '2025-10-04', '2025-10-05', '2025-10-06', '2025-10-07', '2025-10-08',
  '2026-01-01', '2026-01-02', '2026-01-03', '2026-02-15', '2026-02-16', '2026-02-17', '2026-02-18',
  '2026-02-19', '2026-02-20', '2026-02-21', '2026-02-22', '2026-02-23', '2026-04-04', '2026-04-05',
  '2026-04-06', '2026-05-01', '2026-05-02', '2026-05-03', '2026-05-04', '2026-05-05', '2026-06-19',
  '2026-06-20', '2026-06-21', '2026-09-25', '2026-09-26', '2026-09-27', '2026-10-01', '2026-10-02',
  '2026-10-03', '2026-10-04', '2026-10-05', '2026-10-06', '2026-10-07', '2027-01-01', '2027-01-02',
  '2027-01-03', '2027-02-05', '2027-02-06', '2027-02-07', '2027-02-08', '2027-02-09', '2027-02-10',
  '2027-02-11', '2027-02-12', '2027-02-13', '2027-04-03', '2027-04-04', '2027-04-05', '2027-05-01',
  '2027-05-02', '2027-05-03', '2027-05-04', '2027-05-05', '2027-06-09', '2027-09-15', '2027-10-01',
  '2027-10-02', '2027-10-03', '2027-10-04', '2027-10-05', '2027-10-06', '2027-10-07',
]

/** isOffDay: false — 调休补班日 (see the note above: not used by isPeak). */
const MAKEUP_WORKDAYS: readonly string[] = [
  '2024-02-04', '2024-02-18', '2024-04-07', '2024-04-28', '2024-05-11', '2024-09-14', '2024-09-29',
  '2024-10-12', '2025-01-26', '2025-02-08', '2025-04-27', '2025-09-28', '2025-10-11', '2026-01-04',
  '2026-02-14', '2026-02-28', '2026-05-09', '2026-09-20', '2026-10-10', '2027-01-31', '2027-02-14',
  '2027-05-08', '2027-09-26', '2027-10-09',
]
// --- END generated ---

const OFF = new Set(OFF_DAYS)

/** Whether a Beijing calendar date (YYYY-MM-DD) is a Chinese day off. */
export function isCnHoliday(date: string): boolean {
  return OFF.has(date)
}

/** 调休补班日, kept so the table can be checked against the notices. */
export const CN_MAKEUP_WORKDAYS: ReadonlySet<string> = new Set(MAKEUP_WORKDAYS)

/**
 * Whether our holiday table covers this instant. Outside [FIRST, LAST] the
 * State Council rota is unknown to us and the peak/off-peak split is a guess;
 * callers should say so instead of quietly doubling prices. Never throws on a
 * bad transcript timestamp: an unparseable one is simply "not covered".
 */
export function holidayDataCovers(at: number): boolean {
  if (!Number.isFinite(at)) return false
  const d = new Date(at + 8 * 3_600_000)
  if (Number.isNaN(d.getTime())) return false
  const y = d.getUTCFullYear()
  return y >= HOLIDAY_FIRST_YEAR && y <= HOLIDAY_LAST_YEAR
}
