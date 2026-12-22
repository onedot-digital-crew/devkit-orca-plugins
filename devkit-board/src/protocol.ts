// The panel <-> worker contract: src/panel.tsx and src/worker.ts both read it.
/** `devkit status --json`, trimmed to what the Board shows. */
export type BoardStatus = {
  workspaceId?: string | null
  /** Why the status is missing; the other fields are then empty. */
  error: string | null
  version: string
  stagedVersion: string | null
  channel: string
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

/** Persisted Board settings. */
export type BoardSettings = { error: string | null; overlayError?: string; values: Record<string, string>; configuredValues: Record<string, string> }

/** Where an effective devkit setting comes from; `scope` names the repo or global entry of a file. */
export type DevkitEffective = { value: string | null; layer: 'env' | 'config' | 'settings' | 'default'; scope: 'repo' | 'global' }
/** The file or layer a value comes from, for the line under a row. */
const FILES = { env: 'Prozess-Umgebung', config: 'config.json', settings: 'settings.json', default: 'Standard' }
export const sourceLabel = (e: DevkitEffective) =>
  FILES[e.layer] +
  (e.layer === 'config' || e.layer === 'settings' ? (e.scope === 'repo' ? ' (Projekt)' : ' (global)') : '')
type Stored = { global: string | null; repo: string | null }
/** One `content/switches.json` row with its values, as `devkit settings show` prints it. */
export type DevkitSwitch = { env: string; label: string; help: string; topic: string; scope: string; set: string; effective: DevkitEffective; config: Stored; settings: Stored }
/** One runtime of `content/model-runtimes.json`; `label` and `help` come from there. */
export type DevkitRuntime = { name: string; label: string; help: string; effective: DevkitEffective; config: string | null; settings: string | null }
export type DevkitSettings = { repo: string | null; switches: DevkitSwitch[]; runtimes: DevkitRuntime[]; coordinator?: DevkitCoordinatorField[] }
export type DevkitCoordinatorField = { name: string; label: string; choices: string[]; effective: DevkitEffective; settings: Stored }
/** `value: null` removes the key from settings.json. Without `repo` a switch is saved globally. */
export type DevkitWrite = { name?: string; runtime?: string; repo?: string | null; value: string | null; workspaceId: string | null }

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
    'board.setting': { input: { name: string; value: string }; output: { ok: boolean; message: string; value: string } }
    /** The devkit settings of the active workspace's repository: every switch and runtime with its effective value and source. */
    'board.devkit': { input: Record<string, never>; output: { error: string | null; workspaceId: string | null; settings: DevkitSettings | null } }
    /** Saves one devkit setting into settings.json and says what happened: saved, failed, or saved but overridden. It names the workspace the rows were read for and is refused when another is active. */
    'board.devkit.set': { input: DevkitWrite; output: { ok: boolean; overridden?: boolean; message: string; settings: DevkitSettings | null } }
    /** Shows the terminal of a card or the coordinator. */
    'board.open': { input: { terminal: string }; output: { ok: boolean; message: string } }
    /** Starts the agent net and answers with its address on this computer. */
    'net.open': { output: { url: string | null; message: string } }
  }
}
