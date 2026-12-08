// Folds every session in a local directory tree (including worktrees) into one workspace view.
//
// Node only: it reads each session's transcript through cli/sessions.ts, which
// the mod's own runtime cannot do for files this large. The mod runs
// scripts/workspace.ts (a separate process) and draws the JSON it prints.
//
// Two rules keep the figures honest:
//
//   * A resumed or forked copy repeats its parent's requests inside its file.
//     Requests are deduplicated across files, oldest file first, so the
//     workspace totals count each API request once. A copy's own row keeps only
//     what it added, and is marked `copy`.
//   * Money is bucketed by the local hour a request was recorded in. The
//     pane's calendar and hour band then add up the hours they select, over the
//     whole workspace, without keeping every request in memory.

import type { WorkspaceBucket, WorkspaceSession, WorkspaceView } from '../types/index.d.ts'
import type { SessionFile } from '../cli/sessions.ts'
import { loadSession } from '../cli/sessions.ts'
import type { PlanKey } from './plan.ts'
import { priceActive, setActivePlan } from './plan.ts'
import type { ParsedTranscript } from './transcript.ts'
import { analyzeSession, requestCost, totalTokens } from './usage.ts'

export type WorkspaceOptions = {
  /** The price table the money is converted with. */
  plan: PlanKey
  /** The project folder's slug (Claude Code's name for the directory). */
  dir: string
  /** For tests: build time, else now. */
  now?: number
}

const pad2 = (n: number): string => String(n).padStart(2, '0')

/** The local hour a timestamp falls in, as `YYYY-MM-DDTHH`. */
export function hourKey(at: number): string {
  const d = new Date(at)
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}`
}

function titleOf(parsed: ParsedTranscript): string {
  const raw = parsed.title ?? parsed.exchanges[0]?.prompt ?? '（空）'
  return String(raw).replace(/\s+/g, ' ').trim().slice(0, 160) || '（空）'
}

/**
 * `files` oldest first is not assumed: the order is worked out here, because a
 * copy is created after its original and must not claim the shared requests.
 */
export function aggregateWorkspace(files: readonly SessionFile[], opts: WorkspaceOptions): WorkspaceView {
  setActivePlan(opts.plan)
  const seen = new Set<string>()
  const sessions: WorkspaceSession[] = []
  const born = (f: SessionFile): number => (f.birthtimeMs > 0 ? f.birthtimeMs : f.mtimeMs)
  const ordered = [...files].sort((a, b) => born(a) - born(b) || a.mtimeMs - b.mtimeMs || a.id.localeCompare(b.id))

  for (const file of ordered) {
    let parsed: ParsedTranscript
    try {
      parsed = loadSession(file).parsed
    } catch {
      // A transcript that vanished or cannot be read is not the workspace's problem.
      continue
    }
    const ttl = parsed.ttl ?? '1h'
    const report = analyzeSession(parsed.exchanges, { price: priceActive, ttl }, parsed.preamble)
    const buckets = new Map<string, WorkspaceBucket>()
    let total = 0
    let count = 0
    let own = 0
    let messages = 0

    const bump = (at: number, usd: number, tokens: number, you: number, claude: number, msgs: number): void => {
      const k = hourKey(at)
      let b = buckets.get(k)
      if (!b) {
        b = { k, usd: 0, you: 0, claude: 0, tokens: 0, msgs: 0 }
        buckets.set(k, b)
      }
      b.usd += usd
      b.you += you
      b.claude += claude
      b.tokens += tokens
      b.msgs += msgs
      total += usd
    }

    // Requests before the first message: no row of their own, but part of the
    // session's spend (the same rule the CLI's list uses).
    for (const q of parsed.preamble) {
      count += 1
      if (seen.has(q.key)) continue
      seen.add(q.key)
      own += 1
      const usd = requestCost(q, priceActive, ttl)
      const you = requestCost(q, priceActive, ttl, 'input')
      bump(q.at, usd, totalTokens(q.tokens), you, usd - you, 0)
    }

    for (const rep of report.reports) {
      let fresh = 0
      for (const q of rep.ex.reqs) {
        count += 1
        if (seen.has(q.key)) continue
        seen.add(q.key)
        own += 1
        fresh += 1
        const usd = requestCost(q, priceActive, ttl)
        const you = requestCost(q, priceActive, ttl, 'input')
        bump(q.at, usd, totalTokens(q.tokens), you, usd - you, 0)
      }
      // A message counts where it started. Its requests may straddle an hour,
      // so the spend above and this count can land in different buckets; the
      // filter adds both separately, and neither is lost.
      if (fresh > 0) {
        messages += 1
        bump(rep.ex.at, 0, 0, 0, 0, 1)
      }
    }

    // A file with nothing of its own (fully repeated, or empty) would only be
    // a blank row: leave it out of the list, its requests already counted.
    if (messages === 0 && total === 0) continue

    sessions.push({
      id: file.id,
      title: titleOf(parsed),
      last: parsed.lastAt ?? file.mtimeMs,
      msgs: messages,
      usd: total,
      tokens: [...buckets.values()].reduce((s, b) => s + b.tokens, 0),
      ...(count > 0 && own < count ? { copy: true } : {}),
      buckets: [...buckets.values()].sort((a, b) => a.k.localeCompare(b.k)),
    })
  }

  const totals = { usd: 0, you: 0, claude: 0, tokens: 0, messages: 0, sessions: sessions.length }
  for (const s of sessions) {
    totals.usd += s.usd
    totals.tokens += s.tokens
    totals.messages += s.msgs
    for (const b of s.buckets) {
      totals.you += b.you
      totals.claude += b.claude
    }
  }

  return {
    dir: opts.dir,
    scope: 'tree',
    plan: opts.plan,
    builtAt: opts.now ?? Date.now(),
    sessions,
    totals,
  }
}
