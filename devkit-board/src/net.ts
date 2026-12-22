// The agent net, pure part: Orca's raw lists -> what the page draws, and a click -> the Orca calls that show the agent.
// Links and opening adapted from purp1le/orca-swarm-graph @797087b (MIT), src/model.ts and src/worker.ts.
export type RawAgent = { state: string; agentType?: string; paneKey?: string; parentPaneKey?: string; orcaSessionId?: string; address?: string; taskTitle?: string; conversationName?: string; toolName?: string; toolInput?: string; workingMode?: string; lastAssistantMessage?: string | null; updatedAt?: number; stateStartedAt?: number; interrupted?: boolean; hasLivePty?: boolean; structuredHostOwned?: boolean }
export type RawWorktree = { worktreeId?: string; repo?: string; bot?: string | null; address?: { worktree?: string } | null; displayName?: string; linkedPR?: { number?: number } | null; agents?: RawAgent[] }
export type RawDispatch = { taskId: string; runId?: string; agentTerminalHandle?: string | null; coordinatedFrom?: string | null; dispatchStatus?: string; resource?: { endpointIncarnation?: string | null; terminalHandle?: string | null } | null }
export type Host = { name: string; worktrees: RawWorktree[]; dispatches: RawDispatch[] }

const HOUR = 3_600_000, QUIET = 20 * 60_000
// What a shell command means in plain words; the first match wins. "wartet" makes the agent a waiting one.
const ACTIONS: [RegExp, string][] = [
  [/gh (run watch|pr checks)/, 'wartet auf Prüfung'], [/git push/, 'lädt Code hoch'], [/gh pr (create|merge|ready)/, 'reicht Code ein'],
  [/\b(cargo|vitest|pytest|bun|npm|pnpm)\b.*\btest|\btest\b.*\.(sh|ts|py)/s, 'testet'], [/\b(cargo|npm|pnpm|bun)\b.*\bbuild/s, 'baut das Projekt'],
  [/git commit/, 'speichert Code'], [/\bgh\b/, 'schaut auf GitHub'], [/\borca\b|ORCA_CLI/, 'stimmt sich ab'], [/\b(rg|grep|find|cat|sed)\b/, 'liest Code'], [/\bgit\b/, 'ordnet Code'], [/\bsleep\b/, 'wartet']
]
const TOOLS: Record<string, string> = { read: 'liest', edit: 'schreibt Code', write: 'schreibt Code', apply_patch: 'schreibt Code', agent: 'holt sich Hilfe', webfetch: 'recherchiert', websearch: 'recherchiert', grep: 'sucht', glob: 'sucht' }

function action(a: RawAgent): string {
  if (a.workingMode === 'monitoring') return 'wartet auf Hintergrundjob'
  if (!a.toolName) return 'denkt nach'
  return toolAction(a.toolName, a.toolInput ?? '')
}

function toolAction(name: string, input: string): string {
  const shell = /^(bash|shell|exec_command)$/i.test(name) && ACTIONS.find(([re]) => re.test(input))
  return shell ? shell[1] : TOOLS[name.toLowerCase()] ?? 'arbeitet'
}

/** A title people can read. `named` is false when Orca only knows a folder name or the start of a technical prompt. */
export function nameOf(raw: string, folder?: string | null): { title: string; issue: number | null; named: boolean } {
  const t = normalizedTitle(raw, folder)
  if (t.startsWith('Coordinator')) return { title: 'Koordinator', issue: null, named: true }
  if (/^\S*[-_\d]\S*$/.test(t)) return { title: `Offene Sitzung ${t}`, issue: null, named: false }
  return namedTitle(t)
}

function normalizedTitle(raw: string, folder?: string | null) {
  const t = raw.replace(/^π - /, '')
  return (/^You are |^────/.test(t) ? (folder ?? '') : t).replace(/\s+/g, ' ').trim().slice(0, 160)
}

