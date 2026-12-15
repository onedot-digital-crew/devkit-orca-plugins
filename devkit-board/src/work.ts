// Current work and project info: workspaces and agents from Orca's plugin host API, Runs from the Orca CLI.
// Everything here is best effort: a missing gh, an unreachable Orca or an empty workspace
// leaves that section empty, never the whole panel.
import { readFile, readdir } from 'node:fs/promises'
import { basename, join } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import { devkit, run } from './exec'
import type { BoardModelChoice, BoardProject, BoardWork, ModelChoice } from './protocol'

// A title that quotes an Orca id (`run_ce5aff5565de`) is machine text, not a name.
const ID = /\b(run|task|ctx)_[0-9a-f]{6,}/
const named = (s: string | null | undefined) => (s && !ID.test(s) ? s : '')
// devkit's independent seats (orca_review.rs) title their Task "<role>: independent verdict|opinion".
const REVIEW_SEAT = /: independent (verdict|opinion)$/
export type Settings = { run: string; environment: string }

/** A list Orca cut short is no basis for readiness: fail closed on any truncation marker. */
export function complete<P extends Record<string, unknown>>(page: P, what: string): P {
  if (page.page !== undefined && (!page.page || typeof page.page !== 'object' || Array.isArray(page.page))) {
    throw new Error(what + ' ist unvollständig. Ungültige Seitenangabe.')
  }
  const nested = (page.page ?? {}) as Record<string, unknown>
  const more = [page.truncated, page.hasMore, nested.truncated, nested.hasMore].some((flag) => flag !== undefined && flag !== false)
  const cursor = [page.nextCursor, nested.nextCursor].some((value) => value !== undefined && value !== null)
  if (more || cursor) throw new Error(what + ' ist unvollständig. Orca hat die Liste gekürzt.')
  return page
}

export const isLocal = (w: { hostId?: string | null }) => w.hostId == null || w.hostId === 'local'

// Handles belong to the server that issued them. Never infer project identity from a name or path.
async function environment(selector: string, workspace: { hostId: string | null }) {
  if (!selector || selector === 'local') {
    if (isLocal(workspace)) return 'local'
  } else if (workspace.hostId?.startsWith('runtime:')) {
    const page = await orca<{ environments: { id: string; name: string; runtimeId?: string }[] }>(['environment', 'list'])
    const matches = complete(page, 'environment list').environments.filter((e) => e.name === selector || e.id === selector)
    const entry = matches[0]
    if (matches.length === 1 && entry?.runtimeId && entry.id && workspace.hostId === 'runtime:' + entry.runtimeId) return entry.id
  }
  throw new Error('Die Orca-Umgebung passt nicht zum aktiven Workspace.')
}

/** Orca's run-list is global. Only a coordinator terminal in this project proves membership. */
export async function target(settings: Settings, scope: Awaited<ReturnType<typeof projectScope>>) {
  if (!scope.active) return null
  const env = ['--environment', await environment(settings.environment, scope.active)]
  const terminals = new Set((await Promise.all(scope.members.map(async (w) => {
    const page = await host.call('terminal.list', { workspaceId: w.id })
    return complete(page, 'terminal.list').terminals.map((t) => t.id)
  }))).flat())
  if (!terminals.size) return null
  type Run = { id: string; objective?: string; coordinator_handle?: string | null }
  const seen = new Set<string>()
  let found: Run | undefined
  let cursor: string | undefined
  do {
    const page = await orca<{ runs: Run[]; nextCursor?: unknown }>([
      'orchestration', 'run-list', '--full', '--limit', '100', ...(cursor ? ['--cursor', cursor] : []), ...env
    ])
    const { nextCursor, ...rest } = page
    complete(rest, 'run-list')
    found ??= page.runs.find((r) => r.coordinator_handle && terminals.has(r.coordinator_handle) &&
      (!settings.run || settings.run === r.id) && !r.objective?.startsWith('review:') && !REVIEW_SEAT.test(r.objective ?? ''))
    if (nextCursor == null) break
    if (typeof nextCursor !== 'string' || !nextCursor.trim() || seen.has(nextCursor) || seen.size >= 99) {
      throw new Error('run-list ist unvollständig. Orca konnte keine weiteren Seiten laden.')
    }
    seen.add(nextCursor)
    cursor = nextCursor
  } while (cursor)
  if (!found) return null
  return { run: found.id, env, objective: found.objective }
}

export async function runSettings(api: OrcaWorkerApi): Promise<Settings> {
  const all = await api.settings.get()
  return { run: String(all.specsRun ?? ''), environment: String(all.specsEnvironment ?? '') || 'local' }
}

const NEEDS = new Set(['waiting', 'blocked'])
const LIVE = new Set([...NEEDS, 'working'])

