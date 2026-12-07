// The panel <-> worker contract: src/panel.tsx and src/worker.ts both read it.
/** `devkit status --json`, trimmed to what the Board shows. */
export type BoardStatus = {
  /** Why the status is missing; the other fields are then empty. */
  error: string | null
  enabled: boolean
  version: string
  stagedVersion: string | null
  channel: string
  /** When devkit last checked for updates (epoch ms); null when never. */
  checkedAt: number | null
  items: { id: string; title: string; command: string[]; runnable: boolean }[]
  tools: { name: string; installed: boolean; outdated: boolean }[]
  /** Per runtime, measured for its implement provider and model only. */
  models: { runtime: string; provider: string; model: string; loggedIn: boolean | null; limited: boolean }[]
  /** One row per task; null when the installed devkit predates per-task rows (Spec 1117). */
  tiers: ModelTier[] | null
}

export type ModelChoice = { runtime: string; provider: string; model: string; effort: string; efforts: string[] }
export type ModelTier = { tier: string; source: 'auto' | 'override'; effective: ModelChoice | null; choices: ModelChoice[] }
export type ModelOverride = { tier: string; choice: Pick<ModelChoice, 'runtime' | 'provider' | 'model' | 'effort'> | null }

/** A live agent; `title` is empty when it would only repeat its workspace's label. */
export type WorkAgent = { title: string; state: string; terminal: string | null }
/** Live agents per workspace (groups that need the owner first), open PRs and the newest coordinator Run. */
export type BoardWork = {
  /** Null when Orca could not list its workspaces; `error` then says why. */
  groups: { label: string; agents: WorkAgent[] }[] | null
  error: string | null
  /** Null when the active workspace, and with it the repository, is unknown. */
  prs: { number: number; title: string; url: string; draft: boolean }[] | null
  coordinator: { title: string; open: number; done: number } | null
  /** Why part of the work could not be read, such as the terminals a click opens. */
  note: string | null
}

/** The active workspace; empty strings and lists when Orca names none. */
export type BoardProject = { name: string; stack: string; providers: string[]; design: string }

declare module 'orca' {
  interface PluginRequests {
    'board.status': { output: BoardStatus }
    /** Runs the fix of one status item; only the ids a click may run are accepted. */
    'board.work': { output: BoardWork }
    'board.project': { output: BoardProject }
    'board.fix': { input: { id: string }; output: { ok: boolean; message: string } }
    'board.model': { input: ModelOverride; output: { ok: boolean; message: string } }
    /** Shows the terminal of an agent the current work lists. */
    'board.open': { input: { terminal: string }; output: { ok: boolean; message: string } }
  }
}
