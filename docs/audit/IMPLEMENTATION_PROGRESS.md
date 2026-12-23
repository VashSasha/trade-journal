# NVZN improvement implementation

Branch: `release/nvzn-improvements`. Base: `6ff8b60` on
`release/options-broker-foundation`. Refreshed remote main `d7f4424` has
the same tree as `9657585`, an ancestor of the release. Branching from the
release keeps the subsequent Webull, cache and dependency fixes. Pre-existing
search/landing/CI, CLI state and generated gateway files are outside these commits.

## Evidence and limits — 2026-12-17

There was **no docs/audit directory at baseline** (including fetched main,
local refs, reflogs and unreachable commit trees). No original finding IDs or
acceptance criteria were available. This is a working list from the user’s
priorities, [October review](../security-audit-2026-10-10.md), previous UX
review and newly reproduced defects, **not** a claim of completing an unseen audit.
The older cache-owner, storage enumeration, voice control and CI gate fixes
are already present in source. The separate gateway prototype `b70fa7f`
is not in this release. Local baseline: 112 Angular suites, 876 passed, 7 TODO.
Tests here use fixtures, not real customers, broker sessions or provider charges.

## Completed batches

Commit references are recorded in subsequent entries. For the current history use
`git log --oneline 6ff8b60..HEAD -- docs/audit/IMPLEMENTATION_PROGRESS.md`.

- **B01 · P0 · Tradovate ownership.** Four new tests failed on baseline:
  delayed 401 cleared the wrong token, stale account lists populated a different
  active connection, Orders polls used a switched connection and a deferred
  Performance ticket survived a journal-user change. Check original session,
  broker and credential before sending and applying results. Allow an explicit
  connection to finish if only the selector changes. Serialize status polls,
  honor the ticket delay once and omit raw report logging. Isolation + report
  suites: **44 passed**, including the successful retry. No live broker calls.

- **B02 · P0 · Legacy write ownership** (B01: `b715fba`). A missing owner
  marker left the old queue available for adoption on restart, including
  delete-all operations. Preserve it under an unclaimed recovery key before
  assigning the cache. If the copy cannot be stored, leave both the queue
  and the missing owner intact. No automatic recovery of previously misattributed
  writes. Two red regressions, then **20 passing** persistence/hydration tests
  including retry, acknowledgement and storage exhaustion.

- **B03 · P0 · Consistent session attribution** (B02: `2654e10`). The
  dashboard ignored separate exit times; the prior balance, date filters and
  alerts could place the same execution in a different session. Five curve
  and three cross-surface regressions initially failed. Share the existing
  timestamp parser and session cutoff across Dashboard, Journal, alerts and
  Coach. Keep the existing local 17:00 rule and date-only UTC fallback;
  this is not a change to exchange-time policy. Invalid dates are skipped in
  dated views. Initial curve tests also passed in Chicago, UTC and Tokyo.
  Combined Angular run: **901 passed, 7 TODO**, including parallel options tests.

- **B04 · P0 · Options cache delivery** (B03: `b6ea0a5`). Eight stale
  response tests failed on baseline. A late activity 404 could invalidate
  the new user’s request. Recheck ownership when delivering cached discovery,
  status, portal URLs, activity and errors, without extending the 60-second
  lifetime. **46 tests across seven affected suites passed** with mocked
  providers. Server plan checks and launch restrictions are unchanged.

- **B05 · P1 · Legacy broker bridge** (B04: `01a6d08`). Five failing
  fixture tests, then **5 passed** (`node --test tradovate-proxy/worker.test.mjs`),
  contract strict TypeScript passed, **58 Angular tests passed**. Adapted route
  and body checks from `b70fa7f` to the current paths. Limit destinations,
  queries, upload size/time and headers, reject redirects, preserve streamed
  reports, permit report ticket preflights, and omit raw provider errors.
  Direct login, renewals and REST reads remain; no hosted login initiator was
  found. Retired the unused state-less code exchange and redirected the old
  bookmark to plan-gated settings. Reintroducing hosted OAuth requires a
  verified one-time flow. Origin checking is **not authentication**; the
  separate authenticated gateway, rate bindings and real preview checks remain
  rollout gates. No live configuration or route was changed.

- **B06 · P1 · Release checks** (B05: `aff35de`). Root ignores missed
  .env variants and worker overrides. Added exclusions, example exceptions and
  path-only regression checks, including force-added files. CI now also runs
  the relay tests and general disposable database suite; the unrelated
  pre-existing search workflow hunk is not part of this change. Local results:
  **9 Node tests, 92 server tests and both PGlite suites passed**. This is not
  an entropy scan or proof of deployed grants. No secrets were read.

