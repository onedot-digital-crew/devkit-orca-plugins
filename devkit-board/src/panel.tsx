// The devkit Board: status, version, tools and models. Orca draws it with its own font and
// theme tokens; there is no CSS of ours. Patterns: orca-community-plugins (MIT), commit 4bbd05a6be.
import {
  atom, Badge, Button, Callout, Collapsible, EmptyState, Heading, host, IconButton, Image, KeyValue, List, ListItem,
  plugin, read, RelativeTime, Row, Select, set, Skeleton, Spinner, Stack, Text, type PanelContext, type Tone
} from 'orca'
import type { BoardProject, BoardStatus, BoardWork, ModelChoice, ModelOverride, ModelTier, WorkAgent } from './protocol'

// Each atom keeps its last good answer; a failed reload shows a Callout above it.
const status = atom<BoardStatus | null>(null)
const statusError = atom<string | null>(null)
const work = atom<BoardWork | null>(null)
const workError = atom<string | null>(null)
const projectInfo = atom<BoardProject | null>(null)
const projectError = atom<string | null>(null)
const busy = atom<string | null>(null)
const note = atom<string | null>(null)

const text = (e: unknown) => (e instanceof Error ? e.message : String(e))

// Each section loads alone. Reads can overlap: an answer older than the one shown (an error counts)
// is dropped, so a slow read never wins late and a newer one never discards an earlier answer.
const seq = { status: [0, 0], work: [0, 0], project: [0, 0] }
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
const loadRest = () => {
  const fresh = latest('work')
  const freshProject = latest('project')
  return Promise.allSettled([
    plugin.request('board.work').then(
      // A failed workspace read keeps the last agents and PRs beside the fresh Run; a read that
      // names no active workspace has no repository, so it shows no PRs.
      fresh((w: BoardWork) => (set(work, { ...w, groups: w.groups ?? read(work)?.groups ?? null, prs: w.prs ?? (w.groups === null ? read(work)?.prs ?? null : null) }), set(workError, w.error))),
      fresh((e: unknown) => set(workError, text(e)))
    ),
    plugin.request('board.project').then(freshProject((p: BoardProject) => (set(projectInfo, p), set(projectError, null))), freshProject((e: unknown) => set(projectError, text(e))))
  ])
}

async function load(): Promise<void> {
  void loadRest()
  await loadStatus()
}

async function update(id: string, action: () => Promise<{ ok: boolean; message: string }>): Promise<void> {
  set(busy, id)
  set(note, null)
  try {
    const answer = await action()
    set(note, answer.ok ? null : answer.message)
    // Only the status shows the fix; the slow orca/gh readers refresh behind the click.
    void loadRest()
    await loadStatus()
  } catch (e) {
    set(note, text(e))
  } finally {
    set(busy, null)
  }
}

const fix = (id: string) => update(id, () => plugin.request('board.fix', { id }))
const save = (input: ModelOverride) => update(input.tier, () => plugin.request('board.model', input))
const open = async (terminal: string) => {
  const answer = await plugin.request('board.open', { terminal }).catch((e) => ({ ok: false, message: text(e) }))
  set(note, answer.ok ? null : answer.message)
}

// A cancelled consent prompt is the person's choice; only a failed open is reported.
const browse = (url: string) =>
  host.call('shell.openExternal', { url }).then(
    (answer) => set(note, answer.opened || answer.reason === 'cancelled' ? null : 'Could not open the pull request: ' + (answer.reason ?? 'unknown')),
    (e) => set(note, 'Could not open the pull request: ' + text(e))
  )

export function setup(ctx: PanelContext): void {
  void load()
  // shortcut: polls while visible; upgrade to an event when devkit status can notify.
  const timer = setInterval(() => ctx.visible && read(ctx.visible) && void load(), 60_000)
  ctx.subscriptions.push({ dispose: () => clearInterval(timer) })
}

const TASKS = ['explore', 'implement', 'architecture', 'review']
const title = (word: string) => word[0].toUpperCase() + word.slice(1)
/** The release part of a version: `0.80.1-dev.1796….a922` reads `0.80.1-dev`. */
const short = (version: string) => /^\d+\.\d+\.\d+(-[a-z]+)?/.exec(version)?.[0] ?? version
// The order a click fixes things in; the first one present is the panel's one primary action.
const ACTIONS: Record<string, (s: BoardStatus) => string> = {
  disabled: () => 'Turn on',
  update: (s) => (s.stagedVersion ? 'Update now' : 'Check and update'),
  missing_tools: () => 'Install'
}

