import { execFile, execFileSync } from "child_process";
import { promisify } from "util";

import { graphql } from "@octokit/graphql";

import {
  DEFAULT_COMMENT_HEAD_LIMIT,
  DEFAULT_COMMENT_TAIL_LIMIT,
  MAX_PAGE_SIZE,
} from "./limits.js";
import type {
  ConversationData,
  ChangedFile,
  CheckRun,
  ChecksData,
  Commit,
  FailedStep,
  IssueComment,
  PRData,
  PullRequest,
  PullRequestRef,
  ReactionGroup,
  Review,
  ReviewThread,
  SingleThreadData,
  ThreadComment,
  TruncatedCommentList,
} from "./types.js";

const execFileAsync = promisify(execFile);

// Number of reactors to fetch (by login) per reaction emoji. GitHub returns
// reactors as a `Reactor` union (User | Bot | Organization | Mannequin);
// `... on Actor` picks up `login` from whichever concrete type it is.
const REACTOR_LIMIT = 5;
const REACTIONS_FIELDS = `
  reactionGroups {
    content
    reactors(first: ${REACTOR_LIMIT}) {
      totalCount
      nodes {
        ... on Actor {
          login
        }
      }
    }
  }
`;

function getAuthToken(): string {
  return (
    process.env["GH_TOKEN"] ??
    process.env["GITHUB_TOKEN"] ??
    execFileSync("gh", ["auth", "token"], { encoding: "utf8" }).trim()
  );
}

/** A `gh api` call failed with an HTTP error status. */
export class GhApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "GhApiError";
  }
}

/**
 * Describe a 404/403/401 failure from GitHub in a friendly way, or return
 * `undefined` if `error` is something else.
 */
export function describeAccessError(error: unknown): string | undefined {
  if (error instanceof GhApiError) {
    if (error.status === 404) return "Not found";
    if (error.status === 403 || error.status === 401)
      return "Permission denied";
  }
  // GraphQL reports a missing PR as a NOT_FOUND error rather than HTTP 404.
  const errors = (error as { errors?: { type?: string }[] } | null)?.errors;
  if (Array.isArray(errors)) {
    if (errors.some((e) => e.type === "NOT_FOUND")) return "Not found";
    if (errors.some((e) => e.type === "FORBIDDEN")) return "Permission denied";
  }
  return undefined;
}

async function ghApi(endpoint: string): Promise<unknown> {
  try {
    const { stdout } = await execFileAsync("gh", ["api", endpoint], {
      maxBuffer: 10 * 1024 * 1024,
    });
    return JSON.parse(stdout);
  } catch (error) {
    const stderr = (error as { stderr?: unknown }).stderr;
    const match =
      typeof stderr === "string" ? /\(HTTP (\d{3})\)/.exec(stderr) : null;
    if (match?.[1] !== undefined) {
      throw new GhApiError(
        `gh api ${endpoint}: ${(stderr as string).trim()}`,
        parseInt(match[1], 10),
        { cause: error },
      );
    }
    throw error;
  }
}

async function ghApiArray(endpoint: string): Promise<unknown[]> {
  const results: unknown[] = [];
  let page = 1;
  const sep = endpoint.includes("?") ? "&" : "?";
  while (true) {
    const items = (await ghApi(
      `${endpoint}${sep}per_page=100&page=${page}`,
    )) as unknown[];
    results.push(...items);
    if (items.length < 100) break;
    page++;
  }
  return results;
}

interface RawCheckRun {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  html_url: string | null;
  details_url: string | null;
  app: { slug: string } | null;
}

interface RawJob {
  steps?: { number: number; name: string; conclusion: string | null }[];
}

// Conclusions of check runs that have steps worth listing. A step of a
// timed-out job is reported as cancelled.
const FAILED_CONCLUSIONS = new Set(["failure", "timed_out"]);
const FAILED_STEP_CONCLUSIONS = new Set(["failure", "timed_out", "cancelled"]);

