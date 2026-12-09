import { readFileSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";

import {
  DEFAULT_COMMENT_HEAD_LIMIT,
  DEFAULT_COMMENT_TAIL_LIMIT,
} from "../src/limits.js";
import { renderPR } from "../src/render.js";
import type { PRData } from "../src/types.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

const fixturePath = join(
  root,
  "fixtures",
  "danielparks-test",
  "gh-pr-render-fixtures",
  "1.json",
);
const data = JSON.parse(readFileSync(fixturePath, "utf8")) as PRData;

const rendered = renderPR(data, {
  includeMinimized: false,
  includeFiles: true,
  includeCommits: true,
  commentHeadLimit: DEFAULT_COMMENT_HEAD_LIMIT,
  commentTailLimit: DEFAULT_COMMENT_TAIL_LIMIT,
  // The fixture has a long comment; cut it short to keep the example brief.
  bodyLineLimit: 5,
});

const blockquote = rendered
  .trimEnd()
  .split("\n")
  // Trim so blank diff context lines (a single space) don’t leave trailing
  // whitespace, which the `format` hook would strip, fighting this script.
  .map((line) => `> ${line}`.trimEnd())
  .join("\n");

const readmePath = join(root, "README.md");
const readme = readFileSync(readmePath, "utf8");

const START = "<!-- example-output-start -->\n";
const END = "\n<!-- example-output-end -->";
const startIndex = readme.indexOf(START);
const endIndex = readme.indexOf(END);

if (startIndex === -1 || endIndex === -1) {
  console.error("Could not find example output markers in README.md");
  process.exit(1);
}

const updated =
  readme.slice(0, startIndex + START.length) +
  "\n" +
  blockquote +
  "\n" +
  readme.slice(endIndex);

writeFileSync(readmePath, updated);
console.error("Updated README.md example output.");
