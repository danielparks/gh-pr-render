#!/usr/bin/env node
import { spawnSync } from "child_process";

import { Command, InvalidArgumentError } from "commander";

import metadata from "../package.json" with { type: "json" };
import {
  createClient,
  describeAccessError,
  fetchConversation,
  fetchPRData,
  fetchSingleThread,
} from "./fetch.js";
import {
  DEFAULT_BODY_LINE_LIMIT,
  DEFAULT_COMMENT_HEAD_LIMIT,
  DEFAULT_COMMENT_TAIL_LIMIT,
  DEFAULT_DIFF_HUNK_LIMIT,
  MAX_PAGE_SIZE,
} from "./limits.js";
import {
  renderConversation,
  renderPR,
  renderSingleThread,
  type RenderOptions,
} from "./render.js";

function fail(message: string): never {
  if (process.env.GITHUB_ACTIONS === "true") {
    console.error(`::error::${message}`);
  } else {
    console.error(`Error: ${message}`);
  }
  process.exit(1);
}

function handleError(error: unknown, prContext?: string): never {
  const access = describeAccessError(error);
  if (access !== undefined) {
    fail(prContext === undefined ? access : `${prContext}: ${access}`);
  }
  if (process.env.GITHUB_ACTIONS === "true") {
    fail(error instanceof Error ? error.message : String(error));
  } else {
    throw error;
  }
}

function parseIntArg(min: number, max: number) {
  return (value: string): number => {
    const parsed = parseInt(value, 10);
    if (isNaN(parsed) || parsed < min || parsed > max) {
      throw new InvalidArgumentError(
        `"${value}" is not a valid integer >= ${min} and <= ${max}`,
      );
    }
    return parsed;
  };
}

// Currently the best way to check for a JJ repo is to verify that `jj root`
// standard error output doesn’t contain this phrase.
const JJ_NOT_A_REPO = "There is no jj repo in";

/**
 * Check whether the current directory is inside a `jj` repo.
 *
 * `jj root` is a cheap, local call, so it's worth using as a pre-flight
 * check: it lets us tell "jj isn't installed" and "this isn't a jj repo"
 * (both routine, silently skipped) apart from a genuine `jj` error (which is
 * worth surfacing, since it means something unexpected happened in a repo
 * that does have jj).
 */
function isJjRepo(): boolean {
  const { signal, status, stderr, error } = spawnSync("jj", ["root"], {
    encoding: "utf8",
    stdio: ["ignore", "ignore", "pipe"],
  });

  if (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      console.error(`Failed to run "jj root": ${error.message}`);
    }
    return false;
  }

  if (status === 0) {
    return true;
  }

  if (!stderr.includes(JJ_NOT_A_REPO)) {
    if (stderr.trim()) {
      console.error(`"jj root" failed: ${stderr.trim()}`);
    } else if (signal) {
      console.error(`"jj root" killed by signal ${signal}`);
    } else if (status) {
      console.error(`"jj root" failed with exit code ${status}`);
    } else {
      console.error(`"jj root" failed for unknown reason`);
    }
  }
  return false;
}