/**
 * Look up which steps of a GitHub Actions job failed.
 *
 * This needs only `actions: read`. Returns undefined if the job can’t be read,
 * since the check itself is still worth reporting without it.
 */
async function fetchFailedSteps(
  repo: string,
  jobId: number,
): Promise<FailedStep[] | undefined> {
  try {
    const job = (await ghApi(`repos/${repo}/actions/jobs/${jobId}`)) as RawJob;
    return (job.steps ?? [])
      .filter(
        (step) =>
          step.conclusion !== null &&
          FAILED_STEP_CONCLUSIONS.has(step.conclusion),
      )
      .map(({ number, name }) => ({ number, name }));
  } catch (error) {
    if (error instanceof GhApiError) return undefined;
    throw error;
  }
}

interface WorkflowRun {
  name: string | undefined;
  event: string;
  headBranch: string | null;
}

/**
 * Get the workflow runs on a specific sha, by run ID.
 *
 * This gives a job its workflow’s name, so it can be named like GitHub does:
 * “CI / Checks”, and says what triggered it. This needs `actions: read`;
 * without it the map is empty.
 */
async function fetchWorkflowRuns(
  repo: string,
  sha: string,
): Promise<Map<number, WorkflowRun>> {
  const runs = new Map<number, WorkflowRun>();
  try {
    for (let page = 1; ; page++) {
      const response = (await ghApi(
        `repos/${repo}/actions/runs?head_sha=${sha}&per_page=100&page=${page}`,
      )) as {
        workflow_runs: {
          id: number;
          name?: string | null;
          event: string;
          head_branch: string | null;
        }[];
      };
      for (const run of response.workflow_runs) {
        runs.set(run.id, {
          name: run.name || undefined,
          event: run.event,
          headBranch: run.head_branch,
        });
      }
      if (response.workflow_runs.length < 100) break;
    }
  } catch (error) {
    if (!(error instanceof GhApiError)) throw error;
  }
  return runs;
}

// Events that run on a PR’s own commit even when the run is on the base
// branch’s name (a fork’s `main`, say).
const PR_EVENTS = new Set(["pull_request", "pull_request_target"]);

/**
 * Is this a workflow run that happened because the PR was merged, rather than
 * as a check on the PR?
 *
 * Once a PR is merged (or fast-forwarded or rebased), its head commit is on the
 * base branch, so pushes, schedules, etc. there run on the same commit and show
 * up in its check runs.
 */
export function isBaseBranchRun(run: WorkflowRun, baseRef: string): boolean {
  return run.headBranch === baseRef && !PR_EVENTS.has(run.event);
}

/**
 * Fetch latest check runs and any failed steps for a sha.
 *
 * Check runs need `checks: read`, which the token might not have; that is
 * reported in the result rather than failing the whole render.
 */
