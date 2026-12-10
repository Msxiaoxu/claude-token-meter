// The usage meter's state contract: every value the mod keeps in $.state.
// Self-contained on purpose (a contract holds no import or reference).

/**
 * The id of a price table. Mirrors PlanKey in lib/plan.ts without importing
 * it: a saved id is always validated by isPlanKey() before it is used.
 */
export type PricePlanKey =
  | 'deepseek-flash' | 'deepseek-pro' | 'claude'
  | `claude-${string}` | `openai-${string}` | `kimi-${string}` | `minimax-${string}` | `glm-${string}`

/** One request as the pane lists it under an expanded message. */
export type MeterReq = {
  at: number
  kind: 'main' | 'agent' | 'advisor' | 'compact' | 'side'
  model: string
  /** Tokens read from the prompt cache. */
  read: number
  /** Tokens written to the prompt cache. */
  write: number
  /** Input sent without the cache (an advisor run reads the whole conversation this way). */
  uncached?: number
  out: number
  usd: number
  /** An agent's id, or a label for an aggregated line. */
  agent?: string
  /** Requests an aggregated line stands for. */
  count?: number
}

/** One message (an exchange: your message and everything it set off), as drawn. */
export type MeterRow = {
  id: string
  n: number
  at: number
  prompt: string
  /** "human", "task-notification", "queued", ... */
  origin: string
  /** The model that actually ran this exchange (one id, or 'mixed'). */
  model?: string
  /** Counted from live hook data, not yet from the transcript. */
  live?: boolean
  /** The turn is still running. */
  open?: boolean
  /** API-equivalent dollars: your message (the first request's input side), Claude's reply, both. */
  you: number
  claude: number
  total: number
  /**
   * The same exchange at Claude's own list prices, whatever plan the pane
   * shows. The weekly limit is measured in Claude dollars, so the share uses
   * this rather than `total` (a DeepSeek plan would shrink it many times over).
   */
  subUsd: number
  /** Your message's first request: tokens read from the cache, and written to it (with uncached input). */
  youRead: number
  youWrite: number
  /** Output tokens over the exchange. */
  out: number
  /** All tokens over the exchange. */
  tokens: number
  mainReqs: number
  agentReqs: number
  agents: number
  advisorReqs: number
  cache: 'first' | 'warm' | 'partial' | 'cold' | 'reset' | 'none'
  reason?: 'idle' | 'model-switch' | 'compaction' | 'invalidated' | 'shorter'
  idleMs?: number
  /** Delivered into a turn already running (typed while Claude worked): it started no turn of its own. */
  inTurn?: boolean
  /** Some of its requests' output was estimated (the transcript held only a lower bound). */
  estimated?: boolean
  /** Tokens your message wrote again because the cache had lapsed. */
  rewritten: number
  /** Dollars the exchange lost to lapsed caches, everywhere. */
  penalty: number
  /**
   * Later main-thread requests that found the cache lapsed, with why: `idle` is a
   * wait past the cache's lifetime (a question or permission prompt, a long tool).
   */
  midTurn: { idleMs: number; rewritten: number; penalty: number; reason?: 'idle' | 'model-switch' | 'compaction' | 'invalidated' | 'shorter' }[]
  agentCold: { count: number; penalty: number }
  /**
   * The account's plan-limit change from the reading before the message to the
   * end of its turn (live only, account-wide). `since`: when that reading was
   * taken, if well before the message (other use in between is included).
   */
  limits?: { label: string; delta: number; didReset: boolean; now?: number }[]
  limitsSince?: number
  /** Per-request lines, kept for the newest messages only. */
  detail?: MeterReq[]
}

export type MeterTotals = {
  usd: number
  you: number
  claude: number
  penalty: number
  cold: number
  midTurnCold: number
  agentCold: number
  tokens: number
  requests: number
  messages: number
}

/** The last main-thread request: what the next message re-sends, and since when the cache has been idle. */
export type MeterLastMain = {
  at: number
  /** When it was sent: the cache's lifetime runs from there (lib/usage.ts's cacheClock); older views lack it. */
  sentAt?: number
  model: string
  input: number
  read: number
  write: number
  output: number
  fast?: boolean
  geo?: string
}

