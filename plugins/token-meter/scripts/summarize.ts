// Summarizes one session transcript for the token-meter mod, which can only
// read files up to 4 MiB itself. Prints the session's MeterView as JSON.
//
//   node summarize.ts <session.jsonl> [--ttl 1h|5m] [--plan deepseek-flash|deepseek-pro|claude]
//
// Needs Node 22.18+ (runs TypeScript directly).

import { loadSession } from '../cli/sessions.ts'
import { buildTranscriptView } from '../lib/view.ts'
import { isPlanKey, setActivePlan } from '../lib/plan.ts'

const args = process.argv.slice(2)
const path = args.find(a => !a.startsWith('--'))
const ttlArg = args[args.indexOf('--ttl') + 1]
const ttl = ttlArg === '5m' ? '5m' : '1h'
const planArg = args[args.indexOf('--plan') + 1]

if (!path) {
  process.stderr.write('用法：node summarize.ts <session.jsonl> [--ttl 1h|5m] [--plan deepseek-flash|deepseek-pro|claude]\n')
  process.exit(2)
}

try {
  // The helper is a separate process: it starts on the default plan, so the
  // mod passes the one it is drawing with. `buildTranscriptView` reads it.
  if (isPlanKey(planArg)) setActivePlan(planArg)
  const { file, parsed } = loadSession(path)
  // The file's own session id: a fork's copied history stays out of its spend.
  process.stdout.write(JSON.stringify(buildTranscriptView(parsed, ttl, Date.now(), file.id)))
} catch (err) {
  process.stderr.write(`读取失败：${(err as Error).message}\n`)
  process.exit(1)
}
