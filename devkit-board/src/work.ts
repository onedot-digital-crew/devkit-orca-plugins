// The coordinator Run and project info: workspaces from Orca's plugin host API, Runs and dispatches from the Orca CLI.
// A missing gh leaves the cards on Umsetzen; a failed Orca read is reported beside the last data, never instead of it.
import { constants } from 'node:fs'
import { open, readFile, readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import { devkit, run } from './exec'
import type { BoardCard, BoardModelChoice, BoardProject, BoardRunView, ModelChoice } from './protocol'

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
/** One project on one host: sibling workspaces share it, so a coordinator start is locked per project. */
export const projectKey = (w: { id: string; projectId?: string | null; hostId?: string | null }) => (w.projectId ?? w.id) + ':' + (w.hostId ?? 'local')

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

// Native run-list hides the Chat session ID. Use the /coordinate binding marker
// and verify its session in Orca on the same host, not the Run objective.
async function chatHolder(id: string, scope: ProjectScope, env: string[]) {
  if (!/^run_[a-zA-Z0-9_-]+$/.test(id)) return null
  const path = join(homedir(), '.cache/devkit/coordinate', id + '.json')
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error) => {
    if (error.code === 'ENOENT') return null
    throw error
  })
  if (!file) return null
  const invalid = () => new Error('Coordinator-Chat für ' + id + ' konnte nicht bestätigt werden.')
  let marker
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.size > 4096) throw invalid()
    marker = JSON.parse(await file.readFile('utf8'))
  } finally {
    await file.close()
  }
  if (typeof marker?.workspaceId !== 'string' || !marker.workspaceId) throw invalid()
  const workspace = scope.members.find((w) => w.id === marker.workspaceId)
  if (!workspace) return null
  if (marker.runId !== id || typeof marker.agentSessionId !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(marker.agentSessionId)) throw invalid()
  const selector = workspace.id.startsWith('folder:') ? workspace.id : 'id:' + workspace.id
  type Agent = { orcaSessionId: string; worktreeId: string; kind: string; agent?: string }
  const page = await orca<{ agents: Agent[] }>(['agent', 'list', '--worktree', selector, ...env])
  const matches = complete(page, 'agent list').agents.filter((a) =>
    a.kind === 'chat' && a.worktreeId === workspace.id && a.orcaSessionId === marker.agentSessionId)
  if (matches.length !== 1) throw invalid()
  return { workspace, agent: matches[0].agent }
}

type Run = { id: string; objective?: string; coordinator_handle?: string | null; created_at?: string }
type ProjectScope = Awaited<ReturnType<typeof projectScope>>
type Workspace = ProjectScope['members'][number]
type Holder = { run: string; env: string[]; objective?: string; created?: string; terminal: string | null; workspace: Workspace; agent?: string }

async function* candidateRuns(env: string[], selected: string) {
  const seen = new Set<string>()
  let cursor: string | undefined
  do {
    const page = await orca<{ runs: Run[]; nextCursor?: unknown }>([
      'orchestration', 'run-list', '--full', '--limit', '100', ...(cursor ? ['--cursor', cursor] : []), ...env
    ])
    const { nextCursor, ...rest } = page
    yield* complete(rest, 'run-list').runs.filter((r) =>
      (!selected || selected === r.id) && !r.objective?.startsWith('review:') && !REVIEW_SEAT.test(r.objective ?? ''))
    if (nextCursor == null) break
    if (typeof nextCursor !== 'string' || !nextCursor.trim() || seen.has(nextCursor) || seen.size >= 99) {
      throw new Error('run-list ist unvollständig. Orca konnte keine weiteren Seiten laden.')
    }
    seen.add(nextCursor)
    cursor = nextCursor
  } while (cursor)
}

async function runHolder(r: Run, env: string[], terminals: Map<string, Workspace>, localScope: ProjectScope | null): Promise<Holder | null> {
  const info = { run: r.id, env, objective: r.objective, created: r.created_at }
  if (r.coordinator_handle === null && localScope) {
    const chat = await chatHolder(r.id, localScope, env)
    return chat && { ...info, ...chat, terminal: null }
  }
  if (!r.coordinator_handle) return null
  const workspace = terminals.get(r.coordinator_handle)
  return workspace ? { ...info, workspace, terminal: r.coordinator_handle } : null
}