let orcaBin: string | undefined
// Bare `orca` can be GNOME's screen reader: ask devkit which binary is Orca.
export async function orca<T>(args: string[], timeout = 20_000): Promise<T> {
  orcaBin ??= (await devkit(['orca-detect', '--print-bin'], Math.min(timeout, 15_000))).trim()
  const answer = JSON.parse((await run(orcaBin, [...args, '--json'], { timeout, maxBuffer: 8 << 20 })).stdout)
  return (answer.result ?? answer) as T
}

const best = async <T>(fallback: T, read: () => Promise<T>): Promise<T> => {
  try {
    return await read()
  } catch {
    return fallback
  }
}

let host: OrcaWorkerApi['host']
export const useHost = (api: OrcaWorkerApi['host']) => void (host = api)

export async function workspaces() {
  const page = await host.call('workspace.list', { includeStatus: true })
  return complete(page, 'Workspace-Liste').workspaces
}

/** The focused workspace, or undefined when Orca names none. */
export async function activeWorkspace(all?: Awaited<ReturnType<typeof workspaces>>) {
  const id = (await host.call('workspace.readContext'))?.workspaceId
  return id ? (all ?? (await workspaces())).find((w) => w.id === id) : undefined
}

export async function projectScope() {
  const all = await workspaces()
  const active = await activeWorkspace(all)
  const members = active ? all.filter((w) => w.id === active.id ||
    (active.projectId && w.projectId === active.projectId && w.hostId === active.hostId)) : []
  return { active, members: members.filter((w) => w.status?.terminalCount !== 0) }
}

/** Live agents per workspace. The plugin host includes remote workspaces. */
async function liveGroups() {
  const scope = await projectScope()
  const listed = await Promise.all(
    scope.members.map(async (w) => {
      const label = w.name || basename(w.path)
      const occurrences = new Map<string, number>()
      const byTitle = new Map<string, string[]>()
      const agents = complete(await host.call('agents.list', { workspaceId: w.id }), 'agents.list').agents
        .filter((a) => LIVE.has(a.state))
        .map((a) => {
          const task = named(a.task?.title)
          const runtime = a.agent?.replace(/^./, (c) => c.toUpperCase()) || 'Agent'
          const title = task && task !== label ? task : runtime
          // Some agents have neither a terminal nor a session. Keep even identical rows addressable.
          const identity = JSON.stringify([w.id, a.sessionId, a.terminalId, a.sessionId || a.terminalId ? null : a.stateStartedAt])
          const count = (occurrences.get(identity) ?? 0) + 1
          occurrences.set(identity, count)
          const key = identity + ':' + count
          const keys = byTitle.get(title) ?? []
          keys.push(key)
          byTitle.set(title, keys)
          return { key, title, state: a.state as string, terminal: a.terminalId }
        })
      // Number only collisions, in native identity order before the owner-first split.
      for (const keys of byTitle.values()) keys.sort()
      for (const a of agents) {
        const keys = byTitle.get(a.title)
        if (keys && keys.length > 1) a.title += ' ' + (keys.indexOf(a.key) + 1)
      }
      return { workspaceId: w.id, label, agents }
    })
  )
  // Every agent that needs the owner comes before any working one, still grouped by workspace.
  const part = (needs: boolean) => listed.map((w) => ({ workspaceId: w.workspaceId, label: w.label, agents: w.agents.filter((a) => NEEDS.has(a.state) === needs) }))
  const groups = [...part(true), ...part(false)].filter((group) => group.agents.length > 0)
  return { groups, ...scope }
}

/** A failed workspace read leaves `groups` null with its `error`; project data stays hidden. */
export async function readWork(api: OrcaWorkerApi): Promise<BoardWork> {
  const live = await liveGroups().catch((e: Error) => e)
  const failed = live instanceof Error
  // Without the active workspace gh would list the worker's own repository; prs stays null instead.
  let prs: BoardWork['prs'] = null
  let prError: string | undefined
  if (!failed && live.active && isLocal(live.active)) {
    try {
      const out = await run('gh', ['pr', 'list', '--state', 'open', '--limit', '8', '--json', 'number,title,url,isDraft'], { timeout: 15_000, cwd: live.active.path })
      prs = (JSON.parse(out.stdout) as { number: number; title: string; url: string; isDraft: boolean }[]).map((p) => ({ number: p.number, title: p.title, url: p.url, draft: p.isDraft }))
    } catch {
      prError = 'Pull Requests konnten nicht geladen werden.'
    }
  }
  const coordinator = failed || !live.active ? null : await best<BoardWork['coordinator']>(null, async () => {
    const latest = await target(await runSettings(api), live)
    if (!latest) return null
    const page = await orca<{ tasks: { status: string; title?: string; task_title?: string }[]; truncated?: boolean; hasMore?: boolean; nextCursor?: unknown }>(['orchestration', 'task-list', '--run', latest.run, ...latest.env])
    const { tasks } = complete(page, 'task-list')
    const done = tasks.filter((t) => t.status === 'completed').length
    // A Run is named by its objective's first line. Without a usable one (empty or quoting ids) the first
    // open Task names it, except a review seat's Task: that names the seat, not the Run.
    const line = named((latest.objective ?? '').split('\n')[0].trim())
    const open = tasks.find((t) => t.status !== 'completed' && !REVIEW_SEAT.test(t.title ?? t.task_title ?? ''))
    const task = named(open?.title ?? open?.task_title)
    return { title: line || task || 'Koordination', open: tasks.length - done, done }
  })
  return failed ? { groups: null, error: live.message, prs, coordinator } : { groups: live.groups, error: null, prs, prError, coordinator }
}