function detectJjBookmarks(): string[] {
  if (!isJjRepo()) {
    return [];
  }

  const { status, stdout, stderr } = spawnSync(
    "jj",
    [
      "log",
      "-r",
      "latest(~empty() & ::@)",
      "-GT",
      `bookmarks
        .filter(|b| b.remote() != "git")
        .map(|b| b.name())
        .join("\n")`,
    ],
    {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  if (status !== 0) {
    console.error(`"jj log" failed: ${stderr.trim() || `exit code ${status}`}`);
    return [];
  }

  return [...new Set(stdout.split("\n").filter(Boolean))];
}

// prRef can be a branch name, a PR number, or nothing to use local bookmarks
function detectRepoAndPr(prRef?: string): [string, number] {
  let prSuffix: string[] = [];
  if (prRef) {
    prSuffix = [prRef];
  } else {
    const bookmarks = detectJjBookmarks();
    if (bookmarks.length > 1) {
      fail(
        "Multiple jj bookmarks found. Specify which to render:\n\n  " +
          bookmarks.join("\n  ") +
          "\n\nTry gh-pr-render <bookmark>",
      );
    } else {
      // Either 0 or 1 bookmark. 0 bookmarks will fall back to git. (Usually
      // jj repos are collocated with git.)
      prSuffix = bookmarks;
    }
  }

  const { status, stdout, stderr } = spawnSync(
    "gh",
    ["pr", "view", "--json", "url", "--jq", ".url", ...prSuffix],
    {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    },
  );

  if (status === null) {
    fail("gh pr view killed by signal");
  } else if (status !== 0) {
    fail(
      (stderr.trim() || "gh pr view failed with no output") +
        (prRef === undefined
          ? "\n\nTry: gh-pr-render <branch | pr-number | url>"
          : ""),
    );
  }

  const repoPr = parsePrUrl(stdout.trim());
  if (!repoPr) {
    fail(`Unexpected output from "gh pr view": "${stdout.trim()}"`);
  }
  return repoPr;
}

// Resolves the `[repo-or-pr] [pr]` argument pair shared by the default command
// and `conversation` to a repository and PR number.
function resolvePrArgs(
  repoOrPr: string | undefined,
  prArg: string | undefined,
): [string, number] {
  if (repoOrPr === undefined) {
    // No arguments.
    return detectRepoAndPr();
  }

  if (prArg === undefined) {
    // One argument.
    const match = parsePrUrl(repoOrPr);
    if (match) {
      return match;
    }

    return detectRepoAndPr(repoOrPr);
  }

  // Two arguments.
  if (!/^[a-zA-Z0-9_-]+\/[a-zA-Z0-9_-]+$/.test(repoOrPr)) {
    fail(`"${repoOrPr}" is not a valid GitHub username/repo`);
  }

  const prNumber = parseInt(prArg, 10);
  if (isNaN(prNumber) || prNumber <= 0) {
    fail(`"${prArg}" is not a valid PR number`);
  }

  return [repoOrPr, prNumber];
}

function parsePrUrl(url: string): [string, number] | undefined {
  const match = url.match(/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/);
  if (match) {
    return [match[1]!, parseInt(match[2]!, 10)];
  }
  return undefined;
}

const program = new Command()
  .name(metadata.name)
  .version(metadata.version)
  .description(metadata.description)
  // Without this, options shared with a subcommand (e.g. --include-minimized)
  // are consumed by the top-level command even when given after the
  // subcommand name, so the subcommand never sees them.
  .enablePositionalOptions()
  .configureOutput({
    outputError:
      process.env.GITHUB_ACTIONS === "true"
        ? (str, write) => write(`::error::${str.replace(/^error:\s*/i, "")}`)
        : (str, write) => write(str),
  })
  .argument(
    "[repo-or-pr]",
    "GitHub PR URL, repository (owner/repo), branch name, or PR number; " +
      "detected from the current branch if omitted",
  )
  .argument("[pr]", "PR number when first argument is a repository")
  .option(
    "--include-minimized",
    "include minimized comments (marked with reason)",
    false,
  )
  .option("--no-files", "omit the changed-files list")
  .option("--no-commits", "omit the commit list")
  .option("--no-checks", "omit the status of the PR’s checks")
  .option("--timings", "print request timings to stderr", false)
  .option(
    "--comment-head-limit <n>",
    "comments to show at the start of a long comment list",
    parseIntArg(0, MAX_PAGE_SIZE),
    DEFAULT_COMMENT_HEAD_LIMIT,
  )
  .option(
    "--comment-tail-limit <n>",
    "comments to show at the end of a long comment list",
    parseIntArg(0, MAX_PAGE_SIZE),
    DEFAULT_COMMENT_TAIL_LIMIT,
  )
  .option(
    "--diff-hunk-limit <n>",
    "max lines of diff to show above each inline comment (0 for no limit)",
    parseIntArg(0, Number.MAX_SAFE_INTEGER),
    DEFAULT_DIFF_HUNK_LIMIT,
  )
  .option(
    "--body-line-limit <n>",
    "max lines of each comment body to show (0 for no limit)",
    parseIntArg(0, Number.MAX_SAFE_INTEGER),
    DEFAULT_BODY_LINE_LIMIT,
  )
  .option(
    "--no-collapse-resolved",
    "show resolved inline comment threads in full",
  )
  .action(
    async (
      repoOrPr: string | undefined,
      prArg: string | undefined,
      opts: {
        includeMinimized: boolean;
        files: boolean;
        commits: boolean;
        checks: boolean;
        timings: boolean;
        commentHeadLimit: number;
        commentTailLimit: number;
        diffHunkLimit: number;
        bodyLineLimit: number;
        collapseResolved: boolean;
      },
    ) => {
      const [repo, prNumber] = resolvePrArgs(repoOrPr, prArg);
      const prContext = `PR #${prNumber} in ${repo}`;
      try {
        const data = await fetchPRData(createClient(), repo, prNumber, {
          timings: opts.timings,
          checks: opts.checks,
          commentHeadLimit: opts.commentHeadLimit,
          commentTailLimit: opts.commentTailLimit,
        });
        const renderOptions: RenderOptions = {
          includeMinimized: opts.includeMinimized,
          includeFiles: opts.files,
          includeCommits: opts.commits,
          includeChecks: opts.checks,
          commentHeadLimit: opts.commentHeadLimit,
          commentTailLimit: opts.commentTailLimit,
          diffHunkLimit: opts.diffHunkLimit,
          bodyLineLimit: opts.bodyLineLimit,
          collapseResolved: opts.collapseResolved,
        };
        process.stdout.write(renderPR(data, renderOptions));
      } catch (error) {
        handleError(error, prContext);
      }
    },
  );

program
  .command("conversation [repo-or-pr] [pr]")
  .description(
    "Fetch and display all top-level comments and reviews on a PR, in full, " +
      "including those omitted or cut short in `gh-pr-render` output. " +
      "Takes the same PR arguments as `gh-pr-render`.",
  )
  .option(
    "--include-minimized",
    "include minimized comments (marked with reason)",
    false,
  )
  .action(
    async (
      repoOrPr: string | undefined,
      prArg: string | undefined,
      opts: { includeMinimized: boolean },
    ) => {
      const [repo, prNumber] = resolvePrArgs(repoOrPr, prArg);
      const prContext = `PR #${prNumber} in ${repo}`;
      try {
        const data = await fetchConversation(createClient(), repo, prNumber);
        process.stdout.write(renderConversation(data, opts.includeMinimized));
      } catch (error) {
        handleError(error, prContext);
      }
    },
  );

program
  .command("thread <thread-id>")
  .description(
    "Fetch and display all comments in a single review thread. " +
      "Pass the thread ID shown in `gh-pr-render` output (e.g. RT_kwDO...).",
  )
  .option(
    "--include-minimized",
    "include minimized comments (marked with reason)",
    false,
  )
  .option(
    "--diff-hunk-limit <n>",
    "max lines of diff to show above the comment (0 for no limit)",
    parseIntArg(0, Number.MAX_SAFE_INTEGER),
    DEFAULT_DIFF_HUNK_LIMIT,
  )
  .action(
    async (
      threadId: string,
      opts: { includeMinimized: boolean; diffHunkLimit: number },
    ) => {
      try {
        const data = await fetchSingleThread(createClient(), threadId);
        process.stdout.write(
          renderSingleThread(
            data.thread,
            data.pullRequest,
            opts.includeMinimized,
            opts.diffHunkLimit,
          ),
        );
      } catch (error) {
        handleError(error, `Thread ${threadId}`);
      }
    },
  );

program.parse();
