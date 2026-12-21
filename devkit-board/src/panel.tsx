// The devkit Board: the coordinator Run, Specs, Issues and Setup as Orca's own components. Orca draws it with its own font and
// theme tokens; there is no CSS of ours. Patterns: orca-community-plugins (MIT), commit 4bbd05a6be.
import {
  atom, Badge, Box, Button, Callout, EmptyState, Grid, Heading, Row, host, IconButton, Input, List, ListItem, on, plugin, read, Select, set,
  Skeleton, Spinner, Stack, Switch, Tab, Tabs, Text, type IconName, type OrcaNode, type PanelContext, type Press, type Tone
} from 'orca'
import { Issues, loadIssues, resetIssues } from './issues'
import { BoardGroup, resetGroups, Section } from './section'
import { Decisions, Specs, matchingSpecs, noWorkspace, setupSpecs, load as loadSpecs, resetSpecs } from './specs'
import { sourceLabel, type BoardCard, type BoardProject, type BoardRun, type BoardRunView, type BoardSettings, type BoardStatus, type BoardModelChoice, type DevkitRuntime, type DevkitSettings, type DevkitSwitch, type DevkitWrite, type ModelCatalog, type ModelChoice, type ModelOverride, type ModelTier, type Snapshot } from './protocol'

// Each atom keeps its last good answer; a failed reload shows a Callout above it and never clears it.
const status = atom<BoardStatus | null>(null)
const statusError = atom<string | null>(null)
const catalog = atom<ModelCatalog | null>(null)
/** The last good Run view per workspace, written by the worker: the first paint of the next open. */
const snapshots = atom<Record<string, Snapshot>>('snapshot', {}, { persist: 'storage' })
const runView = atom<BoardRunView | null>(null)
const runError = atom<string | null>(null)
const starting = atom(false)
const workspace = atom<string | null>(null)
const projectInfo = atom<BoardProject | null>(null)
const projectError = atom<string | null>(null)
const tab = atom('tab', 'overview', { persist: 'plugin' })
const query = atom('')
let generation = 0
const settings = atom<BoardSettings | null>(null)
/** The CLI's error line under each settings row that refused a write, by setting name. */
const rowErrors = atom<Record<string, string>>({})
const saving = atom<{ name: string; value: string } | null>(null)
/** The devkit settings of the active project (`devkit settings show`), the scope the rows edit, and each row's last save answer. */
const devkitView = atom<{ error: string | null; workspaceId: string | null; settings: DevkitSettings | null } | null>(null)
const devkitScope = atom<'global' | 'repo'>('global')
const devkitHelp = atom<string | null>(null)
const devkitNotes = atom<Record<string, { ok: boolean; overridden: boolean; text: string }>>({})
const devkitSaving = atom<string | null>(null)
const busy = atom<string | null>(null)
const note = atom<string | null>(null)
/** The open page: the Board itself, or a sub-page a settings row leads to. */
const page = atom<'board' | 'models'>('board')

const text = (e: unknown) => (e instanceof Error ? e.message : String(e))

// Each section loads alone. Reads can overlap: an answer older than the one shown (an error counts)
// is dropped, so a slow read never wins late and a newer one never discards an earlier answer.
const seq = { status: [0, 0], project: [0, 0], settings: [0, 0], catalog: [0, 0], devkit: [0, 0] }
const latest = (kind: keyof typeof seq) => {
  const n = ++seq[kind][0]
  return <A extends unknown[]>(apply: (...args: A) => void) => (...args: A) => {
    if (n > seq[kind][1]) (seq[kind][1] = n), apply(...args)
  }
}
const loadStatus = () => {
  const fresh = latest('status')
  return plugin.request('board.status').then(
    fresh((s: BoardStatus) => (s.error ? set(statusError, s.error) : (set(status, s), set(statusError, null)))),
    fresh((e: unknown) => set(statusError, text(e)))
  )
}
function openModels(workspaceId?: string | null) {
  set(catalog, null)
  set(page, 'models')
  if (!workspaceId) return
  const fresh = latest('catalog')
  void plugin.request('board.models', { workspaceId }).then(
    fresh((result: ModelCatalog) => set(catalog, result)),
    fresh((e: unknown) => set(catalog, { choices: [], error: text(e) }))
  )
}
/** A view older than the one shown is dropped; one that failed keeps the data and names its error. */
// fallow-ignore-next-line complexity
let emptied = false
// fallow-ignore-next-line complexity
function applyRun(v: BoardRunView) {
  // A read that started in another workspace never paints this one.
  const current = read(workspace)
  // After the last workspace closed nothing paints: a late read belongs to the one that left.
  if (v.workspaceId && (emptied || (current && v.workspaceId !== current))) return
  const shown = read(runView)
  if (v.error) return void set(runError, v.error)
  if (shown && shown.workspaceId === v.workspaceId && v.at < shown.at) return
  set(runView, v)
  set(runError, null)
}
const loadRun = () => {
  const origin = generation
  return plugin.request('board.run').then((v) => origin === generation && applyRun(v), (e: unknown) => origin === generation && set(runError, text(e)))
}
const loadSettings = () => {
  const fresh = latest('settings')
  return plugin.request('board.settings').then(
    fresh((v: BoardSettings) => set(settings, v)),
    fresh((e: unknown) => set(settings, { error: text(e), values: {}, configuredValues: {} }))
  )
}
const loadDevkit = () => {
  const fresh = latest('devkit')
  return plugin.request('board.devkit', {}).then(
    // A failed reload, rejected or answered with an error, keeps the last good rows and says so above them.
    fresh((v: { error: string | null; workspaceId: string | null; settings: DevkitSettings | null }) => { const last = read(devkitView); set(devkitView, v.error && !v.settings && last?.settings ? { ...last, error: v.error } : v) }),
    fresh((e: unknown) => { const last = read(devkitView); set(devkitView, { error: text(e), workspaceId: last?.workspaceId ?? null, settings: last?.settings ?? null }) })
  )
}

