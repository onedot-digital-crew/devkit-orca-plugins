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
  error: null,
  note: null
}
const project = { name: 'shop', stack: 'nuxt', providers: ['codegraph', 'context7'], design: '1 .pen canvas' }

export default defineCheck({
  good: { requests: { 'board.status': () => status({}), 'board.work': () => work, 'board.project': () => project } },
  needs: {
    requests: {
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
      'board.work': () => ({ groups: [], error: null, prs: [], coordinator: null, note: null }),
      'board.project': () => ({ name: 'shop', stack: '', providers: [], design: 'none' })
    }
  }
})
