import { atom, Box, Button, Collapsible, List, read, set, type Tone, Separator, Stack, Text, type OrcaNode } from 'orca'

const flat = (n: OrcaNode): OrcaNode[] => (Array.isArray(n) ? n.flatMap(flat) : n === null || n === undefined || typeof n === 'boolean' ? [] : [n])

/** A grey header over one rounded card; its rows are divided by hairlines. */
export function Section({ title, children }: { title: string; children: OrcaNode }) {
  const rows = flat(children)
  if (!rows.length) return null
  return (
    <Stack gap="sm">
      <Box paddingX="xs"><Text size="xs" muted weight="medium">{title}</Text></Box>
      <Box border radius="lg" background="card" paddingX="xs">
        <Stack gap="none">
          {rows.map((row, i) => <Stack key={i} gap="none">{i ? <Separator /> : null}<Box paddingY="xs">{row}</Box></Stack>)}
        </Stack>
      </Box>
    </Stack>
  )
}

// based_on: 0xnicholasy/orca-agent-board@26921d5cbf05d8a5262ed48ae74fc99282efe7f8
// Native collapsible lists with a six-row preview. Keep the UI state local to the active workspace.
const preview = 6
const expanded = atom<Record<string, boolean>>({})
const opened = atom<Record<string, boolean>>({})
export function resetGroups() {
  set(expanded, {})
  set(opened, {})
}

type GroupProps = {
  id: string
  title: string
  count: number
  total?: number
  tone?: Tone
  initial?: boolean
  renderRows: (limit: number) => OrcaNode
}

export function ListGroup({ id, title, count, total = count, tone, initial = true, renderRows }: GroupProps) {
  const more = read(expanded)[id]
  const limit = more ? count : Math.min(count, preview)
  return (
    <Box direction="row" gap="sm" align="start" paddingX="xs">
      {tone ? <Box height={36} justify="center"><Text size="xs" muted={tone === 'neutral'} tone={tone}>●</Text></Box> : null}
      <Box grow minWidth={0}>
        <Collapsible title={title + ' · ' + total} open={read(opened)[id] ?? initial}
          onChange={(value) => set(opened, { ...read(opened), [id]: value })}>
          <List label={title}>{renderRows(limit)}</List>
          {count > preview ? (
            <Button size="xs" variant="ghost" onPress={() => set(expanded, { ...read(expanded), [id]: !more })}>
              {more ? 'Weniger anzeigen' : 'Mehr anzeigen (' + (count - preview) + ')'}
            </Button>
          ) : null}
          {total > count ? <Text size="xs" muted>Zuletzt erledigt · {limit} von {total}</Text> : null}
        </Collapsible>
      </Box>
    </Box>
  )
}