/** Saves one devkit setting and shows its answer under the row: saved, failed with the reason, or saved but overridden. */
async function saveDevkit(id: string, write: Omit<DevkitWrite, 'workspaceId'>): Promise<void> {
  const shown = read(devkitView)
  if (read(devkitSaving) || !shown) return
  const origin = generation
  set(devkitSaving, id)
  const answer = await plugin.request('board.devkit.set', { ...write, workspaceId: shown.workspaceId })
    .catch((e: unknown) => ({ ok: false, overridden: false, message: text(e), settings: null }))
  set(devkitSaving, null)
  if (origin !== generation) return void loadDevkit()
  set(devkitNotes, { ...read(devkitNotes), [id]: { ok: answer.ok, overridden: !!answer.overridden, text: answer.message } })
  if (answer.settings) {
    seq.devkit[1] = ++seq.devkit[0]
    set(devkitView, { error: null, workspaceId: shown.workspaceId, settings: answer.settings })
  } else if (answer.ok) void loadDevkit()
}

// A pending read predates the write. Replace it so unrelated changes still arrive.
function refreshAfterWrite() {
  if (seq.settings[1] === seq.settings[0]) return
  seq.settings[1] = seq.settings[0]
  void loadSettings()
}

const loadRest = () => {
  const freshProject = latest('project')
  return Promise.allSettled([
    loadRun(),
    loadSettings(),
    loadDevkit(),
    plugin.request('board.project').then(freshProject((p: BoardProject) => (set(projectInfo, p), set(projectError, null))), freshProject((e: unknown) => set(projectError, text(e))))
  ])
}

async function load(): Promise<void> {
  void loadRest()
  if (read(tab) === 'issues') void loadIssues()
  await loadStatus()
}

async function update(id: string, action: () => Promise<{ ok: boolean; message: string }>): Promise<void> {
  const origin = generation
  set(busy, id)
  set(note, null)
  try {
    const answer = await action()
    if (origin !== generation) return
    set(note, answer.ok ? null : answer.message)
    // Only the status shows the fix; the slow orca/gh readers refresh behind the click.
    void loadRest()
    await loadStatus()
  } catch (e) {
    if (origin === generation) set(note, text(e))
  } finally {
    set(busy, null)
  }
}

/** Writes one setting; a refusal keeps the old value and shows the CLI's error line under its row. */
async function change(name: string, value: string): Promise<void> {
  if (read(busy)) return
  const origin = generation
  set(busy, name)
  set(saving, { name, value })
  const answer = await plugin.request('board.setting', { name, value }).catch((e) => ({ ok: false, message: text(e), value: '' }))
  if (origin !== generation) {
    set(saving, null)
    set(busy, null)
    void loadSettings()
    return
  }
  const s = read(settings)
  // A good write clears the row's error; a refusal is remembered until the next write.
  if (answer.ok && s) {
    refreshAfterWrite()
    set(settings, { ...s, values: { ...s.values, [name]: answer.value } })
  }
  set(rowErrors, answer.ok ? Object.fromEntries(Object.entries(read(rowErrors)).filter(([k]) => k !== name)) : { ...read(rowErrors), [name]: answer.message })
  set(saving, null)
  set(busy, null)
}

const fix = (id: string) => update(id, () => plugin.request('board.fix', { id, workspaceId: read(status)?.workspaceId ?? null }))
const save = (input: ModelOverride) => {
  const workspaceId = read(status)?.workspaceId
  return update(input.tier, () => plugin.request('board.model', { ...input, ...(workspaceId ? { workspaceId } : {}) }))
}
const open = async (terminal: string) => {
  const origin = generation
  const answer = await plugin.request('board.open', { terminal }).catch((e) => ({ ok: false, message: text(e) }))
  if (origin === generation) set(note, answer.ok ? null : answer.message)
}

/** One press, one launch: the worker holds the same lock, and the button stays off until the Run shows the coordinator. */
// fallow-ignore-next-line complexity
async function startCoordinator() {
  const workspaceId = read(runView)?.workspaceId
  if (!workspaceId || read(starting)) return
  const origin = generation
  set(starting, true)
  const answer = await plugin.request('board.coordinator', { workspaceId }).catch((e) => ({ ok: false, message: text(e) }))
  if (origin === generation) set(note, answer.ok ? null : answer.message)
  await loadRun()
  set(starting, false)
}

// A cancelled consent prompt is the person's choice; only a failed open is reported.
const browse = async (url: string) => {
  const origin = generation
  const answer = await host.call('shell.openExternal', { url }).catch((e) => ({ opened: false, reason: text(e) }))
  if (origin === generation) set(note, answer.opened || answer.reason === 'cancelled' ? null : 'Die Seite ließ sich nicht öffnen: ' + (answer.reason ?? 'unbekannt'))
}

export function setup(ctx: PanelContext): void {
  let known: string | null | undefined
  emptied = false
  let event = false
  // The first context read never overrides a workspace event that arrived meanwhile.
  void host.call('workspace.readContext').then((context) => !event && set(workspace, context?.workspaceId ?? null), () => undefined)
  ctx.subscriptions.push(on('workspace.changed', ({ context }) => {
    event = true
    emptied = !context?.workspaceId
    set(workspace, context?.workspaceId ?? null)
    const next = context?.workspaceId ?? context?.displayName ?? null
    const changed = known !== next
    known = next
    if (!changed) return
    generation++
    // Old workspace responses must not repaint controls while the new reads are pending. The last answers stay on screen:
    // the Run falls back to the snapshot of the new workspace, the rest is replaced when its read lands.
    for (const pair of Object.values(seq)) pair[1] = pair[0]
    set(catalog, null)
    set(runView, null)
    set(runError, null)
    set(note, null)
    set(rowErrors, {})
    set(saving, null)
    set(devkitView, null)
    set(devkitNotes, {})
    set(devkitHelp, null)
    set(devkitScope, 'global')
    set(page, 'board')
    set(query, '')
    resetGroups()
    resetSpecs()
    resetIssues()
    void load()
  }))
  setupSpecs(ctx)
  void load()
  // Agent events reach the worker, which posts the new view; remote workers have none, so the Run is read while the panel is visible.
  const watch = (run: () => void, ms: number) => setInterval(() => ctx.visible && read(ctx.visible) && run(), ms)
  const run = watch(() => void loadRun(), 30_000)
  const slow = watch(() => void load(), 5 * 60_000)
  ctx.subscriptions.push(plugin.on('board.run', applyRun), { dispose: () => (clearInterval(run), clearInterval(slow)) })
}
const TASKS = ['explore', 'implement', 'architecture', 'review']
const title = (word: string) => word[0].toUpperCase() + word.slice(1)
/** The release part of a version: `0.80.1-dev.1796….a922` reads `0.80.1-dev`. */
const short = (version: string) => /^\d+\.\d+\.\d+(-[a-z]+)?/.exec(version)?.[0] ?? version
// The order a click fixes things in; the first one present is the panel's one primary action.
const ACTIONS: Record<string, (s: BoardStatus) => string> = {
  disabled: () => 'Einschalten',
  update: (s) => (s.stagedVersion ? 'Jetzt aktualisieren' : 'Prüfen und aktualisieren'),
  missing_tools: () => 'Installieren'
}