function Needs({ s, working }: { s: BoardStatus; working: string | null }) {
  const primary = Object.keys(ACTIONS).find((id) => s.items.some((i) => i.id === id && i.runnable))
  return (
    <Callout tone="warning" title={s.items.length + ' need you'}>
      <Stack gap="xs">
        {s.items.map((i) => (
          <Row key={i.id} justify="between" align="center" gap="sm">
            <Stack gap="none">
              <Text size="sm" weight="medium">{i.title}</Text>
              {i.runnable ? null : <Text size="xs" muted>Run in a terminal: {i.command.join(' ')}</Text>}
            </Stack>
            {i.runnable && ACTIONS[i.id] ? (
              <Row gap="xs" align="center">
                {working === i.id ? <Spinner label={'Running ' + i.title} labelHidden /> : null}
                <Button size="xs" tone={i.id === primary ? 'accent' : 'neutral'} variant={i.id === primary ? 'solid' : 'outline'}
                  disabled={working !== null} onPress={() => fix(i.id)}>{ACTIONS[i.id](s)}</Button>
              </Row>
            ) : null}
          </Row>
        ))}
      </Stack>
    </Callout>
  )
}

function Version({ s }: { s: BoardStatus }) {
  const state = !s.enabled ? 'devkit is off' : s.stagedVersion ? 'Update ready' : s.items.some((i) => i.id === 'update') ? 'Update check due' : 'Up to date'
  return (
    <Row justify="between" align="center" gap="xs">
      <Text size="sm" muted>
        {state} · {short(s.version)} · checked {s.checkedAt === null ? 'never' : <RelativeTime at={s.checkedAt} format="short" />}
      </Text>
      <IconButton icon="info" size="xs" variant="ghost" label="Build details"
        tooltip={`devkit ${s.version}${s.stagedVersion ? ' · staged ' + s.stagedVersion : ''} · channel ${s.channel}`} />
    </Row>
  )
}

/** devkit measures sign-in per runtime and provider and quota per model; another route's reading says nothing. */
function health(s: BoardStatus, c: ModelChoice | null | undefined): { tone: Tone; label: string } | null {
  const m = c && s.models.find((item) => item.runtime === c.runtime && item.provider === c.provider)
  if (m?.loggedIn === false) return { tone: 'danger', label: 'signed out' }
  return m?.limited && m.model === c?.model ? { tone: 'warning', label: 'limited' } : null
}

type TaskRow = { s: BoardStatus; tier: string; row: ModelTier | undefined; working: string | null }

function ModelHead({ s, tier, row, working }: TaskRow) {
  const warn = health(s, row?.effective)
  return (
    <Row justify="between" align="center" gap="xs" wrap>
      <Row gap="xs" align="center">
        <Text size="sm" weight="medium" truncate>{title(tier)}</Text>
        {row?.effective ? <Text size="xs" muted truncate>{row.effective.provider + ' · ' + row.effective.effort}</Text> : null}
        {working === tier ? <Spinner label={'Saving ' + tier} labelHidden /> : null}
      </Row>
      <Row gap="xs" align="center">
        {warn ? <Badge tone={warn.tone}>{warn.label}</Badge> : null}
        <Badge>{row?.source === 'override' ? 'Override' : 'Auto'}</Badge>
      </Row>
    </Row>
  )
}

/** "runtime · model", with the provider only when two choices share both. */
function modelLabel(choices: ModelChoice[]) {
  return (c: ModelChoice) => `${c.runtime} · ${c.model}` + (choices.filter((o) => o.runtime === c.runtime && o.model === c.model).length > 1 ? ` (${c.provider})` : '')
}

/** Picking a model keeps the current effort when the new model offers it. */
function picked(choices: ModelChoice[], effective: ModelChoice | null, value: string): ModelOverride['choice'] {
  const c = choices[Number(value)]
  if (value === 'auto' || !c) return null
  const effort = effective && c.efforts.includes(effective.effort) ? effective.effort : c.effort
  return { runtime: c.runtime, provider: c.provider, model: c.model, effort }
}