/** Everything the pane and the band draw. */
export type MeterView = {
  sessionId?: string
  title?: string
  /** Oldest first; capped, the oldest left out. */
  rows: MeterRow[]
  hiddenRows: number
  totals: MeterTotals
  lastMain?: MeterLastMain
  ttl: '5m' | '1h'
  source: 'transcript' | 'live' | 'none'
  note?: string
  builtAt: number
  /** A compaction ran after the last main-thread request: the next message rebuilds from the summary. */
  compactedAt?: number
  /** Requests in the view whose output was estimated (see MeterRow.estimated). */
  estimatedRequests?: number
  /**
   * The session's own spend by the minute, encoded (lib/weekly.ts), for the
   * weekly-share ledger. Only a transcript's view has it; the drawn view does not.
   * Priced at Claude's own list prices whatever plan the pane shows.
   */
  spend?: string
  /** The same minutes priced with the plan currently selected: what the filter adds up. */
  spendActive?: string
  /** The same minutes counted in tokens, encoded as whole numbers (lib/weekly.ts). */
  spendTokens?: string
  /**
   * The price table this view's money was computed with. The pane compares it
   * with the selected plan: a mismatch means the transcript must be read again
   * (reprice), so switching models really moves every figure, old messages too.
   */
  plan?: PricePlanKey
}

/** The weekly-share calibration as last worked out from every chat's ledger (lib/weekly.ts). */
export type WeeklyState = {
  /** Enough data for an estimate. */
  ready: boolean
  /** Weekly percentage points per API-equivalent dollar spent on this computer. */
  pointsPerUsd: number
  /** Weekly points measured, and what the chats here spent over the same stretches. */
  points: number
  usd: number
  /** Spend inside the anchors' brackets: how far the stretches' ends could be off, $. */
  edgeUsd: number
  /** Chats whose spend fell in those stretches. */
  chats: number
  stretches: number
  /** The first and last anchor used. */
  from?: number
  to?: number
  /** The newest weekly reading any chat here saw (`pct` used, the window resetting at `resets`, known at `at`); older entries lack it. */
  latest?: { pct: number; resets: number; at: number }
  /**
   * What each chat here spent this week, by its ledger key, biggest first
   * (lib/weekly.ts's weekByChat): from `since`, the latest reset inside the
   * week, else from `start`, when the window began. `from` is the first minute
   * it spent in. For the weekly section's split by chat.
   */
  week?: { start: number; since?: number; chats: { id: string; title?: string; usd: number; from?: number }[] }
  /**
   * The latest reset inside the week (the reading dropped: the whole limit's, or
   * one model's part, as a Fable reset): when it was first seen, and what was left.
   * The week's split by chat counts from then (`week.since`).
   */
  reset?: { at: number; pct: number }
  /** Points needed before the estimate is shown. */
  minPoints: number
  /** When it was worked out. */
  at: number
}

/** A request seen live (turn.step), before the transcript has it. */
export type LiveReq = {
  key: string
  /** When the request was sent. */
  at: number
  /** When its response had finished. */
  end?: number
  model: string
  input: number
  output: number
  read: number
  write: number
  kind: 'main' | 'agent' | 'compact'
  agentId?: string
  /** Fast mode. */
  fast?: boolean
  /** usage.inference_geo, when not the default. */
  geo?: string
  /** Web searches the request ran (billed per search). */
  webSearches?: number
}

export type LiveExchange = {
  id: string
  at: number
  prompt: string
  origin: string
  open: boolean
  endAt?: number
  reqs: LiveReq[]
  /** Not opened by a turn.start this load heard (background agents' steps, a turn running when the meter loaded): dropped once the transcript is read. */
  partial?: boolean
}

export type LiveState = {
  /** Exchanges seen live since the transcript was last read, oldest first. */
  exchanges: LiveExchange[]
  /**
   * The exchange each agent belongs to: the turn that started or resumed it, as
   * `agent.spawn` was raised, else the one it was first heard in.
   */
  agentHome: Record<string, string>
  /** The exchange that launched or resumed each workflow run, by run id. */
  runHome?: Record<string, string>
  /** Requests the transcript never records (compaction's summary request), shown as rows of their own. */
  extras: LiveReq[]
  /** When the main conversation was last compacted, as heard live. */
  compactedAt?: number
}

export type LimitReadingState = { kind: string; percentUsed: number; resetsAt?: string }

export type LimitLogEntry = {
  /** When the turn started, ms. */
  at: number
  deltas: { label: string; delta: number; didReset: boolean; now?: number }[]
  /** When the "before" reading was taken, when that was well before the turn (0: unknown). */
  since?: number
}

