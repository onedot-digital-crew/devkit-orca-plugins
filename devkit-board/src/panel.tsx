// The devkit Board: the coordinator Run, Specs, Issues and Setup as Orca's own components. Orca draws it with its own font and
// theme tokens; there is no CSS of ours. Patterns: orca-community-plugins (MIT), commit 4bbd05a6be.
import {
  atom, Badge, Box, Button, Callout, Collapsible, EmptyState, Grid, Heading, Row, host, IconButton, Input, List, ListItem, on, plugin, read, Select, set,
  Skeleton, Spinner, Stack, Switch, Tab, Tabs, Text, type IconName, type OrcaNode, type PanelContext, type Press, type Tone
} from 'orca'
import { Issues, loadIssues, resetIssues } from './issues'
import { resetGroups, Section } from './section'
import { Decisions, Specs, matchingSpecs, noWorkspace, setupSpecs, load as loadSpecs, resetSpecs } from './specs'
import type { BoardCard, BoardProject, BoardRun, BoardRunView, BoardSettings, BoardStatus, BoardModelChoice, ModelCatalog, ModelChoice, ModelOverride, ModelTier, Snapshot } from './protocol'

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
const busy = atom<string | null>(null)
const note = atom<string | null>(null)
/** The open page: the Board itself, or a sub-page a settings row leads to. */
const page = atom<'board' | 'models' | 'hosts'>('board')

const text = (e: unknown) => (e instanceof Error ? e.message : String(e))

// Each section loads alone. Reads can overlap: an answer older than the one shown (an error counts)
// is dropped, so a slow read never wins late and a newer one never discards an earlier answer.
const seq = { status: [0, 0], project: [0, 0], settings: [0, 0], catalog: [0, 0] }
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
    fresh((e: unknown) => set(settings, { error: text(e), values: {}, configuredValues: {}, errors: {}, hosts: [], configuredHosts: [], project: false }))
  )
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
  const answer = await plugin.request('board.setting', { name, value, ...(name === 'auto-push' ? { workspaceId: read(settings)?.workspaceId ?? null } : {}) }).catch((e) => ({ ok: false, message: text(e), value: '' }))
  if (origin !== generation) {
    set(saving, null)
    set(busy, null)
    void loadSettings()
    return
  }
  const s = read(settings)
  // A good write clears the row's error, a read error included; a refusal is remembered until the next write.
  if (answer.ok && s) {
    refreshAfterWrite()
    set(settings, { ...s, values: { ...s.values, [name]: answer.value }, errors: { ...s.errors, [name]: '' } })
  }
  set(rowErrors, answer.ok ? Object.fromEntries(Object.entries(read(rowErrors)).filter(([k]) => k !== name)) : { ...read(rowErrors), [name]: answer.message })
  set(saving, null)
  set(busy, null)
}

