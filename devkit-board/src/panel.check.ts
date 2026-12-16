// Fixed, invented data for `orca plugin check` and `orca plugin shot . --scenario <name>`: the Board
// renders without a devkit, Orca Run or gh, and the public plugin repository names no real work.
import { defineCheck } from 'orca/testing'


const sol = { runtime: 'pi', provider: 'openai-codex', model: 'gpt-6.2-sol', effort: 'medium', efforts: ['low', 'medium', 'high'] }
const terra = { runtime: 'codex', provider: 'openai-codex', model: 'gpt-6.1-terra', effort: 'low', efforts: ['low', 'medium', 'high'] }
const opus = { runtime: 'claude', provider: 'anthropic', model: 'opus', effort: 'high', efforts: ['medium', 'high', 'xhigh'] }
const tiers = [
  { tier: 'explore', source: 'auto', effective: terra, choices: [sol, terra, opus] },
  { tier: 'implement', source: 'auto', effective: sol, choices: [sol, terra, opus] },
  { tier: 'architecture', source: 'auto', effective: opus, choices: [sol, terra, opus] },
  { tier: 'review', source: 'override', effective: opus, choices: [sol, terra, opus] }
]
const status = (extra: Record<string, unknown>) => ({
  error: null, enabled: true, version: '0.81.2', stagedVersion: null, channel: 'latest',
  checkedAt: Date.now() - 7 * 60_000, items: [], tools: [{ name: 'jq', installed: true, outdated: false }],
  models: [
    { runtime: 'claude', provider: 'anthropic', model: 'opus', loggedIn: true, limited: false },
    { runtime: 'codex', provider: 'openai-codex', model: 'gpt-6.1-terra', loggedIn: true, limited: false },
    { runtime: 'pi', provider: 'openai-codex', model: 'gpt-6.2-sol', loggedIn: true, limited: false }
  ],
  tiers, ...extra
})
const ago = (min: number) => Date.now() - min * 60_000
const card = (key: string, state: string, title: string, host: string, extra: Record<string, unknown> = {}) => ({
  key, state, title, agent: 'Codex · gpt-6.2-sol', host, since: ago(12), terminal: host === 'Lokal' ? 'term_' + key : null,
  phase: 0, detail: null, question: null, pr: null, ...extra
})
const run = {
  holder: { run: 'run_demo', host: 'Lokal', agent: 'Claude', model: 'sonnet', since: ago(190), terminal: 'term_c' }, starting: false, merged: 4,
  cards: [
    card('t1', 'needs', 'Checkout redesign', 'spark-onedot', { phase: 0, question: 'Keep the legacy cart route for one more release?' }),
    card('t2', 'working', 'Search index rebuild', 'spark-onedot', { phase: 1, detail: 'Review 2/2', pr: { number: 42, url: 'https://example.com/pull/42' } }),
    card('t3', 'working', 'Invoice export', 'Lokal', { phase: 2, detail: 'CI 14/18', pr: { number: 43, url: 'https://example.com/pull/43' } }),
    card('t4', 'idle', 'Nightly backups', 'Lokal', { phase: 3, detail: 'Auto-Merge an', pr: { number: 44, url: 'https://example.com/pull/44' } }),
    card('t5', 'done', 'Account settings', 'Lokal', { phase: 3 })
  ]
}
const runView = (extra: Record<string, unknown> = {}) => ({ workspaceId: 'w1', at: Date.now(), run, error: null, ...extra })
const issue = (number: number, title: string, labels: string[], extra: Record<string, unknown> = {}) => ({ number, title, url: 'https://example.com/issues/' + number, createdAt: ago(60 * 24 * number % 9), labels, cluster: labels.find((l) => l.startsWith('cluster:')) ?? null, running: false, ...extra })
const issues = { workspaceId: 'w1', error: null, run: 'run_demo', issues: [
  issue(4224, 'Cart total ignores the voucher', ['bug']),
  issue(4231, 'Review comments lose their thread', ['cluster:review']),
  issue(4232, 'Review summary shows a stale count', ['cluster:review']),
  issue(4233, 'Review banner overlaps the diff', ['cluster:review']),
  issue(4240, 'Export the invoice as CSV', ['feature'], { running: true })
] }
const project = { name: 'shop', project: 'shop', stack: 'nuxt', providers: ['codegraph', 'context7'], design: '1 .pen canvas' }

// Sample coordinator data for the combined Board scenarios.
const row = (id: string, title: string, group: string, label: string, tone: string, extra: Record<string, unknown> = {}) => ({
  id, title, summary: 'One sentence about ' + title.toLowerCase() + '.', file: 'devkit/specs/' + id + '.md', status: 'in-progress', deps: [], group,
  badge: { tone, label }, task: null, gates: [], ...extra
})
const task = (id: string, status: string) => ({ id, status, dispatchId: 'ctx_1', createdAt: Date.now() - 25 * 60_000, pr: null })
const rows = [
  row('2001', 'Checkout redesign', 'needs', 'needs you', 'warning', { task: task('task_1', 'blocked'), gates: [{ id: 'g1', question: 'Keep the legacy cart route for one more release?', options: ['keep', 'remove'] }] }),
  row('2002', 'Search index rebuild', 'running', 'running', 'accent', { deps: ['1998'], task: task('task_2', 'dispatched') }),
  row('2003', 'Invoice export', 'ready', 'ready', 'accent'),
  row('2004', 'Nightly backups', 'blocked', 'waits for 2002', 'warning', { deps: ['2002'] }),
  row('1998', 'Account settings', 'done', 'task done', 'success', { task: { ...task('task_0', 'completed'), pr: 'https://example.com/pull/9' } })
]

