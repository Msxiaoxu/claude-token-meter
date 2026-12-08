// The workspace fold, on synthetic transcripts: every session a project folder
// holds, counted once even when a resumed copy repeats an earlier session.

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { listSessions, listWorkspaceSessions } from '../plugins/token-meter/cli/sessions.ts'
import { aggregateWorkspace, hourKey } from '../plugins/token-meter/lib/workspace.ts'

const SLUG = 'D--00-mycode-demo'
const CWD = 'D:/00-mycode/demo'
const T0 = new Date(2026, 11, 1, 10, 5, 0).getTime()
const T1 = new Date(2026, 11, 2, 14, 30, 0).getTime()

let n = 0
const uid = () => `u-${++n}`

function promptLine(at: number, text: string, cwd = CWD): string {
  return JSON.stringify({ type: 'user', cwd, uuid: uid(), timestamp: new Date(at).toISOString(), promptId: 'p1', origin: { kind: 'human' }, message: { role: 'user', content: text } })
}

function replyLine(at: number, id: string, u: { read?: number; w5m?: number; out?: number }): string {
  return JSON.stringify({
    type: 'assistant',
    uuid: uid(),
    timestamp: new Date(at).toISOString(),
    requestId: `req-${id}`,
    message: {
      id: `msg-${id}`,
      model: 'claude-opus-5-5',
      role: 'assistant',
      content: [{ type: 'text', text: 'ok' }],
      stop_reason: 'end_turn',
      usage: {
        input_tokens: 2,
        output_tokens: u.out ?? 1_500,
        cache_read_input_tokens: u.read ?? 200_000,
        cache_creation_input_tokens: u.w5m ?? 2_000,
        cache_creation: { ephemeral_5m_input_tokens: u.w5m ?? 2_000, ephemeral_1h_input_tokens: 0 },
      },
    },
  })
}

/** A project folder with an original session and a resumed copy that repeats it. */
function setup(): string {
  const root = mkdtempSync(join(tmpdir(), 'token-meter-ws-'))
  const dir = join(root, SLUG)
  mkdirSync(dir)
  const original = 'aaaaaaaa-1111-4111-8111-111111111111.jsonl'
  const copy = 'bbbbbbbb-2222-4222-8222-222222222222.jsonl'
  const first = [promptLine(T0, 'one'), replyLine(T0 + 60_000, 'a', {})].join('\n')
  // The copy starts with the original's two lines, then adds a turn of its own.
  const second = [first, promptLine(T1, 'two'), replyLine(T1 + 60_000, 'b', { read: 100_000, out: 800 })].join('\n')
  writeFileSync(join(dir, original), first)
  writeFileSync(join(dir, copy), second)
  // Created later, the copy must not claim the shared request in its own row.
  utimesSync(join(dir, original), new Date(T0 - 60_000), new Date(T0 - 60_000))
  utimesSync(join(dir, copy), new Date(T1), new Date(T1))
  return root
}

test('a workspace counts a resumed copy only once, and keeps each session', () => {
  const root = setup()
  try {
    const files = listSessions(root, SLUG)
    assert.equal(files.length, 2)
    const v = aggregateWorkspace(files, { plan: 'claude', dir: SLUG })
    assert.equal(v.sessions.length, 2)
    assert.equal(v.totals.sessions, 2)
    // Two turns in all: the copy's repeated prompt and answer are not a second pair.
    assert.equal(v.totals.messages, 2)
    const copy = v.sessions.find(s => s.copy)
    const original = v.sessions.find(s => !s.copy)
    assert.ok(copy)
    assert.ok(original)
    assert.equal(copy.msgs, 1)
    assert.ok(copy.usd > 0)
    // The shared hour belongs to the original alone; the copy owns the new hour.
    assert.ok(original.buckets.some(b => b.k === hourKey(T0)))
    assert.ok(copy.buckets.every(b => b.k !== hourKey(T0)))
    assert.ok(copy.buckets.some(b => b.k === hourKey(T1)))
    // Every session's money adds up to the workspace total.
    assert.equal(v.sessions.reduce((s, x) => s + x.usd, 0), v.totals.usd)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('the same workspace moves when the price table changes', () => {
  const root = setup()
  try {
    const files = listSessions(root, SLUG)
    const claude = aggregateWorkspace(files, { plan: 'claude', dir: SLUG })
    const flash = aggregateWorkspace(files, { plan: 'deepseek-flash', dir: SLUG })
    assert.ok(claude.totals.usd > flash.totals.usd * 5)
    assert.equal(claude.totals.messages, flash.totals.messages)
    assert.equal(claude.totals.sessions, flash.totals.sessions)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a workspace includes child folders and worktrees, but not prefix-looking siblings', () => {
  const root = setup()
  try {
    const child = join(root, `${SLUG}-claude-worktrees-demo`)
    const sibling = join(root, `${SLUG}-other`)
    mkdirSync(child)
    mkdirSync(sibling)
    writeFileSync(
      join(child, 'cccccccc-3333-4333-8333-333333333333.jsonl'),
      [promptLine(T1, 'child', `${CWD}/.claude/worktrees/demo`), replyLine(T1 + 60_000, 'c', { read: 50_000 })].join('\n'),
    )
    writeFileSync(
      join(sibling, 'dddddddd-4444-4444-8444-444444444444.jsonl'),
      [promptLine(T1, 'sibling', `${CWD}-other`), replyLine(T1 + 60_000, 'd', { read: 90_000 })].join('\n'),
    )

    const files = listWorkspaceSessions(root, SLUG)
    assert.equal(files.length, 3)
    assert.ok(files.some(f => f.project === child.slice(root.length + 1)))
    assert.ok(files.every(f => f.project !== sibling.slice(root.length + 1)))

    const v = aggregateWorkspace(files, { plan: 'claude', dir: SLUG })
    assert.equal(v.scope, 'tree')
    assert.equal(v.totals.sessions, 3)
    assert.equal(v.totals.messages, 3)
    assert.ok(v.totals.tokens > 350_000)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('an empty workspace is an empty view, not an error', () => {
  const root = mkdtempSync(join(tmpdir(), 'token-meter-ws-'))
  try {
    mkdirSync(join(root, SLUG))
    const v = aggregateWorkspace(listSessions(root, SLUG), { plan: 'claude', dir: SLUG })
    assert.deepEqual(v.sessions, [])
    assert.equal(v.totals.usd, 0)
    assert.equal(v.totals.sessions, 0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