export async function fetchChecks(
  repo: string,
  sha: string,
  baseRef: string,
): Promise<ChecksData> {
  const raw: RawCheckRun[] = [];
  try {
    for (let page = 1; ; page++) {
      const response = (await ghApi(
        `repos/${repo}/commits/${sha}/check-runs?filter=all&per_page=100&page=${page}`,
      )) as { check_runs: RawCheckRun[] };
      raw.push(...response.check_runs);
      if (response.check_runs.length < 100) break;
    }
  } catch (error) {
    if (error instanceof GhApiError) {
      return { unavailable: describeAccessError(error) ?? error.message };
    }
    throw error;
  }

  const workflowRuns = await fetchWorkflowRuns(repo, sha);

  // Every attempt of a job is a separate check run, and the same commit can have
  // runs that aren’t checks on the PR. Keep the latest attempt (highest ID) of
  // each job of each workflow run, without those.
  const latest = new Map<string, RawCheckRun & { runId?: string }>();
  for (const run of raw) {
    // An Actions job’s URL is .../actions/runs/<run id>/job/<job id>.
    const runId = /\/actions\/runs\/(\d+)\//.exec(run.html_url ?? "")?.[1];
    const workflowRun =
      runId === undefined ? undefined : workflowRuns.get(Number(runId));
    if (workflowRun && isBaseBranchRun(workflowRun, baseRef)) continue;

    // Checks that aren’t from Actions have no run ID, so they’re keyed by app
    // instead. An app without a slug falls back to "", so two such apps’ checks
    // with the same name are treated as retries of each other, and all but the
    // latest are dropped. That should be vanishingly rare.
    const key = `${runId ?? run.app?.slug ?? ""}/${run.name}`;
    if ((latest.get(key)?.id ?? 0) < run.id) {
      latest.set(key, runId === undefined ? run : { ...run, runId });
    }
  }

  const runs = await Promise.all(
    [...latest.values()].map(async (run): Promise<CheckRun> => {
      const workflow =
        run.runId === undefined
          ? undefined
          : workflowRuns.get(Number(run.runId))?.name;
      const result: CheckRun = {
        ...(run.runId !== undefined &&
          run.runId === process.env["GITHUB_RUN_ID"] && {
            thisRun: true as const,
          }),
        id: run.id,
        name: workflow === undefined ? run.name : `${workflow} / ${run.name}`,
        status: run.status,
        conclusion: run.conclusion,
        url: run.html_url ?? run.details_url,
      };
      if (
        run.app?.slug === "github-actions" &&
        run.conclusion !== null &&
        FAILED_CONCLUSIONS.has(run.conclusion)
      ) {
        // The ID of an Actions job’s check run is the ID of the job.
        const failedSteps = await fetchFailedSteps(repo, run.id);
        if (failedSteps !== undefined) result.failedSteps = failedSteps;
      }
      return result;
    }),
  );
  return { runs };
}

const ISSUE_COMMENT_FIELDS = `
  databaseId
  author { login }
  body
  createdAt
  isMinimized
  minimizedReason
  ${REACTIONS_FIELDS}
`;

// Fetches head and tail slices of the PR's top-level comments directly, via
// aliased `first`/`last` connection arguments, rather than paginating
// through the whole list — a PR with hundreds of comments only costs
// head + tail of them, not all of them.
const TOP_COMMENTS_QUERY = `
  query PullRequestComments($owner: String!, $repo: String!, $number: Int!, $head: Int!, $tail: Int!) {
    repository(owner: $owner, name: $repo) {
      pullRequest(number: $number) {
        ${REACTIONS_FIELDS}
        headComments: comments(first: $head) {
          totalCount
          nodes { ${ISSUE_COMMENT_FIELDS} }
        }
        tailComments: comments(last: $tail) {
          nodes { ${ISSUE_COMMENT_FIELDS} }
        }
      }
    }
  }
`;

// Shape shared by every GraphQL response that fetches a comment connection as
// aliased headComments/tailComments (see toTruncatedCommentList).
interface RawTruncatedComments<T> {
  headComments: { totalCount: number; nodes: T[] };
  tailComments: { nodes: T[] };
}

function toTruncatedCommentList<T>(
  raw: RawTruncatedComments<T>,
): TruncatedCommentList<T> {
  return {
    totalCount: raw.headComments.totalCount,
    nodes: raw.headComments.nodes,
    tailNodes: raw.tailComments.nodes,
  };
}

interface TopCommentsResult {
  repository: {
    pullRequest: {
      reactionGroups: ReactionGroup[];
    } & RawTruncatedComments<IssueComment>;
  };
}

const THREAD_FIELDS = `
  id
  isResolved
  isOutdated
  path
  line
  startLine
  originalLine
  originalStartLine
  diffSide
  startDiffSide
`;

const THREAD_COMMENT_FIELDS = `
  databaseId
  author { login }
  body
  createdAt
  isMinimized
  minimizedReason
  diffHunk
  ${REACTIONS_FIELDS}
`;