const STATUS_TITLE: Record<string, string> = {
  disabled: 'devkit ist deaktiviert', missing_tools: 'Fehlende Tools', update: 'Updates'
}

type ItemProps = { icon: IconName; title: string; help?: string; value?: string; tone?: Tone; note?: string; onPress?: Press; go?: boolean; children?: OrcaNode }

/** "vor 16 Min.", "vor 3 h", "vor 2 Tagen": one style for every age. */
function ago(at: number): string {
  const min = Math.max(0, Math.floor((Date.now() - at) / 60_000))
  if (min < 1) return 'gerade eben'
  if (min < 60) return 'vor ' + min + ' Min.'
  const h = Math.floor(min / 60)
  return h < 24 ? 'vor ' + h + ' h' : 'vor ' + Math.floor(h / 24) + (h < 48 ? ' Tag' : ' Tagen')
}

/** Icon, label and optional helper on the left; muted value, control and chevron on the right. */
function Item({ icon, title, help, value, tone, note, onPress, go, children }: ItemProps) {
  return (
    <Stack gap="none">
      <Box direction="row" align="center" gap="xs" paddingX="xs">
        <Box grow minWidth={0}>
          <List label={title}><ListItem icon={icon} title={title} description={help} onPress={onPress} /></List>
        </Box>
        {value ? <Text size="sm" muted={!tone} tone={tone} truncate={value.length > 20}>{value}</Text> : null}
        {children}
        {go ? <IconButton icon="next" label={title} size="xs" variant="ghost" onPress={onPress} /> : null}
      </Box>
      {note ? <Box paddingX="md"><Text size="xs" muted={!tone} tone={tone}>{note}</Text></Box> : null}
    </Stack>
  )
}

/** devkit measures sign-in per runtime and provider and quota per model; another route's reading says nothing. */
function health(models: BoardStatus['models'], c: BoardModelChoice | null | undefined): { tone: Tone; label: string } | null {
  const m = c && models.find((item) => item.runtime === c.runtime && item.provider === c.provider)
  if (m?.loggedIn === false) return { tone: 'danger', label: 'abgemeldet' }
  return m?.limited && m.model === c?.model ? { tone: 'warning', label: 'Limit erreicht' } : null
}

/** Status is one summary row; every problem is a row of its own, with a fix when one may run. */
function StatusSection({ s, failed, working }: { s: BoardStatus | null; failed: string | null; working: string | null }) {
  if (!s) return failed ? <Callout tone="danger" title="devkit status fehlgeschlagen"><Text size="sm">{failed}</Text></Callout> : <Skeleton lines={3} label="devkit status wird gelesen" />
  const primary = Object.keys(ACTIONS).find((id) => s.items.some((i) => i.id === id && i.runnable))
  const missing = s.tools.filter((t) => !t.installed).map((t) => t.name).join(', ')
  const itemIds = new Set(s.items.map((i) => i.id))
  const readings = s.models.flatMap((m) => [
    ...(m.loggedIn === false && !itemIds.has(m.runtime) ? [{ m, text: 'abgemeldet', tone: 'danger' as Tone }] : []),
    ...(m.limited ? [{ m, text: 'Limit erreicht', tone: 'warning' as Tone }] : [])
  ])
  const problems = s.items.length + readings.length
  const summary = !s.enabled ? 'devkit ist aus' : problems ? problems + (problems === 1 ? ' Punkt braucht dich' : ' Punkte brauchen dich') : failed ? 'Stand veraltet' : 'devkit ist bereit'
  return (
    <Stack gap="xs">
      {failed ? (
        <Callout tone="warning" title="devkit status fehlgeschlagen">
          <Text size="sm">{failed}</Text>
          <Text size="xs" muted>Darunter der letzte Stand.</Text>
        </Callout>
      ) : null}
      <Section title="Systemstatus">
        <Item icon={problems || !s.enabled || failed ? 'warning' : 'check'} title={summary} help={s.checkedAt === null ? 'Noch keine Prüfung' : 'Geprüft ' + ago(s.checkedAt)} />
        {s.items.map((i) => (
          <Item key={i.id} icon="warning" title={STATUS_TITLE[i.id] ?? i.title} tone="warning"
            help={i.runnable && i.id === 'missing_tools' && missing ? 'Fehlt: ' + missing : undefined}
            note={terminalNote(i)}>
            {i.runnable && ACTIONS[i.id] ? (
              <Box direction="row" align="center" gap="xs">
                {working === i.id ? <Spinner label={(STATUS_TITLE[i.id] ?? i.title) + ' läuft'} labelHidden /> : null}
                <Button size="xs" tone={i.id === primary ? 'accent' : 'neutral'} variant={i.id === primary ? 'solid' : 'outline'}
                  tooltip="Behebt das mit einem devkit-Befehl" disabled={working !== null} onPress={() => fix(i.id)}>{ACTIONS[i.id](s)}</Button>
              </Box>
            ) : null}
          </Item>
        ))}
        {readings.map(({ m, text, tone }) => <Item key={m.runtime + text} icon="warning" title={m.runtime + ' · ' + m.model} value={text} tone={tone} />)}
      </Section>
    </Stack>
  )
}

const PHASES = ['Umsetzen', 'Review', 'CI', 'Merge']

/** "12 Min.", "2 h 14 Min.": how long a card has been in its state. */
function since(at: number): string {
  const min = Math.max(0, Math.floor((Date.now() - at) / 60_000))
  return min < 60 ? min + ' Min.' : Math.floor(min / 60) + ' h' + (min % 60 ? ' ' + (min % 60) + ' Min.' : '')
}

/** The last Run this workspace showed, or the one the worker just read. */
// fallow-ignore-next-line complexity
function shownRun(): { run: BoardRun | null; at: number | null; stale: boolean } {
  const view = read(runView)
  if (view) return { run: view.run, at: view.at, stale: false }
  const all = read(snapshots)
  const id = read(workspace)
  // No snapshot is shown before the workspace is known: it could belong to another project.
  const snap = id === null ? undefined : all?.[id]
  return snap?.v === 1 ? { run: snap.run, at: snap.at, stale: true } : { run: null, at: null, stale: true }
}

