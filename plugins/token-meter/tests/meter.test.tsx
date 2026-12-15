import type { On } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'

import { OTHER_CHAT_FILLS, THIS_CHAT_FILL, UNKNOWN_FILL } from '../lib/chart.ts'
import type { SeenRun, SpendSeries } from '../lib/weekly.ts'
import { decodeEntry, encodeEntry, noteReading } from '../lib/weekly.ts'

const PANE = {
  plugin: 'token-meter',
  component: 'Pane',
  requestId: 'token-meter',
  props: {
    title: '用量统计',
    isFocused: false,
    bodyColumns: 60,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 40 },
    view: {},
  },
} as const

const BAND = {
  plugin: 'token-meter',
  component: 'AbovePrompt',
  requestId: 'band',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: false,
    maxRows: 3,
    bodyColumns: 100,
    scroll: { offset: 0, bodyRows: 3 },
    view: {},
  },
} as const

/** A warm request on Opus 5.5: 200k read from the cache, 2k written, 1.5k out. */
const WARM = { input_tokens: 2, output_tokens: 1_500, cache_read_input_tokens: 200_000, cache_creation_input_tokens: 2_000, model: 'claude-opus-5-5' }
/** The same conversation after the cache lapsed: everything written again. */
const COLD = { input_tokens: 2, output_tokens: 800, cache_read_input_tokens: 30_000, cache_creation_input_tokens: 175_000, model: 'claude-opus-5-5' }

type Usage = typeof WARM

/** Stands in for the engine beneath the plugin: every event and call the meter makes is answered here. */
function engine(on: On, usages: Usage[], rateLimits: { kind: string; percentUsed: number; resetsAt?: string }[][], toasts?: string[]) {
  let step = 0
  let reading = 0
  on('turn.start', (_: unknown, e: { turnId: string }) => ({ turnId: e.turnId }))
  on('turn.complete', (_: unknown, e: { answer: string; usage?: Usage }) => ({ text: e.answer, usage: e.usage }))
  on('turn.step', async function* (_: unknown, e: { turnId: string; index: number }) {
    const usage = usages[Math.min(step, usages.length - 1)]!
    step += 1
    yield { kind: 'stop', stopReason: 'end_turn', usage } as const
    return { turnId: e.turnId, index: e.index, answer: 'ok', toolUses: [], stopReason: 'end_turn', usage } as const
  })
  on('session.usage', () => {
    const limits = rateLimits[Math.min(reading, rateLimits.length - 1)] ?? []
    reading += 1
    return { value: { startedAt: 0, context: { window: 1_000_000 }, rateLimits: limits } }
  })
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.toast', (_: unknown, e: { text: string }) => {
    toasts?.push(e.text)
    return { value: undefined }
  })
}

async function runStep($: { turn: { step: (e: object) => AsyncGenerator<unknown, unknown> } }, turnId: string, index: number) {
  const s = $.turn.step({ turnId, index, model: 'claude-opus-5-5', messageCount: 1 })
  let n = await s.next()
  while (!n.done) n = await s.next()
  return n.value
}

test('a message shows on the pane with what it used, on desktop and terminal', async ($, on) => {
  const clock = mock.clock(on, { now: Date.UTC(2026, 10, 16, 20, 0, 0) })
  engine(on, [WARM, WARM], [[{ kind: 'seven_day', percentUsed: 65 }], [{ kind: 'seven_day', percentUsed: 65.4 }]])

  await $.turn.start({ text: 'Rename the chat please', turnId: 't1' })
  await clock.advance(2_000)
  await runStep($ as never, 't1', 0)
  await clock.advance(3_000)
  await runStep($ as never, 't1', 1)
  await $.turn.complete({ answer: 'done', durationMs: 5_000, isAborted: false, turnId: 't1', reason: 'answer', usage: WARM })
  await clock.advance(2_000)

  for (const surface of ['desktop', 'terminal'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect(await ui.find({ type: 'Text', text: /Rename the chat please/ })).toBeDefined()
    // The legend uses the plain words input / output, not "你 / Claude".
    expect(await ui.find({ type: 'Text', text: /^输入 ¥/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /^输出 / })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /^API 等价/ })).toBeDefined()
    // The chat's message and token counts are body-size headline figures.
    expect(await ui.find({ type: 'Text', text: /^\d+ 条消息 · [\d.]+M tokens$/ })).toBeDefined()
    // The filter reports tokens beside the money, not only a price.
    expect(await ui.find({ type: 'Text', text: /^[\d.]+[kM]? tokens$/ })).toBeDefined()
    // The weekly window moved 0.4 points while the turn ran: shown beside the message's cost.
    expect(await ui.find({ type: 'Text', text: /^\+0\.4%$/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /^每周$/ })).toBeDefined()
    // Plan limits are not repeated in the pane; the app already shows them.
    expect(await ui.find({ type: 'Text', text: /Plan limits/ })).toBeUndefined()
    const svg = await ui.find({ type: 'Svg' })
    expect(surface === 'desktop' ? svg !== undefined : svg === undefined).toBe(true)
    await ui.unmount()
  }
})

test("a bar in the chart offers a button that scrolls the pane to its message", async ($, on) => {
  const clock = mock.clock(on, { now: Date.UTC(2026, 10, 16, 20, 0, 0) })
  const toasts: string[] = []
  engine(on, [WARM], [[]], toasts)
  on('ui.log', () => ({ value: undefined }))
  for (const id of ['t1', 't2']) {
    await $.turn.start({ text: `message ${id}`, turnId: id })
    await runStep($ as never, id, 0)
    await $.turn.complete({ answer: 'ok', durationMs: 1_000, isAborted: false, turnId: id, reason: 'answer', usage: WARM })
    await clock.advance(60_000)
  }

  let ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  // Each column is a hover target with a ↓ under its bar, and its number, cost
  // and words waiting beside the section's title.
  expect(await ui.find({ key: 'bar-t2' })).toBeDefined()
  expect((await ui.find({ key: 'jump-t1' }))?.props.label).toBe('↓')
  expect(await ui.find({ type: 'Text', text: /^#1 · [\d.]+M · ¥[\d.]+ · message t1$/ })).toBeDefined()
  await ui.press({ key: 'jump-t1' })
  // The test kit has nothing that moves a pane, so the scroll the press asks
  // for is refused, and the meter says so rather than doing nothing.
  expect(toasts.some(t => /^无法滚动到消息 #1：.*ui\.scroll/.test(t))).toBe(true)
  await ui.unmount()
  // The press landed: the column and the row stay lit for a few seconds.
  ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.find({ key: 'bar-t1' }))?.props.backgroundColor).toBeDefined()
  expect((await ui.find({ key: 't1' }))?.props.backgroundColor).toBeDefined()
  expect((await ui.find({ key: 'bar-t2' }))?.props.backgroundColor).toBeUndefined()
  await ui.unmount()
  await clock.advance(7_000)
  ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.find({ key: 'bar-t1' }))?.props.backgroundColor).toBeUndefined()
  await ui.unmount()

  // The terminal draws a sparkline: no columns to press.
  const term = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await term.find({ key: 'jump-t1' })).toBeUndefined()
  await term.unmount()
})

test('the band counts down the cache, then warns once it has lapsed', async ($, on) => {
  const clock = mock.clock(on, { now: Date.UTC(2026, 10, 16, 20, 0, 0) })
  engine(on, [WARM], [[{ kind: 'seven_day', percentUsed: 65 }]])

  await $.turn.start({ text: 'hello', turnId: 't1' })
  await runStep($ as never, 't1', 0)
  await $.turn.complete({ answer: 'hi', durationMs: 1_000, isAborted: false, turnId: 't1', reason: 'answer', usage: WARM })
  await clock.advance(1_500)

  let ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /缓存有效/ })).toBeDefined()
  await ui.unmount()

  // Two hours later the 1-hour cache has lapsed.
  await clock.advance(2 * 60 * 60 * 1_000)
  ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /已于 .*前过期/ })).toBeDefined()
  await ui.unmount()
})