- **B07 · Regression coverage** (B06: `66f0a4e`). Seven FIFO TODOs
  included one duplicate of a live assertion. Retained that test; exercised
  oldest-lot pricing, short covers, reversals, opening fills on both sides,
  break-even quantities and fractional MNQ points. **11 passed, zero FIFO
  TODOs**. No matcher change was necessary.

- **B08 · Shared session grouping** (B07: `82be5b5`). Two new tests failed:
  the 60-day timeline rescanned filtered trades for every date and included open
  P&L in realized totals. Journal and calendar now share one grouping function,
  cached until filtered data changes. A note edit needs no new trade timestamp
  reads; closed-only totals also apply to historical coach baselines. Open
  positions stay visible. **44 passed in five affected suites**.

- **B09 · Reference data reads** (B08: `bf90046`). Three red tests, then
  **24 passing** across three suites. Request an exact count on only the first
  page of connections, trading accounts, goals and templates. Skip the empty
  follow-up for a complete list (four fewer calls for four nonempty single-page
  lists in the fixture). A capped or uncounted result keeps paging. Reject a
  missing or immediately repeated cursor. No counts on trade or note histories;
  no new schema or policies. Confirmed owner/key indexes in local migrations.
  Request counts are fixture results, not measured production latency.

- **B10 · Mobile workspace** (B09: `9a8798e`). Header height in the phone
  demo fell from 122px to 69px. Retained the account, session, master sound and
  market controls. More now offers the shared theme switch and distinct AI and
  alerts links; the launcher retains its accessible name. One failing test then
  **48 passed**. Isolated Chrome demo checks at 320, 390 and 1440px, light/dark.
  Fixed clipped overlapping sessions on the second pass. Checked the account and
  session panels, More, Escape and theme switching. No external traffic required.

- **B11 · Dashboard equity and outcomes** (B10: `e33202b`). A regression
  showed the chart using the settings balance instead of its actual opening
  point. Fixed the baseline, including a zero opening balance. Replaced the
  separate delayed two-way canvas with labeled closed outcome counts and a
  proportional bar that includes break-even trades. Clarified net P&L and
  largest win, kept saved layouts and the shared equity chart. Two red tests,
  **31 passed**. Local Chrome demo at 320/390/1440px in both themes; reviewed
  the chart and checked header and widget bounds. No real-account tests.

- **B12 · Analytics session window** (B11: `2222fad`). The earliest entry
  is not the start of the selected period. In an empty range, the old code even
  counted later outcomes ($25,105 instead of $24,990 in a fixture). Anchor to
  the selected start using the same account, asset, symbol, setup and direction
  scope as the series. Order chart changes by exit. Two red cases including
  overnight entries; **34 passed**. Checked the Analytics demo at 390/1280px.
  This keeps the existing net vs. gross fallback rules, not a fee migration.

- **B13 · Theme legibility** (B12: `af68ece`). The light Analytics Short
  badge put red on red. Apply existing paired direction tokens to text and
  badges across Analytics, Recent Trades and daily reviews, keeping chart
  fill colors separate. Size the comparison by widget width. **19 targeted tests
  passed**. Chrome at 390px and 1280px: measured long/short label contrast
  **6.81/7.60** light, **9.42/6.12** dark. This is a spot check, not a claim
  of app-wide accessibility conformance.

- **B14 · Populated demo Journal** (B13: `8a73712`). Demo data stops
  before today; the default Journal was empty. Only on demo entry, use the
  latest matching sample session no later than today. Never jump on a later
  filter change; keep today for real accounts, Options and empty data. One
  failing fixture, then **30 passed**. Demo checks at 320/390/1280px displayed
  two grouped trades from three rows, with previous/next navigation verified.
  A separate stale-scroll issue from Recent Trades is tracked in the next batch.

- **B15 · Workspace navigation** (B14: `1383872`). A browser trace showed
  View all opening Daily Journal with 1,165px of stale dashboard scroll. Link
  to the trade list, and reset the scrolling pane on top-level outlet activation
  only, not on a filter or query update. Two red tests, **14 passed**. Chrome
  scrolled demo at 320/390/1280px: both View all and Journal opened at 0px.