/** The four stages as segmented bars: done fills green, the current one takes the card's tone, later ones stay grey. */
function Phases({ card }: { card: BoardCard }) {
  const tones: Tone[] = PHASES.map((_, i) => (i < card.phase ? 'success' : i === card.phase ? (card.state === 'needs' ? 'warning' : 'accent') : 'neutral'))
  return (
    <Grid columns={4} gap="xs">
      {PHASES.map((name, i) => (
        <Stack key={name} gap="xs">
          <Box height={6} radius="full" border={i <= card.phase ? tones[i] : false} background={i <= card.phase ? tones[i] : 'muted'} />
          <Text size="xs" muted={i !== card.phase} weight={i === card.phase ? 'semibold' : 'regular'}>{i === card.phase && card.detail ? card.detail : name}</Text>
        </Stack>
      ))}
    </Grid>
  )
}

/** The state dot before a title: warning needs you, accent runs, success is done, neutral rests. */
const DOT_TONE: Record<BoardCard['state'], Tone> = { needs: 'warning', working: 'accent', done: 'success', idle: 'neutral' }
const Dot = ({ tone }: { tone: Tone }) => <Text size="sm" muted={tone === 'neutral'} tone={tone}>●</Text>

const STATE_WORD: Record<BoardCard['state'], string> = { needs: 'wartet seit ', working: 'arbeitet seit ', idle: 'ruht seit ', done: 'fertig vor ' }

// fallow-ignore-next-line complexity
function WorkerCard({ card }: { card: BoardCard }) {
  const needs = card.state === 'needs'
  return (
    <Box border={needs ? 'warning' : true} radius="md" background="card" padding="sm">
      <Stack gap="sm">
        <Box direction="row" align="start" justify="between" gap="sm">
          <Box grow minWidth={0} direction="row" align="center" gap="xs"><Dot tone={DOT_TONE[card.state]} /><Text weight="semibold" truncate>{card.title}</Text></Box>
          <Badge>{card.host}</Badge>
        </Box>
        <Box paddingX="md"><Text size="xs" muted>{card.agent + (card.since ? ' · ' + STATE_WORD[card.state] + since(card.since) : '')}</Text></Box>
        {card.question ? <Callout tone="warning"><Text size="sm">{card.question}</Text></Callout> : null}
        <Phases card={card} />
        {card.terminal || card.pr ? (
          <Row gap="xs" justify="end" wrap>
            {card.terminal ? <Button size="xs" variant="outline" icon="terminal" tooltip="Zeigt das Terminal dieses Workers" onPress={() => void open(card.terminal ?? '')}>Terminal</Button> : null}
            {card.pr ? <Button size="xs" variant="outline" icon="branch" tooltip="Öffnet den Pull Request auf GitHub" onPress={() => void browse(card.pr?.url ?? '')}>{'PR #' + card.pr.number}</Button> : null}
          </Row>
        ) : null}
      </Stack>
    </Box>
  )
}

function Counters({ cards, merged, stale }: { cards: BoardCard[]; merged: number; stale: boolean }) {
  const count = (f: (c: BoardCard) => boolean) => cards.filter(f).length
  const tiles: [number, string, Tone][] = [
    [count((c) => c.state === 'working'), 'arbeiten', 'accent'], [count((c) => c.state === 'needs'), 'braucht dich', 'warning'],
    [count((c) => c.state !== 'done' && c.phase === 1), 'im Review', 'neutral'], [merged, 'gemergt', 'success']
  ]
  const visible = tiles.filter(([n]) => n > 0)
  if (!visible.length) return null
  return (
    <Grid columns={4} gap="xs">
      {visible.map(([n, label, tone]) => (
        <Box key={label} background="muted" radius="md" padding="sm" gap="none">
          <Text weight="semibold" tone={stale ? undefined : tone} muted={stale || tone === 'neutral'}>{String(n)}</Text>
          <Text size="xs" muted>{label}</Text>
        </Box>
      ))}
    </Grid>
  )
}

// fallow-ignore-next-line complexity
function CoordinatorCard({ run, stale, risk }: { run: BoardRun | null; stale: boolean; risk: boolean }) {
  const holder = run?.holder
  const pending = read(starting) || !!run?.starting
  const projectName = read(projectInfo)?.project || read(projectInfo)?.name
  return (
    <Box border radius="md" background="card" padding="sm">
      <Stack gap="sm">
        {holder ? (
          <Box direction="row" align="start" justify="between" gap="sm">
            <Stack gap="none">
              <Box direction="row" align="center" gap="xs"><Dot tone={stale ? 'neutral' : 'success'} /><Text weight="semibold">{stale ? 'Coordinator (veraltet)' : 'Coordinator läuft'}</Text></Box>
              <Box paddingX="md"><Text size="xs" muted>{[holder.host, holder.agent, holder.since ? 'seit ' + since(holder.since) : ''].filter(Boolean).join(' · ')}</Text></Box>
            </Stack>
            {holder.terminal ? <Button size="xs" variant="outline" icon="terminal" tooltip="Zeigt das Terminal des Coordinators" onPress={() => void open(holder.terminal ?? '')}>Zum Coordinator</Button> : null}
          </Box>
        ) : (
          <Stack gap="sm">
            <Text weight="semibold">{pending ? 'Coordinator startet …' : 'Kein Coordinator aktiv'}</Text>
            {risk ? null : (
              <Stack gap="sm">
                {projectName ? <Text size="sm" muted>{projectName}</Text> : null}
                <Row justify="end" align="center" gap="sm" wrap>
                  <Button tone="accent" variant="solid" icon="play" tooltip="Startet den Coordinator für dieses Projekt" disabled={pending || stale || !read(runView)?.workspaceId} onPress={() => void startCoordinator()}>Coordinator starten</Button>
                  {pending ? <Spinner label="Coordinator startet" /> : null}
                </Row>
              </Stack>
            )}
          </Stack>
        )}
        {run ? <Counters cards={run.cards} merged={run.merged} stale={stale} /> : null}
      </Stack>
    </Box>
  )
}