test('a message sent after the cache lapsed is flagged with what re-writing cost', async ($, on) => {
  const clock = mock.clock(on, { now: Date.UTC(2026, 10, 16, 20, 0, 0) })
  engine(on, [WARM, COLD], [[{ kind: 'seven_day', percentUsed: 65 }]])

  await $.turn.start({ text: 'first', turnId: 't1' })
  await runStep($ as never, 't1', 0)
  await $.turn.complete({ answer: 'one', durationMs: 1_000, isAborted: false, turnId: 't1', reason: 'answer', usage: WARM })
  await clock.advance(3 * 60 * 60 * 1_000)

  await $.turn.start({ text: 'back after three hours', turnId: 't2' })
  await runStep($ as never, 't2', 0)
  await $.turn.complete({ answer: 'two', durationMs: 1_000, isAborted: false, turnId: 't2', reason: 'answer', usage: COLD })
  await clock.advance(1_500)

  let ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /back after three hours/ })).toBeDefined()
  // One short line under the message says the cache had lapsed and what it cost...
  expect(await ui.find({ type: 'Text', text: /缓存已过期（离开 3小时 后）/ })).toBeDefined()
  // ...and the message's details say why, and how much was written again.
  await ui.press({ key: 'toggle-t2' })
  await ui.unmount()
  ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /你离开了 3小时/ })).toBeDefined()
  // The cache could have served the previous request's 202k-token prompt; it served 30k.
  expect(await ui.find({ type: 'Text', text: /重写 172k 个 token/ })).toBeDefined()
  await ui.unmount()
})

test('a turn a background task started after the cache lapsed is not blamed on you', async ($, on) => {
  const clock = mock.clock(on, { now: Date.UTC(2026, 10, 16, 20, 0, 0) })
  engine(on, [WARM, COLD], [[{ kind: 'seven_day', percentUsed: 65 }]])

  await $.turn.start({ text: 'start the review', turnId: 't1' })
  await runStep($ as never, 't1', 0)
  await $.turn.complete({ answer: 'started', durationMs: 1_000, isAborted: false, turnId: 't1', reason: 'answer', usage: WARM })
  await clock.advance(3 * 60 * 60 * 1_000)

  const note = '<task-notification>\n<status>completed</status>\n<summary>Workflow "Review" completed</summary>\n</task-notification>'
  await $.turn.start({ text: note, turnId: 't2' })
  await runStep($ as never, 't2', 0)
  const done = (await $.turn.complete({ answer: 'reviewed', durationMs: 1_000, isAborted: false, turnId: 't2', reason: 'answer', usage: COLD })) as { text: string }
  // The notice line keeps to the message's numbers; who woke Claude is in the pane's details.
  expect(done.text).toMatch(/^本条用量：输入 ¥/)
  expect(/离开|Claude 上次请求/.test(done.text)).toBe(false)
  await clock.advance(1_500)

  let ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  // A background notice is not a message you sent: its row stays out of the
  // list until "含后台通知" is pressed. Its spend is still in the totals above,
  // and the chart's hover preview may still name it, so check for its row's
  // details button rather than the prompt text.
  expect(await ui.find({ key: 'toggle-t2' })).toBeUndefined()
  await ui.press({ key: 'msg-machine' })
  await ui.unmount()
  ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /Workflow "Review" completed/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /缓存已过期（Claude 上次请求 3小时 后）/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /离开/ })).toBeUndefined()
  await ui.press({ key: 'toggle-t2' })
  await ui.unmount()
  ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /后台任务的通知在 Claude 上次请求 3小时 后唤醒了它/ })).toBeDefined()
  await ui.unmount()
})

test('an agent still working after its message was read from the transcript is not added to the next message', async ($, on) => {
  const T = Date.UTC(2026, 10, 16, 20, 0, 0)
  const clock = mock.clock(on, { now: T })
  const iso = (ms: number) => new Date(ms).toISOString()
  const MAIN = 'C:/cfg/projects/C--proj/sess1.jsonl'
  const cc = (u: Usage) => ({ input_tokens: u.input_tokens, output_tokens: u.output_tokens, cache_read_input_tokens: u.cache_read_input_tokens, cache_creation_input_tokens: u.cache_creation_input_tokens, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: u.cache_creation_input_tokens } })
  // Message #1 as the transcript has it: it launches agent ag1 and ends.
  const transcript = [
    { type: 'user', uuid: 'u1', timestamp: iso(T), sessionId: 'sess1', origin: { kind: 'human' }, message: { role: 'user', content: 'start an agent' } },
    { type: 'assistant', uuid: 'a1', timestamp: iso(T + 1_500), requestId: 'r1', message: { id: 'm1', model: WARM.model, role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'tu1', name: 'Agent', input: {} }], usage: cc(WARM) } },
    { type: 'user', uuid: 'u2', timestamp: iso(T + 2_500), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'launched' }] }, toolUseResult: { status: 'async_launched', agentId: 'ag1' } },
    { type: 'assistant', uuid: 'a2', timestamp: iso(T + 5_500), requestId: 'r2', message: { id: 'm2', model: WARM.model, role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'started' }], usage: cc(WARM) } },
  ].map(o => JSON.stringify(o)).join('\n')
  const AGENT = { input_tokens: 3, output_tokens: 900, cache_read_input_tokens: 40_000, cache_creation_input_tokens: 5_000, model: 'claude-opus-5-5' }
  engine(on, [WARM, AGENT, WARM, WARM, AGENT], [[{ kind: 'seven_day', percentUsed: 65 }]])
  const np = (p: string) => p.split(String.fromCharCode(92)).join('/')
  on('session.id', () => ({ value: 'sess1' }))
  on('session.root', () => ({ value: 'C:/proj' }))
  on('session.cwd', () => ({ value: 'C:/proj' }))
  on('env.get', (_: unknown, e: { name: string }) => ({ value: e.name === 'CLAUDE_CONFIG_DIR' ? 'C:/cfg' : undefined }))
  on('fs.exists', (_: unknown, e: { path: string }) => ({ value: np(e.path) === MAIN }))
  on('fs.stat', (_: unknown, e: { path: string }) => (np(e.path) === MAIN ? { value: { kind: 'file', size: transcript.length, mtimeMs: 0, isLink: false } } : { deny: 'missing' }))
  on('fs.read', (_: unknown, e: { path: string }) => (np(e.path) === MAIN ? { value: transcript } : { deny: 'missing' }))
  on('ui.log', () => ({ value: undefined }))

  // Message #1: the agent's first step is heard while the turn runs.
  await $.turn.start({ text: 'start an agent', turnId: 't1' })
  await clock.advance(1_000)
  await runStep($ as never, 't1', 0)
  await clock.advance(1_000)
  const s = $.turn.step({ turnId: 'g0', index: 0, model: 'claude-opus-5-5', messageCount: 1, agentId: 'ag1' } as never)
  for (let n = await s.next(); !n.done; n = await s.next()) {
    // drain
  }
  await clock.advance(3_000)
  await runStep($ as never, 't1', 1)
  await $.turn.complete({ answer: 'started', durationMs: 5_500, isAborted: false, turnId: 't1', reason: 'answer', usage: WARM })
  // The transcript is read after the turn: it now holds message #1.
  await clock.advance(2_000)

  // Message #2: the agent keeps working while it runs.
  await clock.advance(60_000)
  await $.turn.start({ text: 'something else', turnId: 't2' })
  await clock.advance(1_000)
  await runStep($ as never, 't2', 0)
  await clock.advance(1_000)
  const s2 = $.turn.step({ turnId: 'g1', index: 0, model: 'claude-opus-5-5', messageCount: 1, agentId: 'ag1' } as never)
  for (let n = await s2.next(); !n.done; n = await s2.next()) {
    // drain
  }
  const done = (await $.turn.complete({ answer: 'ok', durationMs: 2_000, isAborted: false, turnId: 't2', reason: 'answer', usage: WARM })) as { text: string }
  expect(done.text).toMatch(/输出 ¥[0-9.]+ \/ [\d.]+k tokens/)
  expect(/代理/.test(done.text)).toBe(false)

  // Until the next read, the pane shows the agent's step on a row of its own, never running.
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /后台代理仍在工作/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /进行中/ })).toBeUndefined()
  await ui.unmount()
})

