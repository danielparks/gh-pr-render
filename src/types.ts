export interface User {
  login: string;
}

export interface Label {
  name: string;
}

export interface Milestone {
  title: string;
}

export interface Team {
  name: string;
}

export interface PullRequest {
  number: number;
  title: string;
  state: string;
  draft: boolean;
  body: string | null;
  user: User;
  head: { ref: string; sha: string };
  base: { ref: string; sha: string };
  html_url: string;
  created_at: string;
  closed_at: string | null;
  merged: boolean;
  merged_at: string | null;
  merged_by: User | null;
  labels: Label[];
  milestone: Milestone | null;
  assignees: User[];
  requested_reviewers: User[];
  requested_teams: Team[];
  reactionGroups: ReactionGroup[];
}

export interface ChangedFile {
  filename: string;
  status: string;
  additions: number;
  deletions: number;
  changes: number;
  patch?: string;
}

export interface Commit {
  sha: string;
  commit: {
    message: string;
    author: { name: string } | null;
  };
  author: User | null;
}

export type ReactionContent =
  | "THUMBS_UP"
  | "THUMBS_DOWN"
  | "LAUGH"
  | "HOORAY"
  | "CONFUSED"
  | "HEART"
  | "ROCKET"
  | "EYES";

export interface ReactionGroup {
  content: ReactionContent;
  reactors: {
    totalCount: number;
    nodes: { login: string }[];
  };
}

export interface IssueComment {
  databaseId: number;
  author: { login: string } | null;
  body: string;
  createdAt: string;
  isMinimized: boolean;
  minimizedReason: string | null;
  reactionGroups: ReactionGroup[];
}

export type ReviewState =
  | "APPROVED"
  | "CHANGES_REQUESTED"
  | "COMMENTED"
  | "DISMISSED"
  | "PENDING";

export interface Review {
  id: number;
  user: User;
  state: ReviewState;
  body: string;
  submitted_at: string;
}

export type DiffSide = "LEFT" | "RIGHT";

export interface ThreadComment {
  databaseId: number;
  author: { login: string } | null;
  body: string;
  createdAt: string;
  isMinimized: boolean;
  minimizedReason: string | null;
  diffHunk: string;
  reactionGroups: ReactionGroup[];
}

// A comment list fetched as separate head and tail slices — via GraphQL's
// `first`/`last` connection arguments — rather than in full, so a very long
// list doesn't cost a full pagination crawl just to render a truncated
// summary of it. See FetchOptions in fetch.ts for the limits that size these
// slices, and truncateComments in render.ts for how they're reconciled into
// what's actually displayed.
export interface TruncatedCommentList<T> {
  // Total comment count, independent of how many of `nodes`/`tailNodes` were
  // actually fetched.
  totalCount: number;
  // Head slice, fetched via `first`. May already contain everything.
  nodes: T[];
  // Tail slice, fetched via `last`. Overlaps with `nodes` when totalCount is
  // small enough that both slices reach into the same comments.
  tailNodes: T[];
}

export interface ReviewThread {
  id: string;
  isResolved: boolean;
  isOutdated: boolean;
  path: string;
  line: number | null;
  // Range and side of the comment. `line`/`startLine` are null when the thread
  // is outdated, in which case the `original*` lines (the position in the
  // original diff, which is what `diffHunk` describes) are all that's known.
  // Optional because older recorded fixtures predate them.
  startLine?: number | null;
  originalLine?: number | null;
  originalStartLine?: number | null;
  diffSide?: DiffSide;
  startDiffSide?: DiffSide | null;
  comments: TruncatedCommentList<ThreadComment>;
}

// Just enough of a PR to place a single fetched thread in context (see
// fetchSingleThread/renderSingleThread) — not the full PullRequest.
export interface PullRequestRef {
  number: number;
  url: string;
  createdAt: string;
}

export interface SingleThreadData {
  thread: ReviewThread;
  pullRequest: PullRequestRef;
}

// Every top-level comment and review on a PR, for the `conversation`
// subcommand. Reviews include the ones that won’t be rendered; see
// isSignificantReview in render.ts.
export interface ConversationData {
  comments: IssueComment[];
  reviews: Review[];
  pullRequest: PullRequestRef;
}

// A step of a GitHub Actions job that did not succeed.
export interface FailedStep {
  number: number;
  name: string;
}

// One check run on the PR’s head commit, trimmed to what gets rendered (the
// REST API object is huge). GitHub Actions jobs are check runs, with the same
// ID as the job.
export interface CheckRun {
  id: number;
  // For GitHub Actions jobs, the workflow and job name like GitHub shows them
  // (“CI / Checks”) when the workflow name is available; otherwise just the
  // check’s name.
  name: string;
  // queued, in_progress, completed, etc.
  status: string;
  // Only set once `status` is completed: success, failure, cancelled, etc.
  conclusion: string | null;
  // Set if this is a job of the GitHub Actions workflow run that gh-pr-render
  // itself is running in (per `GITHUB_RUN_ID`), which is usually still in
  // progress and so would otherwise look like something the PR is waiting on.
  thisRun?: true;
  // Where to read the log (for GitHub Actions, the job page).
  url: string | null;
  // Steps that failed, for GitHub Actions jobs that failed. Not available for
  // other apps’ checks, or without `actions: read` permission.
  failedSteps?: FailedStep[];
}

// The PR’s checks, or why they couldn’t be fetched (e.g. the token lacks
// `checks: read`) — which shouldn’t be mistaken for there being no checks.
export type ChecksData = { runs: CheckRun[] } | { unavailable: string };

export interface PRData {
  pull: PullRequest;
  files: ChangedFile[];
  commits: Commit[];
  topComments: TruncatedCommentList<IssueComment>;
  reviews: Review[];
  reviewThreads: ReviewThread[];
  // Optional because older recorded fixtures predate it, and because it can be
  // turned off.
  checks?: ChecksData;
}
