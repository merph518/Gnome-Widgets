// The values the review-queue hooks module keeps in the session's state.

// A pull request's checks, from its status check rollup: any failure is failing,
// else any check still going is running, else passing; `none` when it has no checks.
export type CiState = 'passing' | 'failing' | 'running' | 'none'

// Whether a pull request merges into its base without conflicts; `unknown` while
// GitHub has not worked it out.
export type MergeState = 'mergeable' | 'conflicts' | 'unknown'

// One open pull request carrying the review label.
export type PullRequest = {
  // The repository's name, without the owner.
  repo: string
  number: number
  title: string
  url: string
  // When it was opened, in milliseconds since the epoch.
  createdAt: number
  isDraft: boolean
  ci: CiState
  // Absent from a list kept by a version that did not read it.
  merge?: MergeState
}

// Why gh could not read a repository: not installed, signed out, no network, or
// anything else.
export type QueueFailure = 'missing' | 'signed-out' | 'offline' | 'failed'

// What the last refresh found.
export type Queue = {
  // Oldest first.
  prs: PullRequest[]
  // Repositories gh could not read while others read.
  unread: string[]
  // Set when no repository could be read.
  failure: QueueFailure | null
  // When the refresh that found it started, in milliseconds since the epoch.
  at: number
}

// A question this session has open: the tool call that asked it, and when.
export type OpenQuestion = { id: string; since: number }

// Another session that waits on an answer.
export type WaitingSession = {
  // Its key in the store.
  key: string
  name: string
  folder: string
  // The desktop app's id for the session, or null for a session in a terminal.
  hostId: string | null
  // When it began to wait, in milliseconds since the epoch.
  since: number
  // How long it has waited, in whole minutes.
  minutes: number
}

// What switches.json says about this plugin.
export type QueueSwitches = { isOff: boolean; isHidden: boolean }

declare module 'claude-code' {
  interface PluginState {
    'review-queue': {
      queue: Queue | null
      switches: QueueSwitches
      // The dismissed pull requests, `repo#number`, as the store holds them.
      dismissed: string[]
      showDismissed: boolean
      // The questions open in this session.
      asking: OpenQuestion[]
      // The other sessions waiting on an answer, longest wait first.
      sessions: WaitingSession[]
    }
  }
}
