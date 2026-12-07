// The trusted worker reads status and applies the user's selected fix or model setting.
import type { OrcaWorkerApi } from 'orca/worker'
import { devkit } from './exec'
import type { ModelTier } from './protocol'
import { openTerminal, readProject, readWork } from './work'

// A click may run only these items; the sign-in fixes are interactive and stay copy-only.
const RUNNABLE = new Set(['missing_tools', 'update', 'disabled'])
const MINUTES = 60_000

/** The part of `devkit status --json` the Board reads. */
type Raw = {
  enabled?: boolean
  version?: string
  staged_version?: string | null
  channel?: string
  last_check_age_secs?: number | null
  items?: { id: string; title: string; command: string[] }[]
  tools?: { name: string; installed?: boolean; outdated?: boolean }[]
  model_health?: { runtime: string; active?: boolean; provider?: string | null; model?: string | null; logged_in?: boolean | null; quota?: string }[]
  tiers?: ModelTier[]
}

async function status(): Promise<Raw> {
  return JSON.parse(await devkit(['status', '--json'], 30_000, undefined, { ...process.env, DEVKIT_BOARD_ROUTES: 'wait' })) as Raw
}

function project(raw: Raw) {
  return {
    error: null as string | null,
    enabled: raw.enabled !== false,
    version: raw.version ?? '',
    stagedVersion: raw.staged_version ?? null,
    channel: raw.channel ?? '',
    checkedAt: raw.last_check_age_secs == null ? null : Date.now() - raw.last_check_age_secs * 1000,
    items: (raw.items ?? []).map((i) => ({ ...i, runnable: RUNNABLE.has(i.id) })),
    tools: (raw.tools ?? []).map((t) => ({ name: t.name, installed: !!t.installed, outdated: !!t.outdated })),
    tiers: raw.tiers ?? null,
    models: (raw.model_health ?? [])
      .filter((m) => m.active)
      .map((m) => ({ runtime: m.runtime, provider: m.provider ?? '', model: m.model ?? '', loggedIn: m.logged_in ?? null, limited: m.quota === 'limited' }))
  }
}

const message = (error: unknown) => String((error as Error).message || error).slice(-300)

export default function activate(orca: OrcaWorkerApi): void {
  orca.panels.handle('board.status', async () => {
    try {
      return project(await status())
    } catch (error) {
      return { ...project({}), error: message(error) }
    }
  })

  orca.panels.handle('board.work', async () => readWork())
  orca.panels.handle('board.project', async () => readProject())
  orca.panels.handle('board.open', async ({ terminal }) => {
    try {
      return await openTerminal(terminal)
    } catch (error) {
      return { ok: false, message: message(error) }
    }
  })

  orca.panels.handle('board.model', async ({ tier, choice }) => {
    try {
      const current = (await status()).tiers?.find((row) => row.tier === tier)
      const detected = choice && current?.choices.find((model) =>
        model.runtime === choice.runtime && model.provider === choice.provider && model.model === choice.model
        && model.efforts.includes(choice.effort))
      if (!current || (choice && !detected)) return { ok: false, message: 'This model setting is no longer available.' }
      const args = choice
        ? [choice.runtime, tier, choice.model, '--provider', choice.provider, '--effort', choice.effort]
        : ['claude', tier, 'default']
      await devkit(['config', 'model', ...args, '--route'], 30_000)
      return { ok: true, message: 'Saved.' }
    } catch (error) {
      return { ok: false, message: message(error) }
    }
  })

  orca.panels.handle('board.fix', async ({ id }) => {
    try {
      // Re-read the status: the argv comes from devkit now, never from the panel.
      const item = (await status()).items?.find((i) => i.id === id)
      if (!RUNNABLE.has(id) || !item || item.command[0] !== 'devkit') return { ok: false, message: 'No fix to run for this item.' }
      await devkit(item.command.slice(1), 10 * MINUTES)
      return { ok: true, message: 'Done.' }
    } catch (error) {
      return { ok: false, message: message(error) }
    }
  })
}