/** Orca's run-list is global; a holder must be verified in this project. */
export async function target(settings: Settings, scope: ProjectScope) {
  if (!scope.active) return null
  const env = ['--environment', await environment(settings.environment, scope.active)]
  const localScope = isLocal(scope.active) ? scope : null
  const terminals = new Map((await Promise.all(scope.terminalMembers.map(async (w) => {
    const page = await host.call('terminal.list', { workspaceId: w.id })
    return complete(page, 'terminal.list').terminals.map((t) => [t.id, w] as const)
  }))).flat())
  if (!terminals.size && !localScope) return null
  const found: Holder[] = []
  let unconfirmedChat: { run: string; error: unknown } | undefined
  for await (const r of candidateRuns(env, settings.run)) {
    try {
      const holder = await runHolder(r, env, terminals, localScope)
      if (holder) found.push(holder)
    } catch (error) {
      unconfirmedChat ??= { run: r.id, error }
    }
  }
  return verifiedHolder(found, unconfirmedChat)
}

function verifiedHolder(found: Holder[], unconfirmedChat?: { run: string; error: unknown }) {
  if (found.length > 1) throw new Error('Mehrere Koordinator-Runs passen zu diesem Projekt: ' + found.map((r) => r.run).join(', ') + '. Bitte nur einen behalten.')
  // A verified holder is enough to prevent starting; without one, uncertainty is not clearance.
  const [holder] = found
  if (!holder) {
    if (unconfirmedChat) throw unconfirmedChat.error
    return null
  }
  const warning = unconfirmedChat && 'Coordinator-Chat für ' + unconfirmedChat.run + ' konnte nicht bestätigt werden.'
  return { ...holder, warning }
}

export async function runSettings(api: OrcaWorkerApi): Promise<Settings> {
  const all = await api.settings.get()
  return { run: String(all.specsRun ?? ''), environment: String(all.specsEnvironment ?? '') || 'local' }
}

let orcaBin: string | undefined
export async function orca<T>(args: string[], timeout = 20_000): Promise<T> {
  orcaBin ??= process.env.ORCA_CLI_COMMAND || 'orca'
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
  return { active, members, terminalMembers: members.filter((w) => w.status?.terminalCount !== 0) }
}

type RawTask = { id: string; status: string; task_title?: string; spec?: string; created_at?: string; completed_at?: string | null }
type RawGate = { id: string; taskId?: string; task_id?: string; status: string; question?: string; created_at?: string }
type RawWorker = {
  taskId: string; terminalState: string; agentTerminalHandle?: string | null
  projection?: { provider?: { id?: string; model?: string | null }; host?: { kind?: string; id?: string }; outcome?: string; attention?: { requiresAction?: boolean }; liveness?: { verdict?: string }; resource?: { state?: string } }
  resource?: { worktreeId?: string } | null
  // Rows from paired servers carry no projection, only these.
  workerState?: string; dispatchStatus?: string; server?: { name?: string }
}
type RawPr = { number: number; url: string; headRefName: string; isCrossRepository?: boolean; isDraft: boolean; reviewDecision?: string; autoMergeRequest?: unknown; statusCheckRollup?: { status?: string; state?: string; conclusion?: string }[] }
// Orca has sent both ISO strings and epoch numbers; anything else reads as unknown instead of crashing the view.
const stamp = (s?: string | number | null) => (typeof s === 'number' ? s : typeof s === 'string' && s ? Date.parse(s.replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? '' : 'Z')) : null)
const cap = (s: unknown) => String(s).replace(/^./, (c) => c.toUpperCase())
const PASSED = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED'])

/** Umsetzen · Review · CI · Merge from the open pull request of the worker's branch. */
// shortcut: Review is only visible as a draft or a requested review decision; upgrade when workers report their review round.
// fallow-ignore-next-line complexity
function phase(pr: RawPr | undefined): Pick<BoardCard, 'phase' | 'detail'> {
  if (!pr) return { phase: 0, detail: '' }
  const checks = pr.statusCheckRollup ?? []
  const passed = checks.filter((c) => PASSED.has(c.conclusion ?? c.state ?? '')).length
  if (pr.isDraft || pr.reviewDecision === 'CHANGES_REQUESTED' || pr.reviewDecision === 'REVIEW_REQUIRED') return { phase: 1, detail: 'Review' }
  if (passed < checks.length) return { phase: 2, detail: 'CI ' + passed + '/' + checks.length }
  return { phase: 3, detail: pr.autoMergeRequest ? 'Auto-Merge an' : 'Merge' }
}