/** Cards that need the owner are pinned first; finished or idle work folds into one-line rows. */
// fallow-ignore-next-line complexity
function Overview() {
  const { run, stale } = shownRun()
  const view = read(runView)
  const error = read(runError)
  if (noWorkspace() || (view && !view.workspaceId)) return <EmptyState icon="folder" title="Arbeitsbereich öffnen" description="Hier erscheinen der Coordinator und die Worker deines Projekts." />
  const cards = run?.cards ?? []
  const group = (title: string, state: BoardCard['state']) => {
    const rows = cards.filter((c) => c.state === state)
    return <BoardGroup id={'overview:' + state} title={title} count={rows.length} tone={state === 'needs' ? 'warning' : 'accent'} unbounded={state === 'needs'}
      renderRows={(limit) => rows.slice(0, limit).map((card) => <ListItem key={card.key}><WorkerCard card={card} /></ListItem>)} />
  }
  const risk = error?.startsWith('Mehrere Koordinator-Runs') ? error : null
  const quiet = cards.filter((c) => c.state === 'done' || c.state === 'idle')
  return (
    <Stack gap="md">
      {view?.note ? <Text size="xs" tone="warning">{view.note}</Text> : null}
      {risk ? <Callout tone="warning" title="Risiko"><Text size="sm">{risk}</Text></Callout> : null}
      {error && !risk ? <Callout tone={run ? 'warning' : 'danger'} title="Orca konnte nicht gelesen werden"><Text size="sm">{error}</Text></Callout> : null}
      {!run && !error ? (
        <Stack gap="md">
          <Skeleton shape="block" lines={5} label="Coordinator wird gelesen" />
          <Skeleton shape="block" lines={5} label="Worker werden gelesen" />
        </Stack>
      ) : null}
      {run || error ? <CoordinatorCard run={run} stale={stale || !!error} risk={!!risk} /> : null}
      {group('Braucht dich', 'needs')}
      {run && !cards.length ? <EmptyState icon="agent" title="Keine Worker im Run" description="Aktive Worker erscheinen hier." /> : null}
      {group('Arbeiten', 'working')}
      <BoardGroup id="overview:quiet" title="Fertig oder ruhig" count={quiet.length} initial={false}
        renderRows={(limit) => quiet.slice(0, limit).map((c) => <ListItem key={c.key}>
          <Box direction="row" align="center" justify="between" gap="sm">
            <Box grow minWidth={0} direction="row" align="center" gap="xs"><Dot tone={DOT_TONE[c.state]} /><Text size="sm" truncate>{c.title}</Text></Box>
            <Text size="xs" muted>{c.since ? STATE_WORD[c.state] + since(c.since) : (c.state === 'done' ? 'fertig' : 'ruht') + ' · ' + c.agent}</Text>
          </Box>
        </ListItem>)} />
    </Stack>
  )
}

function SpecsTab() {
  const term = read(query).trim().toLowerCase()
  const rows = matchingSpecs(term)
  return (
    <Stack gap="md">
      {noWorkspace() ? null : (
        <Input label="Specs durchsuchen" labelHidden type="search" placeholder="Specs durchsuchen" value={read(query)} onChange={(value) => set(query, value)} />
      )}
      <Decisions />
      {term && !rows.length ? <Text size="sm" muted>Keine Treffer in den Specs.</Text> : null}
      <Specs rows={rows.filter((r) => r.group !== 'needs')} searching={!!term} />
    </Stack>
  )
}

function ProjectFacts({ p, failed }: { p: BoardProject; failed: string | null }) {
  return (
    <Stack gap="xs">
      {failed ? <Callout tone="warning">Aktualisieren fehlgeschlagen, letzter Stand: {failed}</Callout> : null}
      <Section title="Projekt">
        <List label="Projekt">
          {p.name !== p.project ? <ListItem icon="folder" title="Workspace" description={p.name} /> : null}
          {p.stack ? <ListItem icon="code" title="Stack" description={p.stack} /> : null}
          {p.providers.length ? <ListItem icon="plug" title="Provider" description={p.providers.join(', ')} /> : null}
          <ListItem icon="file" title="Design" description={p.design === 'none' ? 'Neu mit /pen-design' : p.design} />
        </List>
      </Section>
    </Stack>
  )
}

const PROVIDERS: Record<string, string> = { anthropic: 'Anthropic', 'claude-bridge': 'Claude', 'openai-codex': 'OpenAI', 'vercel-ai-gateway': 'Vercel Token Pass' }

/** "runtime · model · provider" with a readable provider name and the route's health badge when devkit reports one. */
function modelLabel(c: BoardModelChoice, warn: { label: string } | null) {
  return [c.runtime, c.model, PROVIDERS[c.provider] ?? c.provider, warn?.label].filter(Boolean).join(' · ')
}

function modelOptions(choices: ModelChoice[], models: BoardStatus['models'], saved?: BoardModelChoice, auto?: ModelChoice | null) {
  const label = (c: BoardModelChoice) => modelLabel(c, health(models, c))
  const used = auto ? ` (${label(auto)})` : ''
  const baseline = { value: 'auto', label: (saved ? 'Zurück zu Auto' : 'Auto') + used, disabled: !saved }
  const current = saved ? [{ value: 'current', label: label(saved), disabled: true }] : []
  return [baseline, ...current, ...choices.map((c, i) => ({ value: String(i), label: label(c) }))]
}

function EffortPick({ tier, saved, choice, disabled }: { tier: string; saved: BoardModelChoice; choice?: ModelChoice; disabled: boolean }) {
  const efforts = choice?.efforts ?? []
  const unsupportedEffort = efforts.includes(saved.effort ?? '') ? undefined : saved.effort
  const stale = !choice || unsupportedEffort
  const options = efforts.map((e) => ({ value: e, label: e, disabled: false }))
  if (unsupportedEffort) options.unshift({ value: unsupportedEffort, label: unsupportedEffort, disabled: true })
  return (
    <Stack gap="xs">
      {options.length ? (
        <Select label={'Aufwand für ' + title(tier)} value={saved.effort ?? ':default'} disabled={disabled || !choice}
          options={[{ value: ':default', label: 'Orca-Standard' }, ...options]}
          onChange={(effort) => {
            const { runtime, provider, model } = saved
            void save({ tier, choice: { runtime, provider, model, ...(effort === ':default' ? {} : { effort }) } })
          }} />
      ) : null}
      {stale && read(catalog) ? <Text size="xs" tone="warning">Gespeicherte Wahl derzeit nicht verfügbar.</Text> : null}
    </Stack>
  )
}

