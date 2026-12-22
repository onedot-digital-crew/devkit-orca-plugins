// The trusted worker reads status and settings and applies selected fixes.
import { closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, rmdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import { devkit } from './exec'
import { sourceLabel, type BoardModelChoice, type BoardRunView, type BoardStatus, type DevkitEffective, type DevkitSettings, type DevkitWrite, type ModelTier, type Snapshot } from './protocol'
import { activateNet, stopNet } from './net-server'
import activateSpecs from './specs-worker'
import { activeWorkspace, catalog, isLocal, launchModel, modelArgs, openTerminal, orca as cli, projectKey, readProject, readRun, RUNTIMES, TIERS } from './work'

// A click may run only these items; the sign-in fixes are interactive and stay copy-only.
const RUNNABLE = new Set(['missing_tools', 'update', 'disabled'])
const MINUTES = 60_000
type Config = Record<string, unknown>
const ONOFF = ['on', 'off']
const SETTINGS: Record<string, { key: string; fallback: string; choices: string[] }> = {
  'code-mode': { key: 'code_mode', fallback: 'off', choices: ONOFF }
}
const object = (value: unknown): value is Config => value !== null && typeof value === 'object' && !Array.isArray(value)
const get = (value: unknown, key: string): unknown => object(value) && Object.hasOwn(value, key) ? value[key] : undefined
const at = (data: Config, path: string[]) => path.reduce<unknown>(get, data)
const home = () => process.env.DEVKIT_HOME || join(homedir(), '.onedot-devkit')

const USER_CONFIG = 'config.json'
// #3971 (comment 7726399543) requires a Board-owned file. Keep its format private
// to the Board until a consumer is agreed. Optional top-level keys:
// - Per-setting keys from SETTINGS: normalized string values.
// - models: tier -> BoardModelChoice; omitting a tier clears the preference.
const OVERLAY = 'board-config.json'

function readText(path: string): string | undefined {
  let fd: number
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException
    if (code === 'ENOENT') return
    if (code === 'ELOOP') throw new Error(`${basename(path)} is not a regular file`)
    throw error
  }
  try {
    if (!fstatSync(fd).isFile()) throw new Error(`${basename(path)} is not a regular file`)
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(fd))
  } finally {
    closeSync(fd)
  }
}

function readConfig(path: string): Config {
  const text = readText(path)
  if (text === undefined) return {}
  let data: unknown
  try { data = JSON.parse(text) } catch { throw new Error(`${basename(path)} is not valid JSON`) }
  if (!object(data)) throw new Error(`${basename(path)} must contain a JSON object`)
  return data
}

