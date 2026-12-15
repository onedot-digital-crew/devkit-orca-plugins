// The trusted worker reads status and settings and applies selected fixes.
import { closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, rmdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import { devkit, run } from './exec'
import type { BoardModelChoice, BoardStatus, ModelTier } from './protocol'
import activateSpecs from './specs-worker'
import { activeWorkspace, catalog, complete, isLocal, modelArgs, openTerminal, orca as orcaCli, readProject, readWork, RUNTIMES, TIERS } from './work'

// A click may run only these items; the sign-in fixes are interactive and stay copy-only.
const RUNNABLE = new Set(['missing_tools', 'update', 'disabled'])
const MINUTES = 60_000
type Config = Record<string, unknown>
const ONOFF = ['on', 'off']
const SETTINGS: Record<string, { key: string; fallback: string; choices: string[] }> = {
  codex: { key: 'codex', fallback: 'auto', choices: ['auto', ...ONOFF] },
  pi: { key: 'pi', fallback: 'auto', choices: ['auto', ...ONOFF] },
  'auto-commit': { key: 'auto_commit', fallback: 'off', choices: ONOFF },
  'review-fixes': { key: 'review_fixes', fallback: 'ask', choices: ['ask', 'auto'] },
  'e2e-setup': { key: 'e2e_setup', fallback: 'on', choices: ONOFF },
  'code-mode': { key: 'code_mode', fallback: 'off', choices: ONOFF },
  channel: { key: 'channel', fallback: 'stable', choices: ['stable', 'latest'] }
}
const HOSTS = ['settings', 'global', 'OD_ALLOWED_SSH_HOSTS']
const object = (value: unknown): value is Config => value !== null && typeof value === 'object' && !Array.isArray(value)
const get = (value: unknown, key: string): unknown => object(value) && Object.hasOwn(value, key) ? value[key] : undefined
const at = (data: Config, path: string[]) => path.reduce<unknown>(get, data)
const home = () => process.env.DEVKIT_HOME || join(homedir(), '.onedot-devkit')

const USER_CONFIG = 'config.json'
// #3971 (comment 7726399543) requires a Board-owned file. Keep its format private
// to the Board until a consumer is agreed. Optional top-level keys:
// - Per-setting keys from SETTINGS: normalized string values.
// - auto_push: repo key -> "on" or "off".
// - hosts: hostname -> true (add) or false (remove) relative to config.json.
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

async function repoKey(cwd: string): Promise<string | undefined> {
  const git = async (args: string[]) => (await run('git', args, { cwd, timeout: 5_000, env: { ...process.env, LC_ALL: 'C' } })).stdout
  const root = await git(['rev-parse', '--show-toplevel']).then((out) => out.replace(/\n$/, '')).catch((error: NodeJS.ErrnoException & { stderr?: string }) => {
    if (error.stderr?.startsWith('fatal: not a git repository')) return undefined
    throw new Error('Could not resolve the Git worktree')
  })
  if (!root) return
  const url = await git(['config', '--local', '--includes', '--null', '--get', 'remote.origin.url']).then((out) => out.slice(0, -1)).catch((error: { code?: string | number }) => {
    if (error.code === 1) return ''
    throw new Error('Could not read the Git origin')
  })
  const origin = url.replace(/\/+$/, '').replace(/\.git$/, '')
  const match = origin.includes('://')
    ? /^[^:]+:\/\/([^/]+)\/(.+)$/.exec(origin)
    : /^((?:[^@/:]+@)?(?:\[[^\]]+\]|[^:]+)):(.+)$/.exec(origin)
  const host = match?.[1].split('@').pop()?.match(/^\[[^\]]+\]|^[^:]+/)?.[0].toLowerCase()
  return host && match ? `${host}/${match[2].replace(/^\/+/, '')}` : realpathSync(root)
}

function display(value: unknown, fallback: string): string {
  if (value === true || value === 'true') return 'on'
  if (value === false || value === 'false') return 'off'
  return typeof value === 'string' && value.trim() ? value.trim() : fallback
}

function hostLists(data: Config, overlay: Config) {
  const value = at(data, HOSTS)
  const configuredHosts = [...new Set(typeof value === 'string' ? value.split(/[,\s]+/).filter(Boolean) : [])]
  const result = new Set(configuredHosts)
  const overrides = get(overlay, 'hosts')
  if (object(overrides)) {
    for (const [host, add] of Object.entries(overrides)) {
      if (add === true) result.add(host)
      if (add === false) result.delete(host)
    }
  }
  return { hosts: [...result], configuredHosts }
}

