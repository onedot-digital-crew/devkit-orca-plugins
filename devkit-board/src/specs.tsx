// The Board’s Specs section: every spec with its state, Start for a ready one, answers for the coordinator's
// open questions. Kit components only, so Orca draws it in its own theme at any sidebar width.
import { atom, Badge, Box, Button, Callout, Collapsible, EmptyState, host, ListItem, plugin, RadioGroup, read, RelativeTime, Row, set, Skeleton, Spinner, Stack, Text, type PanelContext } from 'orca'
import { BoardGroup } from './section'
import type { SpecGate, SpecGroup, SpecRow, SpecsAction, SpecsView } from './specs-protocol'

const view = atom<SpecsView | null>(null)
const failure = atom<string | null>(null)
/** The action running, or null. */
const busy = atom<string | null>(null)
/** The action waiting for its confirming second press, or null. */
const asking = atom<string | null>(null)
const detail = atom<string | null>(null)
const note = atom<SpecsAction | null>(null)

const text = (e: unknown) => (e instanceof Error ? e.message : String(e))
function startKey(v: SpecsView | null, id: string | null) {
  if (!id || !v?.workspaceId || v.error || v.wakeRetries?.some((wake) => wake.id === id)) return null
  return v.rows.some((row) => row.id === id && row.group === 'ready') ? 'start:' + JSON.stringify([v.workspaceId, v.run, id]) : null
}
let generation = 0
let reads = 0
export const load = () => {
  const n = ++reads
  return plugin.request('specs.read').then(
    (v: SpecsView) => {
      if (n !== reads) return
      if (confirmingStart() && read(asking) !== startKey(v, read(detail))) set(asking, null)
      set(view, v)
      set(failure, null)
    },
    (e: unknown) => {
      if (n !== reads) return
      if (confirmingStart()) set(asking, null)
      set(failure, text(e))
    }
  )
}

async function act(key: string, action: () => Promise<SpecsAction>): Promise<void> {
  // Every action is confirmed in place: the first press asks, the second one runs.
  if (read(busy) !== null) return
  if (read(asking) !== key) return void set(asking, key)
  set(asking, null)
  set(busy, key)
  set(note, null)
  const origin = generation
  try {
    const result = await action()
    if (origin === generation) set(note, result)
  } catch (e) {
    if (origin === generation) set(note, { ok: false, message: text(e), command: null })
  } finally {
    if (origin === generation) await load()
    set(busy, null)
  }
}
async function openSpec(workspaceId: string, id: string, terminal?: string) {
  const origin = generation
  try {
    const result = terminal ? await plugin.request('board.open', { terminal }) : await plugin.request('specs.open', { workspaceId, id })
    if (!result.ok) throw new Error(result.message)
  } catch (e) {
    if (origin === generation) set(note, { ok: false, message: text(e), command: null })
  }
}
const retryWake = (taskId: string) => act('wake:' + taskId, () => plugin.request('specs.retryWake', { taskId }))
const answer = (workspaceId: string, gate: string, option: string) => act('answer:' + gate + ':' + option, () => plugin.request('specs.answer', { gate, option, workspaceId }))
const browse = (url: string) => {
  const origin = generation
  void host.call('shell.openExternal', { url }).catch((e) => {
    if (origin === generation) set(note, { ok: false, message: 'Pull Request konnte nicht geöffnet werden: ' + text(e), command: null })
  })
}

export function resetSpecs() {
  generation++
  set(detail, null)
  set(view, null)
  set(asking, null)
  set(note, null)
  set(failure, null)
  void load()
}

export function setupSpecs(ctx: PanelContext): void {
  void load()
  // shortcut: polls while visible; upgrade to an event when Orca can notify about Run changes.
  const poll = () => { if (ctx.visible && read(ctx.visible)) void load() }
  const timer = setInterval(poll, 30_000)
  ctx.subscriptions.push({ dispose: () => clearInterval(timer) })
}

const GROUPS: { id: SpecGroup; title: string }[] = [
  { id: 'blocked', title: 'Blockiert' }, { id: 'running', title: 'In Arbeit' }, { id: 'ready', title: 'Startklar' },
  { id: 'planned', title: 'Geplant' }, { id: 'done', title: 'Erledigt' }
]

function Confirm({ id, label, disabled, onPress }: { id: string; label: string; disabled: boolean; onPress: () => void }) {
  const confirming = read(asking) === id
  return (
    <Row gap="xs" wrap align="center">
      {read(busy) === id ? <Spinner label={label + ' läuft'} labelHidden /> : null}
      <Button size="xs" tone="accent" variant={confirming ? 'solid' : 'outline'} tooltip={confirming ? 'Führt die Aktion aus' : 'Fragt vor der Ausführung nach'} disabled={disabled} onPress={onPress}>{confirming ? 'Bestätigen: ' + label : label}</Button>
      {confirming ? <Button size="xs" variant="ghost" tooltip="Bricht die Aktion ab" onPress={() => set(asking, null)}>Abbrechen</Button> : null}
    </Row>
  )
}