- **B16 · Follow-up integrity fix: hidden bulk actions** (B15: `6d18cf9`).
  Three failing cases: hidden selections could survive account, status or
  search changes, and the header checkbox was stale. Keep only displayed rows
  with matching owners, guard empty deletes and export the visible selection.
  Removed unused parent toggles. **22 passed** with mocked deletion. Verified
  50 → 49 and partial checkbox, then search reset on 390px and 1280px Chrome;
  no real data touched. The phone toolbar overlap needs a layout adjustment.

- **B17 · Spreadsheet export** (B16: `78810d2`). An export regression showed
  an unquoted symbol adding columns, formula-like text unchanged and a zero exit
  silently blanked. Quote all text, double embedded quotes, prefix formula-like
  strings with a tab, preserve negative numbers and zero exits. **4 passed**,
  including the actual download blob with synthetic rows. This is a spreadsheet
  export, not a lossless interchange format: a leading tab becomes part of the
  exported text. No guarantee for every importer or re-save; see the
  [OWASP CSV guidance](https://owasp.org/www-community/attacks/CSV_Injection).

- **B18 · Trade list on phones** (B17: `53d6f92`). The bulk action bar
  sat on top of navigation and the All badge omitted missed trades. Kept
  summary stats about actual trades separate from row counts; labeled search
  and exposed pressed filters. Reused the Journal shell, reduced nested spacing
  and reserved the navigation and Coach areas. New count regression red then
  **7 tests passed**. Visually reviewed Chrome demo; checked selection and
  search at 320/390/1280px, including toolbar bounds against the two phone
  controls. The full trade table still intentionally scrolls horizontally.

## Verification at the end of the local pass

Implementation range: `6ff8b60..e69b587` (18 batches, B18: `e69b587`).
The closing documentation commit contains no further application changes.

- Angular: **929 passed in 118 suites, 0 TODO** (baseline 876 passed, 7 TODO).
  Reproduce with `npm test -- --watch=false`. The workspace used the existing
  dependencies; this is not a fresh install or a production bundle verification.
- Server and voice: **92 passed** offline; type checks passed for the broker
  pilot and delete-account entry points. Electron, relay and private file checks:
  **9 passed** with Node 22. Both disposable database scripts passed, including
  owner separation, billing, AI usage, options deduplication and consent. Commands
  are in [CI](../../.github/workflows/ci.yml). No hosted database was queried.
- Tested the local demo in isolated Chrome with external requests blocked.
  Selected widths: 320, 390, 1280 and 1440px. Visual results and exercised
  paths are listed per batch. Physical devices and signed-in providers untested.
- `git diff --check 6ff8b60..HEAD` passed. Reviewed the remaining working tree:
  the pre-existing search, header policy, landing, CLI and generated file edits
  remain outside the implementation range. Nothing staged for publication.

## Release integration — 2026-12-22

- The initial preview at `db8a0fd` passed clean CI and demo checks. A direct
  merge with main produced 28 conflicts after the earlier broker squash.
  `2842855` records main `d7f4424` as a parent: its tree was identical to
  release ancestor `9657585`. The merge tree matches `db8a0fd` exactly.
- `f099f63` updates parse5 to 8.1.1 and its nested entities to 9.0.0.
  Clean Node 22 install, 929 Angular, 92 server and 9 Node tests,
  type checks, both in-memory database suites and production build passed.
  The 1.28 MB initial bundle still exceeds the 1 MB warning threshold.
  Runtime audit: no high or critical findings; low esbuild and Quill
  advisories remain. Review development and desktop tooling separately.
- Scope: release preview only. No hosted database, broker service or
  production deployments. Recheck CI on the final candidate before promotion.

## Remaining / gates

1. **Missing source:** obtain the original audit folder or a revision containing
   it, map the verified changes to its acceptance criteria and assess any gaps.
   The local work above covers confirmed findings, not an unseen roadmap.
2. **Before promotion:** run clean-install CI and the production build, verify
   broker login/renewal, report ticket polling and large imports against a test
   provider, and reconcile realized net totals and fees against broker statements.
   Confirm that the unused callback has no external consumers before rollout.
3. **Infrastructure decisions:** authenticated gateway, edge rate limits and
   enforced CSP require an approved rollout and rollback plan. Check the site's
   existing uncommitted header policy with the owner before editing it. Recheck
   actual provider permissions, SnapTrade approvals and current dependency
   advisories before promotion. Local tests cannot attest to hosted controls.
4. **Data and product boundaries:** no changes to real accounts, recovered
   write ownership, exchange cutoff policy or trading behavior. History still
   loads in pages to completion: a date-only fetch needs prior balances,
   offline reconciliation and full-history sync semantics. Options activity
   remains separate from realized trade P&L; matching policies need a product
   decision before changing customer totals.