// The thread list itself is always fetched in full (it isn't subject to
// head/tail truncation — see limits.ts), but each thread's comments are
// fetched as head/tail slices the same way top-level comments are, via
// aliased `first`/`last` arguments.
const REVIEW_THREADS_QUERY = `
  query PullRequestThreads($owner: String!, $repo: String!, $number: Int!, $cursor: String, $head: Int!, $tail: Int!) {
    repository(owner: $owner, name: $repo) {
      pullRequest(number: $number) {
        reviewThreads(first: 100, after: $cursor) {
          pageInfo { hasNextPage endCursor }
          nodes {
            ${THREAD_FIELDS}
            headComments: comments(first: $head) {
              totalCount
              nodes { ${THREAD_COMMENT_FIELDS} }
            }
            tailComments: comments(last: $tail) {
              nodes { ${THREAD_COMMENT_FIELDS} }
            }
          }
        }
      }
    }
  }
`;

// Shape of a review thread as returned directly by REVIEW_THREADS_QUERY.
interface RawReviewThread
  extends Omit<ReviewThread, "comments">, RawTruncatedComments<ThreadComment> {}

interface ReviewThreadsResult {
  repository: {
    pullRequest: {
      reviewThreads: {
        pageInfo: { hasNextPage: boolean; endCursor: string | null };
        nodes: RawReviewThread[];
      };
    };
  };
}

export interface TopCommentsFetch {
  comments: TruncatedCommentList<IssueComment>;
  // Only the PR itself has just one set of reactions (unlike per-comment
  // reactions), so this is read once off the head-comments query.
  pullReactionGroups: ReactionGroup[];
}

export async function fetchTopComments(
  client: typeof graphql,
  owner: string,
  repo: string,
  number: number,
  commentHeadLimit: number,
  commentTailLimit: number,
): Promise<TopCommentsFetch> {
  const result = await client<TopCommentsResult>(TOP_COMMENTS_QUERY, {
    owner,
    repo,
    number,
    head: Math.min(commentHeadLimit, MAX_PAGE_SIZE),
    tail: Math.min(commentTailLimit, MAX_PAGE_SIZE),
  });
  const pullRequest = result.repository.pullRequest;

  return {
    comments: toTruncatedCommentList(pullRequest),
    pullReactionGroups: pullRequest.reactionGroups,
  };
}

const CONVERSATION_COMMENTS_QUERY = `
  query ConversationComments($owner: String!, $repo: String!, $number: Int!, $cursor: String) {
    repository(owner: $owner, name: $repo) {
      pullRequest(number: $number) {
        number
        url
        createdAt
        comments(first: ${MAX_PAGE_SIZE}, after: $cursor) {
          pageInfo { hasNextPage endCursor }
          nodes { ${ISSUE_COMMENT_FIELDS} }
        }
      }
    }
  }
`;

interface ConversationCommentsResult {
  repository: {
    pullRequest: PullRequestRef & {
      comments: {
        pageInfo: { hasNextPage: boolean; endCursor: string | null };
        nodes: IssueComment[];
      };
    };
  };
}

// Fetches the PR's overall reviews (not the inline comments in them).
function fetchReviews(repo: string, number: number): Promise<Review[]> {
  return ghApiArray(`repos/${repo}/pulls/${number}/reviews`) as Promise<
    Review[]
  >;
}

// Fetches every top-level comment on the PR, paginating as needed.
export async function fetchAllTopComments(
  client: typeof graphql,
  repo: string,
  number: number,
): Promise<Pick<ConversationData, "comments" | "pullRequest">> {
  const [owner, repoName] = splitRepo(repo);
  const comments: IssueComment[] = [];
  let cursor: string | null = null;
  let pullRequest: PullRequestRef | undefined;

  while (true) {
    const result: ConversationCommentsResult =
      await client<ConversationCommentsResult>(CONVERSATION_COMMENTS_QUERY, {
        owner,
        repo: repoName,
        number,
        cursor,
      });
    const { comments: connection, ...ref } = result.repository.pullRequest;
    pullRequest ??= ref;
    comments.push(...connection.nodes);
    if (!connection.pageInfo.hasNextPage) break;
    cursor = connection.pageInfo.endCursor;
  }

  return { comments, pullRequest };
}