function Decision({ gate, working }: { gate: SpecGate; working: boolean }) {
  const v = read(view)
  const workspaceId = v?.workspaceId
  const disabled = working || !!v?.error || !!read(failure)
  const key = 'answer:' + gate.id + ':'
  const selected = gate.options.find((option) => read(asking) === key + option)
  return (
    <Stack gap="sm">
      <Callout tone="warning"><Text size="sm">{gate.question}</Text></Callout>
      {workspaceId && gate.options.length ? (
        <RadioGroup label={gate.question} labelHidden orientation="vertical" disabled={disabled}
          options={gate.options.map((label) => ({ label, value: label }))}
          value={selected ?? ''} onChange={(value) => set(asking, key + value)} />
      ) : <Text size="xs" muted>Bitte im Chat antworten.</Text>}
      {workspaceId && selected ? (
        <Row gap="xs" wrap>
          <Button size="sm" tone="accent" variant="solid" tooltip="Sendet die Antwort an den Coordinator" disabled={disabled} onPress={() => void answer(workspaceId, gate.id, selected)}>Antwort senden</Button>
          <Button size="sm" variant="ghost" tooltip="Verwirft die Auswahl" onPress={() => set(asking, null)}>Abbrechen</Button>
        </Row>
      ) : read(busy)?.startsWith(key) ? <Spinner label="Antwort wird gesendet" /> : null}
    </Stack>
  )
}

function SpecMeta({ row }: { row: SpecRow }) {
  const deps = row.badge.label.startsWith('Wartet auf ') ? [] : row.deps
  const badge = row.badge.label !== row.group && !['Entscheidung', 'Bereit', 'Läuft', 'Geplant', 'Blockiert', 'Erledigt'].includes(row.badge.label)
  if (!badge && !deps.length && !row.task?.createdAt) return null
  return (
    <Row gap="xs" wrap align="center">
      {badge ? <Badge tone={row.badge.tone}>{row.badge.label}</Badge> : null}
      {deps.length ? <Text size="xs" muted>Abhängig von</Text> : null}
      {deps.map((d) => <Badge key={d}>{d}</Badge>)}
      {row.task?.createdAt ? <Text size="xs" muted>Gestartet <RelativeTime at={row.task.createdAt} format="short" /></Text> : null}
    </Row>
  )
}

export const confirmingStart = () => read(asking)?.startsWith('start:')

function StartSpec({ id, working }: { id: string; working: boolean }) {
  const v = read(view)
  const key = startKey(v, id)
  if (!v?.workspaceId || !key || read(failure)) return null
  const { workspaceId, run } = v
  return (
    <Stack gap="xs">
      {run && read(asking) === key ? <Text size="sm">{'Koordinator · ' + run}</Text> : null}
      <Confirm id={key} label={run ? 'Start' : 'Direkt starten'} disabled={working}
        onPress={() => void act(key, () => plugin.request('specs.start', { workspaceId, id, ...(run ? { run } : { via: 'codex' as const }) }))} />
    </Stack>
  )
}

function Spec({ row, working }: { row: SpecRow; working: boolean }) {
  const workspaceId = read(view)?.workspaceId
  const title = row.id ? row.id + ' · ' + row.title : row.title
  const key = row.id || row.gates[0]?.id || row.title
  return (
    <Stack gap="xs">
      <Box direction="row" align="start" gap="xs">
        <Box grow minWidth={0}>
      <Collapsible title={title} open={read(detail) === key} onChange={(open) => {
        set(detail, open ? key : null)
        set(asking, null)
      }}>
        <Stack gap="sm">
          {row.summary ? <Text size="sm">{row.summary}</Text> : null}
          {row.gates.map((gate) => <Decision key={gate.id} gate={gate} working={working} />)}
          <Row gap="xs" wrap align="center">
            {workspaceId && row.terminal ? <Button size="xs" icon="terminal" tooltip="Zeigt das Terminal dieser Spec" onPress={() => openSpec(workspaceId, row.id, row.terminal)}>Zum Terminal</Button> : null}
            {row.task?.pr ? <Button size="xs" variant="outline" icon="branch" tooltip="Öffnet den Pull Request auf GitHub" onPress={() => browse(row.task?.pr ?? '')}>Pull Request öffnen</Button> : null}
          </Row>
          {row.group === 'ready' ? <StartSpec id={row.id} working={working} /> : null}
        </Stack>
      </Collapsible>
        </Box>
        {workspaceId && row.file ? <Button size="xs" icon="file" variant="outline" tooltip="Öffnet die Spec-Datei" onPress={() => openSpec(workspaceId, row.id)}>Öffnen</Button> : null}
      </Box>
      <SpecMeta row={row} />
    </Stack>
  )
}