const PR_LIMIT = 200
/** null: the pull requests could not be read, so no card may claim "no PR". */
async function openPrs(path: string | undefined): Promise<RawPr[] | null> {
  if (!path) return null
  return best<RawPr[] | null>(null, async () => JSON.parse((await run('gh', ['pr', 'list', '--state', 'open', '--limit', String(PR_LIMIT), '--json', 'number,url,headRefName,isCrossRepository,isDraft,reviewDecision,autoMergeRequest,statusCheckRollup'], { timeout: 20_000, cwd: path })).stdout))
}

type Read = { workers: RawWorker[]; tasks: RawTask[]; gates: RawGate[]; prs: RawPr[] | null; members: { id: string; branch?: string | null }[] }

/** The fields cardOf reads, rebuilt from a paired-server row that has no projection. Liveness stays unknown (card reads 'idle') until Orca supplies a verdict. */
function remoteProjection(w: RawWorker): NonNullable<RawWorker['projection']> {
  const outcome = w.workerState === 'succeeded' || w.workerState === 'failed' ? w.workerState : w.dispatchStatus === 'dispatched' ? 'in_progress' : w.workerState
  return { host: { kind: 'remote', id: w.server?.name }, outcome, attention: { requiresAction: outcome === 'failed' } }
}

/** One card for the newest dispatch of a task, or null when it is neither live, waiting for the owner nor finished. */
// fallow-ignore-next-line complexity
function cardOf(w: RawWorker, read: Read): BoardCard | null {
  const task = read.tasks.find((t) => t.id === w.taskId)
  const p = w.projection ?? remoteProjection(w)
  const gate = read.gates.find((g) => g.status === 'pending' && (g.taskId ?? g.task_id) === w.taskId)
  const needs = !!gate || (!!p.attention?.requiresAction && task?.status !== 'completed')
  const working = p.outcome === 'in_progress' && w.terminalState !== 'released'
  const done = p.outcome === 'succeeded' && task?.status === 'completed'
  if (!needs && !working && !done) return null
  const branch = read.members.find((m) => m.id === w.resource?.worktreeId)?.branch
  const pr = read.prs?.find((x) => x.headRefName === branch && !x.isCrossRepository)
  const local = (p.host?.kind ?? 'local') === 'local'
  return {
    key: w.taskId, gate: gate?.id ?? null, title: named(task?.task_title) || 'Aufgabe', host: local ? 'Lokal' : p.host?.id ?? 'Remote',
    agent: cap(p.provider?.id ?? 'agent') + (p.provider?.model ? ' · ' + p.provider.model : ''),
    state: needs ? 'needs' : working ? (p.liveness?.verdict === 'live' ? 'working' : 'idle') : 'done',
    since: stamp(gate?.created_at ?? (done ? task?.completed_at : task?.created_at)),
    question: gate ? gate.question ?? 'Entscheidung offen' : needs ? (p.outcome === 'failed' ? 'Worker fehlgeschlagen' : 'Worker braucht Aufmerksamkeit') : null,
    ...phase(pr), ...(!pr && (!read.prs || read.prs.length >= PR_LIMIT) ? { detail: 'PR unbekannt' } : {}), terminal: local ? w.agentTerminalHandle ?? null : null, pr: pr ? { number: pr.number, url: pr.url } : null
  }
}

// A pending gate whose task has no dispatch row still needs the owner.
// fallow-ignore-next-line complexity
const gateCard = (g: RawGate, read: Read): BoardCard => {
  const task = read.tasks.find((t) => t.id === (g.taskId ?? g.task_id))
  return { key: g.taskId ?? g.task_id ?? g.id, gate: g.id, title: named(task?.task_title) || 'Aufgabe', host: 'Lokal', agent: '', state: 'needs', since: stamp(g.created_at), question: g.question ?? 'Entscheidung offen', phase: 0, detail: '', terminal: null, pr: null }
}
/** worker-list is newest first: the first dispatch of a task is its current one. */
const cardsOf = (read: Read) => {
  const cards = read.workers.filter((w, i) => read.workers.findIndex((x) => x.taskId === w.taskId) === i).flatMap((w) => cardOf(w, read) ?? [])
  const lone = read.gates.filter((g) => g.status === 'pending' && !cards.some((c) => c.key === (g.taskId ?? g.task_id ?? g.id)))
  return [...cards, ...lone.map((g) => gateCard(g, read))]
}

const mergedToday = (tasks: RawTask[]) => tasks.filter((t) => t.status === 'completed' && (stamp(t.completed_at) ?? 0) >= new Date().setHours(0, 0, 0, 0)).length

