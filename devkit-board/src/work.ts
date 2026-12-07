// Current work and project info, read from Orca and git through the devkit-resolved CLIs.
// Everything here is best effort: a missing gh, an unreachable Orca or an empty workspace
// leaves that section empty, never the whole panel.
import { readFile, readdir } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { devkit, run } from './exec'
import type { BoardProject, BoardWork } from './protocol'

type Agent = {
  state?: string
  conversationName?: string | null
  taskTitle?: string | null
  /** `<tabId>:<leafId>`; `terminal list` maps it to a terminal handle. */
  paneKey?: string | null
  mainAgent?: { state?: string }
}
type Terminal = { handle: string; tabId?: string; leafId?: string }
type Tree = { displayName?: string; path: string; isActive?: boolean; agents?: Agent[] }

// Orca prefixes a tab's name with its own state ("Ready | barreleye | branch"): not a title.
const STATE_NAME = /^\w+ \| /
const NEEDS = new Set(['waiting', 'blocked'])
const LIVE = new Set([...NEEDS, 'working'])

let orcaBin: string | undefined
// Bare `orca` can be GNOME's screen reader: ask devkit which binary is Orca.
async function orca<T>(args: string[]): Promise<T> {
  orcaBin ??= (await devkit(['orca-detect', '--print-bin'], 15_000)).trim()
  const answer = JSON.parse((await run(orcaBin, [...args, '--json'], { timeout: 20_000, maxBuffer: 8 << 20 })).stdout)
  return (answer.result ?? answer) as T
}

const best = async <T>(fallback: T, read: () => Promise<T>): Promise<T> => {
  try {
    return await read()
  } catch {
    return fallback
  }
}

type Page = Record<string, unknown> & { truncated?: unknown; totalCount?: unknown; page?: Record<string, unknown> }

/**
 * Whether a native list page is complete, after devkit's own contract
 * (rust/devkit/src/support/orca_receipt/inventory.rs): flags at both levels are booleans and false or
 * absent, no cursor remains, and the rows match `totalCount`.
 */
function complete(page: Page, key: string): boolean {
  const nested = page.page
  if (nested !== undefined && (typeof nested !== 'object' || nested === null || Array.isArray(nested))) return false
  const flags = [page.truncated, page.hasMore, nested?.truncated, nested?.hasMore]
  const cursors = [page.nextCursor, nested?.nextCursor]
  return (
    flags.every((flag) => flag === undefined || flag === false) &&
    cursors.every((cursor) => cursor === undefined || cursor === null || cursor === '') &&
    Array.isArray(page[key]) && page[key].length === page.totalCount
  )
}

/** A whole Orca list: an incomplete page is read again at its total, and a list still short fails. */
async function all<T>(args: string[], key: string): Promise<T[]> {
  const whole = (page: Page) => (complete(page, key) ? (page[key] as T[]) : null)
  const first = await orca<Page>(args)
  const rows = whole(first) ?? (typeof first.totalCount === 'number' ? whole(await orca<Page>([...args, '--limit', String(first.totalCount)])) : null)
  if (!rows) throw new Error(`orca ${args.join(' ')} returned an incomplete list`)
  return rows
}

async function activePath(): Promise<{ trees: Tree[]; active: Tree | undefined }> {
  const worktrees = await all<Tree>(['worktree', 'ps'], 'worktrees')
  return { trees: worktrees, active: worktrees.find((t) => t.isActive) }
}