test('an agent a later message resumes is counted in that message', async ($, on) => {
  const T = Date.UTC(2026, 10, 16, 20, 0, 0)
  const clock = mock.clock(on, { now: T })
  const AGENT = { input_tokens: 3, output_tokens: 900, cache_read_input_tokens: 40_000, cache_creation_input_tokens: 5_000, model: 'claude-opus-5-5' }
  engine(on, [WARM, AGENT, WARM, AGENT], [[{ kind: 'seven_day', percentUsed: 65 }]])
  on('agent.spawn', () => ({ model: 'claude-opus-5-5', agentId: 'ag1' }))
  const agentStep = async (turnId: string) => {
    const s = $.turn.step({ turnId, index: 0, model: 'claude-opus-5-5', messageCount: 1, agentId: 'ag1' } as never)
    for (let n = await s.next(); !n.done; n = await s.next()) {
      // drain
    }
  }
  const spawn = { tool_use_id: 'tu', prompt: 'go', description: 'helper', subagentType: 'general-purpose', provider: { plugin: 'engine', tier: 'core' }, parentModel: 'claude-opus-5-5', background: true, fork: false }

  // Message #1 starts the agent, which works and goes idle.
  await $.turn.start({ text: 'start a helper', turnId: 't1' })
  await $.agent.spawn(spawn as never)
  await runStep($ as never, 't1', 0)
  await agentStep('g0')
  await $.turn.complete({ answer: 'started', durationMs: 1_000, isAborted: false, turnId: 't1', reason: 'answer', usage: WARM })
  await clock.advance(60_000)

  // Message #2 resumes it with SendMessage: its work is this message's.
  await $.turn.start({ text: 'ask the helper again', turnId: 't2' })
  await $.agent.spawn({ ...spawn, resume: { agentId: 'ag1' } } as never)
  await runStep($ as never, 't2', 0)
  await agentStep('g1')
  const done = (await $.turn.complete({ answer: 'ok', durationMs: 1_000, isAborted: false, turnId: 't2', reason: 'answer', usage: WARM })) as { text: string }
  // The resumed agent's 900 output tokens are counted in this message's output (1.5k + 0.9k).
  expect(done.text).toMatch(/输出 (≈)?¥[0-9.]+ \/ (≈)?2\.4k tokens/)
})

test('a usage line is shown beneath each answer, and can be turned off', async ($, on) => {
  const clock = mock.clock(on, { now: Date.UTC(2026, 10, 16, 20, 0, 0) })
  engine(on, [WARM], [[{ kind: 'seven_day', percentUsed: 65 }], [{ kind: 'seven_day', percentUsed: 65.2 }]])
  on('command.register', () => ({ value: { command: 'token-meter' } }))

  await $.turn.start({ text: 'hello', turnId: 't1' })
  await runStep($ as never, 't1', 0)
  const done = (await $.turn.complete({ answer: 'hi', durationMs: 1_000, isAborted: false, turnId: 't1', reason: 'answer', usage: WARM })) as { text: string }
  expect(done.text).toMatch(/^本条用量：输入 ¥/)
  expect(done.text).toMatch(/输入 ¥[0-9.]+ \/ [\d.]+k tokens/)
  expect(done.text).toMatch(/输出 ¥[0-9.]+ \/ [\d.]+k tokens/)
  expect(done.text).toMatch(/合计 ¥[0-9.]+ \/ [\d.]+k tokens/)
  // The fine print belongs to the pane, not to this one line.
  expect(/每周|套餐|次请求|重写/.test(done.text)).toBe(false)

  await $.command.run({ command: 'token-meter', args: 'notes-off' } as never)
  await clock.advance(1_000)
  await $.turn.start({ text: 'again', turnId: 't2' })
  await runStep($ as never, 't2', 0)
  const quiet = (await $.turn.complete({ answer: 'hi again', durationMs: 1_000, isAborted: false, turnId: 't2', reason: 'answer', usage: WARM })) as { text: string }
  expect(quiet.text).toBe('hi again')
})

test('hiding the band says how to bring it back, and /token-meter show does', async ($, on) => {
  const clock = mock.clock(on, { now: Date.UTC(2026, 10, 16, 20, 0, 0) })
  const toasts: string[] = []
  engine(on, [WARM], [[{ kind: 'seven_day', percentUsed: 65 }]], toasts)
  on('command.register', () => ({ value: { command: 'token-meter' } }))
  await $.turn.start({ text: 'hello', turnId: 't1' })
  await runStep($ as never, 't1', 0)
  await $.turn.complete({ answer: 'hi', durationMs: 1_000, isAborted: false, turnId: 't1', reason: 'answer', usage: WARM })
  await clock.advance(1_500)

  let ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /缓存有效/ })).toBeDefined()
  await ui.press({ key: 'token-meter-hide' })
  await ui.unmount()
  expect(toasts.some(t => /\/token-meter show/.test(t))).toBe(true)

  ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /缓存有效/ })).toBeUndefined()
  await ui.unmount()

  await $.command.run({ command: 'token-meter', args: 'show' } as never)
  ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /缓存有效/ })).toBeDefined()
  await ui.unmount()
})

// ---------------------------------------------------------------- the weekly share

const NOW = Date.UTC(2026, 10, 16, 20, 0, 0)
const MIN = 60_000
const RESETS = '2026-11-20T12:00:00.000Z'
/** This chat reads the weekly window at 45%. */
const AT_45 = [{ kind: 'seven_day', percentUsed: 45, resetsAt: RESETS }]
/** A message that wrote half a million tokens to the cache: $2.70 at Opus 5.5's 5-minute rate. */
const BIG = { input_tokens: 2, output_tokens: 10_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 500_000, model: 'claude-opus-5-5' }

/** Answers $.store from memory, as the one file every chat's meter shares. */
function sharedStore(on: On, seed: Record<string, unknown> = {}): Map<string, unknown> {
  const data = new Map<string, unknown>(Object.entries(seed))
  on('store.get', (_: unknown, e: { key: string }) => ({ value: data.get(e.key) }))
  on('store.set', (_: unknown, e: { key: string; value: unknown }) => {
    data.set(e.key, JSON.parse(JSON.stringify(e.value)))
    return { value: undefined }
  })
  on('store.delete', (_: unknown, e: { key: string }) => {
    data.delete(e.key)
    return { value: undefined }
  })
  on('store.keys', () => ({ value: [...data.keys()] }))
  return data
}

const OTHERS = ['chat-1', 'chat-2', 'chat-3', 'chat-4']

/**
 * Chats' ledger entries, as their meters left them: from 70 minutes ago they
 * spent $1 a minute between them while the weekly window stepped up a point
 * every 10 minutes from 40%, for `steps` steps. They took turns seeing the
 * readings (one every 30 s among them).
 */
function ledgers(steps: number, ids: readonly string[], titles: Record<string, string> = {}): Record<string, unknown> {
  const from = NOW - 70 * MIN
  const until = from + (steps * 10 + 5) * MIN
  const resets = Date.parse(RESETS)
  const seen: SeenRun[][] = ids.map(() => [])
  let k = 0
  for (let t = from + 15_000; t < until; t += 30_000, k++) {
    const pct = 40 + Math.floor((t - 5_000 - from) / (10 * MIN))
    seen[k % ids.length] = noteReading(seen[k % ids.length]!, { pct, resets, start: t - 5_000, end: t }).runs
  }
  const spend: SpendSeries = []
  for (let m = from / MIN; m < until / MIN; m++) spend.push([m, 1 / ids.length])
  return Object.fromEntries(ids.map((id, i) => [`ledger1:${id}`, encodeEntry(titles[id] ? { at: until, spend, seen: seen[i]!, title: titles[id] } : { at: until, spend, seen: seen[i]! })]))
}