export type MeasureState = {
  rateLimits: LimitReadingState[]
  costUsd?: number
  at: number
}

export type TranscriptRef = { path: string; sessionId: string }

/** One hour of a workspace's spend: the calendar and hour filter read these. */
export type WorkspaceBucket = {
  /** Local `YYYY-MM-DDTHH`: the day the calendar groups by, and the hour the band picks. */
  k: string
  usd: number
  /** The input side: context read plus the new prompt. */
  you: number
  /** The output side: the answer, thinking and tool calls. */
  claude: number
  tokens: number
  /** Messages (exchanges) that started in this hour. */
  msgs: number
}

/** One session inside a workspace, with its own spend by hour. */
export type WorkspaceSession = {
  id: string
  title: string
  /** When it was last active, ms since the epoch. */
  last: number
  /** Messages whose requests no earlier session file already holds. */
  msgs: number
  usd: number
  tokens: number
  /** A resumed or forked copy: its history repeats an earlier file's, so only its own part counts. */
  copy?: boolean
  buckets: WorkspaceBucket[]
}

/**
 * Every session a project directory (a workspace) holds, folded into one
 * profile: totals, per-session spend, and the hours the calendar filters.
 * Built by scripts/workspace.ts, which alone may touch the filesystem.
 */
export type WorkspaceView = {
  /** The root project folder's slug, as Claude Code names it. */
  dir: string
  /** The root folder and all of its subdirectories / git worktrees are included. */
  scope: 'tree'
  /** A readable name for the folder, when the pane could work one out. */
  label?: string
  /** The real local folder path, when Claude knows where this chat runs. */
  path?: string
  plan: PricePlanKey
  builtAt: number
  sessions: WorkspaceSession[]
  totals: { usd: number; you: number; claude: number; tokens: number; messages: number; sessions: number }
}

export type MeterUi = {
  /** Messages whose request list is open, by row id. */
  expanded: string[]
  bandHidden: boolean
  /** No usage line beneath Claude's answers. */
  notesHidden: boolean
  /**
   * Which price table the pane converts tokens with: DeepSeek's (flash or pro,
   * with its peak/off-peak and cache-hit/miss cards), Claude's own list
   * prices for the model that ran, or a fixed card from another vendor.
   * Absent means the DeepSeek default.
   */
  plan?: PricePlanKey
  /** The message just jumped to from the chart, by row id: its column and row stay lit for a few seconds. */
  flash?: string
  /** The pane shows sample data (lib/demo.ts) instead of this chat's: `/token-meter demo` turns it on and off. */
  demo?: boolean
  /** The calendar/hour filter as last left; null means its defaults. */
  tf?: {
    month: string
    dm: 'day' | 'range'
    d1: string | null
    d2: string | null
    hm: 'span' | 'pick'
    hs: number
    he: number
    hp: boolean
    picked: number[]
  } | null
  /** List every message of the chat, not just the newest few. */
  /** Zero-based page of the message list. Both lists are paged, never truncated to a fixed count. */
  msgPage?: number
  /** Include notices the app or a background task wrote, which are not messages you sent. */
  msgMachine?: boolean
  /** Which days of messages to list. 'picked' follows the day (or range) selected in the calendar above. */
  msgTime?: 'today' | 'yesterday' | 'week' | 'all' | 'picked'
  /** A model switch is being repriced in the background: the pane switches the bracket at once and says so. */
  pricing?: { plan: PricePlanKey; at: number }
  /** Messages whose full prompt text is open, by row id. */
  fullMsgs?: string[]
  /** Which view the pane shows: this chat, or every session in its project directory. */
  tab?: 'session' | 'workspace'
  /** Zero-based page of the workspace session list. */
  wsPage?: number
  /** Which days of workspace sessions to list. 'picked' follows the calendar's day/range. */
  wsTime?: 'today' | 'yesterday' | 'week' | 'all' | 'picked'
}

declare module 'claude-code' {
  interface PluginState {
    'token-meter': {
      view: Shaped<MeterView | null>
      live: Shaped<LiveState>
      limitLog: Shaped<LimitLogEntry[]>
      measure: Shaped<MeasureState | null>
      transcript: TranscriptRef | null
      ui: Shaped<MeterUi>
      tick: number
      weekly: Shaped<WeeklyState | null>
      workspace: Shaped<WorkspaceView | null>
    }
  }
}
