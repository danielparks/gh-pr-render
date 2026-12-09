# Change log

All notable changes to this project will be documented in this file.

## Unreleased

- Added a `## Checks` section listing the status of the PR’s checks on its head commit. Checks are named like GitHub does, e.g. “CI / Checks”. Checks that aren’t passing get a link to the log, and failed GitHub Actions jobs list their failed steps by name; passing and skipped checks are just named, separately. Needs `checks: read` (and `actions: read` for the failed steps and workflow names), and reports it if they’re missing. Omit with `--no-checks`. Jobs from the workflow run `gh-pr-render` is running in are marked “(this workflow run)”. Only checks on the PR are listed, not workflow runs on the base branch after a merge.

## Release 0.8.0 (2026-11-28)

- Top-level comments and overall reviews are now one chronological list, as in the GitHub UI, and are truncated together: by default the first 20 and last 20 are shown, with an “N comments and reviews omitted” marker between. Previously reviews were always shown in full. Each reviewer’s latest approval or change request is kept even when it falls in the omitted part, so the PR’s status is never hidden.
- Added `conversation` subcommand to render every top-level comment and review on a PR, in full. The omitted marker names it.
- Cap each top-level comment, review, and inline comment body at 50 lines, with a `… N more lines omitted` note saying how to see the whole thing. Configure with `--body-line-limit <n>` (0 for no limit). The PR description is not capped.
- Collapse resolved inline threads to their location, the first line of their first comment, and a pointer to `thread`. Unresolved threads are shown in full even if outdated. Use `--no-collapse-resolved` to show resolved threads in full.
- Fixed `thread` ignoring `--include-minimized` and `--diff-hunk-limit` when given after the subcommand name.
- Added human-friendly error messages when the PR couldn’t be found or accessed.

## Release 0.7.0 (2026-11-18)

- Cap the diff hunk shown above each inline comment thread at 10 lines, with a `… N more lines above` note when lines are cut. The commented line range is never cut. Configure with `--diff-hunk-limit <n>` (0 for no limit), which `thread` also accepts.
- Never show the diff hunk’s `@@` header; it was only sometimes present and wrong once trimmed.
- Show the full line range for multi-line inline comments (`lines 4–9`), the original lines for outdated threads, and mark comments on the old side of the diff.

## Release 0.6.0 (2026-08-26)

I will no longer include notes in the CHANGELOG for security updates for dev dependencies that don’t affect the published package.

- Display errors with “::error::” prefix when `$GITHUB_ACTIONS` is “true”.
- Attempt to detect the relevant PR based on branch name if not specified on the command line. Supports `git` and [`jj`] repos.
- Detect PR with `gh` to handle forks correctly.
- Accept branch name for PR specification.

[`jj`]: https://www.jj-vcs.dev/

## Release 0.5.0 (2026-07-23)

### Security

- Minor: updated transitive dev dependency [brace-expansion] to avoid denial of service vulnerability ([GHSA-3jxr-9vmj-r5cp]). Realistically this could not have been exploited, since it was only used by eslint.

[brace-expansion]: https://www.npmjs.com/package/brace-expansion
[GHSA-3jxr-9vmj-r5cp]: https://github.com/advisories/GHSA-3jxr-9vmj-r5cp

### Changes

- Added configurable limits to the number of comments displayed at the top level and in each thread. By default 20 of the first comments are shown, then a marker if there are comments hidden, and then 20 of the last comments. One notable downside is that it is no longer possible to display more than 200 top-level comments (100 in the head, 100 in the tail). Thread comments can be viewed with the new `thread` subcommand.
- Added `thread` subcommand to just render the entirety of a single inline comment thread.
- Added when and how a PR was closed (merged vs. closed without merging) to PR rendering.
- Added requested reviewers (team and user), assignees, draft status, and milestone to PR rendering.
- Added a `## Commits` list (short sha, subject, author) to PR rendering.
- Added `--no-files` and `--no-commits` options to omit the changed-files and commits lists, respectively.
- Renamed "Diff comment" to "Inline comment" in rendered output.
- Added the review thread ID to each inline comment's header, needed to resolve a thread (as opposed to a comment's `databaseId`, which only supports replying).

## Release 0.4.0 (2026-07-17)

- Updated to render PR descriptions and comments with blockquotes to ensure a distinction between content and structure.
- Added emoji reactions to comments and PRs.
- Added PR labels.
- Added ID to all comments to make it easy for Claude to update them.
- Added `snapshots/` directory with example output.
- Added `--version` option to display gh-pr-render version.
- Fixed release process; version 0.3.0 was actually just a copy of 0.2.0.
- Used metadata from package in `--help` to ensure consistency.
- Set minimum Node version in `package.json`: 20.18.3.

## Release 0.3.0 (2026-07-14)

_Accidentally republished version 0.2.0 as 0.3.0._

## Release 0.2.0 (2026-05-12)

- Add ID to review threads to make it easy for Claude to post replies.
- Switch times from being relative to now to being relative to PR creation.
- Tweak output to distinguish top level comments and reviews from replies to comments on diffs.
- Support PR URL as a command line argument.
- Add `--timings` option to print API request times.
- Cut run time from 3.5 seconds to 2 seconds (on my laptop) by running API calls in parallel.

## Release 0.1.0 (2026-05-11)

- Basic functionality.