const WORKER_PAGES = 5
type WorkerPage<T> = {
  workers: T[]
  nextCursor?: unknown
  truncated?: boolean
  hasMore?: boolean
  page?: { nextCursor?: unknown; hasMore?: boolean }
}

/** Newest first, with a bound on CLI calls even if the host keeps returning cursors. */
// fallow-ignore-next-line complexity
export async function workerPages<T>(args: string[], read = orca) {
  const workers: T[] = []
  let cursor: string | undefined
  const seen = new Set<string>()
  for (let page = 0; page < WORKER_PAGES; page++) {
    const answer = await read<WorkerPage<T>>(['orchestration', 'worker-list', '--full', '--limit', '100', ...args, ...(cursor ? ['--cursor', cursor] : [])])
    if (!Array.isArray(answer?.workers)) throw new Error('Orca liefert keine Worker-Liste. Bitte Orca aktualisieren.')
    workers.push(...answer.workers)
    const next = answer.page?.nextCursor ?? answer.nextCursor
    if (next == null) {
      const partial = Boolean(answer.truncated || answer.hasMore || answer.page?.hasMore)
      return { workers, partial, limited: false }
    }
    if (typeof next !== 'string' || !next.trim() || seen.has(next)) throw new Error('Die Worker-Liste ist unvollständig. Ungültiger Seitenzeiger.')
    seen.add(next)
    cursor = next
  }
  return { workers, partial: true, limited: true }
}

async function allWorkers(id: string, env: string[]): Promise<RawWorker[]> {
  const { workers, partial, limited } = await workerPages<RawWorker>(['--run', id, '--include-remote', ...env])
  if (limited) throw new Error('Der Run hat mehr als ' + WORKER_PAGES * 100 + ' Dispatches. Die Worker-Liste ist unvollständig.')
  if (partial) throw new Error('Orca hat die Liste gekürzt. Die Worker-Liste ist unvollständig.')
  return workers
}

/** The coordinator Run of the active project with one card per live dispatch, on every host. launched: when the owner started a coordinator, per workspace. */
// fallow-ignore-next-line complexity
export async function readRun(api: OrcaWorkerApi, launched?: Map<string, number>): Promise<BoardRunView> {
  const at = Date.now()
  let workspaceId: string | null = null
  try {
    const scope = await projectScope()
    workspaceId = scope.active?.id ?? null
    if (!scope.active) return { workspaceId, at, run: null, error: null }
    const found = await target(await runSettings(api), scope)
    if (!found) return { workspaceId, at, run: { holder: null, starting: at - (launched?.get(projectKey(scope.active)) ?? 0) < 120_000, cards: [], merged: 0 }, error: null }
    const { run: id, env } = found
    const [workers, tasks, gates, prs] = await Promise.all([
      allWorkers(id, env),
      orca<{ tasks: RawTask[] }>(['orchestration', 'task-list', '--run', id, '--full', ...env]).then((p) => complete(p, 'task-list').tasks),
      orca<{ gates: RawGate[] }>(['orchestration', 'gate-list', '--run', id, ...env]).then((p) => complete(p, 'gate-list').gates),
      openPrs(isLocal(scope.active) ? scope.active.path : undefined)
    ])
    const agent = found.terminal
      ? await best('claude', async () => (await api.host.call('agents.list', { workspaceId: found.workspace.id })).agents.find((a) => a.terminalId === found.terminal)?.agent ?? 'claude')
      : found.agent ?? 'Chat'
    const holder = { run: id, host: isLocal(found.workspace) ? 'Lokal' : found.workspace.hostId ?? 'Remote', agent: cap(agent), since: stamp(found.created), terminal: found.terminal }
    const prNote = !prs ? 'Pull-Request-Daten fehlen (gh): Phasen können fehlen.'
      : prs.length >= PR_LIMIT ? 'Es gibt mehr als ' + PR_LIMIT + ' offene Pull Requests: Phasen können fehlen.' : ''
    const note = [found.warning, prNote].filter(Boolean).join(' ')
    return { workspaceId, at, error: null, run: { holder, starting: false, cards: cardsOf({ workers, tasks, gates, prs, members: scope.terminalMembers }), merged: mergedToday(tasks) }, ...(note ? { note } : {}) }
  } catch (e) {
    return { workspaceId, at, run: null, error: e instanceof Error ? e.message : String(e) }
  }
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
