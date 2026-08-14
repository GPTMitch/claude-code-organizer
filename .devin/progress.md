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
- **Never `git add -A` here while a subagent is working.** It swept an in-flight
  story into an unrelated commit tonight — the same trap logged for
  ~/dev/realtor-saas. Stage explicit paths. (Nothing was lost; the commit was
  split, since it was the unpushed tip.)
- The characters live at ~/.milo/agents/<slug>/character.md — outside the repo,
  so they are NOT captured by any commit. They are user data, and a fresh clone
  falls back to the generic default.
- **Counting failures with `grep -c '✖ '` is wrong** — node's test runner prints
  each failure twice (inline, then again under "failing tests:"), so it roughly
  doubles the number. Two commit messages tonight claimed 7 and 5 failing tests
  where the real numbers were 3 and 2. Read `ℹ fail N` instead.
- **`busy_timeout` does not cover everything.** In WAL mode a deferred read→write
  upgrade returns SQLITE_BUSY immediately without calling the busy handler, and
  `pragma journal_mode = wal` does the same. So: BEGIN IMMEDIATE for the claim,
  and a retry loop around the idempotent schema exec. Symptom was a ~1-in-6
  "database is locked" when two processes started at once.
- `console.log(someNumber)` in a child process comes back wrapped in ANSI colour
  codes — string comparisons against it never match. Use String().
- **Third measurement error of the night**, same shape as the other two: I read
  `/email/search` for a `messages` key when the route returns `result`, and
  concluded Gmail was broken. Before reporting a component broken from a probe,
  check the probe against a known-good case. (Earlier: `grep -c` double-counting
  node's failure lines; `console.log(number)` returning ANSI codes.)
- The Calendar API is NOT enabled in Google Cloud project 57988867616. The token
  now carries calendar.readonly, but the API itself must be switched on in the
  console, which requires a password re-verification — Mitchell has to do that.