/** The calls a chat with a session id and no transcript on disk makes. */
function chatAt(on: On, sessionId: string) {
  on('session.id', () => ({ value: sessionId }))
  on('env.get', () => ({ value: undefined }))
  on('ui.log', () => ({ value: undefined }))
}

test('the weekly share shows on the pane, while the notice line keeps to the message numbers', async ($, on) => {
  const clock = mock.clock(on, { now: NOW })
  engine(on, [BIG], [AT_45])
  chatAt(on, 'sess-own')
  // This chat and four others, $0.20 a minute each: 41% to 45% took 40 minutes and $40 in all.
  const store = sharedStore(on, ledgers(5, ['sess-own', ...OTHERS], { 'chat-1': 'Fix the parser tests', 'chat-2': 'Write the release notes' }))
  on('session.measure', (_, e) => ({ changed: [...e.changed] }))

  await $.turn.start({ text: 'Rewrite the parser', turnId: 't1' })
  await runStep($ as never, 't1', 0)
  const done = (await $.turn.complete({ answer: 'done', durationMs: 1_000, isAborted: false, turnId: 't1', reason: 'answer', usage: BIG })) as { text: string }
  // The $2.70 message and its weekly ≈0.27% share live in the pane now; the
  // notice line under the answer keeps to the message's own numbers.
  expect(done.text).toMatch(/^本条用量：输入 ¥.* · 输出 ¥.* · 合计 ¥/)
  expect(/每周|套餐/.test(done.text)).toBe(false)

  for (const surface of ['desktop', 'terminal'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    // Beside the message's cost.
    expect(await ui.find({ type: 'Text', text: /^≈0\.27%$/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /^每周$/ })).toBeDefined()
    // The weekly section: this chat's spend this week ($11 stored before this
    // load, and this message's $2.70) at the rate, and the account's 45%.
    expect(await ui.find({ type: 'Text', text: /^每周限额$/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /^≈1\.4%$/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /^本对话$/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /^45%$/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: / 重置$/ })).toBeDefined()
    // No longer beside the dollar total, which spans every week the chat ran.
    expect(await ui.find({ type: 'Text', text: /^每周 ≈/ })).toBeUndefined()
    // The bar splits by chat, listed in its order: this chat, each other chat
    // here ($11 this week, ≈1.1%), and what none of them accounts for (45% less
    // the five chats' ≈5.8%).
    expect(await ui.find({ type: 'Text', text: /^本对话$/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /^Fix the parser tests$/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /^Write the release notes$/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /^≈1\.1%$/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /^未知$/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /^≈39%$/ })).toBeDefined()
    // A color each: this chat orange, the other four one apiece, Unknown gray.
    const drawn = async (key: string) => JSON.stringify((await ui.find({ key }))?.children ?? [])
    expect(await drawn('wk-own')).toContain(THIS_CHAT_FILL)
    expect(await drawn('wk-unknown')).toContain(UNKNOWN_FILL)
    const used = new Set<string>()
    for (const id of OTHERS) {
      const s = await drawn(`wk-ledger1:${id}`)
      const c = OTHER_CHAT_FILLS.find(x => s.includes(x))
      expect(c).toBeDefined()
      used.add(c!)
    }
    expect(used.size).toBe(4)
    await ui.unmount()
  }
  // What the estimate is based on, and what makes it run high, are in the notes.
  let ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'token-meter-about' })
  await ui.unmount()
  ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /每周限额的 1% ≈ 这里 ¥67\.1 的用量，来自 .* 以来 5 个对话 花费 ¥268\.4 所测得的 4 个点/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /claude\.ai、手机、另一台电脑/ })).toBeDefined()
  await ui.unmount()

  // Within 30 s this chat's entry is written again: what it had stored (55
  // minutes at $0.20, before this load) and the new message.
  await clock.advance(31_000)
  const own = decodeEntry('ledger1:sess-own', store.get('ledger1:sess-own'))
  const spent = (own?.spend ?? []).reduce((s, [, usd]) => s + usd, 0)
  expect(Math.abs(spent - (11 + 2.700008)) < 1e-5).toBe(true)

  // This chat's own reading then arrives with the window's reset a few seconds
  // off the ledgers' (they keep whole seconds): the same week, other chats and all.
  await $.session.measure({ context: { window: 1_000_000 }, rateLimits: [{ ...AT_45[0]!, resetsAt: '2026-11-20T12:00:03.400Z' }], changed: ['rateLimits'] } as never)
  ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /^Fix the parser tests$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^未知$/ })).toBeDefined()
  await ui.unmount()
})

test('until the weekly window has stepped up a few points, a row shows the measured change and the notes say why', async ($, on) => {
  mock.clock(on, { now: NOW })
  engine(on, [BIG], [AT_45])
  chatAt(on, 'sess-own')
  // 41% to 43%: two points.
  sharedStore(on, ledgers(3, OTHERS))

  await $.turn.start({ text: 'Rewrite the parser', turnId: 't1' })
  await runStep($ as never, 't1', 0)
  const done = (await $.turn.complete({ answer: 'done', durationMs: 1_000, isAborted: false, turnId: 't1', reason: 'answer', usage: BIG })) as { text: string }
  expect(/每周|套餐|次请求/.test(done.text)).toBe(false)

  let ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  // The reading didn't move while the message ran: under one step, and no estimate.
  expect(await ui.find({ type: 'Text', text: /^<1%$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^≈/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /^每周 ≈/ })).toBeUndefined()
  // The weekly section says what it has, and that it is rough: it makes no claim of this chat's slice.
  expect(await ui.find({ type: 'Text', text: /^本对话工作期间$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^估算就绪前为粗略值/ })).toBeDefined()
  // Without a rate, the chats here are listed by what they spent this week ($0.25 a minute for 35 minutes each).
  expect(await ui.find({ type: 'Text', text: /^本周按对话的 API 等价费用：$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^¥58\.7$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^未知$/ })).toBeUndefined()
  await ui.press({ key: 'token-meter-about' })
  await ui.unmount()
  ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /一旦在对话工作期间、时间相近的档变之间测到 3 个点（目前 2 个）/ })).toBeDefined()
  await ui.unmount()
})

test('a notice the app writes into the chat is labelled as one, not shown as typed', async ($, on) => {
  mock.clock(on, { now: NOW })
  engine(on, [WARM], [[]])
  const notice = '<system-reminder>\nThe session you started finished a turn.\n</system-reminder>\n<side-sessions-event>None of the sessions you started is working now.</side-sessions-event>'
  await $.turn.start({ text: notice, turnId: 't1' })
  await runStep($ as never, 't1', 0)
  await $.turn.complete({ answer: 'ok', durationMs: 1_000, isAborted: false, turnId: 't1', reason: 'answer', usage: WARM })
  let ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  // An app notice is not a message you sent: ask for notices to see it.
  expect(await ui.find({ type: 'Text', text: /^Claude 启动的会话有了回音$/ })).toBeUndefined()
  await ui.press({ key: 'msg-machine' })
  await ui.unmount()
  ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /^Claude 启动的会话有了回音$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /side-sessions-event/ })).toBeUndefined()
  await ui.unmount()
})