// Fetches every top-level comment and review on the PR. Used by the
// `conversation` subcommand to show what the head/tail truncation in the full
// PR output omits.
export async function fetchConversation(
  client: typeof graphql,
  repo: string,
  number: number,
): Promise<ConversationData> {
  const [{ comments, pullRequest }, reviews] = await Promise.all([
    fetchAllTopComments(client, repo, number),
    fetchReviews(repo, number),
  ]);
  return { comments, reviews, pullRequest };
}

export async function fetchReviewThreads(
  client: typeof graphql,
  owner: string,
  repo: string,
  number: number,
  commentHeadLimit: number,
  commentTailLimit: number,
): Promise<ReviewThread[]> {
  const rawThreads: RawReviewThread[] = [];
  let cursor: string | null = null;

  while (true) {
    const result: ReviewThreadsResult = await client<ReviewThreadsResult>(
      REVIEW_THREADS_QUERY,
      {
        owner,
        repo,
        number,
        cursor,
        // Ensure we always get the first comment so that the thread can be
        // placed correctly in the timeline.
        head: Math.max(Math.min(commentHeadLimit, MAX_PAGE_SIZE), 1),
        tail: Math.min(commentTailLimit, MAX_PAGE_SIZE),
      },
    );
    const connection: ReviewThreadsResult["repository"]["pullRequest"]["reviewThreads"] =
      result.repository.pullRequest.reviewThreads;
    rawThreads.push(...connection.nodes);
    if (!connection.pageInfo.hasNextPage) break;
    cursor = connection.pageInfo.endCursor;
  }

  return rawThreads.map(({ headComments, tailComments, ...thread }) => ({
    ...thread,
    comments: toTruncatedCommentList({ headComments, tailComments }),
  }));
}

const SINGLE_THREAD_QUERY = `
  query SingleReviewThread($id: ID!, $cursor: String) {
    node(id: $id) {
      ... on PullRequestReviewThread {
        ${THREAD_FIELDS}
        pullRequest {
          number
          url
          createdAt
        }
        comments(first: ${MAX_PAGE_SIZE}, after: $cursor) {
          pageInfo { hasNextPage endCursor }
          totalCount
          nodes { ${THREAD_COMMENT_FIELDS} }
        }
      }
    }
  }
`;

interface SingleThreadNode extends Omit<ReviewThread, "comments"> {
  pullRequest: PullRequestRef;
  comments: {
    pageInfo: { hasNextPage: boolean; endCursor: string | null };
    totalCount: number;
    nodes: ThreadComment[];
  };
}

interface SingleThreadNodeResult {
  node: SingleThreadNode | null;
}

export function createClient(): typeof graphql {
  return graphql.defaults({
    headers: { authorization: `token ${getAuthToken()}` },
  });
}

export async function fetchSingleThread(
  client: typeof graphql,
  threadId: string,
): Promise<SingleThreadData> {
  const firstResult = await client<SingleThreadNodeResult>(
    SINGLE_THREAD_QUERY,
    { id: threadId, cursor: null },
  );
  const firstNode = firstResult.node;
  if (!firstNode) throw new GhApiError(`Thread not found: ${threadId}`, 404);

  const allComments: ThreadComment[] = [...firstNode.comments.nodes];
  let { hasNextPage, endCursor } = firstNode.comments.pageInfo;

  while (hasNextPage && endCursor !== null) {
    const result = await client<SingleThreadNodeResult>(SINGLE_THREAD_QUERY, {
      id: threadId,
      cursor: endCursor,
    });
    const node = result.node;
    if (!node) throw new Error(`Thread ${threadId} disappeared mid-pagination`);
    allComments.push(...node.comments.nodes);
    ({ hasNextPage, endCursor } = node.comments.pageInfo);
  }

  const { pullRequest, comments, ...threadFields } = firstNode;
  return {
    thread: {
      ...threadFields,
      comments: {
        totalCount: comments.totalCount,
        nodes: allComments,
        tailNodes: [],
      },
    },
    pullRequest,
  };
}