function ModelPick({ tier, effective, choices, override, disabled }: { tier: string; effective: ModelChoice | null; choices: ModelChoice[]; override: boolean; disabled: boolean }) {
  const label = modelLabel(choices)
  const auto = override ? 'Back to Auto' : 'Auto · ' + (effective ? label(effective) : 'no usable model')
  // status names the route that runs, not the saved override (they differ when it cannot run): an
  // override row shows that route "in use", keeps every choice pickable and Auto as "Back to Auto".
  const current = { value: 'current', label: effective ? label(effective) + ' (in use)' : 'No usable model', disabled: true }
  // shortcut: no effort control, as status names only the route in use, not the saved override an
  // effort change would rewrite; add one when status reports the configured choice per task.
  return (
    <Select label={title(tier) + ' model'} labelHidden value={override ? 'current' : 'auto'} disabled={disabled}
      options={[{ value: 'auto', label: auto }, ...(override ? [current] : []), ...choices.map((c, i) => ({ value: String(i), label: label(c) }))]}
      onChange={(v) => void save({ tier, choice: picked(choices, effective, v) })} />
  )
}

function ModelRow(props: TaskRow) {
  const { tier, row, working } = props
  const effective = row?.effective ?? null
  const choices = row?.choices ?? []
  return (
    <Stack gap="xs">
      <ModelHead {...props} />
      {effective || choices.length || row?.source === 'override'
        ? <ModelPick tier={tier} effective={effective} choices={choices} override={row?.source === 'override'} disabled={working !== null} />
        : <Text size="xs" muted>No signed-in model for this task.</Text>}
    </Stack>
  )
}

/** Sign-in and quota readings no task badge shows; each reading is dropped only where a badge carries it. */
function RuntimeProblems({ s }: { s: BoardStatus }) {
  const badges = (s.tiers ?? []).flatMap((r) => (r.effective ? [{ c: r.effective, badge: health(s, r.effective)?.label }] : []))
  const onBadge = (m: BoardStatus['models'][number], badge: string) =>
    badges.some((b) => b.badge === badge && b.c.runtime === m.runtime && b.c.provider === m.provider)
  const problems = s.models.flatMap((m) => {
    const readings = [
      m.loggedIn === false && !onBadge(m, 'signed out') ? 'signed out' : '',
      m.limited && !onBadge(m, 'limited') ? 'quota limited' : ''
    ].filter(Boolean)
    return readings.length ? [{ m, readings }] : []
  })
  return problems.length ? (
    <Stack gap="none">
      {problems.map(({ m, readings }) => (
        <Text key={m.runtime} size="xs" tone={readings.includes('signed out') ? 'danger' : 'warning'}>
          {`${m.runtime} · ${m.model}: ${readings.join(', ')}`}
        </Text>
      ))}
    </Stack>
  ) : null
}

function Models({ s, working }: { s: BoardStatus; working: string | null }) {
  return (
    <Collapsible title="Models" defaultOpen>
      <Stack gap="sm">
        {s.tiers === null
          ? <Callout tone="warning">This devkit predates per-task models. Update devkit to choose them here.</Callout>
          : TASKS.map((tier) => <ModelRow key={tier} s={s} tier={tier} row={s.tiers?.find((r) => r.tier === tier)} working={working} />)}
        <RuntimeProblems s={s} />
      </Stack>
    </Collapsible>
  )
}

function Tools({ s }: { s: BoardStatus }) {
  const missing = s.tools.filter((t) => !t.installed)
  return (
    <Collapsible title={'Tools · ' + (s.tools.length - missing.length) + '/' + s.tools.length} defaultOpen={missing.length > 0}>
      {missing.length
        ? <Text size="sm" tone="warning">Missing: {missing.map((t) => t.name).join(', ')}</Text>
        : <Text size="sm" muted>All tools installed.</Text>}
    </Collapsible>
  )
}

const NEEDS = new Set(['waiting', 'blocked'])

/** `where` is empty inside a labelled workspace list; an untitled agent there reads by its place. */
function Agent({ a, where }: { a: WorkAgent; where: string }) {
  const terminal = a.terminal
  return (
    <ListItem icon="agent" title={a.title || where || 'Agent'} description={a.title ? where : undefined}
      onPress={terminal ? () => void open(terminal) : undefined}>
      <Badge tone={NEEDS.has(a.state) ? 'warning' : 'neutral'}>{NEEDS.has(a.state) ? 'needs you' : a.state}</Badge>
    </ListItem>
  )
}