test('after a reset inside the week, the split counts from the reset and shows what was used before it', async ($, on) => {
  mock.clock(on, { now: NOW })
  // This chat reads 21% now: the week reset ten minutes ago (a Fable reset, say), leaving 20%,
  // as another chat saw. Before that, the five chats here climbed from 41% to 45%.
  engine(on, [BIG], [[{ kind: 'seven_day', percentUsed: 21, resetsAt: RESETS }]])
  chatAt(on, 'sess-own')
  const seed = ledgers(5, ['sess-own', ...OTHERS])
  const c1 = decodeEntry('ledger1:chat-1', seed['ledger1:chat-1'])!
  const resetRun = { first: NOW - 10 * MIN, last: NOW - 10 * MIN, pct: 20, resets: Date.parse(RESETS) }
  seed['ledger1:chat-1'] = encodeEntry({ at: NOW - 10 * MIN, spend: c1.spend, seen: [...c1.seen, resetRun] })
  // Another chat spends $5 after the reset.
  const c2 = decodeEntry('ledger1:chat-2', seed['ledger1:chat-2'])!
  seed['ledger1:chat-2'] = encodeEntry({ at: NOW - 4 * MIN, spend: [...c2.spend, [Math.floor((NOW - 5 * MIN) / MIN), 5]], seen: c2.seen, title: 'Write the release notes' })
  sharedStore(on, seed)

  await $.turn.start({ text: 'Rewrite the parser', turnId: 't1' })
  await runStep($ as never, 't1', 0)
  await $.turn.complete({ answer: 'done', durationMs: 1_000, isAborted: false, turnId: 't1', reason: 'answer', usage: BIG })

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  // The 20% read when the reset was first seen is a part of its own; since then this chat's
  // $2.70 is ≈0.27% and the other chat's $5 ≈0.50% (the rate the climb before the reset gave
  // still holds), and the rest of the 21% is unknown.
  expect(await ui.find({ type: 'Text', text: / 前已用$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^20%$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^21%$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^≈0\.27%$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^Write the release notes$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^≈0\.50%$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^未知$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^≈0\.23%$/ })).toBeDefined()
  // The chats that spent nothing since the reset get none of their earlier use put on them.
  expect(await ui.find({ type: 'Text', text: /^另一对话/ })).toBeUndefined()
  await ui.unmount()
})

test('a chat adds its spend and the readings it saw to the shared ledger', async ($, on) => {
  const clock = mock.clock(on, { now: NOW })
  // The window steps from 45% to 46% between this chat's two requests.
  engine(on, [WARM, WARM], [AT_45, AT_45, [{ ...AT_45[0]!, percentUsed: 46 }]])
  chatAt(on, 'sess-own')
  const store = sharedStore(on)

  await $.turn.start({ text: 'hello', turnId: 't1' })
  await runStep($ as never, 't1', 0)
  await clock.advance(10_000)
  await runStep($ as never, 't1', 1)
  await $.turn.complete({ answer: 'hi', durationMs: 10_000, isAborted: false, turnId: 't1', reason: 'answer', usage: WARM })

  // A step is written at once, for the other chats to see.
  const own = decodeEntry('ledger1:sess-own', store.get('ledger1:sess-own'))
  expect(own?.seen.map(r => r.pct)).toEqual([45, 46])
  expect(own?.seen[1]?.first).toBe(NOW + 10_000)
  // Both requests' dollars, by the minute they were sent in: $0.08 each.
  const spent = (own?.spend ?? []).reduce((s, [, usd]) => s + usd, 0)
  expect(Math.abs(spent - 2 * 0.080008) < 1e-5).toBe(true)
  // How the other chats' split names it: with no session title, its first message.
  expect(own?.title).toBe('hello')
})

test('a chat off a subscription adds nothing: its spend does not count against the plan', async ($, on) => {
  const clock = mock.clock(on, { now: NOW })
  engine(on, [BIG], [[]])
  chatAt(on, 'sess-api-key')
  const store = sharedStore(on, ledgers(5, OTHERS))

  await $.turn.start({ text: 'hello', turnId: 't1' })
  await runStep($ as never, 't1', 0)
  await $.turn.complete({ answer: 'hi', durationMs: 1_000, isAborted: false, turnId: 't1', reason: 'answer', usage: BIG })
  await clock.advance(60_000)
  expect(store.has('ledger1:sess-api-key')).toBe(false)
  expect([...store.keys()].length).toBe(4)
})

test('/token-meter demo fills the pane with sample data, says so, and goes back', async ($, on) => {
  mock.clock(on, { now: NOW })
  engine(on, [WARM], [[]])
  on('command.register', () => ({ value: { command: 'token-meter' } }))
  await $.command.run({ command: 'token-meter', args: 'demo' } as never)
  let ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /^示例数据$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^为什么那条这么贵？$/ })).toBeDefined()
  // The weekly split, calibrated: this chat's $248 at 0.1 points a dollar, three
  // other chats by name, and what none of them accounts for of the 62% used.
  expect(await ui.find({ type: 'Text', text: /^≈25%$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^修好不稳定的解析器测试$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^未知$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^≈13%$/ })).toBeDefined()
  await ui.unmount()
  await $.command.run({ command: 'token-meter', args: 'demo' } as never)
  ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /^示例数据$/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /等待本会话的第一条消息/ })).toBeDefined()
  await ui.unmount()
})

test('an empty session draws a waiting note', async ($, on) => {
  mock.clock(on, { now: 1_000 })
  engine(on, [WARM], [[]])
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /等待本会话的第一条消息/ })).toBeDefined()
  await ui.unmount()
})

