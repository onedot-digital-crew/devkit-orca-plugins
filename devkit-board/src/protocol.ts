// The panel <-> worker contract: src/panel.tsx and src/worker.ts both read it.
/** `devkit status --json`, trimmed to what the Board shows. */
export type BoardStatus = {
  workspaceId?: string | null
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
  /** Optional legacy CLI routes; model discovery and saved preferences are separate. */
  tiers: ModelTier[] | null
  boardChoices?: Partial<Record<string, BoardModelChoice>>
  boardChoiceError?: string
  boardChoiceErrors?: Record<string, string>
}

export type ModelChoice = { runtime: string; provider: string; model: string; effort: string; efforts: string[] }
/** Orca-selected account a Pi route uses; status is the Pi-login comparison (orca, match, mismatch, pi_login_unverified, system, unverified). */
export type RouteAccount = { id: string | null; email: string | null; status: string }
export type ModelTier = { tier: string; source: 'auto' | 'override'; effective: ModelChoice | null; account?: RouteAccount | null; choices: ModelChoice[] }
export type BoardModelChoice = Pick<ModelChoice, 'runtime' | 'provider' | 'model'> & { effort?: string }
export type ModelOverride = { tier: string; workspaceId?: string | null; choice: BoardModelChoice | null }
export type ModelCatalog = { choices: ModelChoice[]; error: string | null }

/** A live agent with its task title or agent type. */
export type WorkAgent = { key?: string; title: string; state: string; terminal: string | null }
/** Live agents per workspace (groups that need the owner first), open PRs and the active project’s coordinator Run. */
export type BoardWork = {
  /** Null when Orca could not list its workspaces; `error` then says why. */
  groups: { workspaceId?: string; label: string; agents: WorkAgent[] }[] | null
  error: string | null
  prError?: string
  /** Null when the repository is unknown or GitHub could not be read. */
  prs: { number: number; title: string; url: string; draft: boolean }[] | null
  coordinator: { title: string; open: number; done: number } | null
}

/** The active workspace; empty strings and lists when Orca names none. */
export type BoardProject = { project?: string; name: string; stack: string; providers: string[]; design: string }

export type OpenCodePreference = { endpoint: string; stored: string | null; unavailable: string | null }

/** Persisted Board settings, SSH hosts and active project context (auto-push is per repository). */
export type BoardSettings = { workspaceId?: string | null; error: string | null; overlayError?: string; values: Record<string, string>; configuredValues: Record<string, string>; /** The error per setting that could not be read (`hosts` for the SSH list). */ errors: Record<string, string>; hosts: string[]; configuredHosts: string[] | null; project: boolean; openCode?: OpenCodePreference }

declare module 'orca' {
  interface PluginRequests {
    'board.status': { output: BoardStatus }
    /** Runs the fix of one status item; only the ids a click may run are accepted. */
    'board.work': { output: BoardWork }
    'board.project': { output: BoardProject }
    'board.fix': { input: { id: string; workspaceId?: string | null }; output: { ok: boolean; message: string } }
    'board.models': { input: { workspaceId: string }; output: ModelCatalog }
    'board.model': { input: ModelOverride; output: { ok: boolean; message: string } }
    'board.settings': { output: BoardSettings }
    /** Persists one setting and returns its display value or the write error. */
    'board.setting': { input: { name: string; value: string; workspaceId?: string | null; endpoint?: string }; output: { ok: boolean; message: string; value: string } }
    'board.host': { input: { action: 'add' | 'remove'; host: string }; output: { ok: boolean; message: string; hosts: string[]; configuredHosts: string[] | null } }
    /** Shows the terminal of an agent the current work lists. */
    'board.open': { input: { terminal: string }; output: { ok: boolean; message: string } }
  }
}
