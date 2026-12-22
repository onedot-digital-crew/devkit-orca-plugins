// The Board's Issues tab: every open issue of the repository, label chips, Starten for one issue or a `cluster:*` bundle of up to five.
import { atom, Badge, Box, Button, Callout, Checkbox, EmptyState, host, IconButton, ListItem, plugin, read, RelativeTime, Row, set, Skeleton, Spinner, Stack, Text, type Tone } from 'orca'
import { ListGroup } from './section'
import type { IssueRow, IssuesView, SpecsAction } from './specs-protocol'

const view = atom<IssuesView | null>(null)
const failure = atom<string | null>(null)
const label = atom('')
const ticked = atom<number[]>([])
/** Issue numbers being started; a second press while one is pending sends nothing. */
const busy = atom<number[]>([])
const note = atom<SpecsAction | null>(null)

const text = (e: unknown) => (e instanceof Error ? e.message : String(e))
let generation = 0
let reads = 0
export const loadIssues = () => {
  const n = ++reads
  return plugin.request('issues.read').then(
    // A tick whose issue left the startable set (relabelled, closed) drops out, so the bundle start never silently refuses.
    (v: IssuesView) => (n === reads ? (set(view, v), set(failure, null), set(ticked, stillTicked(v))) : undefined),
    (e: unknown) => (n === reads ? set(failure, text(e)) : undefined)
  )
}
export function resetIssues() {
  generation++
  set(view, null)
  set(failure, null)
  set(label, '')
  set(ticked, [])
  set(busy, [])
  set(note, null)
  void loadIssues()
}

// fallow-ignore-next-line complexity
async function start(numbers: number[]) {
  const v = read(view)
  if (!v?.workspaceId || !v.run || numbers.some((n) => read(busy).includes(n) || !startable(v.issues.find((i) => i.number === n)))) return
  const origin = generation
  set(busy, [...read(busy), ...numbers])
  set(note, null)
  try {
    const result: SpecsAction = await plugin.request('issues.start', { workspaceId: v.workspaceId, numbers, run: v.run })
    if (origin === generation) set(note, result)
    if (origin === generation && result.ok) set(ticked, [])
  } catch (e) {
    if (origin === generation) set(note, { ok: false, message: text(e), command: null })
  } finally {
    if (origin === generation) {
      set(busy, read(busy).filter((n) => !numbers.includes(n)))
      await loadIssues()
    }
  }
}

const browse = (url: string) => {
  const origin = generation
  const failure = (why: string) => origin === generation && set(note, { ok: false, message: 'Issue konnte nicht geöffnet werden: ' + why, command: null })
  void host.call('shell.openExternal', { url }).then((answer) => answer.opened || answer.reason === 'cancelled' || failure(answer.reason ?? 'unbekannt'), (e) => failure(text(e)))
}

const clusters = (issue: IssueRow) => issue.labels.filter((l) => l.startsWith('cluster:'))
// The triage state labels (skill triage) sort issues into groups; every other label is a filter chip.
// wontfix stays a visible chip: it is a triage decision the owner must see.
/** Label tones as in the Pen reference: bug red, friction amber, cluster blue, everything else neutral. */
const labelTone = (l: string): Tone | undefined => (l === 'bug' || l === 'wontfix' ? 'danger' : l === 'friction' ? 'warning' : l.startsWith('cluster:') ? 'accent' : undefined)
const states = ['ready-for-agent', 'ready-for-coordinator', 'ready-for-human', 'needs-triage', 'needs-info']
const chips = (issue: IssueRow) => issue.labels.filter((l) => !states.includes(l) && !l.startsWith('cluster:'))
const GROUP_TONE: Record<Group, Tone> = { needs: 'warning', running: 'accent', ready: 'success', triage: 'neutral' }
type Group = 'needs' | 'running' | 'ready' | 'triage'
const groupOf = (i: IssueRow): Group =>
  i.running ? 'running' : i.labels.some((l) => l === 'ready-for-human' || l === 'needs-info') ? 'needs' : i.labels.includes('ready-for-agent') ? 'ready' : 'triage'