test('the pane prices in yuan, picks a vendor then a model, and draws the fortnight', async ($, on) => {
  mock.clock(on, { now: NOW })
  engine(on, [WARM], [[]])
  chatAt(on, 'sess-own')

  await $.turn.start({ text: 'hello', turnId: 't1' })
  await runStep($ as never, 't1', 0)
  await $.turn.complete({ answer: 'hi', durationMs: 1_000, isAborted: false, turnId: 't1', reason: 'answer', usage: WARM })

  let ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  // Two steps, the way a price is looked up: the vendor line, then its models.
  expect(await ui.find({ type: 'Text', text: /^供应商$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^模型$/ })).toBeDefined()
  expect((await ui.find({ key: 'vendor-deepseek' }))?.props.label).toBe('[DeepSeek]')
  expect((await ui.find({ key: 'vendor-claude' }))?.props.label).toBe('Claude')
  expect((await ui.find({ key: 'deepseek-flash' }))?.props.label).toBe('[Flash]')
  expect((await ui.find({ key: 'deepseek-pro' }))?.props.label).toBe('Pro')
  expect(await ui.find({ type: 'Text', text: /^API 等价 · Flash$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^(● 忙时 ×2|○ 闲时) · .+后转(忙时|闲时)$/ })).toBeDefined()
  // The time filter names its window: this chat's whole spend, not the rows
  // the pane keeps. Its default pick is today, every hour of it. The header no
  // longer repeats the whole-chat total — the price cards above already show
  // it — so only the filter's own readout below carries money.
  expect(await ui.find({ type: 'Text', text: /^读数时间范围$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^本对话合计 ¥/ })).toBeUndefined()
  const kOf = (ms: number): string => {
    const d = new Date(ms)
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  }
  const today = kOf(NOW)
  const num = String(+today.slice(8)).padStart(2, '0')
  // No dot beside any number: today is marked only by its warm background,
  // weekdays are bare, and empty slots are blank. The calendar shows only the
  // date — no money under each day — inside the seven vertical columns.
  expect((await ui.find({ key: `tf-day-${today}` }))?.props.label).toBe(num)
  expect(await ui.find({ key: `tf-day-amt-${today}` })).toBeUndefined()
  expect((await ui.find({ key: 'tf-weekday-一' }))?.props.label).toBe('一')
  expect((await ui.find({ key: 'tf-empty-0-0' }))?.props.label).toBe(' ')
  // The readout names the pick: the whole day, every hour, until told otherwise.
  const zh = `${+today.slice(5, 7)} 月 ${+today.slice(8)} 日`
  expect(await ui.find({ type: 'Text', text: `${zh} · 00:00 – 24:00` })).toBeDefined()
  // The selected window's money is the big readout in the filter (tf-amt).
  // Prefer that node; fall back to the whole filter tree on runtimes that don't
  // expose a Text's key. Either way the figure moves with the chosen price table.
  const totalText = async (): Promise<string> => {
    const amt = await ui.find({ key: 'tf-amt' })
    if (amt) return JSON.stringify(amt.children ?? [])
    return JSON.stringify((await ui.find({ key: 'filter' }))?.children ?? [])
  }
  const inputText = async (): Promise<string> => JSON.stringify((await ui.find({ type: 'Text', text: /^输入 ¥/ }))?.children ?? [])
  const flashTotal = await totalText()
  const flashInput = await inputText()

  // Picking a model keeps the vendor and moves the selected bracket.
  await ui.press({ key: 'deepseek-pro' })
  await ui.unmount()
  ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.find({ key: 'deepseek-pro' }))?.props.label).toBe('[Pro]')
  expect(await ui.find({ type: 'Text', text: /^API 等价 · Pro$/ })).toBeDefined()
  // The filter's whole-chat total is priced with the plan now selected: going
  // Flash -> Pro moves it. Tokens are a count, so they stay put.
  const proTotal = await totalText()
  expect(proTotal === flashTotal).toBe(false)
  // The pane's own money is re-read under the new model too, not just the
  // filter: the input/output split above moves with the selected price table.
  expect((await inputText()) !== flashInput).toBe(true)
  expect(await ui.find({ type: 'Text', text: /^[\d.]+[kM]? tokens$/ })).toBeDefined()

  // Picking the other vendor lands on its one table.
  await ui.press({ key: 'vendor-claude' })
  await ui.unmount()
  ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.find({ key: 'vendor-claude' }))?.props.label).toBe('[Claude]')
  expect((await ui.find({ key: 'claude' }))?.props.label).toBe('[实际模型]')
  expect(await ui.find({ type: 'Text', text: /^API 等价 · 实际模型$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^按实际运行的模型 · Anthropic 标价$/ })).toBeDefined()

  // Vendors are remembered across a remount, and going back restores DeepSeek.
  await ui.press({ key: 'vendor-deepseek' })
  await ui.unmount()
  ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.find({ key: 'deepseek-flash' }))?.props.label).toBe('[Flash]')

  // Every message carries its tokens in millions beside the money.
  expect(await ui.find({ type: 'Text', text: /^[\d.]+M$/ })).toBeDefined()

  // Picking hours: toggling the hour the request ran in narrows the readout to
  // it, untoggling it empties the filter. The state survives a remount.
  const hour = String(new Date(NOW + 2_000).getHours()).padStart(2, '0')
  await ui.press({ key: 'tf-hm-pick' })
  await ui.press({ key: `tf-h-${hour}` })
  await ui.unmount()
  ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: `${zh} · 1 个小时（${hour} 时）` })).toBeDefined()
  await ui.press({ key: `tf-h-${hour}` })
  await ui.unmount()
  ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: `${zh} · 点小时选择` })).toBeDefined()

  // A continuous span takes two presses; the press after a finished span erases
  // the old time and starts a fresh one instead of extending it.
  await ui.press({ key: 'tf-hm-span' })
  await ui.unmount()
  ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'tf-h-09' })
  await ui.unmount()
  ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: `${zh} · 起点 09:00，点终点` })).toBeDefined()
  await ui.press({ key: 'tf-h-17' })
  await ui.unmount()
  ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: `${zh} · 09:00 – 18:00` })).toBeDefined()
  await ui.press({ key: 'tf-h-20' })
  await ui.unmount()
  ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: `${zh} · 起点 20:00，点终点` })).toBeDefined()

  // The message list defaults to all days and shows every message, paged.
  // There is no longer a fixed cut-off / "显示全部消息" button. The day
  // filter survives a remount.
  expect((await ui.find({ key: 'msg-t-all' }))?.props.label).toBe('[全部]')
  expect(await ui.find({ key: 'msg-all' })).toBeUndefined()
  await ui.press({ key: 'msg-t-today' })
  await ui.unmount()
  ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.find({ key: 'msg-t-today' }))?.props.label).toBe('[今天]')
  // "按日历" follows the calendar's picked day; the fixed filters stay put.
  await ui.press({ key: 'msg-t-picked' })
  await ui.unmount()
  ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.find({ key: 'msg-t-picked' }))?.props.label).toBe('[按日历]')
  expect((await ui.find({ key: 'msg-t-all' }))?.props.label).toBe('全部')
  await ui.unmount()

  // The terminal draws no Svg: the filter gives way to a text bar, the rest stays.
  const term = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await term.find({ type: 'Text', text: /^读数时间范围$/ })).toBeDefined()
  await term.unmount()
})

test('both lists show everything by default and page instead of cutting off at 20', async ($, on) => {
  const clock = mock.clock(on, { now: NOW })
  engine(on, [WARM], [[]])
  // 25 messages: more than one page of 20.
  for (let i = 0; i < 25; i++) {
    const id = `p${i}`
    await $.turn.start({ text: `message ${id}`, turnId: id })
    await runStep($ as never, id, 0)
    await $.turn.complete({ answer: 'ok', durationMs: 1_000, isAborted: false, turnId: id, reason: 'answer', usage: WARM })
    await clock.advance(60_000)
  }

  let ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  // Default is all days, with every message accounted for — no fixed cut-off.
  expect((await ui.find({ key: 'msg-t-all' }))?.props.label).toBe('[全部]')
  expect(await ui.find({ key: 'msg-all' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /^列出 25 条 · 全部$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '第 1 / 2 页 · 共 25 条消息' })).toBeDefined()
  // Every row shows a full local date and time to the minute, never a weekday.
  expect(await ui.find({ type: 'Text', text: /#\d+ · \d{4}-\d{2}-\d{2} \d{2}:\d{2} · / })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /周[一二三四五六日] \d{1,2}:\d{2}/ })).toBeUndefined()
  // Newest first: the first page holds p24 but not the oldest p0. The chart
  // also names every message, so each row's own button is the reliable check.
  expect(await ui.find({ key: 'toggle-full-p24' })).toBeDefined()
  expect(await ui.find({ key: 'toggle-full-p0' })).toBeUndefined()

  // Page 2 really holds the older messages, and the page survives a remount.
  await ui.press({ key: 'msg-page-next' })
  await ui.unmount()
  ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: '第 2 / 2 页 · 共 25 条消息' })).toBeDefined()
  expect(await ui.find({ key: 'toggle-full-p0' })).toBeDefined()
  expect(await ui.find({ key: 'msg-page-prev' })).toBeDefined()

  // Changing the list's own time filter resets the page to the first one.
  await ui.press({ key: 'msg-t-all' })
  await ui.unmount()
  ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: '第 1 / 2 页 · 共 25 条消息' })).toBeDefined()
  await ui.unmount()
})

