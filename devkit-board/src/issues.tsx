// The Board's Issues tab: every open issue of the repository, label chips, Starten for one issue or a `cluster:*` bundle of up to five.
import { atom, Badge, Box, Button, Callout, Checkbox, EmptyState, host, List, ListItem, plugin, read, RelativeTime, Row, set, Skeleton, Spinner, Stack, Text } from 'orca'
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
    (v: IssuesView) => (n === reads ? (set(view, v), set(failure, null)) : undefined),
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
  if (!v?.workspaceId || !v.run || numbers.some((n) => read(busy).includes(n))) return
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

// fallow-ignore-next-line complexity
function Row1({ issue, run }: { issue: IssueRow; run: string | null }) {
  const pending = read(busy).includes(issue.number)
  const picked = read(ticked)
  // Only issues that share a cluster label with every tick can join them.
  const shared = picked.map((n) => clusters(read(view)?.issues.find((i) => i.number === n) ?? issue)).reduce((all, labels) => all.filter((l) => labels.includes(l)), clusters(issue))
  const joinable = !!clusters(issue).length && !issue.running && !!shared.length && (picked.includes(issue.number) || picked.length < 5)
  return (
    <ListItem>
      <Stack gap="xs">
        <Box direction="row" align="start" gap="xs">
          {joinable ? <Checkbox label={'#' + issue.number} checked={picked.includes(issue.number)} disabled={pending}
            onChange={(on) => set(ticked, on ? [...picked, issue.number] : picked.filter((n) => n !== issue.number))} /> : null}
          <Box grow minWidth={0}>
            <Button size="sm" variant="ghost" onPress={() => browse(issue.url)}>{joinable ? issue.title : '#' + issue.number + ' ' + issue.title}</Button>
          </Box>
          {issue.running ? <Badge tone="accent">Läuft</Badge> : (
            <Row gap="xs" align="center">
              {pending ? <Spinner label="Wird gestartet" labelHidden /> : null}
              <Button size="xs" tone="accent" variant="outline" disabled={!run || pending} onPress={() => void start([issue.number])}>Starten</Button>
            </Row>
          )}
        </Box>
        <Row gap="xs" wrap align="center">
          {issue.labels.map((l) => <Badge key={l}>{l}</Badge>)}
          <Text size="xs" muted>Erstellt <RelativeTime at={issue.createdAt} format="short" /></Text>
        </Row>
      </Stack>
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
  const chip = read(label)
  const labels = [...new Set((v?.issues ?? []).flatMap((i) => i.labels))].sort()
  const rows = (v?.issues ?? []).filter((i) => !chip || i.labels.includes(chip))
  return (
    <Stack gap="md">
      {result ? <Callout tone={result.ok ? 'success' : 'danger'}><Text size="sm">{result.message}</Text></Callout> : null}
      {failed ? <Callout tone={v ? 'warning' : 'danger'} title="Issues nicht lesbar"><Text size="sm">{failed}</Text></Callout> : null}
      {v?.error ? <Callout tone="warning" title={v.error.startsWith('GitHub nicht angemeldet') ? 'GitHub nicht angemeldet' : v.error.startsWith('Unvollständig') ? 'Issues unvollständig' : 'Issues nicht lesbar'}><Text size="sm">{v.error}</Text></Callout> : null}
      {!v && !failed ? <Skeleton shape="block" lines={6} label="Issues werden geladen" /> : null}
      {v && !v.run && !v.error ? <Text size="xs" muted>Kein Coordinator aktiv: Starten ist erst mit laufendem Coordinator möglich.</Text> : null}
      {labels.length ? (
        <Row gap="xs" wrap>
          <Button size="xs" variant={chip ? 'outline' : 'solid'} onPress={() => set(label, '')}>Alle</Button>
          {labels.map((l) => <Button key={l} size="xs" variant={chip === l ? 'solid' : 'outline'} onPress={() => set(label, chip === l ? '' : l)}>{l}</Button>)}
        </Row>
      ) : null}
      {picked.length > 1 ? (
        <Row gap="xs" align="center">
          <Button size="sm" tone="accent" variant="solid" disabled={!v?.run || picked.some((n) => read(busy).includes(n))} onPress={() => void start(picked)}>{picked.length + ' Issues als eine Aufgabe starten'}</Button>
          <Button size="sm" variant="ghost" onPress={() => set(ticked, [])}>Abbrechen</Button>
        </Row>
      ) : null}
      {v && !v.error && !rows.length ? <Text size="sm" muted>{chip ? 'Keine Issues mit diesem Label.' : 'Keine offenen Issues.'}</Text> : null}
      {rows.length ? <List label="Issues">{rows.map((i) => <Row1 key={i.number} issue={i} run={v?.run ?? null} />)}</List> : null}
    </Stack>
  )
}