// After a refresh a tick stays only while its issue is still startable and the ticks still share a cluster label.
const stillTicked = (v: IssuesView) => {
  const kept = read(ticked).map((t) => v.issues.find((i) => i.number === t)).filter((i): i is IssueRow => startable(i))
  const shared = kept.map(clusters).reduce((all, l) => all.filter((c) => l.includes(c)), kept.length ? clusters(kept[0]) : [])
  return shared.length ? kept.map((i) => i.number) : []
}
/** Only issues the coordinator may pick up start, alone or bundled; the owner's own issues only open. */
const startable = (i?: IssueRow) => !!i && groupOf(i) !== 'running' && groupOf(i) !== 'needs' && !i.labels.some((label) => label === 'wontfix' || label === 'ready-for-coordinator')
const groups: { id: Group; title: string; tone: Tone; open: boolean }[] = [
  { id: 'needs', title: 'Braucht dich', tone: 'warning', open: true },
  { id: 'running', title: 'Läuft', tone: 'accent', open: true },
  { id: 'ready', title: 'Startklar', tone: 'success', open: true },
  { id: 'triage', title: 'Zu prüfen · Coordinator sortiert ein', tone: 'neutral', open: false }
]

// fallow-ignore-next-line complexity
function Row1({ issue, run }: { issue: IssueRow; run: string | null }) {
  const pending = read(busy).includes(issue.number)
  const picked = read(ticked)
  // Only issues that share a cluster label with every tick can join them.
  const shared = picked.map((n) => clusters(read(view)?.issues.find((i) => i.number === n) ?? issue)).reduce((all, labels) => all.filter((l) => labels.includes(l)), clusters(issue))
  const joinable = !!clusters(issue).length && startable(issue) && !!shared.length && (picked.includes(issue.number) || picked.length < 5)
  return (
    <ListItem>
      <Box direction="row" align="start" gap="sm">
        {joinable ? <Box shrink={false}><Checkbox label={'#' + issue.number} checked={picked.includes(issue.number)} disabled={pending}
          onChange={(on) => set(ticked, on ? [...picked, issue.number] : picked.filter((n) => n !== issue.number))} /></Box> : null}
        <Box height={20} justify="center" shrink={false}>
          {issue.running ? <Spinner label="Läuft" labelHidden /> : <Text size="sm" muted={groupOf(issue) === 'triage'} tone={GROUP_TONE[groupOf(issue)]}>●</Text>}
        </Box>
        <Box grow minWidth={0} gap="xs">
          <Text size="sm" weight="medium">{issue.title}</Text>
          <Row gap="xs" wrap align="center">
            {joinable ? null : <Text size="xs" muted>{'#' + issue.number}</Text>}
            {[...chips(issue), ...clusters(issue)].map((l) => <Badge key={l} tone={labelTone(l)}>{l}</Badge>)}
            <Text size="xs" muted><RelativeTime at={issue.createdAt} format="short" /></Text>
          </Row>
          {issue.running ? <Text size="xs" tone="accent">Läuft beim Coordinator</Text> : null}
        </Box>
        <Box direction="row" gap="xs" align="center" shrink={false}>
          {pending ? <Spinner label="Wird gestartet" labelHidden /> : null}
          {!startable(issue) ? (
            <Button size="xs" variant="outline" icon="open-external" tooltip="Öffnet das Issue auf GitHub" onPress={() => browse(issue.url)}>Öffnen</Button>
          ) : (
            <>
              <IconButton icon="open-external" label="Issue auf GitHub öffnen" size="xs" variant="ghost" onPress={() => browse(issue.url)} />
              <Button size="xs" tone="accent" variant="outline" icon="play" tooltip="Legt einen Task für dieses Issue an" disabled={!run || pending} onPress={() => void start([issue.number])}>Starten</Button>
            </>
          )}
        </Box>
      </Box>
    </ListItem>
  )
}