export interface FetchOptions {
  timings: boolean;
  // How many comments to fetch at the start/end of a comment list, for both
  // top-level PR comments and each review thread's comments. Should match
  // whatever render.ts will be asked to display (see RenderOptions) — a
  // smaller fetch than that just yields a shorter head/tail than requested.
  commentHeadLimit: number;
  commentTailLimit: number;
  // Fetch the status of the PR’s checks. Defaults to true.
  checks?: boolean;
}

function splitRepo(repo: string): [string, string] {
  const slash = repo.indexOf("/");
  if (slash === -1)
    throw new Error(
      `Invalid repository format: "${repo}" (expected owner/repo)`,
    );
  return [repo.slice(0, slash), repo.slice(slash + 1)];
}

function timed<T>(fn: () => Promise<T>): Promise<[T, number]> {
  const t = performance.now();
  return fn().then((r) => [r, performance.now() - t]);
}

export async function fetchPRData(
  client: typeof graphql,
  repo: string,
  prNumber: number,
  options: FetchOptions = {
    timings: false,
    commentHeadLimit: DEFAULT_COMMENT_HEAD_LIMIT,
    commentTailLimit: DEFAULT_COMMENT_TAIL_LIMIT,
  },
): Promise<PRData> {
  const totalStart = performance.now();

  const [owner, repoName] = splitRepo(repo);

  const base = `repos/${repo}`;

  const pullPromise = timed(
    () =>
      ghApi(`${base}/pulls/${prNumber}`) as Promise<
        Omit<PullRequest, "reactionGroups">
      >,
  );

  const [
    [{ comments: topComments, pullReactionGroups }, topCommentsMs],
    [reviewThreads, reviewThreadsMs],
    [restPull, pullMs],
    checksResult,
    [files, filesMs],
    [commits, commitsMs],
    [reviews, reviewsMs],
  ] = await Promise.all([
    timed(() =>
      fetchTopComments(
        client,
        owner,
        repoName,
        prNumber,
        options.commentHeadLimit,
        options.commentTailLimit,
      ),
    ),
    timed(() =>
      fetchReviewThreads(
        client,
        owner,
        repoName,
        prNumber,
        options.commentHeadLimit,
        options.commentTailLimit,
      ),
    ),
    pullPromise,
    // The checks are on the head commit, so this has to wait for the PR.
    pullPromise.then(([pull]) =>
      options.checks === false
        ? undefined
        : timed(() => fetchChecks(repo, pull.head.sha, pull.base.ref)),
    ),
    timed(
      () =>
        ghApiArray(`${base}/pulls/${prNumber}/files`) as Promise<ChangedFile[]>,
    ),
    timed(
      () =>
        ghApiArray(`${base}/pulls/${prNumber}/commits`) as Promise<Commit[]>,
    ),
    timed(() => fetchReviews(repo, prNumber)),
  ]);

  const pull: PullRequest = { ...restPull, reactionGroups: pullReactionGroups };
  const [checks, checksMs] = checksResult ?? [undefined, 0];

  const totalMs = performance.now() - totalStart;

  if (options.timings) {
    const rows: [string, number][] = [
      ["top-level comments (graphql)", topCommentsMs],
      ["review threads (graphql)", reviewThreadsMs],
      ["pr metadata (REST)", pullMs],
      ["checks (REST)", checksMs],
      ["changed files (REST)", filesMs],
      ["commits (REST)", commitsMs],
      ["reviews (REST)", reviewsMs],
      ["total", totalMs],
    ];
    const labelWidth = Math.max(...rows.map(([l]) => l.length));
    const lines = rows
      .map(
        ([label, ms]) => `  ${label.padEnd(labelWidth)}  ${Math.round(ms)}ms`,
      )
      .join("\n");
    process.stderr.write(`timings:\n${lines}\n`);
  }

  return {
    pull,
    files,
    commits,
    reviews,
    topComments,
    reviewThreads,
    ...(checks && { checks }),
  };
}