// shortcut: a crashed writer can leave the lock directory, keep manual
// recovery until the runtime offers a crash-released cross-process lock.
function lockOverlay(lock: string): void {
  try {
    mkdirSync(lock, { mode: 0o700 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new Error(`Board settings are locked. If all Board workers are stopped, remove ${lock} before retrying.`)
    }
    throw error
  }
}

function updateOverlay(edit: (overlay: Config) => void): Config {
  const directory = home()
  const path = join(directory, OVERLAY)
  const lock = join(directory, '.board-config.lock')
  const temp = join(lock, OVERLAY)
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  lockOverlay(lock)
  try {
    const { saved: data } = readOverlay(path)
    edit(data)
    writeFileSync(temp, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
    renameSync(temp, path)
    return data
  } finally {
    rmSync(temp, { force: true })
    rmdirSync(lock)
  }
}

function section(data: Config, key: string): Config {
  const value = get(data, key)
  if (value === undefined) return data[key] = {}
  if (!object(value)) throw new Error(`${OVERLAY}: ${key} must be an object`)
  return value
}

function display(value: unknown, fallback: string): string {
  if (value === true || value === 'true') return 'on'
  if (value === false || value === 'false') return 'off'
  return typeof value === 'string' && value.trim() ? value.trim() : fallback
}

function readOverlay(path = join(home(), OVERLAY)) {
  const saved = readConfig(path)
  for (const { key, choices } of Object.values(SETTINGS)) {
    const value = get(saved, key)
    if (value !== undefined && (typeof value !== 'string' || !choices.includes(value))) {
      throw new Error(`${OVERLAY}: invalid ${key}`)
    }
  }
  return { saved, models: section(saved, 'models') }
}

function readSettings() {
  const data = readConfig(join(home(), USER_CONFIG))
  let overlay: Config = {}
  let overlayError: string | undefined
  try {
    overlay = readOverlay().saved
  } catch (error) {
    overlayError = message(error)
  }
  const values: Record<string, string> = {}
  const configuredValues: Record<string, string> = {}
  for (const [name, { key, fallback }] of Object.entries(SETTINGS)) {
    const configured = get(data, key)
    configuredValues[name] = display(configured, fallback)
    values[name] = display(get(overlay, key) ?? configured, fallback)
  }
  return { values, configuredValues, ...(overlayError ? { overlayError } : {}) }
}

/** The part of `devkit status --json` the Board reads. */
type Raw = {
  version?: string
  staged_version?: string | null
  channel?: string
  items?: { id: string; title: string; command: string[] }[]
  tools?: { name: string; installed?: boolean; outdated?: boolean }[]
  model_health?: { runtime: string; active?: boolean; provider?: string | null; model?: string | null; logged_in?: boolean | null; quota?: string }[]
  pi_accounts?: { orca_claude_id?: string | null; orca_codex_id?: string | null } | null
  tiers?: ModelTier[]
}

async function status(cwd?: string): Promise<Raw> {
  return JSON.parse(await devkit(['status', '--json'], 30_000, cwd)) as Raw
}

function project(raw: Raw) {
  // System CLI probes say nothing about Orca-managed accounts. Pi has its own provider check.
  const skipLogin = (runtime: string) => {
    if (runtime !== 'claude' && runtime !== 'codex') return false
    if (raw.pi_accounts?.[`orca_${runtime}_id`]) return true
    return !!raw.tiers?.length && raw.tiers.every((t) => t.effective && t.effective.runtime !== runtime)
  }
  return {
    error: null as string | null,
    version: raw.version ?? '',
    stagedVersion: raw.staged_version ?? null,
    channel: raw.channel ?? '',
    items: (raw.items ?? []).filter((i) => !skipLogin(i.id)).map((i) => {
      // Older devkit status rows can lack a command; an empty one hides the terminal line instead of crashing Setup.
      const command = Array.isArray(i.command) && i.command.every((c) => typeof c === 'string') ? i.command : []
      return { ...i, command, runnable: RUNNABLE.has(i.id) && command.length > 0 }
    }),
    tools: (raw.tools ?? []).map((t) => ({ name: t.name, installed: !!t.installed, outdated: !!t.outdated })),
    tiers: raw.tiers ?? null,
    models: (raw.model_health ?? [])
      .filter((m) => m.active)
      .map((m) => ({ runtime: m.runtime, provider: m.provider ?? '', model: m.model ?? '', loggedIn: skipLogin(m.runtime) ? null : m.logged_in ?? null, limited: m.quota === 'limited' }))
  }
}

const message = (error: unknown) => String((error as Error).message || error).slice(-300)
const changed = 'Workspace gewechselt. Bitte das Board aktualisieren.'
type Workspace = Awaited<ReturnType<typeof activeWorkspace>>
const localPath = (w: Workspace) => w && isLocal(w) ? w.path : undefined
async function activeProject(workspaceId?: string | null): Promise<string> {
  const active = await activeWorkspace()
  const cwd = localPath(active)
  if (!cwd || active?.id !== workspaceId) throw new Error(changed)
  return cwd
}

function saveSetting(name: string, value: string): void {
  const setting = typeof name === 'string' && Object.hasOwn(SETTINGS, name) ? SETTINGS[name] : undefined
  if (!setting?.choices.includes(value)) throw new Error('Invalid setting or value')
  updateOverlay((overlay) => { overlay[setting.key] = value })
}

// devkit settings live in devkit's own files, so Claude, Codex and Pi read them without the Board. Labels and help come from
// `devkit settings show`, which reads content/switches.json; the Board keeps no second list.
const reason = (error: unknown) => String((error as { stderr?: string }).stderr || (error as Error).message || error).trim().split('\n').pop()!.slice(-300)

/** The project folder devkit runs in. `expected` is the workspace the caller's rows were read for: a changed one refuses. */
async function devkitCwd(expected?: string | null): Promise<{ cwd: string; workspaceId: string | null }> {
  const active = await activeWorkspace()
  const workspaceId = active?.id ?? null
  if (expected !== undefined && expected !== workspaceId) throw new Error(changed)
  // Without a local project the Board shows the global settings: the home is no repository.
  return { cwd: localPath(active) ?? home(), workspaceId }
}

async function showDevkit(cwd: string): Promise<DevkitSettings> {
  return JSON.parse(await devkit(['settings', 'show'], 30_000, cwd)) as DevkitSettings
}

// devkit settings validates the repository slug and each switch value; only argv-shaped input is screened here.
async function writeDevkit({ name, runtime, repo, value, workspaceId }: DevkitWrite) {
  const { cwd } = await devkitCwd(workspaceId ?? null)
  if (runtime !== undefined ? typeof runtime !== 'string' || !/^[a-z][a-z0-9-]*$/.test(runtime) : typeof name !== 'string' || !/^(?:[A-Z][A-Z0-9_]*|coordinator\.(?:runtime|surface))$/.test(name)) throw new Error('Invalid setting')
  if (value !== null && (typeof value !== 'string' || !/^[a-z0-9]+$/.test(value))) throw new Error('Invalid value')
  if (repo !== undefined && repo !== null && (typeof repo !== 'string' || repo.startsWith('-'))) throw new Error('Invalid repository')
  const target = runtime !== undefined ? ['--runtime', runtime] : [name!]
  const args = ['settings', value === null ? 'unset' : 'set', ...target, ...(value === null ? [] : [value]), ...(repo && runtime === undefined ? ['--repo', repo] : [])]
  const done = JSON.parse(await devkit(args, 30_000, cwd)) as { effective: DevkitEffective; overridden: boolean }
  const now = done.effective.value ?? 'Standard'
  let text = value === null ? `Zurückgesetzt. Wirksam: ${now} (${sourceLabel(done.effective)}).`
    : done.overridden ? `Gespeichert, aber überschrieben: wirksam ist ${now} (${sourceLabel(done.effective)}).` : 'Gespeichert.'
  // The write is done; a failed re-read must not turn it into "not saved".
  const settings = await showDevkit(cwd).catch((error: unknown) => (text += ' Die Liste ließ sich nicht neu lesen: ' + reason(error), null))
  return { text, overridden: value !== null && done.overridden, settings }
}

function boardModelChoice(choice: unknown): BoardModelChoice | undefined {
  if (!object(choice)) return
  const { runtime, provider, model, effort } = choice
  if (typeof runtime !== 'string' || !RUNTIMES.includes(runtime)) return
  if (typeof provider !== 'string' || !provider || typeof model !== 'string' || !model || (effort !== undefined && (typeof effort !== 'string' || !effort))) return
  return effort === undefined ? { runtime, provider, model } : { runtime, provider, model, effort }
}

const modelKey = (tier: string) => 'model.' + tier

async function storedChoice(api: OrcaWorkerApi, tier: string, legacy: () => BoardModelChoice | undefined) {
  const value = await api.storage.get(modelKey(tier))
  if (value === null) return legacy()
  if (value === false) return undefined
  const choice = boardModelChoice(value)
  if (!choice) throw new Error('Ungültige gespeicherte Modellauswahl: ' + tier)
  return choice
}

function legacyChoice(models: Config, tier: string) {
  if (!Object.hasOwn(models, tier)) return
  const choice = boardModelChoice(get(models, tier))
  if (!choice) throw new Error(`${OVERLAY}: invalid model choice for ${tier}`)
  return choice
}

async function boardModelChoices(api: OrcaWorkerApi): Promise<Pick<BoardStatus, 'boardChoices' | 'boardChoiceError' | 'boardChoiceErrors'>> {
  let legacy: Config | undefined
  let boardChoiceError: string | undefined
  try { legacy = readOverlay().models } catch (error) { boardChoiceError = message(error) }
  const boardChoices: NonNullable<BoardStatus['boardChoices']> = {}
  const boardChoiceErrors: Record<string, string> = {}
  await Promise.all(TIERS.map(async (tier) => {
    try {
      const choice = await storedChoice(api, tier, () => {
        if (!legacy) throw new Error(boardChoiceError)
        return legacyChoice(legacy, tier)
      })
      if (choice) boardChoices[tier] = choice
    } catch (error) {
      boardChoiceErrors[tier] = message(error)
    }
  }))
  return { boardChoices, boardChoiceErrors, ...(boardChoiceError ? { boardChoiceError } : {}) }
}

const SNAPSHOT = 'snapshot'
const NOTIFIED = 'notified'
const STARTING = 120_000

/** The Run view of the active workspace: stored as the next first paint, mirrored in the status bar, announced once per question. */
function activateRun(orca: OrcaWorkerApi): void {
  const launched = new Map<string, number>()
  let reading: Promise<BoardRunView> | undefined
  let bar = ''
  const launching = new Set<string>()
  const projects = new Set<string>()
  let notified: Set<string> | undefined
  // fallow-ignore-next-line complexity
  async function publish(view: BoardRunView) {
    const { run, workspaceId } = view
    if (view.error) {
      orca.log('board.run: ' + view.error)
      return setBar('devkit · Run nicht verfügbar', true, 'Run nicht verfügbar · Board öffnen')
    }
    if (!run || !workspaceId) return void (await setBar('devkit', false, 'Kein Workspace · Board öffnen'))
    const stored = (await orca.storage.get(SNAPSHOT) ?? {}) as Record<string, Snapshot>
    if (JSON.stringify(stored[workspaceId]?.run) !== JSON.stringify(run)) {
      const kept = Object.entries(stored).filter(([id]) => id !== workspaceId).sort(([, a], [, b]) => b.at - a.at).slice(0, 7)
      await orca.storage.set(SNAPSHOT, { ...Object.fromEntries(kept), [workspaceId]: { v: 1, at: view.at, run } })
    }
    const working = run.cards.filter((c) => c.state === 'working').length
    const needs = run.cards.filter((c) => c.state === 'needs')
    await setBar(run.holder ? 'devkit · ' + working + ' arbeiten · ' + needs.length + ' braucht dich' : 'devkit', needs.length > 0, run.holder ? 'Coordinator läuft · Board öffnen' : 'Kein Coordinator · Board öffnen')
    notified ??= new Set((await orca.storage.get(NOTIFIED) ?? []) as string[])
    // Keyed by Run, so a project switch neither forgets nor repeats a question.
    const runId = run.holder?.run ?? ''
    const now = needs.map((c) => JSON.stringify([runId, c.gate ?? c.key, c.question]))
    for (const [i, card] of needs.entries()) {
      if (notified.has(now[i])) continue
      await orca.host.call('notifications.show', { title: card.title, body: card.question ?? '' })
    }
    // A question that is answered and asked again is new.
    const others = [...notified].filter((key) => (JSON.parse(key) as string[])[0] !== runId)
    if (others.length + now.length !== notified.size || now.some((key) => !notified!.has(key))) {
      notified = new Set([...others, ...now])
      await orca.storage.set(NOTIFIED, [...notified])
    }
  }
  async function setBar(text: string, warn: boolean, tooltip: string) {
    if (text === bar) return
    bar = text
    await orca.host.call('statusBar.update', { id: 'board', text, tone: warn ? 'warning' : 'neutral', tooltip })
  }
  const contextError = 'Orca nicht erreichbar.'
  const focusedWorkspace = () => orca.host.call('workspace.readContext')
    .then((context) => context?.workspaceId ?? null)
    .catch(async (e) => {
      orca.log('workspace.readContext: ' + message(e))
      await setBar('devkit · Orca nicht erreichbar', true, 'Orca nicht erreichbar · Board öffnen').catch((error) => orca.log('statusBar.update: ' + message(error)))
      return undefined
    })
  // One read at a time: the agent events, the panel's poll and a button press share its answer. A shared read that began in
  // another workspace is not handed to the one in focus now; that caller reads again.
  const shared = () => reading ??= (async () => {
    const view = await readRun(orca, launched)
    // Counts and notifications belong to the project in focus now.
    const active = await focusedWorkspace()
    if (active === undefined) return { ...view, run: null, error: contextError }
    if (view.workspaceId === active) await publish(view).catch((e) => orca.log('publish: ' + message(e)))
    return view
  })().finally(() => { reading = undefined })
  // fallow-ignore-next-line complexity
  const refresh = async () => {
    const active = await focusedWorkspace()
    if (active === undefined) return { workspaceId: null, at: Date.now(), run: null, error: contextError }
    if (!active) { await setBar('devkit', false, 'Kein Workspace · Board öffnen'); return { workspaceId: null, at: Date.now(), run: null, error: null } }
    const view = await shared()
    return view.workspaceId === active ? view : shared()
  }
  orca.panels.handle('board.run', refresh)
  // fallow-ignore-next-line complexity
  orca.panels.handle('board.coordinator', async ({ workspaceId }) => {
    // The lock is taken before the first await: a second press finds it.
    if (launching.has(workspaceId)) return { ok: false, message: 'Der Coordinator wird bereits gestartet.' }
    launching.add(workspaceId)
    let key = workspaceId
    let owner = false
    let attempted = false
    try {
      const active = await activeWorkspace()
      if (!active || active.id !== workspaceId) throw new Error(changed)
      // Sibling workspaces share the project: one lock for all of them, taken before the next await.
      key = projectKey(active)
      if (projects.has(key) || Date.now() - (launched.get(key) ?? 0) < STARTING) throw new Error('Der Coordinator wird bereits gestartet.')
      projects.add(key)
      owner = true
      launched.set(key, Date.now())
      const view = await readRun(orca)
      if (view.workspaceId !== workspaceId) throw new Error(changed)
      if (view.error || !view.run) throw new Error(view.error ?? 'Kein Workspace aktiv.')
      if (view.run.holder) {
        launched.delete(key)
        if (view.run.holder.terminal) return await openTerminal(view.run.holder.terminal)
        throw new Error('Ein Coordinator läuft bereits.')
      }
      if (!isLocal(active)) throw new Error('Den Coordinator auf dem Host des Projekts starten.')
      const target = JSON.parse(await devkit(['settings', 'coordinator-target'], 30_000, active.path))
      if (!['claude', 'codex', 'pi'].includes(target?.runtime) || target?.surface !== 'terminal' ||
          !(target.model === null || (typeof target.model === 'string' && target.model)) ||
          !(target.effort === null || (target.model && typeof target.effort === 'string' && target.effort))) {
        throw new Error('Ungültiges Coordinator-Startziel.')
      }
      const args = ['--agent', target.runtime]
      if (target.model !== null) args.push('--model', target.model)
      if (target.effort !== null) args.push('--effort', target.effort)
      if ((await activeWorkspace())?.id !== workspaceId) throw new Error(changed)
      attempted = true
      await launchModel(args, active.path, workspaceId, '/coordinate already launched to the resolved target; continue with Run discovery, not another launch.')
      // The grace period before the Run shows the coordinator starts when the launch returns.
      launched.set(key, Date.now())
      return { ok: true, message: 'Coordinator gestartet.' }
    } catch (error) {
      if (owner && !attempted) launched.delete(key)
      return { ok: false, message: reason(error) }
    } finally {
      launching.delete(workspaceId)
      if (owner) projects.delete(key)
    }
  })
  // Orca's own CLI shows a panel; the worker API has no call for it.
  orca.commands.register('open-board', async () => {
    try {
      await cli(['plugin', 'open', 'onedot-digital-crew.devkit-board', '--panel', 'board'])
    } catch (error) {
      orca.log('open-board: ' + message(error))
    }
  })
  const states = new Map<string, string>()
  // Orca repeats a status while an agent runs; the Run is read again only when a pane's state moves.
  // fallow-ignore-next-line complexity
  orca.events.on('agent.status.changed', async (e) => {
    const state = e.mainAgent?.state ?? e.state
    if (states.get(e.paneKey) === state) return
    states.set(e.paneKey, state)
    const view = await refresh()
    // A read that began before a workspace switch is not posted to the panel of the new one.
    if (view.workspaceId === await focusedWorkspace()) orca.panels.post('board.run', view)
  })
}

export const deactivate = stopNet

export default function activate(orca: OrcaWorkerApi): void {
  const implementation = () => storedChoice(orca, 'implement', () => legacyChoice(readOverlay().models, 'implement'))
  activateSpecs(orca, implementation)
  activateRun(orca)
  const net = activateNet(orca)
  net.catch((error) => orca.log('net: ' + message(error)))
  orca.panels.handle('net.open', async () => {
    try {
      return { url: await (await net)(), message: '' }
    } catch (error) {
      return { url: null, message: message(error) }
    }
  })
  orca.hooks.on('agent.launch.before', (event, next) => {
    if (event.agent !== 'claude' && event.agent !== 'claude-agent-teams') return
    const setting = get(readOverlay().saved, 'code_mode') ?? display(get(readConfig(join(home(), USER_CONFIG)), 'code_mode'), '')
    if (setting !== 'on' && setting !== 'off') return
    const name = 'CLAUDE_CODE_EXPERIMENTAL_CODE_MODE'
    return next({ ...event, env: { ...event.env, [name]: setting === 'off' || event.env[name] === '0' ? '0' : '1' } })
  })
  orca.panels.handle('board.status', async () => {
    try {
      const active = await activeWorkspace()
      const cwd = localPath(active)
      const view = project(await status(cwd))
      if (!cwd) for (const item of view.items) item.runnable = false
      return { ...view, ...await boardModelChoices(orca), workspaceId: active?.id ?? null }
    } catch (error) {
      return { ...project({}), error: message(error) }
    }
  })

  orca.panels.handle('board.settings', async () => {
    try {
      return { error: null, ...readSettings() }
    } catch (error) {
      return { error: message(error), values: {}, configuredValues: {} }
    }
  })

  orca.panels.handle('board.setting', async ({ name, value }) => {
    try {
      saveSetting(name, value)
      return { ok: true, message: '', value }
    } catch (error) {
      return { ok: false, message: message(error), value: '' }
    }
  })

  orca.panels.handle('board.devkit', async () => {
    try {
      const { cwd, workspaceId } = await devkitCwd()
      return { error: null, workspaceId, settings: await showDevkit(cwd) }
    } catch (error) {
      return { error: reason(error), workspaceId: null, settings: null }
    }
  })

  orca.panels.handle('board.devkit.set', async (write) => {
    try {
      const { text, overridden, settings } = await writeDevkit(write)
      return { ok: true, overridden, message: text, settings }
    } catch (error) {
      return { ok: false, message: 'Nicht gespeichert: ' + reason(error), settings: null }
    }
  })

  orca.panels.handle('board.models', async ({ workspaceId }) => {
    try {
      const active = await activeWorkspace()
      if (!active || active.id !== workspaceId) throw new Error(changed)
      const root = localPath(active)
      if (!root) return { choices: [], error: 'Die Modellliste ist nur in einem lokalen Workspace verfügbar.' }
      const models = await catalog(root)
      if (await activeProject(workspaceId) !== root) throw new Error(changed)
      return models
    } catch (error) {
      return { choices: [], error: message(error) }
    }
  })

  orca.panels.handle('board.model', async ({ tier, choice, workspaceId }) => {
    try {
      if (!TIERS.includes(tier)) throw new Error('Invalid model tier')
      if (choice === null) {
        // A reset must not reveal a preference carried over from the overlay.
        await orca.storage.set(modelKey(tier), false)
      } else {
        const selected = boardModelChoice(choice)
        if (!selected) throw new Error('Invalid model choice')
        const root = await activeProject(workspaceId)
        await modelArgs(selected, root)
        if (await activeProject(workspaceId) !== root) throw new Error(changed)
        await orca.storage.set(modelKey(tier), selected)
      }
      return { ok: true, message: 'Gespeichert.' }
    } catch (error) {
      return { ok: false, message: message(error) }
    }
  })

  orca.panels.handle('board.project', async () => readProject())
  orca.panels.handle('board.open', async ({ terminal }) => {
    try {
      return await openTerminal(terminal)
    } catch (error) {
      return { ok: false, message: message(error) }
    }
  })

  orca.panels.handle('board.fix', async ({ id, workspaceId }) => {
    try {
      // Re-read the status: the argv comes from devkit now, never from the panel.
      const active = await activeWorkspace()
      const cwd = localPath(active)
      if (!cwd || active?.id !== workspaceId) return { ok: false, message: changed }
      const item = (await status(cwd)).items?.find((i) => i.id === id)
      if (!RUNNABLE.has(id) || !item || item.command[0] !== 'devkit') return { ok: false, message: 'Für diesen Hinweis ist keine automatische Korrektur verfügbar.' }
      if ((await activeWorkspace())?.id !== workspaceId) return { ok: false, message: changed }
      await devkit(item.command.slice(1), 10 * MINUTES, cwd)
      return { ok: true, message: 'Erledigt.' }
    } catch (error) {
      return { ok: false, message: message(error) }
    }
  })
}