// fallow-ignore-next-line complexity
export function Issues() {
  const v = read(view)
  const failed = read(failure)
  const result = read(note)
  const picked = read(ticked)
  if (v && !v.workspaceId && !v.error) return <EmptyState icon="folder" title="Arbeitsbereich öffnen" description="Hier erscheinen die offenen Issues deines Projekts." />
  const all = v?.issues ?? []
  const labels = [...new Set(all.flatMap(chips))].sort()
  // A filter whose label no issue carries any more falls back to Alle, so its reset button never vanishes.
  const chip = labels.includes(read(label)) ? read(label) : ''
  const rows = all.filter((i) => !chip || i.labels.includes(chip))
  return (
    <Stack gap="md">
      {result ? <Callout tone={result.ok ? 'success' : 'danger'}><Text size="sm">{result.message}</Text></Callout> : null}
      {failed ? <Callout tone={v ? 'warning' : 'danger'} title="Issues nicht lesbar"><Text size="sm">{failed}</Text></Callout> : null}
      {v?.error ? <Callout tone="warning" title={v.error.startsWith('GitHub nicht angemeldet') ? 'GitHub nicht angemeldet' : v.error.startsWith('Unvollständig') ? 'Issues unvollständig' : 'Issues nicht lesbar'}><Text size="sm">{v.error}</Text></Callout> : null}
      {!v && !failed ? <Skeleton shape="block" lines={6} label="Issues werden geladen" /> : null}
      {v && !v.run && !v.error ? <Text size="xs" muted>Kein Coordinator aktiv: Starten ist erst mit laufendem Coordinator möglich.</Text> : null}
      {labels.length ? (
        <Row gap="xs" wrap>
          <Pill active={!chip} onPress={() => set(label, '')}>{'Offen · ' + all.length}</Pill>
          {labels.map((l) => <Pill key={l} active={chip === l} onPress={() => set(label, chip === l ? '' : l)}>{l + ' · ' + all.filter((i) => i.labels.includes(l)).length}</Pill>)}
        </Row>
      ) : null}
      {picked.length > 1 ? (
        <Box border="accent" background="accent" radius="md" padding="sm" gap="xs">
          <Text size="sm">{picked.length + ' ausgewählt · ein Task, ein PR'}</Text>
          <Row gap="xs" align="center" justify="end">
            <Button size="sm" variant="ghost" onPress={() => set(ticked, [])}>Abbrechen</Button>
            <Button size="sm" tone="accent" variant="solid" icon="play" tooltip="Legt einen Task für alle Ausgewählten an" disabled={!v?.run || picked.some((n) => read(busy).includes(n))} onPress={() => void start(picked)}>Als Paket starten</Button>
          </Row>
        </Box>
      ) : null}
      {v && !v.error && !rows.length ? <EmptyState icon="check" title={chip ? 'Keine Issues mit diesem Label' : 'Keine offenen Issues'} /> : null}
      {groups.map((g) => {
        const list = rows.filter((i) => groupOf(i) === g.id)
        return list.length ? (
          <ListGroup key={g.id} id={'issues:' + g.id} title={g.title} count={list.length} tone={g.tone} initial={g.open}
            renderRows={(limit) => list.slice(0, limit).map((i) => <Row1 key={i.number} issue={i} run={v?.run ?? null} />)} />
        ) : null
      })}
      {v && !v.error ? <Text size="xs" muted>Starten legt einen Task mit „Source: issue &lt;n&gt;“ im Coordinator-Run an. Geschlossene Issues und PRs siehst du auf GitHub.</Text> : null}
    </Stack>
  )
}

/** Pill chip: a round Box around a ghost Button (the kit has no pill button). */
function Pill({ active, onPress, children }: { active: boolean; onPress: () => void; children: string }) {
  return (
    <Box radius="full" border={active ? 'accent' : true} background={active ? 'accent' : 'none'}>
      <Button size="xs" variant="ghost" onPress={onPress}>{children}</Button>
    </Box>
  )
}