function autoPush(repo: string | undefined, data: Config, overlay: Config): string {
  if (!repo) return 'off'
  const value = at(overlay, ['auto_push', repo]) ?? at(data, ['settings', 'repos', repo, 'auto_push'])
  return display(value, 'off') === 'on' ? 'on' : 'off'
}

function readOverlay(path = join(home(), OVERLAY)) {
  const saved = readConfig(path)
  if (Object.values(section(saved, 'hosts')).some((value) => typeof value !== 'boolean')) {
    throw new Error(`${OVERLAY}: invalid hosts entry`)
  }
  if (Object.values(section(saved, 'auto_push')).some((value) => value !== 'on' && value !== 'off')) {
    throw new Error(`${OVERLAY}: invalid auto_push entry`)
  }
  for (const { key, choices } of Object.values(SETTINGS)) {
    const value = get(saved, key)
    if (value !== undefined && (typeof value !== 'string' || !choices.includes(value))) {
      throw new Error(`${OVERLAY}: invalid ${key}`)
    }
  }
  return { saved, models: section(saved, 'models') }
}

async function readSettings(cwd?: string) {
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
  const errors: Record<string, string> = {}
  for (const [name, { key, fallback }] of Object.entries(SETTINGS)) {
    const configured = get(data, key)
    configuredValues[name] = display(configured, fallback)
    values[name] = display(get(overlay, key) ?? configured, fallback)
  }
  if (cwd) {
    try {
      const repo = await repoKey(cwd)
      configuredValues['auto-push'] = autoPush(repo, data, {})
      values['auto-push'] = autoPush(repo, data, overlay)
    } catch (error) {
      errors['auto-push'] = String(error)
    }
  }
  return { values, configuredValues, errors, ...(overlayError ? { overlayError } : {}), ...hostLists(data, overlay) }
}

function saveHost(action: 'add' | 'remove', host: string) {
  if (action !== 'add' && action !== 'remove') throw new Error('Invalid SSH host action')
  if (typeof host !== 'string' || !host || (action === 'add' && /^-|[^a-zA-Z0-9@._:[\]-]/.test(host))) {
    throw new Error('Invalid SSH host')
  }
  const path = join(home(), USER_CONFIG)
  const before = readConfig(path)
  const overlay = updateOverlay((data) => {
    data.hosts = { ...section(data, 'hosts'), [host]: action === 'add' }
  })
  try {
    return hostLists(readConfig(path), overlay)
  } catch {
    // The overlay was saved even if the user's concurrent edit is unreadable.
    return { hosts: hostLists(before, overlay).hosts, configuredHosts: null }
  }
}

