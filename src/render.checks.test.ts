import { describe, expect, it } from "vitest";

import { renderChecks, renderPR } from "./render.js";
import { basePRData } from "./test-helpers.js";
import type { CheckRun } from "./types.js";

function run(overrides: Partial<CheckRun> & { name: string }): CheckRun {
  return {
    id: 1,
    status: "completed",
    conclusion: "success",
    url: `https://github.com/owner/repo/actions/runs/1/job/${overrides.name}`,
    ...overrides,
  };
}

describe("renderChecks", () => {
  it("lists failures with log links and failed steps, and names passing checks", () => {
    const out = renderChecks(
      {
        runs: [
          run({ name: "lint" }),
          run({
            name: "test",
            conclusion: "failure",
            failedSteps: [{ number: 4, name: "Run tests" }],
          }),
          run({ name: "build", conclusion: "skipped" }),
          run({ name: "deploy", status: "in_progress", conclusion: null }),
          run({ name: "e2e", conclusion: "cancelled" }),
        ],
      },
      "abcdef1234567",
    ).join("\n");
    expect(out).toBe(
      [
        "",
        "## Checks",
        "",
        "Checks on `abcdef1`: 2 not passing, 1 pending, 1 passing, 1 skipped",
        "",
        "- `e2e`: **cancelled** ([log](https://github.com/owner/repo/actions/runs/1/job/e2e))",
        "- `test`: **failure** ([log](https://github.com/owner/repo/actions/runs/1/job/test))",
        "  - failed step 4: `Run tests`",
        "- `deploy`: **in_progress** ([log](https://github.com/owner/repo/actions/runs/1/job/deploy))",
        "- Passing:",
        "  - `lint`",
        "- Skipped:",
        "  - `build`",
      ].join("\n"),
    );
  });

  it("doesn’t render a completed check without a conclusion as null", () => {
    const out = renderChecks(
      { runs: [run({ name: "odd", conclusion: null })] },
      "abc1234",
    ).join("\n");
    expect(out).toContain("- `odd`: **unknown**");
    expect(out).not.toContain("null");
  });

  it("marks jobs of the current workflow run", () => {
    const out = renderChecks(
      {
        runs: [
          run({
            name: "Claude / Review",
            status: "in_progress",
            conclusion: null,
            thisRun: true,
          }),
          run({ name: "Claude / Lint", thisRun: true }),
          run({ name: "CI / test" }),
        ],
      },
      "abc1234",
    ).join("\n");
    expect(out).toContain(
      "- `Claude / Review` (this workflow run): **in_progress**",
    );
    expect(out).toContain(
      "- Passing:\n  - `CI / test`\n  - `Claude / Lint` (this workflow run)",
    );
  });

  it("omits the link when there is no URL", () => {
    const out = renderChecks(
      { runs: [run({ name: "x", conclusion: "failure", url: null })] },
      "abc1234",
    ).join("\n");
    expect(out).toMatch(/- `x`: \*\*failure\*\*$/);
    expect(out).not.toContain("log]");
  });

  it("says so when there are no checks", () => {
    expect(renderChecks({ runs: [] }, "abc1234").join("\n")).toContain(
      "No checks on `abc1234`.",
    );
  });

  it("says so when checks could not be fetched", () => {
    expect(
      renderChecks({ unavailable: "Permission denied" }, "abc1234").join("\n"),
    ).toContain("could not be fetched: Permission denied.");
  });
});

describe("renderPR checks", () => {
  const options = {
    includeMinimized: false,
    includeFiles: true,
    includeCommits: true,
    commentHeadLimit: 20,
    commentTailLimit: 20,
  };
  const data = basePRData({ checks: { runs: [run({ name: "lint" })] } });

  it("renders checks by default", () => {
    expect(renderPR(data, options)).toContain("## Checks");
  });

  it("omits checks when includeChecks is false", () => {
    expect(renderPR(data, { ...options, includeChecks: false })).not.toContain(
      "## Checks",
    );
  });

  it("omits checks when they were not fetched", () => {
    expect(renderPR(basePRData(), options)).not.toContain("## Checks");
  });
});