function namedTitle(t: string) {
  const [prefix, issue] = /^w(\d{3,})\w*\s+/.exec(t) ?? ['', null]
  t = t.slice(prefix.length).replace(/^[\w-]+ — /, '').replace(/\s+run \d+$/, '').replace(/\s*\(#\d+\)/g, '')
  return { title: /^\w+:/.test(t) ? t : t.charAt(0).toUpperCase() + t.slice(1), issue: issue ? Number(issue) : null, named: true }
}

/** The first whole sentence of a report, or nothing. The net hangs on a side screen: no code, paths, amounts, addresses or keys. */
export function sentence(raw?: string | null): string {
  const t = (raw ?? '').replace(/\[([^\]]*)\]\([^)\s]*\)?/g, '$1').replace(/[*#]+/g, '').replace(/\s+/g, ' ').trim()
  const [s] = /^.{20,}?[.!?](?=\s|$)/.exec(t) ?? ['']
  return /[\d`{}$€£¥<>=~|@/\\_]|\w\.\w|passwor|kennwor|token|secret|api.?key|schlüssel/i.test(s) ? '' : shorten(s)
}

function shorten(s: string): string {
  if (s.length <= 150) return s
  const part = /^.{30,149}(?=[,;:]\s)/.exec(s)?.[0]
  return part ? `${part}.` : ''
}

/** The dispatch that started this agent. Terminal workers on a server have no address, so their workspace decides. */
export function dispatchOf(h: Host, w: RawWorktree, a: RawAgent): RawDispatch | undefined {
  return h.dispatches.find((d) => matchesSession(d, a) || matchesTerminal(d, a)) ?? dispatchByWorktree(h, w, a)
}

function matchesSession(d: RawDispatch, a: RawAgent) {
  return a.orcaSessionId && d.resource?.endpointIncarnation === `structured:${a.orcaSessionId}`
}

function matchesTerminal(d: RawDispatch, a: RawAgent) {
  return a.address && [d.agentTerminalHandle, d.resource?.terminalHandle].includes(a.address)
}

function dispatchByWorktree(h: Host, w: RawWorktree, a: RawAgent) {
  if (a.state === 'done' || a.address || !w.worktreeId) return
  return h.dispatches.find((d) => d.resource?.endpointIncarnation?.startsWith(`${w.worktreeId}@@`))
}

/** The run on the computer that ordered the work: a server keeps its own copy of a task that came from here. */
export function runOf(h: Host, d: RawDispatch | undefined, local: Host): { host: string; runId: string } | null {
  if (!d) return null
  const twin = coordinatedRun(h, d, local)
  if (twin) return { host: local.name, runId: twin }
  return d.runId ? { host: h.name, runId: d.runId } : null
}

function coordinatedRun(h: Host, d: RawDispatch, local: Host) {
  if (h === local || !d.coordinatedFrom) return
  return local.dispatches.find((x) => x.taskId === d.taskId)?.runId
}

type Status = ['work' | 'wait' | 'needs' | 'idle' | 'stopped' | 'done', string]

/** What one agent is doing now, from Orca's own reports. `lead`: it rests while workers it ordered still run. */
export function statusOf(a: RawAgent, dispatch: string | undefined, lead: boolean, now: number): Status {
  const age = now - (a.updatedAt ?? 0)
  if (['blocked', 'waiting'].includes(a.state)) return ['needs', 'braucht dich']
  if (a.state === 'working') return working(a, age)
  return resting(a, dispatch, lead, age)
}

function working(a: RawAgent, age: number): Status {
  if (a.workingMode !== 'monitoring' && age > QUIET) return ['wait', `seit ${Math.floor(age / 60_000)} min ohne Meldung`]
  const does = action(a)
  return [does.startsWith('wartet') ? 'wait' : 'work', does]
}

function resting(a: RawAgent, dispatch: string | undefined, lead: boolean, age: number): Status {
  if (lead) return ['wait', 'wartet auf Worker']
  if (age < HOUR && a.interrupted) return ['stopped', 'abgebrochen']
  return restingDispatch(a, dispatch, age)
}

const ended = new Set<string | undefined>(['completed', 'failed'])
function restingDispatch(a: RawAgent, dispatch: string | undefined, age: number): Status {
  if (dispatch === 'failed' && age < HOUR) return ['stopped', 'fehlgeschlagen']
  if (ended.has(dispatch)) return ['done', 'fertig']
  return liveSession(a)
}

function liveSession(a: RawAgent): Status {
  return a.structuredHostOwned || a.hasLivePty ? ['idle', 'wartet auf Anweisung'] : ['done', 'fertig']
}

export const rowsOf = (hosts: Host[]) => hosts.flatMap((h) => h.worktrees.flatMap((w) => (w.agents ?? []).map((a, i) => ({ h, w, a, id: `${h.name}|${a.paneKey ?? a.orcaSessionId ?? `${w.worktreeId}:${i}`}` }))))

type Row = ReturnType<typeof rowsOf>[number]
type LinkedRow = Row & { boss: { host: string; handle?: string | null } | null }

function parentOf(rows: LinkedRow[], r: LinkedRow) {
  const parent = explicitParent(rows, r) ?? coordinatorParent(rows, r.boss)
  const id = parent?.id
  return id === r.id ? null : id
}

function explicitParent(rows: LinkedRow[], r: LinkedRow) {
  if (!r.a.parentPaneKey) return
  return rows.find((x) => x.h === r.h && x.a.paneKey === r.a.parentPaneKey)
}

function coordinatorParent(rows: LinkedRow[], boss: LinkedRow['boss']) {
  if (!boss?.handle) return
  const { host, handle } = boss
  return rows.find((x) => x.h.name === host && [x.a.address, `orca_session_id:${x.a.orcaSessionId}`].includes(handle))
}

/** `coordinators`: "host|run" -> its terminal. `chats`: titles of bot chats by session id. */
export function agents(hosts: Host[], coordinators: Map<string, string | null>, now: number, chats = new Map<string, string>()) {
  const rows = rowsOf(hosts).filter(({ a }) => a.state !== 'done' || now - (a.updatedAt ?? 0) < 12 * HOUR).map((r) => {
    const dispatch = dispatchOf(r.h, r.w, r.a), run = runOf(r.h, dispatch, hosts[0])
    return { ...r, dispatch, boss: run && { host: run.host, handle: coordinators.get(`${run.host}|${run.runId}`) } }
  })
  const parents = new Map(rows.map((r) => [r.id, parentOf(rows, r) || null]))
  const leads = new Set(rows.filter((r) => r.a.state !== 'done').map((r) => parents.get(r.id)))
  return rows.map((row) => agentView(row, chats, parents.get(row.id)!, leads.has(row.id), now))
}

function chatTitle(a: RawAgent, chats: Map<string, string>) {
  return a.taskTitle ?? chats.get(a.orcaSessionId ?? '') ?? a.conversationName
}

function rowDetails(a: RawAgent, worker: boolean) {
  return { message: worker ? '' : sentence(a.lastAssistantMessage), updated: a.updatedAt ?? 0, since: a.stateStartedAt ?? null }
}

function rowLocation({ w, a, h }: Row) {
  return { host: h.name, project: w.repo ?? '?', runtime: a.agentType ?? '?', bot: w.bot ?? null }
}

function prNumber(w: RawWorktree) {
  return w.linkedPR?.number ?? null
}

function agentView(row: Row & { dispatch?: RawDispatch }, chats: Map<string, string>, parent: string | null, lead: boolean, now: number) {
  const { w, a, id, dispatch } = row, raw = chatTitle(a, chats) ?? w.displayName ?? '?'
  const worker = isWorker(a)
  const [status, doing] = statusOf(a, dispatch?.dispatchStatus, lead, now)
  return {
    id, ...rowLocation(row), ...nameOf(raw, w.displayName), status, doing, coordinator: raw.startsWith('Coordinator'), worker,
    parent, ...rowDetails(a, worker), pr: prNumber(w)
  }
}

const isWorker = (a: RawAgent) => Boolean(a.taskTitle || a.parentPaneKey)

type Call = (method: 'terminal.focus' | 'workspace.open', params: any) => Promise<any>
type Cli = (args: string[]) => Promise<any>
const works = (p: Promise<unknown>) => p.then((r) => r !== false, () => false)
const terminalAddress = (a: RawAgent) => a.address?.startsWith('term_') ? a.address : undefined

/** The page names an ID. Only the matching Orca record supplies arguments to known operations. */
export async function show(hosts: Host[], id: unknown, call: Call, cli: Cli) {
  const row = rowsOf(hosts).find((x) => x.id === id)
  if (!row) return { ok: false, message: 'Diesen Agent gibt es nicht mehr' }
  const worktree = row.w.address?.worktree, terminal = terminalAddress(row.a)
  return row.h.name === 'local' ? showLocal(row, call, cli, worktree, terminal) : showRemote(row, cli, worktree, terminal)
}

function openBotChat({ w, a }: Row, cli: Cli) {
  if (!w.bot || !a.orcaSessionId) return false
  return works(cli(['bot', 'chats', 'open', a.orcaSessionId, '--bot', w.bot, '--focus', '--environment', 'local']))
}

async function showLocal(row: Row, call: Call, cli: Cli, worktree?: string, terminal?: string) {
  const focused = terminal ? await works(call('terminal.focus', { terminalId: terminal }).then((r) => r.focused)) : false
  if (focused) return { ok: true, message: 'Agent geöffnet' }
  const there = worktree ? await works(call('workspace.open', { workspaceId: worktree })) : false
  return describeLocal(await openBotChat(row, cli), there)
}

function describeLocal(chat: boolean, workspace: boolean) {
  if (chat) return { ok: true, message: 'Chat geöffnet' }
  return workspace ? { ok: true, message: 'Arbeitsbereich geöffnet' } : { ok: false, message: 'Orca konnte den Agent nicht öffnen' }
}

// Terminal workers on a server often carry no address, but their pane does.
async function findPane({ a, h }: Row, cli: Cli, worktree: string) {
  const page = await cli(['terminal', 'list', '--worktree', worktree, '--environment', h.name]).catch(() => null)
  const match = page?.terminals.find((x: any) => `${x.tabId}:${x.leafId}` === a.paneKey)
  return { terminal: match?.handle, truncated: page?.truncated }
}

async function showRemote(row: Row, cli: Cli, worktree?: string, terminal?: string) {
  if (terminal) return switchTerminal(row.h.name, cli, terminal)
  if (!worktree) return switchTerminal(row.h.name, cli)
  const pane = await findPane(row, cli, worktree)
  return describeRemote(row.h.name, pane, cli)
}

async function describeRemote(host: string, pane: Awaited<ReturnType<typeof findPane>>, cli: Cli) {
  if (!pane.terminal && pane.truncated) return { ok: false, message: 'Die Terminalliste ist unvollständig' }
  return switchTerminal(host, cli, pane.terminal)
}

async function switchTerminal(host: string, cli: Cli, terminal?: string) {
  const ok = terminal ? await works(cli(['terminal', 'switch', '--terminal', terminal, '--environment', host])) : false
  return { ok, message: ok ? `Agent auf ${host} geöffnet` : `Läuft auf ${host}, von hier nicht zu öffnen` }
}