async function changeHost(action: 'add' | 'remove', host: string): Promise<void> {
  const origin = generation
  set(busy, 'hosts')
  const answer = await plugin.request('board.host', { action, host }).catch((e) => ({ ok: false, message: text(e), hosts: [] as string[], configuredHosts: [] as string[] }))
  if (origin !== generation) {
    set(busy, null)
    void loadSettings()
    return
  }
  const s = read(settings)
  if (answer.ok && s) {
    refreshAfterWrite()
    set(settings, { ...s, hosts: answer.hosts, configuredHosts: answer.configuredHosts, errors: { ...s.errors, hosts: '' } })
  }
  const { hosts: _cleared, ...kept } = read(rowErrors)
  set(rowErrors, answer.ok ? kept : { ...kept, hosts: answer.message })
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
function health(s: BoardStatus, c: ModelChoice | null | undefined): { tone: Tone; label: string } | null {
  const m = c && s.models.find((item) => item.runtime === c.runtime && item.provider === c.provider)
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
            note={i.runnable ? undefined : 'Im Terminal ausführen: ' + i.command.join(' ')}>
            {i.runnable && ACTIONS[i.id] ? (
              <Box direction="row" align="center" gap="xs">
                {working === i.id ? <Spinner label={(STATUS_TITLE[i.id] ?? i.title) + ' läuft'} labelHidden /> : null}
                <Button size="xs" tone={i.id === primary ? 'accent' : 'neutral'} variant={i.id === primary ? 'solid' : 'outline'}
                  disabled={working !== null} onPress={() => fix(i.id)}>{ACTIONS[i.id](s)}</Button>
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

function Phases({ card }: { card: BoardCard }) {
  const active: Tone = card.state === 'needs' ? 'warning' : 'accent'
  return (
    <Stack gap="xs">
      <Grid columns={4} gap="xs">
        {PHASES.map((name, i) => <Box key={name} height={4} radius="full" {...(i > card.phase ? { background: 'muted' } : { background: i < card.phase ? 'success' : active, border: i < card.phase ? 'success' : active })} />)}
      </Grid>
      <Grid columns={4} gap="xs">
        {PHASES.map((name, i) => <Text key={name} size="xs" muted={i !== card.phase} weight={i === card.phase ? 'semibold' : 'regular'}>{i === card.phase && card.detail ? card.detail : name}</Text>)}
      </Grid>
    </Stack>
  )
}

const STATE_WORD: Record<BoardCard['state'], string> = { needs: 'wartet seit ', working: 'arbeitet seit ', idle: 'ruht seit ', done: 'fertig vor ' }

// fallow-ignore-next-line complexity
function WorkerCard({ card }: { card: BoardCard }) {
  const needs = card.state === 'needs'
  return (
    <Box border={needs ? 'warning' : true} radius="lg" background="card" padding="sm">
      <Stack gap="sm">
        <Box direction="row" align="start" justify="between" gap="sm">
          <Box grow minWidth={0}><Text weight="semibold" truncate>{card.title}</Text></Box>
          <Badge>{card.host}</Badge>
        </Box>
        <Text size="xs" muted>{card.agent + (card.since ? ' · ' + STATE_WORD[card.state] + since(card.since) : '')}</Text>
        {card.question ? <Callout tone="warning"><Text size="sm">{card.question}</Text></Callout> : null}
        <Phases card={card} />
        {card.terminal || card.pr ? (
          <Row gap="xs" wrap>
            {card.terminal ? <Button size="xs" variant="outline" icon="terminal" onPress={() => void open(card.terminal ?? '')}>Terminal</Button> : null}
            {card.pr ? <Button size="xs" variant="outline" icon="branch" onPress={() => void browse(card.pr?.url ?? '')}>{'PR #' + card.pr.number}</Button> : null}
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
  return (
    <Grid columns={4} gap="xs">
      {tiles.map(([n, label, tone]) => (
        <Box key={label} background="muted" radius="md" padding="xs">
          <Text weight="semibold" tone={stale ? undefined : tone} muted={stale}>{String(n)}</Text>
          <Text size="xs" muted>{label}</Text>
        </Box>
      ))}
    </Grid>
  )
}

// fallow-ignore-next-line complexity
function CoordinatorCard({ run, stale, risk }: { run: BoardRun | null; stale: boolean; risk: string | null }) {
  const holder = run?.holder
  const pending = read(starting) || !!run?.starting
  const projectName = read(projectInfo)?.project || read(projectInfo)?.name
  return (
    <Box border radius="lg" background="card" padding="sm">
      <Stack gap="sm">
        {holder ? (
          <Box direction="row" align="center" justify="between" gap="sm">
            <Stack gap="none">
              <Row gap="xs" align="center"><Text tone="success">●</Text><Text weight="semibold">Coordinator läuft</Text></Row>
              <Text size="xs" muted>{[holder.host, holder.agent, holder.since ? 'seit ' + since(holder.since) : ''].filter(Boolean).join(' · ')}</Text>
            </Stack>
            {holder.terminal ? <Button size="sm" variant="outline" icon="terminal" onPress={() => void open(holder.terminal ?? '')}>Zum Coordinator</Button> : null}
          </Box>
        ) : (
          <Stack gap="sm">
            <Text weight="semibold">{pending ? 'Coordinator startet …' : 'Kein Coordinator aktiv'}</Text>
            {risk ? <Callout tone="warning" title="Risiko"><Text size="sm">{risk}</Text></Callout> : (
              <Stack gap="sm">
                <Text size="sm" muted>{(projectName ? 'Für ' + projectName : 'Für dieses Projekt') + ' läuft gerade kein Coordinator. Er arbeitet die bereiten Specs und Issues ab und startet die Worker.'}</Text>
                <Box direction="row" align="center" gap="sm">
                  <Button tone="accent" variant="solid" icon="play" disabled={pending || stale || !read(runView)?.workspaceId} onPress={() => void startCoordinator()}>Coordinator starten</Button>
                  {pending ? <Spinner label="Coordinator startet" /> : null}
                </Box>
                <Text size="xs" muted>Startet einen neuen Tab mit /coordinate und dem Modell aus den devkit-Einstellungen.</Text>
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
    return rows.length ? (
      <Stack key={state} gap="sm">
        <Text size="xs" muted weight="medium">{title + ' · ' + rows.length}</Text>
        {rows.map((card) => <WorkerCard key={card.key} card={card} />)}
      </Stack>
    ) : null
  }
  const risk = error?.startsWith('Mehrere Koordinator-Runs') ? error : null
  const quiet = cards.filter((c) => c.state === 'done' || c.state === 'idle')
  return (
    <Stack gap="md">
      {view?.note ? <Text size="xs" tone="warning">{view.note}</Text> : null}
      {error && !risk ? <Callout tone={run ? 'warning' : 'danger'} title="Orca konnte nicht gelesen werden"><Text size="sm">{error}</Text></Callout> : null}
      {!run && !error ? (
        <Stack gap="md">
          <Skeleton shape="block" lines={5} label="Coordinator wird gelesen" />
          <Skeleton shape="block" lines={5} label="Worker werden gelesen" />
        </Stack>
      ) : null}
      {run || error ? <CoordinatorCard run={run} stale={stale || !!error} risk={risk} /> : null}
      {run && !cards.length ? <EmptyState icon="agent" title="Keine Worker im Run" /> : null}
      {group('Braucht dich', 'needs')}
      {group('Arbeiten', 'working')}
      {quiet.length ? (
        <Collapsible title={'Fertig oder ruhig · ' + quiet.length}>
          <List label="Fertig oder ruhig">
            {quiet.map((c) => <ListItem key={c.key} title={c.title} description={c.since ? STATE_WORD[c.state] + since(c.since) : c.agent} />)}
          </List>
        </Collapsible>
      ) : null}
    </Stack>
  )
}

function SpecsTab() {
  const term = read(query).trim().toLowerCase()
  const rows = matchingSpecs(term)
  return (
    <Stack gap="md">
      <Decisions />
      {noWorkspace() ? null : (
        <Input label="Specs durchsuchen" labelHidden type="search" placeholder="Specs durchsuchen" value={read(query)} onChange={(value) => set(query, value)} />
      )}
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

/** "runtime · model", with the provider only when two choices share both. */
function modelLabel(choices: ModelChoice[]) {
  return (c: BoardModelChoice) => `${c.runtime} · ${c.model}` + (choices.filter((o) => o.runtime === c.runtime && o.model === c.model).length > 1 ? ` (${c.provider})` : '')
}

function modelOptions(choices: ModelChoice[], saved?: BoardModelChoice) {
  const label = modelLabel(choices)
  const baseline = { value: 'auto', label: saved ? 'Zurück zu Auto' : 'Auto', disabled: !saved }
  const current = saved ? [{ value: 'current', label: `${saved.runtime} · ${saved.model} (${saved.provider})`, disabled: true }] : []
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

function ModelPick({ tier, saved, choices, disabled }: { tier: string; saved?: BoardModelChoice; choices: ModelChoice[]; disabled: boolean }) {
  const offered = saved && choices.find((c) => c.runtime === saved.runtime && c.provider === saved.provider && c.model === saved.model)
  return (
    <Stack gap="xs">
      <Select label={'Modell für ' + title(tier)} labelHidden value={saved ? 'current' : 'auto'} disabled={disabled}
        options={modelOptions(choices, saved)}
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

const accountNote: Record<string, string> = { system: ' · Pi-Login nicht verglichen', mismatch: ' · Pi-Login weicht ab, devkit sync ausführen', unverified: ' · Pi-Login ungeprüft', pi_login_unverified: ' · Pi-Login ungeprüft' }

function ModelRow({ s, tier, row, working }: { s: BoardStatus; tier: string; row?: ModelTier; working: string | null }) {
  const effective = row?.effective ?? null
  const saved = s.boardChoices?.[tier]
  const warn = health(s, effective)
  const account = row?.account
  const cliOverride = row?.source === 'override'
  const cliSource = cliOverride ? 'CLI-Auswahl' : 'CLI-Auto'
  const help = effective
    ? [cliSource, effective.runtime, effective.provider, effective.effort, effective.model].join(' · ')
    : cliOverride ? cliSource : undefined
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
        ) : <ModelPick tier={tier} saved={saved} choices={modelChoices(s.workspaceId, row)} disabled={working !== null} />}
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

const AUTO3 = [{ value: 'auto', label: 'Auto' }, { value: 'on', label: 'An' }, { value: 'off', label: 'Aus' }]

function settingsControls(working: string | null) {
  const cfg = read(settings)
  // A write's answer replaces what the first read said about that row.
  const errors = { ...cfg?.errors, ...read(rowErrors) }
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
  const dropdown = (name: string, label: string, options: { value: string; label: string }[]) => (
    <Box key={name} paddingX="sm" paddingY="xs" gap="xs">
      {values[name] === undefined ? <Text size="sm">{label}</Text> : (
        <Select label={label} value={values[name]} options={options} disabled={disabled} onChange={(v) => void change(name, v)} />
      )}
      {configured(name, options)}
      {feedback(name)}
    </Box>
  )
  const toggle = (name: string, label: string) => (
    <Box key={name} padding="sm" gap="sm">
      {values[name] === undefined ? <Text size="sm">{label}</Text> : <Switch label={label} checked={values[name] === 'on'} disabled={disabled} onChange={(on) => void change(name, on ? 'on' : 'off')} />}
      {configured(name, AUTO3)}
      {feedback(name)}
    </Box>
  )
  return { cfg, errors, values, dropdown, toggle }
}

function modelSummary(s: BoardStatus) {
  const cli = s.tiers?.filter((row) => row.source === 'override').length
  const saved = Object.values(s.boardChoices ?? {}).filter(Boolean).length
  const unreadable = s.boardChoiceError || Object.keys(s.boardChoiceErrors ?? {}).length
  return [cli && cli + ' in CLI', saved && saved + ' nur im Board', unreadable && 'Nicht vollständig lesbar'].filter(Boolean).join(' · ') || 'Auto'
}

/** Settings rows use the Board overlay and read each saved value back. */
function Settings({ s, working }: { s: BoardStatus; working: string | null }) {
  const { cfg, errors, values, dropdown, toggle } = settingsControls(working)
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
        {ready ? toggle('code-mode', 'Claude Code Mode (neue Orca-Terminals)') : null}
      </Section>
      {ready ? (
        <Section title="Arbeitsweise">
          <Text size="xs" muted>Gespeicherte Einstellungen gelten nur im Board.</Text>
          {dropdown('codex', 'Codex', AUTO3)}
          {dropdown('pi', 'Pi', AUTO3)}
          {toggle('auto-commit', 'Auto-Commit')}
          {dropdown('review-fixes', 'Review-Fixes', [{ value: 'ask', label: 'Fragen' }, { value: 'auto', label: 'Automatisch' }])}
          {cfg.project ? toggle('auto-push', 'Auto-Push für dieses Projekt') : null}
          {toggle('e2e-setup', 'E2E-Setup')}
          {dropdown('channel', 'Quelle und Kanal', [...new Set(['stable', 'latest', values.channel].filter(Boolean))].map((c) => ({ value: c, label: c })))}
        </Section>
      ) : null}
      <Section title="Updates">
        <Item icon="package" title="Version" help={state} value={short(s.version)} />
        {update ? (
          <Item icon="download" title="Update">
            <Button size="xs" variant="outline" disabled={working !== null} onPress={() => fix('update')}>{ACTIONS.update(s)}</Button>
          </Item>
        ) : null}
      </Section>
      {ready ? (
        <Section title="Zugriff">
          <Item icon="globe" title="SSH-Hosts" value={errors.hosts ? undefined : cfg.hosts.length + ' im Board'} note={errors.hosts || undefined} tone={errors.hosts ? 'danger' : undefined} go onPress={() => set(page, 'hosts')} />
        </Section>
      ) : null}
    </Box>
  )
}

function ConfiguredHosts({ hosts }: { hosts: string[] | null }) {
  return (
    <Section title="In config.json eingetragen">
      {hosts === null ? <Item icon="warning" title="config.json konnte nach dem Speichern nicht gelesen werden." tone="warning" />
        : hosts.length ? hosts.map((h) => <Item key={h} icon="globe" title={h} />) : <Item icon="globe" title="Keine Hosts eingetragen" />}
    </Section>
  )
}

/** The configured hosts are read-only; edits change only the Board list. */
function HostsPage({ working }: { working: string | null }) {
  const cfg = read(settings)
  const hosts = cfg?.hosts ?? []
  const unread = cfg?.error || cfg?.errors.hosts
  const error = unread || cfg?.overlayError || read(rowErrors).hosts
  const disabled = working !== null || !!cfg?.overlayError
  return (
    <Stack gap="md">
      <Box direction="row" align="center" gap="xs">
        <Button size="xs" variant="ghost" onPress={() => set(page, 'board')}>Zurück</Button>
        <Heading level={3}>SSH-Hosts</Heading>
      </Box>
      <Text size="xs" muted>SSH-Freigaben werden hier nicht geändert.</Text>
      {!unread && cfg ? <ConfiguredHosts hosts={cfg.configuredHosts} /> : null}
      <Section title="Hostliste nur im Board">
        {unread ? null : hosts.length ? hosts.map((h) => (
          <Item key={h} icon="globe" title={h}>
            <IconButton icon="delete" label={h + ' entfernen'} size="xs" variant="ghost" disabled={disabled} onPress={() => void changeHost('remove', h)} />
          </Item>
        )) : <Item icon="globe" title="Keine Hosts im Board" />}
        <Box paddingX="sm" paddingY="xs">
          <Input label="Host hinzufügen" placeholder="Host hinzufügen" disabled={!!cfg?.error || disabled} onSubmit={(v) => void changeHost('add', v.trim())} />
        </Box>
      </Section>
      {error ? <Text size="xs" tone="danger">{error}</Text> : null}
    </Stack>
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
        {sub === 'hosts' ? <HostsPage working={working} /> : <ModelsPage s={s} working={working} />}
      </Stack>
    )
  }
  return (
    <Stack gap="md">
      <Header s={s} working={working} />
      {failure ? <Callout tone="danger">{failure}</Callout> : null}
      <Tabs label="devkit" value={read(tab)} onChange={(value) => {
        set(tab, value)
        if (value === 'setup') void loadSettings()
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
