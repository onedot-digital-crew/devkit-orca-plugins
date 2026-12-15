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
  error: null, enabled: true, version: '0.80.1-dev.1796549958.a9220175', stagedVersion: null, channel: 'latest',
  checkedAt: Date.now() - 7 * 60_000, items: [], tools: [{ name: 'jq', installed: true, outdated: false }],
  models: [
    { runtime: 'claude', provider: 'anthropic', model: 'opus', loggedIn: true, limited: false },
    { runtime: 'codex', provider: 'openai-codex', model: 'gpt-6.1-terra', loggedIn: true, limited: false },
    { runtime: 'pi', provider: 'openai-codex', model: 'gpt-6.2-sol', loggedIn: true, limited: false }
  ],
  tiers, ...extra
})
const work = {
  groups: [
    { label: 'Research', agents: [{ title: '', state: 'waiting', terminal: 'term_r' }] },
    { label: 'Shop rebuild', agents: [{ title: 'Checkout redesign', state: 'working', terminal: 'term_o' }, { title: 'Review open fixes', state: 'working', terminal: 'term_p' }] }
  ],
  prs: [{ number: 42, title: 'Add the checkout page', url: 'https://example.com/pr/42', draft: false }],
  coordinator: { title: 'Coordinator run', open: 3, done: 5 },
  error: null
}
const project = { name: 'shop', stack: 'nuxt', providers: ['codegraph', 'context7'], design: '1 .pen canvas' }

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
  'board.work': () => work,
  'board.project': () => project,
  'board.settings': () => ({ workspaceId: 'w1', project: true, error: null, values: { 'auto-push': 'off', codex: 'auto', pi: 'auto', 'auto-commit': 'on', 'review-fixes': 'auto', 'code-mode': 'on', 'e2e-setup': 'on', channel: 'latest' }, hosts: ['build.example.org'], configuredHosts: ['build.example.org'], configuredValues: { 'auto-commit': 'off', channel: 'stable' }, errors: {} })
}

export default defineCheck({
  good: { requests: { ...base, ...specs.good.requests } },
  broken: { requests: { ...base, ...specs.broken.requests } },
  empty: { requests: { ...base, ...specs.empty.requests,
    'board.project': () => ({ name: '' }),
    'board.work': () => ({ groups: [], error: null, prs: [], coordinator: null })
  } },
  backlog: { theme: 'light', requests: { ...base,
    'board.project': () => ({ ...project, project: 'shop' }),
    'board.work': () => ({ ...work, prs: null, prError: 'Pull Requests konnten nicht geladen werden.' }),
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
      'board.work': () => ({ groups: [], error: null, prs: [], coordinator: null }),
      'board.project': () => ({ name: 'shop', stack: '', providers: [], design: 'none' })
    }
  }
})
