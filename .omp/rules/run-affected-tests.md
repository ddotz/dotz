---
description: "Source edited: run only the tests it can break; the whole suite runs once per batch"
scope: "tool:edit(**/*.ts), tool:write(**/*.ts)"
condition: ".*"
---
After a change, run `bun run check && bun run test:affected` (or `bun run test:unit` for the fast unit tier without WebView/E2E): `test:affected` runs the test files that import a changed file directly or through one module, and leaves out the slow tier (`scripts/slow-tests.txt`, browser, golden and e2e tests) unless a changed file is under `web/`. Use `bun run test:web` (`--parallel=2`) or `bun run test:e2e` when targeting those tiers directly. Do not run the full `bun run test` after each change; full-suite execution belongs to `release-gate` and the final pre-merge check.