function SkippedSpecs() {
  const skipped = read(view)?.skipped
  if (!skipped?.length) return null
  return (
    <Collapsible title={'Übersprungene Specs (' + skipped.length + ')'} open={read(detail) === 'skipped'} onChange={(open) => {
      set(detail, open ? 'skipped' : null)
      set(asking, null)
    }}>
      {skipped.map((entry) => <Text key={entry} size="sm">{entry}</Text>)}
    </Collapsible>
  )
}

export function Decisions() {
  const v = read(view)
  const failed = read(failure)
  const result = read(note)
  const wakeRetries = v?.wakeRetries ?? []
  const working = read(busy) !== null
  if (v && !result && !failed && !v.error && !wakeRetries.length && !v.rows.some((r) => r.group === 'needs')) return <SkippedSpecs />
  return (
    <Stack gap="md">
      {result ? (
        <Callout tone={result.ok ? 'success' : 'danger'}>
          <Text size="sm">{result.message}</Text>
          {result.command ? <Text size="xs" muted>Befehl: {result.command}</Text> : null}
        </Callout>
      ) : null}
      {wakeRetries.map(({ id, taskId }) => (
        <Callout key={taskId} tone="warning">
          <Stack gap="xs">
            <Text size="sm">Task {taskId} für {/^\d+$/.test(id) ? 'Spec ' + id : id} existiert. Der Koordinator wurde nicht erreicht.</Text>
            <Confirm id={'wake:' + taskId} label="Erneut wecken" disabled={working} onPress={() => void retryWake(taskId)} />
          </Stack>
        </Callout>
      ))}
      {failed ? <Callout tone={v ? 'warning' : 'danger'} title="Specs nicht lesbar"><Text size="sm">{failed}</Text></Callout> : null}
      {v?.error ? <Callout tone="warning"><Text size="sm">{v.error}</Text></Callout> : null}
      <SkippedSpecs />
      {!v && !failed ? <Skeleton lines={4} label="Specs werden geladen" /> : null}
      <Group id="needs" title="Entscheidungen" />
    </Stack>
  )
}

const GROUP_TONE = { needs: 'warning', running: 'accent', ready: 'success', blocked: 'warning', planned: 'neutral', done: 'success' } as const

const SPEC_ICON = { needs: 'bell', running: 'play', ready: 'check', blocked: 'error', planned: 'info', done: 'check' } as const

function Group({ id, title, matches, searching }: { id: SpecGroup; title: string; matches?: SpecRow[]; searching?: boolean }) {
  const v = read(view)
  const rows = (matches ?? v?.rows ?? []).filter((r) => r.group === id)
  if (!rows.length) return null
  const total = !searching && id === 'done' ? v?.doneCount ?? rows.length : rows.length
  const tone = id === 'blocked' && rows.some((r) => r.badge.tone === 'danger') ? 'danger' : GROUP_TONE[id]
  const renderRows = (limit: number) => rows.slice(0, limit).map((r) => (
    <ListItem key={r.id || r.gates[0]?.id || r.title} icon={SPEC_ICON[id]}>
      <Spec row={r} working={read(busy) !== null} />
    </ListItem>
  ))
  return (
    <BoardGroup id={searching ? 'search:' + id : id} title={title} count={rows.length} total={total} tone={tone}
      initial={searching || id !== 'done'} renderRows={renderRows}
      renderFooter={total > rows.length ? (limit) => <Text size="xs" muted>Zuletzt erledigt · {limit} von {total}</Text> : undefined} />
  )
}

export const noWorkspace = () => read(view)?.noWorkspace && !read(failure)

export function matchingSpecs(query: string) {
  return (read(view)?.rows ?? []).filter((r) => {
    if (!query) return true
    const group = GROUPS.find((g) => g.id === r.group)
    return [r.id, r.title, r.summary, r.badge.label, group?.title, ...r.gates.map((g) => g.question), ...r.deps].join(' ').toLowerCase().includes(query)
  })
}

export function Specs({ rows, searching }: { rows: SpecRow[]; searching: boolean }) {
  const v = read(view)
  if (noWorkspace()) return <EmptyState icon="folder" title="Arbeitsbereich öffnen" description="Hier erscheinen die Specs, Agenten und Pull Requests deines Projekts." />
  if (!v) return null
  if (!rows.length) return !searching && !v.rows.length && !v.error && !read(failure)
    ? <EmptyState icon="file" title="Keine Specs" description="In diesem Projekt gibt es noch keine Specs." /> : null
  return (
    <Stack gap="md">
      {GROUPS.filter(({ id }) => rows.some((r) => r.group === id)).map(({ id, title }) => <Group key={id} id={id} title={title} matches={rows} searching={searching} />)}
    </Stack>
  )
}
