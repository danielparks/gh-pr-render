#!/bin/bash

# Use to update test fixtures and snapshots.
#
# Requires write access to danielparks-test/gh-pr-render-fixtures

set -e

pnpm install --frozen-lockfile
pnpm run setup --owner danielparks-test
pnpm record danielparks-test/gh-pr-render-fixtures 1
pnpm record danielparks-test/gh-pr-render-fixtures 2
pnpm record danielparks/htmlize 66
pnpm update-readme
pnpm exec vitest run --update