function ModelPick({ tier, saved, choices, models, disabled, auto }: { tier: string; saved?: BoardModelChoice; choices: ModelChoice[]; models: BoardStatus['models']; disabled: boolean; auto?: ModelChoice | null }) {
  const offered = saved && choices.find((c) => c.runtime === saved.runtime && c.provider === saved.provider && c.model === saved.model)
  return (
    <Stack gap="xs">
      <Select label={'Modell für ' + title(tier)} labelHidden value={saved ? 'current' : 'auto'} disabled={disabled}
        options={modelOptions(choices, models, saved, auto)}
        onChange={(v) => {
          if (v === 'auto' && saved) return void save({ tier, choice: null })
          const c = choices[Number(v)]
          if (c) void save({ tier, choice: { runtime: c.runtime, provider: c.provider, model: c.model, ...(c.effort ? { effort: c.effort } : {}) } })
        }} />
      {saved ? <EffortPick tier={tier} saved={saved} choice={offered} disabled={disabled} /> : null}
    </Stack>
  )
}

function modelChoices(workspaceId: BoardStatus['workspaceId'], row?: ModelTier) {
  return read(catalog)?.choices ?? (workspaceId === undefined ? row?.choices ?? [] : [])
}

const terminalNote = (i: BoardStatus['items'][number]) => i.runnable || !i.command.length ? undefined : 'Im Terminal ausführen: ' + i.command.join(' ')

const accountNote: Record<string, string> = { system: ' · Pi-Login nicht verglichen', mismatch: ' · Pi-Login weicht ab, devkit sync ausführen', unverified: ' · Pi-Login ungeprüft', pi_login_unverified: ' · Pi-Login ungeprüft' }

/** Where the CLI's model comes from, then what it runs. */
function modelHelp(row?: ModelTier) {
  const source = row?.source === 'override' ? 'CLI-Auswahl' : 'CLI-Auto'
  if (row?.effective) return [source, row.effective.runtime, row.effective.provider, row.effective.effort, row.effective.model].join(' · ')
  return row?.source === 'override' ? source : undefined
}

function ModelRow({ s, tier, row, working }: { s: BoardStatus; tier: string; row?: ModelTier; working: string | null }) {
  const effective = row?.effective ?? null
  const saved = s.boardChoices?.[tier]
  const warn = health(s.models, effective)
  const account = row?.account
  const help = modelHelp(row)
  return (
    <Stack gap="none">
      <Item icon="bot" title={title(tier)} value={warn?.label} tone={warn?.tone}
        help={help}
        note={account ? 'Konto ' + (account.status === 'system' ? 'Systemstandard' : account.email ?? account.id) + (accountNote[account.status] ?? '') : undefined}>
        {working === tier ? <Spinner label={title(tier) + ' wird gespeichert'} labelHidden /> : null}
      </Item>
      <Box paddingX="sm" paddingY="xs">
        {s.boardChoiceErrors?.[tier] ? (
          <Stack gap="xs">
            <Text size="xs" tone="danger">{s.boardChoiceErrors[tier]}</Text>
            <Button size="xs" variant="outline" disabled={working !== null}
              onPress={() => void save({ tier, choice: null })}>Zurück zu Auto</Button>
          </Stack>
        ) : <ModelPick tier={tier} saved={saved} choices={modelChoices(s.workspaceId, row)} models={s.models} disabled={working !== null} auto={row?.source === 'auto' ? effective : null} />}
      </Box>
    </Stack>
  )
}

/** The sub-page of "Modelle pro Aufgabe": one Auto-or-override picker per task. */
function ModelsPage({ s, working }: { s: BoardStatus; working: string | null }) {
  return (
    <Stack gap="md">
      <Box direction="row" align="center" gap="xs">
        <Button size="xs" variant="ghost" onPress={() => set(page, 'board')}>Zurück</Button>
        <Heading level={3}>Modelle pro Aufgabe</Heading>
      </Box>
      {s.boardChoiceError ? <Text size="xs" tone="danger">{s.boardChoiceError}</Text> : null}
      <Text size="xs" muted>Implement gilt beim Direktstart. Die übrigen Aufgaben speichern nur eine Präferenz. Der Koordinator wählt unabhängig.</Text>
      {s.workspaceId === null ? <Text size="xs" muted>Für die Modellliste einen lokalen Workspace öffnen.</Text> : null}
      {s.workspaceId && !read(catalog) ? <Spinner label="Orca-Modelle werden geladen" /> : null}
      {read(catalog)?.error ? <Callout tone="warning">{read(catalog)?.error}</Callout> : null}
      <Section title="Aufgaben">
        {TASKS.map((tier) => (
          <ModelRow key={tier} s={s} tier={tier} row={s.tiers?.find((r) => r.tier === tier)} working={working} />
        ))}
      </Section>
    </Stack>
  )
}

const ONOFF = [{ value: 'on', label: 'An' }, { value: 'off', label: 'Aus' }]

function settingsControls(working: string | null) {
  const cfg = read(settings)
  const errors = read(rowErrors)
  const pending = read(saving)
  const values = { ...cfg?.values }
  const disabled = working !== null || !!cfg?.overlayError
  if (pending) values[pending.name] = pending.value
  const configured = (name: string, options: { value: string; label: string }[]) => {
    const value = cfg?.configuredValues?.[name]
    if (value !== undefined) return <Text size="xs" muted>Konfiguration: {options.find((o) => o.value === value)?.label ?? value}</Text>
  }
  const feedback = (name: string) => pending?.name === name
    ? <Spinner label="Wird gespeichert" />
    : errors[name] ? <Text size="xs" tone="danger">{errors[name]}</Text> : null
  const hint = (help?: string) => help ? <Text size="xs" muted>{help}</Text> : null
  const toggle = (name: string, label: string, help?: string) => (
    <Box key={name} padding="sm" gap="sm">
      {values[name] === undefined ? <Text size="sm">{label}</Text> : <Switch label={label} checked={values[name] === 'on'} disabled={disabled} onChange={(on) => void change(name, on ? 'on' : 'off')} />}
      {hint(help)}
      {configured(name, ONOFF)}
      {feedback(name)}
    </Box>
  )
  return { cfg, toggle }
}

function modelSummary(s: BoardStatus) {
  const cli = s.tiers?.filter((row) => row.source === 'override').length
  const saved = Object.values(s.boardChoices ?? {}).filter(Boolean).length
  const unreadable = s.boardChoiceError || Object.keys(s.boardChoiceErrors ?? {}).length
  return [cli && cli + ' in CLI', saved && saved + ' nur im Board', unreadable && 'Nicht vollständig lesbar'].filter(Boolean).join(' · ') || 'Auto'
}