test('a row names its model, can show its full text, and a model switch says so at once', async ($, on) => {
  mock.clock(on, { now: NOW })
  const toasts: string[] = []
  engine(on, [WARM], [[]], toasts)
  chatAt(on, 'sess-own')

  await $.turn.start({ text: 'please rewrite the whole release notes', turnId: 't1' })
  await runStep($ as never, 't1', 0)
  await $.turn.complete({ answer: 'hi', durationMs: 1_000, isAborted: false, turnId: 't1', reason: 'answer', usage: WARM })

  let ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  // Each row names the model that actually ran it, independent of the price
  // table chosen above. This exchange ran on Opus 5.5.
  expect(await ui.find({ type: 'Text', text: /^#1 · .*Opus 5\.5/ })).toBeDefined()
  // "显示更多消息" is its own toggle, separate from 详情: it starts closed,
  // opens the stored prompt (the transcript keeps a 200-char preview, so this
  // is "more", not the literal full text), and that state survives a remount.
  expect((await ui.find({ key: 'toggle-full-t1' }))?.props.label).toBe('显示更多消息')
  expect(await ui.find({ key: 'full-t1' })).toBeUndefined()
  await ui.press({ key: 'toggle-full-t1' })
  await ui.unmount()
  ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.find({ key: 'toggle-full-t1' }))?.props.label).toBe('收起更多消息')
  expect(await ui.find({ key: 'full-t1' })).toBeDefined()
  // Switching a model announces the reprice immediately (a toast), instead of
  // silently switching only after the slow recalculation has finished.
  await ui.press({ key: 'deepseek-pro' })
  expect(toasts.some(t => /^正在按 Pro 重新计算价格…/.test(t))).toBe(true)
  await ui.unmount()
})

test('switching models reprices transcript history too, not just live rows', async ($, on) => {
  // The real case: the chat's older messages live in the transcript view,
  // not in the live list. Their money must move with the selected model.
  const T = Date.UTC(2026, 11, 3, 9, 0, 0)
  const clock = mock.clock(on, { now: T })
  const iso = (ms: number) => new Date(ms).toISOString()
  const MAIN = 'C:/cfg/projects/C--proj/sess-hist.jsonl'
  const cc = (u: Usage) => ({ input_tokens: u.input_tokens, output_tokens: u.output_tokens, cache_read_input_tokens: u.cache_read_input_tokens, cache_creation_input_tokens: u.cache_creation_input_tokens, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: u.cache_creation_input_tokens } })
  const transcript = [
    { type: 'user', uuid: 'u1', timestamp: iso(T), sessionId: 'sess-hist', origin: { kind: 'human' }, message: { role: 'user', content: 'an old message' } },
    { type: 'assistant', uuid: 'a1', timestamp: iso(T + 1_500), requestId: 'r1', message: { id: 'm1', model: WARM.model, role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'an old reply' }], usage: cc(WARM) } },
  ].map(o => JSON.stringify(o)).join('\n')
  engine(on, [WARM], [[]])
  const np = (p: string) => p.split(String.fromCharCode(92)).join('/')
  on('session.id', () => ({ value: 'sess-hist' }))
  on('session.root', () => ({ value: 'C:/proj' }))
  on('session.cwd', () => ({ value: 'C:/proj' }))
  on('env.get', (_: unknown, e: { name: string }) => ({ value: e.name === 'CLAUDE_CONFIG_DIR' ? 'C:/cfg' : undefined }))
  on('fs.exists', (_: unknown, e: { path: string }) => ({ value: np(e.path) === MAIN }))
  on('fs.stat', (_: unknown, e: { path: string }) => (np(e.path) === MAIN ? { value: { kind: 'file', size: transcript.length, mtimeMs: 0, isLink: false } } : { deny: 'missing' }))
  on('fs.read', (_: unknown, e: { path: string }) => (np(e.path) === MAIN ? { value: transcript } : { deny: 'missing' }))
  on('ui.log', () => ({ value: undefined }))

  await $.turn.start({ text: 'hi', turnId: 't1' })
  await runStep($ as never, 't1', 0)
  await $.turn.complete({ answer: 'ok', durationMs: 1_000, isAborted: false, turnId: 't1', reason: 'answer', usage: WARM })
  await clock.advance(2_000)

  let ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const inputText = async (): Promise<string> => JSON.stringify((await ui.find({ type: 'Text', text: /^输入 ¥/ }))?.children ?? [])
  const flash = await inputText()
  expect(flash).not.toBe('[]')
  await ui.press({ key: 'deepseek-pro' })
  await ui.unmount()
  ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.find({ key: 'deepseek-pro' }))?.props.label).toBe('[Pro]')
  expect(await inputText()).not.toBe(flash)
  await ui.unmount()
})

/** Local day key, the same one the calendar grid uses. */
function dayKeyOf(ms: number): string {
  const d = new Date(ms)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/** Last day key of a month. */
function monthEnd(month: string): string {
  const [y, m] = month.split('-').map(Number) as [number, number]
  return `${month}-${String(new Date(y, m, 0).getDate()).padStart(2, '0')}`
}

test('the headline message/token count is the whole chat, never the filtered window', async ($, on) => {
  const clock = mock.clock(on, { now: NOW })
  engine(on, [WARM, WARM], [[]])
  chatAt(on, 'sess-own')

  await $.turn.start({ text: 'one', turnId: 't1' })
  await runStep($ as never, 't1', 0)
  await $.turn.complete({ answer: 'ok', durationMs: 1_000, isAborted: false, turnId: 't1', reason: 'answer', usage: WARM })
  await clock.advance(1_000)
  await $.turn.start({ text: 'two', turnId: 't2' })
  await runStep($ as never, 't2', 0)
  await $.turn.complete({ answer: 'ok', durationMs: 1_000, isAborted: false, turnId: 't2', reason: 'answer', usage: WARM })

  let ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const headline = async (): Promise<string> =>
    JSON.stringify((await ui.find({ type: 'Text', text: /^\d+ 条消息 · [\d.]+M tokens$/ }))?.children ?? [])
  const before = await headline()
  expect(before).not.toBe('[]')
  // Empty the filter's hour set: its readout drops to zero, but the headline
  // above must go on counting every message this chat ever sent.
  await ui.press({ key: 'tf-hm-pick' })
  await ui.unmount()
  ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /· 点小时选择$/ })).toBeDefined()
  expect(await headline()).toBe(before)
  await ui.unmount()
})

test('本月 selects the whole current month as a range and pages back to it', async ($, on) => {
  mock.clock(on, { now: NOW })
  engine(on, [WARM], [[]])
  chatAt(on, 'sess-own')

  await $.turn.start({ text: 'one', turnId: 't1' })
  await runStep($ as never, 't1', 0)
  await $.turn.complete({ answer: 'ok', durationMs: 1_000, isAborted: false, turnId: 't1', reason: 'answer', usage: WARM })

  const month = dayKeyOf(NOW).slice(0, 7)
  const last = monthEnd(month)
  const days = +last.slice(8)

  let ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.find({ key: 'tf-month' }))?.props.label).toBe('本月')
  // Page away first: the shortcut must bring the grid back to this month.
  await ui.press({ key: 'tf-prev' })
  await ui.unmount()
  ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'tf-month' })
  await ui.unmount()
  ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.find({ key: 'tf-dm-range' }))?.props.label).toBe('[区间]')
  expect((await ui.find({ key: 'tf-month' }))?.props.label).toBe('[本月]')
  expect(await ui.find({ type: 'Text', text: `${month.replace('-', ' 年 ')} 月` })).toBeDefined()
  // The readout names the full month. The hour window is left as it was.
  expect(await ui.find({ type: 'Text', text: `${month.slice(5)}-01 – ${month.slice(5)}-${String(days).padStart(2, '0')} · ${days} 天 · 00:00 – 24:00` })).toBeDefined()
  await ui.unmount()
})

test('a day range can cross a month boundary, and paging keeps the first day', async ($, on) => {  mock.clock(on, { now: NOW })
  engine(on, [WARM], [[]])
  chatAt(on, 'sess-own')

  await $.turn.start({ text: 'one', turnId: 't1' })
  await runStep($ as never, 't1', 0)
  await $.turn.complete({ answer: 'ok', durationMs: 1_000, isAborted: false, turnId: 't1', reason: 'answer', usage: WARM })

  const today = dayKeyOf(NOW)
  const month = today.slice(0, 7)
  const [y, m] = month.split('-').map(Number) as [number, number]
  const prev = new Date(y, m - 2, 1)
  const prevMonth = `${prev.getFullYear()}-${String(prev.getMonth() + 1).padStart(2, '0')}`
  const prevKey = `${prevMonth}-15`
  const span = Math.round((Date.parse(`${today}T00:00:00`) - Date.parse(`${prevKey}T00:00:00`)) / 86_400_000) + 1

  let ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'tf-dm-range' })
  await ui.unmount()
  ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: `tf-day-${today}` })
  await ui.unmount()
  ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /，点第二个日期/ })).toBeDefined()
  // Paging back a month must not drop the placed first day.
  await ui.press({ key: 'tf-prev' })
  await ui.unmount()
  ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /，点第二个日期/ })).toBeDefined()
  // Finish the range in the previous month: the readout spans both months,
  // ordered by date rather than by the order the two days were clicked.
  await ui.press({ key: `tf-day-${prevKey}` })
  await ui.unmount()
  ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: `${prevMonth.slice(5)}-15 – ${today.slice(5)} · ${span} 天 · 00:00 – 24:00` })).toBeDefined()
  await ui.unmount()
})

test('the pane offers a workspace tab, and switching back keeps the chat', async ($, on) => {
  mock.clock(on, { now: NOW })
  engine(on, [WARM], [[]])
  await $.turn.start({ text: 'hello', turnId: 't1' })
  await runStep($ as never, 't1', 0)
  await $.turn.complete({ answer: 'ok', durationMs: 1_000, isAborted: false, turnId: 't1', reason: 'answer', usage: WARM })

  let ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.find({ key: 'tab-session' }))?.props.label).toBe('[本会话]')
  expect((await ui.find({ key: 'tab-workspace' }))?.props.label).toBe('工作区')
  await ui.press({ key: 'tab-workspace' })
  await ui.unmount()
  ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /^当前目录/ })).toBeDefined()
  await ui.press({ key: 'tab-session' })
  await ui.unmount()
  ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /hello/ })).toBeDefined()
  await ui.unmount()
})