/** The part of `devkit status --json` the Board reads. */
type Raw = {
  enabled?: boolean
  version?: string
  staged_version?: string | null
  channel?: string
  last_check_age_secs?: number | null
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
    enabled: raw.enabled !== false,
    version: raw.version ?? '',
    stagedVersion: raw.staged_version ?? null,
    channel: raw.channel ?? '',
    checkedAt: raw.last_check_age_secs == null ? null : Date.now() - raw.last_check_age_secs * 1000,
    items: (raw.items ?? []).filter((i) => !skipLogin(i.id)).map((i) => ({ ...i, runnable: RUNNABLE.has(i.id) })),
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
const OPENCODE_SETTING = 'opencode2-consent'
const OPENCODE_ENDPOINT = 'opencode/deepseek-v4.1-flash-free'

function consentKey(w: Workspace): string | undefined {
  // Legacy path-derived IDs can be reused by an unrelated worktree.
  if (w?.kind !== 'worktree' || !w.projectId || !localPath(w) || !w.id.startsWith('identity:wt2:local:')) return
  return `opencode2-consent:${w.projectId}:${w.id}`
}

async function unavailableEndpoint(path: string): Promise<string | null> {
  const inventory = await orcaCli<{ models?: { id: string }[] }>([
    'agent', 'models', '--agent', 'opencode2', '--environment', 'local', '--worktree', `path:${path}`
  ], 2_000).catch(() => null)
  if (inventory) {
    try {
      const { models } = complete(inventory, 'Orcas Modellliste für OpenCode 2')
      if (Array.isArray(models)) return models.some((model) => model?.id === OPENCODE_ENDPOINT)
        ? null : 'Der Endpunkt fehlt in Orcas Modellliste.'
    } catch (error) {
      return message(error)
    }
  }
  return 'Orcas Modellliste für OpenCode 2 ist nicht verfügbar.'
}

async function activeProject(workspaceId?: string | null): Promise<string> {
  const active = await activeWorkspace()
  const cwd = localPath(active)
  if (!cwd || active?.id !== workspaceId) throw new Error(changed)
  return cwd
}

async function saveAutoPush(value: string, workspaceId?: string | null): Promise<void> {
  if (!ONOFF.includes(value)) throw new Error('Invalid Auto-Push value')
  const repo = await repoKey(await activeProject(workspaceId))
  if (!repo) throw new Error('Auto-Push requires a Git repository')
  await activeProject(workspaceId)
  updateOverlay((overlay) => {
    overlay.auto_push = { ...section(overlay, 'auto_push'), [repo]: value }
  })
}

function saveSetting(name: string, value: string): void {
  const setting = typeof name === 'string' && Object.hasOwn(SETTINGS, name) ? SETTINGS[name] : undefined
  if (!setting?.choices.includes(value)) throw new Error('Invalid setting or value')
  updateOverlay((overlay) => { overlay[setting.key] = value })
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

export default function activate(orca: OrcaWorkerApi): void {
  activateSpecs(orca, () => storedChoice(orca, 'implement', () => legacyChoice(readOverlay().models, 'implement')))
  orca.hooks.on('agent.launch.before', (event, next) => {
    if (event.agent !== 'claude' && event.agent !== 'claude-agent-teams') return
    const setting = get(readOverlay().saved, 'code_mode') ?? display(get(readConfig(join(home(), USER_CONFIG)), 'code_mode'), '')
    if (setting !== 'on' && setting !== 'off') return
    const name = 'CLAUDE_CODE_EXPERIMENTAL_CODE_MODE'
    return next({ ...event, env: { ...event.env, [name]: setting === 'off' || event.env[name] === '0' ? '0' : '1' } })
  })
  // Orca repeats a status while an agent runs; the panel reads again only when a pane's state moves.
  const states = new Map<string, string>()
  orca.events.on('agent.status.changed', async (e) => {
    const state = e.mainAgent?.state ?? e.state
    if (states.get(e.paneKey) === state) return
    states.set(e.paneKey, state)
    await orca.panels.post('board.agents', null)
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
    const active = await activeWorkspace().catch(() => undefined)
    const cwd = localPath(active)
    const key = consentKey(active)
    const [settings, saved, unavailable] = await Promise.all([
      readSettings(cwd).then(
        (settings) => ({ error: null, ...settings }),
        (error: unknown) => ({ error: message(error), values: {} as Record<string, string>, configuredValues: {}, errors: {} as Record<string, string>, hosts: [], configuredHosts: [] })
      ),
      key ? orca.storage.get(key).then(
        (value) => ({ value, error: null }),
        (error: unknown) => ({ value: null, error: message(error) })
      ) : null,
      // shortcut: the Board polls inventory with settings; split the reads if catalog latency delays settings.
      key && cwd ? unavailableEndpoint(cwd) : null
    ])
    const view = { ...settings, project: !!cwd, workspaceId: active?.id ?? null }
    if (!saved) return view
    if (saved.error) view.errors[OPENCODE_SETTING] = saved.error
    else view.values[OPENCODE_SETTING] = saved.value === OPENCODE_ENDPOINT ? 'on' : 'off'
    return { ...view, openCode: { endpoint: OPENCODE_ENDPOINT, stored: typeof saved.value === 'string' ? saved.value : null, unavailable } }
  })

  orca.panels.handle('board.setting', async ({ name, value, workspaceId, endpoint }) => {
    try {
      if (name === OPENCODE_SETTING) {
        if (endpoint !== OPENCODE_ENDPOINT || !ONOFF.includes(value)) throw new Error('Endpunkt oder Einstellung geändert. Bitte das Board aktualisieren.')
        const active = await activeWorkspace()
        const key = consentKey(active)
        if (!key || active?.id !== workspaceId || (await orca.host.call('workspace.readContext'))?.workspaceId !== workspaceId) throw new Error(changed)
        if (value === 'on') await orca.storage.set(key, endpoint)
        else await orca.storage.delete(key)
      } else if (name === 'auto-push') await saveAutoPush(value, workspaceId)
      else saveSetting(name, value)
      return { ok: true, message: '', value }
    } catch (error) {
      return { ok: false, message: message(error), value: '' }
    }
  })

  orca.panels.handle('board.host', async ({ action, host }) => {
    try {
      return { ok: true, message: '', ...saveHost(action, host) }
    } catch (error) {
      return { ok: false, message: message(error), hosts: [], configuredHosts: [] }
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

  orca.panels.handle('board.work', async () => readWork(orca))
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