/** The last answer of a save under its row, and the value in force when it differs from the one the row shows. */
function RowNote({ id, shown, effective, shadowed = false }: { id: string; shown: string | null; effective: DevkitRuntime['effective']; shadowed?: boolean }) {
  const n = read(devkitNotes)[id]
  return (
    <Stack gap="none">
      {n ? <Callout tone={!n.ok ? 'danger' : n.overridden ? 'warning' : 'success'}><Text size="sm">{n.text}</Text></Callout> : null}
      {(shadowed || effective.value !== shown) && !n?.overridden ? <Text size="xs" muted>{(shadowed ? 'Überschrieben: wirksam ist ' : 'Wirksam: ') + (effective.value ?? 'Standard') + ' (' + sourceLabel(effective) + ')'}</Text> : null}
    </Stack>
  )
}

const SECONDS = ['300', '900', '1800', '3600']

/** Pattern 1 of PATTERNS.md: the same muted heading and one card as every other Setup group. */
function SettingsGroup({ title, count, children }: { title: string; count: number; children: OrcaNode }) {
  return <Section title={title + ' · ' + count}>{children}</Section>
}

function SettingsHelp({ id, label, help }: { id: string; label: string; help: string }) {
  return <IconButton icon="info" label={'Hilfe: ' + label} tooltip={help} size="xs" variant="ghost"
    onPress={() => set(devkitHelp, read(devkitHelp) === id ? null : id)} />
}

function SwitchControl({ row, seconds, shown, on, off, options, disabled, write }: { row: DevkitSwitch; seconds: boolean; shown: string | null; on: string; off: string; options: { value: string; label: string }[]; disabled: boolean; write: (value: string | null) => void }) {
  if (seconds && row.scope !== 'once') return <>
    <Box grow minWidth={0}><Text size="sm">{row.label}</Text></Box>
    <Box shrink={false} width={170}><Select label={row.label} labelHidden value={shown ?? ':default'} disabled={disabled} options={options} onChange={(v) => write(v === ':default' ? null : v)} /></Box>
  </>
  return <Box grow minWidth={0}>
    {row.scope === 'once' ? <Text size="sm">{row.label}</Text>
      : <Switch label={row.label} checked={shown === on} disabled={disabled} onChange={(v) => write(v ? on : off)} />}
  </Box>
}

function DevkitSwitchRow({ row, scope, repo, disabled }: { row: DevkitSwitch; scope: 'global' | 'repo'; repo: string | null; disabled: boolean }) {
  const [on] = row.set.split(' ')
  const off = on === '0' ? '1' : '0'
  const own = row.settings[scope]
  const shown = row.config[scope] ?? own
  const write = (value: string | null) => void saveDevkit(row.env, { name: row.env, value, repo: scope === 'repo' ? repo : null })
  const seconds = row.env.endsWith('_SECS')
  const options = [{ value: ':default', label: 'Standard (' + row.set.split(' ')[0] + ' s)' }, ...[...SECONDS, ...(shown && !SECONDS.includes(shown) ? [shown] : [])].map((v) => ({ value: v, label: v + ' s' }))]
  return (
    <Box key={row.env} padding="sm" gap="xs">
      <Box direction="row" align="center" gap="xs">
        <SwitchControl row={row} seconds={seconds} shown={shown ?? null} on={on} off={off} options={options} disabled={disabled} write={write} />
        <SettingsHelp id={row.env} label={row.label} help={row.help} />
        {own !== null && row.scope !== 'once' ? <Button size="xs" variant="ghost" tooltip="Entfernt den gespeicherten Wert" disabled={disabled} onPress={() => write(null)}>Zurücksetzen</Button> : null}
      </Box>
      {read(devkitHelp) === row.env ? <Text size="xs" muted>{row.help}</Text> : null}
      {row.scope === 'once' ? <Text size="xs" muted>Nur pro Befehl setzbar, nicht gespeichert.</Text> : null}
      <RowNote id={row.env} shown={row.scope === 'once' ? null : shown ?? null} effective={row.effective} shadowed={own !== null && row.config[scope] !== null} />
    </Box>
  )
}

const RUNTIME_OPTIONS = [{ value: 'auto', label: 'Automatisch' }, { value: 'on', label: 'An' }, { value: 'off', label: 'Aus' }]

function DevkitRuntimeRow({ rt, disabled }: { rt: DevkitRuntime; disabled: boolean }) {
  const id = 'runtime:' + rt.name
  return (
    <Box key={rt.name} padding="sm" gap="xs">
      <Box direction="row" align="center" gap="xs">
        <Box grow minWidth={0}><Text size="sm">{rt.label}</Text></Box>
        <Box shrink={false} width={170}>
          <Select label={rt.label} labelHidden value={rt.effective.value ?? 'auto'} disabled={disabled} options={RUNTIME_OPTIONS}
            onChange={(value) => void saveDevkit(id, { runtime: rt.name, value })} />
        </Box>
        <SettingsHelp id={id} label={rt.label} help={rt.help} />
        {rt.settings !== null ? <Button size="xs" variant="ghost" tooltip="Entfernt den gespeicherten Wert" disabled={disabled} onPress={() => void saveDevkit(id, { runtime: rt.name, value: null })}>Zurücksetzen</Button> : null}
      </Box>
      {read(devkitHelp) === id ? <Text size="xs" muted>{rt.help}</Text> : null}
      <RowNote id={id} shown={rt.effective.layer === 'config' ? null : rt.effective.value} effective={rt.effective} shadowed={rt.settings !== null && rt.config !== null} />
    </Box>
  )
}

function CoordinatorSettings({ fields, scope, repo, disabled }: { fields: DevkitSettings['coordinator']; scope: 'repo' | 'global'; repo: string | null; disabled: boolean }) {
  if (!fields?.length) return null
  return <SettingsGroup title="Coordinator" count={fields.length}>
    {fields.map((field) => <Box key={field.name} padding="sm" gap="xs">
      <Select label={field.label} value={field.settings[scope] ?? ''} disabled={disabled}
        options={[{ value: '', label: 'Standard' }, ...field.choices.map((value) => ({ value, label: value }))]}
        onChange={(value) => void saveDevkit(field.name, { name: field.name, value: value || null, repo: scope === 'repo' ? repo : null })} />
      <RowNote id={field.name} shown={field.settings[scope]} effective={field.effective} shadowed={false} />
    </Box>)}
  </SettingsGroup>
}

