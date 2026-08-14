# Progress

## Quality gate commands (verified working)
- test:      `npm test`            (node --test tests/*.test.js — 129 tests at S0)
- parse:     `node --check <file>` (no tsc; this repo is plain CommonJS Node 26)
- app build: `./app/build.sh`      (swiftc; only needed when app/Sources changes)
- dev server:`./try-agency.sh`     (port 4318) / `./try-agency.sh stop`

## Hard constraints
- **PORT 4317 IS MITCHELL'S LIVE ORGANIZER SESSION. Never touch it.** Dev is 4318, app is 4319.
- `git add -A` is safe HERE (single-agent repo), unlike ~/dev/realtor-saas.
- No new npm dependencies. node:sqlite + node-pty + ws only. No D3, no React.

## Learnings
- Backticks inside the SQL template literal in `src/bus/db.js` terminate the string.
  SQL comments there must use "double quotes", never `backticks`.
- A test can pass for the wrong reason: the first edge-cap test used 20 identical
  memories, which the ubiquity rule zeroed, so it asserted the cap while producing
  no edges at all. Mutation testing caught it. Assert the precondition too.
- Similarity normalises by union, so a LONG memory mentioning many things does not
  strongly relate to each — the hairball guard is the maths, not just the cap.
- Mutation testing found two tests passing for the wrong reason tonight: the
  edge-cap test (ubiquity rule zeroed all edges first) and the skills traversal
  test (`assert.equal(undefined, null)` is true under ==). Use `strictEqual`, and
  assert the precondition the test depends on.
- A `const` declared in one classic <script> block IS visible to another; the
  memory map can use `esc` from app.html.