function Work() {
  const w = read(work)
  const failed = read(workError)
  const groups = w?.groups ?? []
  const needs = groups.flatMap((g) => g.agents).filter((a) => NEEDS.has(a.state)).length
  const prs = w?.prs ?? []
  const idle = w !== null && !failed && groups.length + prs.length === 0 && !w.coordinator
  return (
    <Collapsible title={'Current work' + (needs ? ` · ${needs} need you` : '')} defaultOpen>
      <Stack gap="xs">
        {failed ? <Callout tone={w ? 'warning' : 'danger'}>Could not read Orca: {failed}</Callout> : null}
        {w?.note ? <Text size="xs" tone="warning">{w.note}</Text> : null}
        {!w && !failed ? <Skeleton lines={3} label="Reading current work" /> : null}
        {groups.map((g, n) => (
          // One agent reads as one row; a workspace with several gets its own labelled list.
          <Stack key={n + g.label} gap="none">
            {g.agents.length > 1 ? <Text size="xs" muted weight="medium" truncate>{g.label}</Text> : null}
            <List label={g.label}>
              {g.agents.map((a, i) => <Agent key={i} a={a} where={g.agents.length > 1 ? '' : g.label} />)}
            </List>
          </Stack>
        ))}
        {w?.coordinator ? (
          <List>
            <ListItem icon="bot" title={w.coordinator.title} description={`${w.coordinator.open} open · ${w.coordinator.done} done`} />
          </List>
        ) : null}
        {prs.length ? (
          <List label="Open pull requests">
            {prs.map((pr) => (
              <ListItem key={pr.number} icon="branch" title={'#' + pr.number + ' ' + pr.title} description={pr.draft ? 'Draft' : undefined}
                onPress={() => void browse(pr.url)} />
            ))}
          </List>
        ) : null}
        {idle ? <EmptyState icon="agent" title="Nothing running" /> : null}
      </Stack>
    </Collapsible>
  )
}

function ProjectFacts({ p, failed }: { p: BoardProject; failed: string | null }) {
  const items = [
    { label: 'Workspace', value: p.name },
    { label: 'Stack', value: p.stack },
    { label: 'Providers', value: p.providers.join(', ') },
    { label: 'Design', value: p.design === 'none' ? '' : p.design }
  ].filter((item) => item.value)
  return (
    <Collapsible title="Project" defaultOpen>
      <Stack gap="xs">
        {failed ? <Callout tone="warning">Could not refresh, showing the last read: {failed}</Callout> : null}
        <KeyValue items={items} />
        {p.design === 'none' ? <Text size="xs" muted>No design canvas yet: start one with /pen-design.</Text> : null}
      </Stack>
    </Collapsible>
  )
}

function Header({ s, failed, working }: { s: BoardStatus | null; failed: string | null; working: string | null }) {
  return (
    <Row justify="between" align="center" gap="xs">
      <Row gap="xs" align="center">
        <Image src="assets/mark.png" alt="ONEDOT" size="xs" rounded />
        <Heading level={2}>devkit</Heading>
        {s && !s.items.length && !failed ? <Badge tone="success">All good</Badge> : null}
      </Row>
      <IconButton icon="refresh" label="Refresh" tooltip="Read devkit status again" variant="ghost" disabled={working !== null} onPress={() => void load()} />
    </Row>
  )
}

function Status({ s, failed, working }: { s: BoardStatus | null; failed: string | null; working: string | null }) {
  if (!s) return failed ? <Callout tone="danger" title="devkit status failed"><Text size="sm">{failed}</Text></Callout> : <Skeleton lines={4} label="Reading devkit status" />
  return (
    <Stack gap="md">
      {failed ? (
        <Callout tone="warning" title="devkit status failed">
          <Text size="sm">{failed}</Text>
          <Text size="xs" muted>Showing the last status below.</Text>
        </Callout>
      ) : null}
      {s.items.length ? <Needs s={s} working={working} /> : null}
      <Version s={s} />
      <Models s={s} working={working} />
      <Tools s={s} />
    </Stack>
  )
}

export default function Panel() {
  const s = read(status)
  const working = read(busy)
  const failure = read(note)
  const p = read(projectInfo)
  return (
    <Stack gap="md">
      <Header s={s} failed={read(statusError)} working={working} />
      {failure ? <Callout tone="danger">{failure}</Callout> : null}
      <Status s={s} failed={read(statusError)} working={working} />
      <Work />
      {p && p.name ? <ProjectFacts p={p} failed={read(projectError)} /> : read(projectError) ? <Callout tone="warning">Could not read the project: {read(projectError)}</Callout> : null}
    </Stack>
  )
}