/** Settings and labels from devkit settings show. */
function DevkitSettingsRows() {
  const view = read(devkitView)
  const data = view?.settings
  const scope = read(devkitScope)
  // A stale list is read-only: a row could show a value that changed since the last good read.
  const disabled = read(devkitSaving) !== null || !!view?.error
  if (!view) return <Skeleton lines={3} label="devkit-Einstellungen werden geladen" />
  if (!data) return <Callout tone="warning" title="devkit-Einstellungen nicht lesbar"><Text size="sm">{view.error}</Text></Callout>
  const stale = view.error ? <Callout tone="warning" title="Stand veraltet"><Text size="sm">{view.error}</Text></Callout> : null
  const topics = [...new Set(data.switches.map((r) => r.topic))]
  const active = data.repo && scope === 'repo' ? 'repo' : 'global'
  return (
    <Stack gap="lg">
      {stale}
      {data.repo ? (
        <Select label="Einstellungen gelten für" value={active} options={[{ value: 'global', label: 'Alle Projekte' }, { value: 'repo', label: data.repo }]} onChange={(v) => set(devkitScope, v === 'repo' ? 'repo' : 'global')} />
      ) : null}
      {topics.map((topic) => {
        const rows = data.switches.filter((r) => r.topic === topic)
        return <SettingsGroup key={topic} title={topic} count={rows.length}>{rows.map((row) => <DevkitSwitchRow key={row.env} row={row} scope={active} repo={data.repo} disabled={disabled} />)}</SettingsGroup>
      })}
      <CoordinatorSettings fields={data.coordinator} scope={active} repo={data.repo} disabled={disabled} />
      <SettingsGroup title="Laufzeiten (alle Projekte)" count={data.runtimes.length}>
        {data.runtimes.map((rt) => <DevkitRuntimeRow key={rt.name} rt={rt} disabled={disabled} />)}
      </SettingsGroup>
    </Stack>
  )
}

/** Settings rows use the Board overlay and read each saved value back. */
function Settings({ s, working }: { s: BoardStatus; working: string | null }) {
  const { cfg, toggle } = settingsControls(working)
  const ready = cfg && !cfg.error
  const state = !s.enabled ? 'devkit ist aus' : s.stagedVersion ? 'Update bereit' : s.items.some((i) => i.id === 'update') ? 'Update fällig' : 'Aktuell'
  const update = s.items.find((i) => i.id === 'update' && i.runnable)
  return (
    <Box gap="lg" paddingY="sm">
      {!cfg ? <Skeleton lines={3} label="Einstellungen werden geladen" /> : null}
      {cfg?.error ? <Callout tone="warning" title="Einstellungen nicht lesbar"><Text size="sm">{cfg.error}</Text></Callout> : null}
      {cfg?.overlayError ? <Callout tone="warning" title="Board-Einstellungen nicht lesbar"><Text size="sm">{cfg.overlayError}</Text></Callout> : null}
      <Section title="Agenten und Modelle">
        <Item icon="bot" title="Modelle pro Aufgabe" help={modelSummary(s)} go onPress={() => openModels(s.workspaceId)} />
        {ready ? toggle('code-mode', 'Claude Code Mode (neue Orca-Terminals)', 'Claude arbeitet in einer Code-Umgebung statt Tool für Tool. Experimentell, Standard aus.') : null}
      </Section>
      <DevkitSettingsRows />
      <Section title="Updates">
        <Item icon="package" title="Version" help={state} value={short(s.version)} />
        {update ? (
          <Item icon="download" title="Update">
            <Button size="xs" variant="outline" disabled={working !== null} onPress={() => fix('update')}>{ACTIONS.update(s)}</Button>
          </Item>
        ) : null}
      </Section>
    </Box>
  )
}

function Header({ s, working }: { s: BoardStatus | null; working: string | null }) {
  const project = read(projectInfo)?.project
  return (
    <Box paddingX="xs" direction="row" align="center" justify="between">
      <Box direction="row" align="center" gap="sm" minWidth={0} shrink>
        {/* Drawn, not an Image: Orca replays (orca plugin shot --scenario) show images as placeholders. */}
        <Box width={28} height={28} radius="md" background="accent" border="accent" align="center" justify="center" shrink={false}>
          <Text weight="semibold" tone="accent">{'>.'}</Text>
        </Box>
        <Box gap="none" minWidth={0} shrink>
          <Heading level={2}>devkit</Heading>
          {project || s ? <Text size="xs" muted truncate>{[project, s && short(s.version)].filter(Boolean).join(' · ')}</Text> : null}
        </Box>
      </Box>
      <IconButton icon="refresh" label="Aktualisieren" tooltip="Board aktualisieren" variant="ghost" disabled={working !== null} onPress={() => { void load(); void loadSpecs(); void loadIssues() }} />
    </Box>
  )
}

export default function Panel() {
  const s = read(status)
  const working = read(busy)
  const failure = read(note)
  const p = read(projectInfo)
  const sub = read(page)
  if (sub !== 'board' && s) {
    return (
      <Stack gap="md">
        {failure ? <Callout tone="danger">{failure}</Callout> : null}
        {read(statusError) ? <Callout tone="warning" title="devkit status fehlgeschlagen"><Text size="sm">{read(statusError)}</Text></Callout> : null}
        <ModelsPage s={s} working={working} />
      </Stack>
    )
  }
  return (
    <Stack gap="md">
      <Header s={s} working={working} />
      {failure ? <Callout tone="danger">{failure}</Callout> : null}
      <Tabs label="devkit" value={read(tab)} onChange={(value) => {
        set(tab, value)
        if (value === 'setup') {
          void loadSettings()
          void loadDevkit()
        }
        if (value === 'issues') void loadIssues()
      }}>
        <Tab value="overview" label="Übersicht" icon="activity"><Box paddingY="sm"><Overview /></Box></Tab>
        <Tab value="specs" label="Specs" icon="file"><Box paddingY="sm"><SpecsTab /></Box></Tab>
        <Tab value="issues" label="Issues" icon="bug"><Box paddingY="sm"><Issues /></Box></Tab>
        <Tab value="setup" label="Setup" icon="settings">
          <Box gap="lg" paddingY="sm">
            <StatusSection s={s} failed={read(statusError)} working={working} />
            {s ? <Settings s={s} working={working} /> : null}
            {p && p.name ? <ProjectFacts p={p} failed={read(projectError)} /> : read(projectError) ? <Callout tone="warning">Das Projekt konnte nicht gelesen werden: {read(projectError)}</Callout> : null}
          </Box>
        </Tab>
      </Tabs>
    </Stack>
  )
}