const specs = {
  good: { requests: { 'specs.read': () => ({ error: null, workspaceId: 'w1', run: 'run_demo', rows }) } },
  needs: { requests: { 'specs.read': () => ({ error: null, workspaceId: 'w1', run: 'run_demo', rows: rows.slice(0, 1) }) } },
  broken: { requests: { 'specs.read': () => ({ error: 'Could not read the Run run_demo: Orca is not reachable.', workspaceId: 'w1', run: 'run_demo', rows: rows.slice(2, 3) }) } },
  empty: { requests: { 'specs.read': () => ({ error: null, run: null, rows: [] }) } }
}

const base = {
  'board.status': () => status({}),
  'board.run': () => runView(),
  'issues.read': () => issues,
  'board.project': () => project,
  'board.settings': () => ({ workspaceId: 'w1', project: true, error: null, values: { 'auto-push': 'off', codex: 'auto', pi: 'auto', 'auto-commit': 'on', 'review-fixes': 'auto', 'code-mode': 'on', 'e2e-setup': 'on', channel: 'latest' }, hosts: ['build.example.org'], configuredHosts: ['build.example.org'], configuredValues: { 'auto-commit': 'off', channel: 'stable' }, errors: {} })
}

const tabs = (name: string, extra: Record<string, unknown> = {}) => ({ persisted: { plugin: { tab: name } }, requests: { ...base, ...specs.good.requests, ...extra } })

export default defineCheck({
  // One scenario per view: the reference PNGs in design/orca-board-reference/ show the same.
  'run-overview': tabs('overview'),
  'no-coordinator': tabs('overview', { 'board.run': () => runView({ run: { ...run, holder: null } }) }),
  'two-coordinators': tabs('overview', { 'board.run': () => runView({ run: null, error: 'Mehrere Koordinator-Runs passen zu diesem Projekt: run_a, run_b. Bitte nur einen behalten.' }) }),
  loading: { results: { 'workspace.readContext': { workspaceId: 'w1', branch: 'main', displayName: 'shop', terminals: [] } }, storage: { snapshot: { w1: { v: 1, at: ago(6), run } } }, requests: { ...base, ...specs.good.requests, 'board.run': () => { throw new Error('Orca ist nicht erreichbar.') } } },
  'specs-tab': tabs('specs'),
  'issues-tab': tabs('issues'),
  'issues-without-gh': tabs('issues', { 'issues.read': () => ({ ...issues, issues: [], error: 'GitHub nicht angemeldet' }) }),
  'setup-tab': tabs('setup'),
  good: { requests: { ...base, ...specs.good.requests } },
  broken: { requests: { ...base, ...specs.broken.requests } },
  empty: { requests: { ...base, ...specs.empty.requests,
    'board.project': () => ({ name: '' }),
    'board.run': () => runView({ run: { holder: null, starting: false, cards: [], merged: 0 } })
  } },
  backlog: { theme: 'light', requests: { ...base,
    'board.project': () => ({ ...project, project: 'shop' }),
    'board.run': () => runView({ error: 'Orca konnte den Run nicht lesen: Orca ist nicht erreichbar.' }),
    'specs.read': () => ({ workspaceId: 'w1', error: null, run: null, doneCount: 15, rows: [
      ...Array.from({ length: 18 }, (_, i) => row(String(3100 + i), 'Checkout', 'planned', i ? 'Entwurf' : 'Pausiert', 'neutral')),
      ...Array.from({ length: 10 }, (_, i) => row(String(3000 + i), 'Design', 'done', 'Erledigt', 'success')),
      ...rows.slice(2, 4)
    ] })
  } },
  needs: {
    requests: {
      ...base, ...specs.needs.requests,
      'board.status': () => status({
        stagedVersion: '0.80.5',
        items: [
          { id: 'update', title: 'Check or apply updates', command: ['devkit', 'sync'], runnable: true },
          { id: 'codex', title: 'Sign in to Codex', command: ['codex', 'login'], runnable: false }
        ],
        models: [
          { runtime: 'claude', provider: 'anthropic', model: 'opus', loggedIn: true, limited: false },
          { runtime: 'codex', provider: 'openai-codex', model: 'gpt-6.1-terra', loggedIn: false, limited: false },
          { runtime: 'pi', provider: 'openai-codex', model: 'gpt-6.2-sol', loggedIn: true, limited: true }
        ]
      }),
      'board.run': () => runView({ run: { holder: null, starting: false, cards: [], merged: 0 } }),
      'board.project': () => ({ name: 'shop', stack: '', providers: [], design: 'none' })
    }
  }
})
