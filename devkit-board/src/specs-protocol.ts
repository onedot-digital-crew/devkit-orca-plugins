// The Specs panel <-> worker contract: src/specs.tsx and src/specs.ts both read it.
export type SpecGroup = 'needs' | 'running' | 'ready' | 'blocked' | 'planned' | 'done'
export type SpecTone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger'

export type SpecGate = { id: string; question: string; options: string[] }
/** The Orca task of a spec; `pr` is the pull request URL its result names, when it does. */
export type SpecTask = { id: string; status: string; dispatchId: string | null; createdAt: number | null; pr: string | null }
export type SpecRow = {
  /** Empty for a gate on a task no spec owns. */
  id: string
  title: string
  summary: string
  file: string
  status: string
  deps: string[]
  group: SpecGroup
  badge: { tone: SpecTone; label: string }
  terminal?: string
  task: SpecTask | null
  gates: SpecGate[]
}
/** `error` is set when the specs or the Run could not be read; `rows` then keeps what was read. */
export type WakeRetry = { id: string; taskId: string }
export type SpecsView = { workspaceId?: string; doneCount?: number; noWorkspace?: boolean; error: string | null; run: string | null; rows: SpecRow[]; skipped?: string[]; wakeRetries?: WakeRetry[] }
/** An open GitHub issue; `running` when a live Task of the Run names it as its source. */
export type IssueRow = { number: number; title: string; url: string; labels: string[]; createdAt: number; running: boolean }
/** `run` is the coordinator Run a start would join; null when none holds the project. */
export type IssuesView = { workspaceId: string | null; error: string | null; run: string | null; issues: IssueRow[] }
/** `command` is the command a failed action tried, shown beside its error. */
export type SpecsAction = { ok: boolean; message: string; command: string | null }

declare module 'orca' {
  interface PluginRequests {
    'specs.read': { output: SpecsView }
    'issues.read': { output: IssuesView }
    /** Creates one Task naming each issue as its source (one issue, or up to five sharing a `cluster:*` label) and wakes the coordinator. */
    'issues.start': { input: { workspaceId: string; numbers: number[]; run: string }; output: SpecsAction }
    'specs.open': { input: { workspaceId: string; id: string }; output: SpecsAction }
    /** Creates the Orca task of a ready spec in the coordinator Run and wakes the coordinator. */
    'specs.start': { input: { workspaceId: string; id: string; run?: string; via?: 'codex' }; output: SpecsAction }
    /** Retries the failed coordinator wake for an existing task without creating one. */
    'specs.retryWake': { input: { taskId: string }; output: SpecsAction }
    /** Sends the owner's choice for an open gate to the coordinator, which resolves it. */
    'specs.answer': { input: { workspaceId: string; gate: string; option: string }; output: SpecsAction }
  }
}