test('the workspace tab totals the folder and lists each session by cost', async ($, on) => {
  mock.clock(on, { now: NOW })
  engine(on, [WARM], [[]])
  on('command.register', () => ({ value: { command: 'token-meter' } }))
  await $.turn.start({ text: 'hello', turnId: 't1' })
  await runStep($ as never, 't1', 0)
  await $.turn.complete({ answer: 'ok', durationMs: 1_000, isAborted: false, turnId: 't1', reason: 'answer', usage: WARM })

  // `/token-meter workspace-demo` fills the tab through the same command path
  // the real UI uses: two sessions, the second a resumed copy whose repeated
  // turn must not count twice.
  await $.command.run({ command: 'token-meter', args: 'workspace-demo' } as never)

  let ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /^当前目录及所有子目录 · 示例项目$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^2 个会话 · 3 条消息 · 1\.00M tokens$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /示例会话：改首页文案/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /示例会话：续聊分支/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /0\.80M tokens/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /0\.20M tokens/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /延续较早的会话/ })).toBeDefined()
  await ui.unmount()
})

test('the workspace list still shows every session when the filter hits no day', async ($, on) => {
  mock.clock(on, { now: NOW })
  engine(on, [WARM], [[]])
  on('command.register', () => ({ value: { command: 'token-meter' } }))
  await $.turn.start({ text: 'hello', turnId: 't1' })
  await runStep($ as never, 't1', 0)
  await $.turn.complete({ answer: 'ok', durationMs: 1_000, isAborted: false, turnId: 't1', reason: 'answer', usage: WARM })
  await $.command.run({ command: 'token-meter', args: 'workspace-demo' } as never)

  // The sample sessions all sit on "today". Pick yesterday: the reading goes
  // to zero, but the per-session list must stay, with each session's own total.
  const other = dayKeyOf(NOW - 86_400_000)
  let ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: `ws-day-${other}` })
  await ui.unmount()
  ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  // The calendar changed the reading, not the list's filter, and no stray
  // "no records" hint is drawn next to a list that never changed.
  expect((await ui.find({ key: 'ws-t-all' }))?.props.label).toBe('[全部]')
  expect(await ui.find({ type: 'Text', text: /本时段没有记录/ })).toBeUndefined()
  // Session rows carry the same full date and time, no weekday.
  expect(await ui.find({ type: 'Text', text: /^\d{4}-\d{2}-\d{2} \d{2}:\d{2} · 共 \d+ 条消息/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /示例会话：改首页文案/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /示例会话：续聊分支/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /0\.80M tokens/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /日历时段无记录/ })).toBeDefined()
  await ui.unmount()
})

test('the workspace session list has its own time filter, and the calendar alone never filters it', async ($, on) => {
  mock.clock(on, { now: NOW })
  engine(on, [WARM], [[]])
  on('command.register', () => ({ value: { command: 'token-meter' } }))
  await $.turn.start({ text: 'hello', turnId: 't1' })
  await runStep($ as never, 't1', 0)
  await $.turn.complete({ answer: 'ok', durationMs: 1_000, isAborted: false, turnId: 't1', reason: 'answer', usage: WARM })
  await $.command.run({ command: 'token-meter', args: 'workspace-demo' } as never)

  const yesterday = dayKeyOf(NOW - 86_400_000)
  const first = /示例会话：改首页文案/
  const second = /示例会话：续聊分支/
  let ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  // Default: every session, with the list's own time filter on "全部".
  expect((await ui.find({ key: 'ws-t-all' }))?.props.label).toBe('[全部]')
  expect(await ui.find({ type: 'Text', text: /列出 \d+ \/ \d+ 个 · 全部/ })).toBeDefined()
  // No fixed cut-off button either: the session list pages through everything.
  expect(await ui.find({ key: 'ws-all' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: first })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: second })).toBeDefined()

  // Picking a calendar day changes the reading, not the list.
  await ui.press({ key: `ws-day-${yesterday}` })
  await ui.unmount()
  ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  // The list's header still says "all": the calendar alone never filters it.
  expect(await ui.find({ type: 'Text', text: /列出 \d+ \/ \d+ 个 · 全部/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: first })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: second })).toBeDefined()

  // The list's own "昨天" really filters: neither sample session was active then.
  await ui.press({ key: 'ws-t-yesterday' })
  await ui.unmount()
  ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.find({ key: 'ws-t-yesterday' }))?.props.label).toBe('[昨天]')
  expect(await ui.find({ type: 'Text', text: first })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: second })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /范围没有会话/ })).toBeDefined()

  // "全部" restores the list; "按日历" is the only mode that follows the calendar.
  await ui.press({ key: 'ws-t-all' })
  await ui.unmount()
  ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: first })).toBeDefined()
  await ui.press({ key: 'ws-t-picked' })
  await ui.unmount()
  ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: first })).toBeUndefined()
  await ui.press({ key: 'ws-tf-today' })
  await ui.unmount()
  ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: first })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: second })).toBeDefined()
  await ui.unmount()
})

test('all six vendors are reachable, each with its own model list and price note', async ($, on) => {
  mock.clock(on, { now: NOW })
  engine(on, [WARM], [[]])
  chatAt(on, 'sess-own')
  await $.turn.start({ text: 'hello', turnId: 't1' })
  await runStep($ as never, 't1', 0)
  await $.turn.complete({ answer: 'hi', durationMs: 1_000, isAborted: false, turnId: 't1', reason: 'answer', usage: WARM })

  let ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  for (const v of ['deepseek', 'openai', 'claude', 'kimi', 'minimax', 'glm']) {
    expect(await ui.find({ key: `vendor-${v}` })).toBeDefined()
  }
  // A narrow Pane lays the buttons out in explicit rows; their keys survive it.
  expect(await ui.find({ key: 'vendor-row-0' })).toBeDefined()

  // ChatGPT: its models show up and the headline names the one landed on.
  await ui.press({ key: 'vendor-openai' })
  await ui.unmount()
  ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.find({ key: 'vendor-openai' }))?.props.label).toBe('[ChatGPT]')
  expect(await ui.find({ key: 'openai-gpt-6-1-sol' })).toBeDefined()
  expect(await ui.find({ key: 'openai-gpt-5-5-pro' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^API 等价 · 6\.1 Sol$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^\$1 \/ \$5 每百万 tokens$/ })).toBeDefined()

  // Kimi and MiniMax quote in yuan; the note names the selected card.
  await ui.press({ key: 'vendor-kimi' })
  await ui.unmount()
  ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.find({ key: 'vendor-kimi' }))?.props.label).toBe('[Kimi]')
  expect(await ui.find({ key: 'kimi-k3-1-pro' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /¥13 \/ ¥68/ })).toBeDefined()

  await ui.press({ key: 'vendor-minimax' })
  await ui.unmount()
  ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.find({ key: 'vendor-minimax' }))?.props.label).toBe('[MiniMax]')
  expect(await ui.find({ key: 'minimax-m4' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /¥5 \/ ¥20/ })).toBeDefined()

  // GLM (Zhipu) quotes in yuan too; its cache-hit price is on the same note.
  await ui.press({ key: 'vendor-glm' })
  await ui.unmount()
  ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.find({ key: 'vendor-glm' }))?.props.label).toBe('[GLM]')
  expect(await ui.find({ key: 'glm-5-3' })).toBeDefined()
  expect(await ui.find({ key: 'glm-5-3-flash' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /¥8 \/ ¥28/ })).toBeDefined()

  // Claude now has pinned models as well as "whatever actually ran".
  await ui.press({ key: 'vendor-claude' })
  await ui.unmount()
  ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ key: 'claude-opus-5-5' })).toBeDefined()
  expect(await ui.find({ key: 'claude-haiku-5-5' })).toBeDefined()
  await ui.unmount()
})
