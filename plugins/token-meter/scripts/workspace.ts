// Summarizes a whole workspace — every session in a local folder and all of its
// subdirectories / git worktrees — for the token-meter mod. The mod cannot walk
// hundreds of transcripts itself, so
// it runs this as a separate process and draws the JSON printed here.
//
//   node workspace.ts <project-dir-or-slug> [--plan deepseek-flash|deepseek-pro|claude]
//
// Needs Node 22.18+ (runs TypeScript directly).

import { listWorkspaceSessions, projectSlug, projectsRoot } from '../cli/sessions.ts'
import { aggregateWorkspace } from '../lib/workspace.ts'
import { isPlanKey } from '../lib/plan.ts'

const args = process.argv.slice(2)
const target = args.find(a => !a.startsWith('--'))
const planArg = args[args.indexOf('--plan') + 1]

if (!target) {
  process.stderr.write('用法：node workspace.ts <项目目录或 slug> [--plan deepseek-flash|deepseek-pro|claude]\n')
  process.exit(2)
}

try {
  // A real path is slugged the way Claude Code names the project folder; a bare
  // slug (what the mod has from the transcript's own path) is used as is.
  const slug = /[\\/]/.test(target) ? projectSlug(target) : target
  const files = listWorkspaceSessions(projectsRoot(), slug)
  const view = aggregateWorkspace(files, { plan: isPlanKey(planArg) ? planArg : 'deepseek-flash', dir: slug })
  process.stdout.write(JSON.stringify(view))
} catch (err) {
  process.stderr.write(`读取失败：${(err as Error).message}\n`)
  process.exit(1)
}
