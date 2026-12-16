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

/** One dispatch of the coordinator Run, on any host. */
export type BoardCard = {
  /** The dispatch id. */
  key: string
  /** The open gate behind a needs-you card. */
  gate?: string | null
  title: string
  /** Runtime and model, such as "Pi · gpt-6.2". */
  agent: string
  host: string
  state: 'needs' | 'working' | 'done' | 'idle'
  /** When the card entered its state (epoch ms). */
  since: number | null
  question: string | null
  /** Index in Umsetzen · Review · CI · Merge. */
  phase: number
  detail: string
  terminal: string | null
  pr: { number: number; url: string } | null
}
export type BoardRun = {
  /** The live coordinator of the project; null when none holds its Run. */
  holder: { run: string; host: string; agent: string; since: number | null; terminal: string | null } | null
  /** A coordinator was launched and has not yet bound its Run. */
  starting: boolean
  cards: BoardCard[]
  merged: number
}
/** `run` is null when Orca names no workspace; `error` is set when the read failed and `run` is then null. */
/** note: something the read could not see, shown beside the data. */
export type BoardRunView = { workspaceId: string | null; at: number; run: BoardRun | null; error: string | null; note?: string }
/** The last good `BoardRunView.run` per workspace; `v` guards the shape across Board versions. */
export type Snapshot = { v: 1; at: number; run: BoardRun }

/** The active workspace; empty strings and lists when Orca names none. */
export type BoardProject = { project?: string; name: string; stack: string; providers: string[]; design: string }

/** Persisted Board settings, SSH hosts and active project context (auto-push is per repository). */
export type BoardSettings = { workspaceId?: string | null; error: string | null; overlayError?: string; values: Record<string, string>; configuredValues: Record<string, string>; /** The error per setting that could not be read (`hosts` for the SSH list). */ errors: Record<string, string>; hosts: string[]; configuredHosts: string[] | null; project: boolean }

declare module 'orca' {
  interface PluginPanelEvents {
    /** The worker read the Run on an agent event. */
    'board.run': BoardRunView
  }
  interface PluginRequests {
    'board.status': { output: BoardStatus }
    /** Reads the coordinator Run again; the answer also lands in the worker's snapshot, status bar and notifications. */
    'board.run': { output: BoardRunView }
    /** Launches `/coordinate` in the active workspace unless a coordinator holds the Run or a start is pending. */
    'board.coordinator': { input: { workspaceId: string }; output: { ok: boolean; message: string } }
    'board.project': { output: BoardProject }
    /** Runs the fix of one status item; only the ids a click may run are accepted. */
    'board.fix': { input: { id: string; workspaceId?: string | null }; output: { ok: boolean; message: string } }
    'board.models': { input: { workspaceId: string }; output: ModelCatalog }
    'board.model': { input: ModelOverride; output: { ok: boolean; message: string } }
    'board.settings': { output: BoardSettings }
    /** Persists one setting and returns its display value or the write error. */
    'board.setting': { input: { name: string; value: string; workspaceId?: string | null }; output: { ok: boolean; message: string; value: string } }
    'board.host': { input: { action: 'add' | 'remove'; host: string }; output: { ok: boolean; message: string; hosts: string[]; configuredHosts: string[] | null } }
    /** Shows the terminal of a card or the coordinator. */
    'board.open': { input: { terminal: string }; output: { ok: boolean; message: string } }
  }
}