export async function openTerminal(terminalId: string): Promise<{ ok: boolean; message: string }> {
  const { focused } = await host.call('terminal.focus', { terminalId })
  return focused ? { ok: true, message: '' } : { ok: false, message: 'Orca hat das Öffnen des Terminals nicht bestätigt.' }
}

export async function readProject(): Promise<BoardProject> {
  const active = await activeWorkspace()
  if (!active) return { name: '', stack: '', providers: [], design: '' }
  if (!isLocal(active)) return { project: active.project || undefined, name: active.name || basename(active.path), stack: '', providers: [], design: '' }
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
  return { project: active.project || undefined, name: active.name || basename(path), stack, providers, design }
}

export const TIERS = ['explore', 'implement', 'architecture', 'review']
export const RUNTIMES = ['claude', 'codex', 'pi']
const providers: Record<string, string> = { claude: 'anthropic', codex: 'openai-codex' }
const modelTarget = (root: string) => ['--worktree', 'path:' + root, '--environment', 'local']

async function nativeChoices(runtime: string, root: string): Promise<ModelChoice[]> {
  const inventory = await orca<{ models: { id: string; efforts?: { value: string }[]; defaultEffort?: string }[] }>(
    ['agent', 'models', '--agent', runtime, ...modelTarget(root)]
  )
  return complete(inventory, 'agent models').models.flatMap(({ id, efforts, defaultEffort }) => {
    if (typeof id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/.test(id)) return []
    const slash = runtime === 'pi' ? id.indexOf('/') : -1
    const provider = slash < 0 ? providers[runtime] : id.slice(0, slash)
    const model = id.slice(slash + 1)
    if (!provider || !model) return []
    const levels = (efforts ?? []).map(({ value }) => value).filter((value) => /^[a-z0-9][a-z0-9-]*$/.test(value))
    return [{ runtime, provider, model, effort: defaultEffort && levels.includes(defaultEffort) ? defaultEffort : '', efforts: levels }]
  })
}

export async function catalog(root: string) {
  const inventory = await orca<{ agents: { id: string }[] }>(['agent', 'installed', ...modelTarget(root)])
  const { agents } = complete(inventory, 'agent installed')
  const results = await Promise.allSettled(RUNTIMES.filter((id) => agents.some((agent) => agent.id === id)).map((id) => nativeChoices(id, root)))
  return {
    choices: results.flatMap((result) => result.status === 'fulfilled' ? result.value : []),
    error: results.some((result) => result.status === 'rejected') ? 'Einige Orca-Modelllisten sind nicht verfügbar.' : null
  }
}

function sameModel(a: BoardModelChoice, b: BoardModelChoice): boolean {
  return a.runtime === b.runtime && a.provider === b.provider && a.model === b.model
}

export async function modelArgs(choice: BoardModelChoice, root: string): Promise<string[]> {
  const options = await nativeChoices(choice.runtime, root)
  const offered = options.find((item) => sameModel(item, choice))
  if (!offered || (choice.effort !== undefined && !offered.efforts.includes(choice.effort))) {
    throw new Error('Das gespeicherte Modell oder sein Aufwand ist in Orca nicht verfügbar.')
  }
  const id = choice.runtime === 'pi' ? choice.provider + '/' + choice.model : choice.model
  return ['--agent', choice.runtime, '--model', id, ...(choice.effort ? ['--effort', choice.effort] : [])]
}

export async function launchModel(args: string[], root: string, workspaceId: string, prompt: string): Promise<string> {
  const reply = await orca<{ worktreeId: string; outcome?: { kind: string; handle: string }; prompt?: { outcome: string } }>(
    ['agent', 'launch', ...args, ...modelTarget(root), '--surface', 'terminal', '--prompt', prompt]
  )
  if (reply.worktreeId !== workspaceId || reply.outcome?.kind !== 'terminal' || !reply.outcome.handle || reply.prompt?.outcome !== 'handed-to-terminal') {
    throw new Error('Orca hat Terminal oder Auftragsübergabe nicht bestätigt. Bitte das Terminal prüfen.')
  }
  return reply.outcome.handle
}