/** Live agents per workspace, from Orca alone: what both the panel and a terminal click trust. */
async function liveGroups(): Promise<{ groups: BoardWork['groups']; note: string | null; active: Tree | undefined }> {
  const { trees, active } = await activePath()
  // Without terminals the rows still show; the note says why a click cannot open one.
  let note: string | null = null
  const terminals = await all<Terminal>(['terminal', 'list'], 'terminals').catch((e: Error) => ((note = 'Agent terminals could not be read: ' + e.message), []))
  const handles = new Map(terminals.map((t) => [`${t.tabId}:${t.leafId}`, t.handle]))
  const workspaces = trees.map((tree) => {
    const label = tree.displayName || basename(tree.path)
    const agents = (tree.agents ?? [])
      .map((a) => {
        const name = a.taskTitle || (a.conversationName && !STATE_NAME.test(a.conversationName) ? a.conversationName : '')
        return { title: name === label ? '' : name ?? '', state: a.mainAgent?.state ?? a.state ?? '', terminal: (a.paneKey && handles.get(a.paneKey)) || null }
      })
      .filter((a) => LIVE.has(a.state))
    // Untitled agents of one workspace keep distinct names across the owner-first split.
    return { label, agents: agents.length > 1 ? agents.map((a, i) => ({ ...a, title: a.title || 'Agent ' + (i + 1) })) : agents }
  })
  // Every agent that needs the owner comes before any working one, still grouped by workspace.
  const part = (needs: boolean) => workspaces.map((w) => ({ label: w.label, agents: w.agents.filter((a) => NEEDS.has(a.state) === needs) }))
  const groups = [...part(true), ...part(false)].filter((group) => group.agents.length > 0)
  return { groups, note, active }
}

/** A failed workspace read leaves `groups` null with its `error`; PRs and the Run still load. */
export async function readWork(): Promise<BoardWork> {
  const live = await liveGroups().catch((e: Error) => e)
  const failed = live instanceof Error
  // Without the active workspace gh would list the worker's own repository; prs stays null instead.
  const prs = failed || !live.active ? null : await best([], async () => {
    const out = await run('gh', ['pr', 'list', '--state', 'open', '--limit', '8', '--json', 'number,title,url,isDraft'], { timeout: 15_000, cwd: live.active?.path })
    return (JSON.parse(out.stdout) as { number: number; title: string; url: string; isDraft: boolean }[]).map((p) => ({ number: p.number, title: p.title, url: p.url, draft: p.isDraft }))
  })
  const coordinator = await best<BoardWork['coordinator']>(null, async () => {
    const [latest] = (await orca<{ runs: { id: string; objective?: string }[] }>(['orchestration', 'run-list', '--limit', '1'])).runs
    if (!latest) return null
    const { tasks } = await orca<{ tasks: { status: string }[] }>(['orchestration', 'task-list', '--run', latest.id])
    const done = tasks.filter((t) => t.status === 'completed').length
    // The objective is the coordinator's whole prompt; only a short first line reads as a title.
    const line = (latest.objective ?? '').split('\n')[0].trim()
    return { title: line && line.length <= 60 ? line : 'Coordinator run', open: tasks.length - done, done }
  })
  return failed
    ? { groups: null, error: live.message, prs, coordinator, note: null }
    : { groups: live.groups, error: null, prs, coordinator, note: live.note }
}

/** Shows an agent's terminal, only one the current work lists; the answer says why not. */
export async function openTerminal(terminal: string): Promise<{ ok: boolean; message: string }> {
  const { groups, note } = await liveGroups()
  if (!groups.some((group) => group.agents.some((a) => a.terminal === terminal))) return { ok: false, message: note ?? 'This agent is no longer running.' }
  const answer = await orca<{ navigated?: boolean }>(['terminal', 'switch', '--terminal', terminal])
  // A switch is only a request until Orca confirms it showed the terminal (Orca #52219).
  return answer.navigated === true ? { ok: true, message: '' } : { ok: false, message: 'Asked Orca to show the terminal; it did not confirm.' }
}

export async function readProject(): Promise<BoardProject> {
  const { active } = await activePath()
  if (!active) return { name: '', stack: '', providers: [], design: '' }
  const path = active.path
  const stack = await best('', async () => /stack_profile=(\S+)/.exec(await devkit(['detect-stack', path], 15_000))?.[1] ?? '')
  const providers = await best([] as string[], async () => Object.keys(JSON.parse(await readFile(join(path, '.mcp.json'), 'utf8')).mcpServers ?? {}))
  const design = await readdir(join(path, 'design')).then((files) => {
    const pens = files.filter((f) => f.endsWith('.pen'))
    return pens.length ? `${pens.length} .pen canvas${pens.length > 1 ? 'es' : ''}` : 'none'
  }, (e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return 'none'
    throw e
  })
  return { name: active.displayName ?? path, stack, providers, design }
}
