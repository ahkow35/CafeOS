# Changelog

## 2026-12-23 — Unused annual days can be booked for next year before 1 January

### What people see
- Before 1 January, annual leave for next year can be booked with the days left from this year, if it starts on or before the
  carry-forward cutoff. Until now every request for next year was refused. Next year's own days still open on 1 January,
  and medical leave for next year is still refused until then.
- Asking for more than the carried days is refused with, for example, "Only 3 days carried from 2026 can be used before 1 January 2027."

## 2026-12-20 — Next year's leave opens on 1 January

### What people see
- Annual and medical leave that starts next year can no longer be applied for before 1 January of that year. The apply
  form shows "2027 leave entitlement opens on 1 January 2027." under the start date and keeps Submit greyed out; the server
  refuses it with the same message. Special Leave (no allowance) is not held back. A request that starts on or before
  31 December and runs into January is still accepted and counts to the year it starts in.
- Requests for next year made before this change stay as they are.

## 2026-12-20 — Leave entitlement, 1 January reset and carry-forward (schema change)

### What people see
- Leave now resets every 1 January. Each person has a yearly allowance per kind (annual, medical); what is left is
  worked out from the allowance, owner adjustments and the leave taken, so a new year starts fresh without anyone editing balances.
- Café settings (owner only) gets "Leave rules": default annual days, default medical days (both 0 to 365) and
  carry-forward months (0 to 12, 0 = off). A change applies from this year on; years already past keep what they had.
- Carry-forward: unused annual days from last year can be used by leave that starts on or before the end of the chosen month.
  The staff list shows "Carried" with its last day, and the apply form shows it in the balance.
- Each person can have a start date (set to the creation date when left blank for new staff and new café owners) and their own
  annual and medical entitlement. A new full-time hire gets a pro-rated first year. Part-timers have no default annual leave
  and show "Not set" until the owner types one; the Part-time header shows "N not set".
- Staff list: new Entitlement and Carried columns. The owner's - and + buttons (and the Leave balances page) add or subtract
  days for this year; Remaining may go below zero. An audit row is written each time.
- Leave form: dates may start from 1 January of last year (never before 2026) to 31 December of next year. It shows, and checks,
  the server's figure for the chosen start date. The server decides.

### Why
Balances were typed in by hand and never reset. The new model keeps one record per person, year and kind, keyed to the café
membership, so past years are never rewritten by a later rule change, double spends are blocked by a fixed lock order
(café, then members in id order, then the request) and a request remembers the year it counts to and how many carried days it used.

### Deploy
- Previews use the production database and are view-only. Do not use them to try this change.
- TWO migrations, applied BY HAND with Nyan's OK, both BEFORE merging, in this order:
  1. db/migrations/2026-12-20-leave-entitlement-schema.sql: schema only, one transaction, 5 second lock timeout, re-runnable, writes no balances.
  2. db/migrations/2026-12-20-leave-cutover.sql: the freeze and snapshot, at a quiet time. It locks the membership and leave tables,
     freezes balance and role changes for the old app, writes the 2026 record for every membership and the one-row cut-over record.
     Re-runnable (a no-op once the cut-over record exists). If it aborts on a lock timeout or deadlock, nothing was written: run it again.
  Then merge STRAIGHT AWAY: until the new app is live the old app cannot change a balance or a role (hourly rate, disable and hiring still work).
- The new app refuses leave changes, with a clear error, if the cut-over record is missing. Do not merge before both files are applied.
- Rollback of step 2 (only if the new app did not go live; owner adjustments written by it are lost), one transaction:
  BEGIN; SET LOCAL lock_timeout = '5s'; DROP TRIGGER IF EXISTS trg_leave_cutover_freeze ON public.cafe_memberships;
  DROP FUNCTION IF EXISTS public.leave_cutover_freeze(); DELETE FROM public.leave_years; DELETE FROM public.leave_cutover; COMMIT;
  Running step 2 again after a rollback stops with an error, writing nothing, if anyone was hired between the first run and
  the rollback; it lists them. Set their starting balances by hand with Nyan, clear their flag, then run it again (file header).
  The schema step is additive and needs no rollback.
- There is no super-admin create-café route (self-serve signup, /api/start, is the only place a café is created), so none was changed.
- Open PR #16 edits src/app/api/start/route.ts: a small conflict there is expected.

Rejected: changing auth.ts and cafeAccess.ts (open PR #43 edits them; the leave screens read their figures from a new endpoint instead);
putting the freeze trigger in schema.sql (it is a one-off cut-over device, not the steady state); one-way absolute balance edits (the owner now adds or subtracts days).

## 2026-12-19 — Special Leave with café-defined types (schema change)

### What people see
- Leave apply form has a third kind, "Special leave": pick a type (the café's active types only) and
  attach a supporting document (required). No balance check, no deduction, no cap; days are counted as before.
- Each café starts with "Compassionate" and "Hospitalisation". The owner adds, renames and retires types
  on the new Café settings page (Owner tools). A retired type still shows on old requests but cannot be picked.
- Leave lists and history show "Special leave · <type>". The staff details panel gets one line,
  "Special leave taken this year: N days" (pending or approved requests that start in the current Singapore year).
- Approval chain and audit log are the same as annual leave.

### Why
Cafés grant leave that is neither annual nor medical (compassionate, hospital stay) and need it recorded and
approved without touching either balance. Every submit/reject/cancel/delete branch handles 'special' explicitly;
an unknown leave type is now refused instead of being treated as medical.

### Deploy
- NEW migration db/migrations/2026-12-19-special-leave.sql (additive, one transaction, re-runnable). It is NOT applied:
  apply by hand to production, with Nyan's OK, BEFORE merging. Previews use the production database: view-only.
- New cafés are seeded by self-serve signup. There is no super-admin create-café route, so none to seed.
- Stacked on the staff-list PR (#46); merge after it.

Rejected: reusing the medical-certificate upload path for the document (a separate path keeps the two kinds from
being mixed); seeding by café name (would bring back a type an owner renamed or retired, so only cafés with no types are seeded).

## 2026-12-19 — Staff list split into Full-time and Part-time

### What people see
- Manage staff now shows two collapsible sections, Full-time (owner, manager, staff) and
  Part-time, each with a head count, both open by default.
- A name search box filters both sections; a section with no match says "No matches".
- Each row shows the name, role and the remaining annual and medical leave as before, plus a
  details button. Reset PIN, Disable/Enable, Remove, hourly rate and claim balance stay on the row.
- The role-change buttons and the annual/medical -/+ buttons moved into the details panel
  (one open at a time; Escape closes it and returns to the row's button).
- Long names wrap instead of pushing the figures off a phone screen.

### Why
Rows were tall and the list had no way to find a person. UI only: no data or API change.
Rejected: moving Reset PIN/Disable/Remove into the panel too; kept on the row by Nyan's decision.

## 2026-12-19 — Leave balances move into one file

### Summary
Every read and write of the annual and medical leave balances now goes through one file,
`src/lib/leaveBalance.ts`, instead of being spread across five API routes. Nothing changes for
people using the app: the same queries run in the same order and return the same values. This
prepares later leave changes that need a single place to edit. Rejected alternative: moving only
the writes and leaving the reads in the routes, which would have kept the balance columns named in
several places.

## 2026-11-20 — Bottom menu draws once

### What people see
- Pages no longer redraw on first load because of the bottom menu. The menu now applies the role
  remembered from an earlier visit straight after the page appears, instead of during the first
  draw, so the server's page and the browser's first draw match. This removes a brief flicker of
  the highlighted button.

## 2026-11-20 — Next.js 16.4.5

### Summary
Next.js and its lint config move from 16.4.1 to 16.4.5, a patch release that closes four security
advisories about cached data shared across route parameters. CafeOS does not use the affected
caching features, so nothing changes for people using the app.

## 2026-11-20 — Three small screen fixes

### What people see
- Admin timesheet page: when a delete is refused (for example the sheet was approved in the
  meantime), the reason now shows inside the delete dialog, the Confirm button is replaced by
  Close, and the page re-reads the sheet so its badge is current.
- Super admin pages: the Reject and Suspend buttons on a café and the Revoke button on the admins
  page are red again. They pointed at a colour setting that does not exist.
- Admin leave page: Approve and Decline are offered only where the leave rules have a move for the
  person looking, the same rule the server applies. Today's lists already match it, so nothing
  changes on screen.

## 2026-11-20 — Filters on the leave history page

### What people see
- The admin Leave history page has three dropdowns above the status tabs: year (the year the
  leave starts), leave type (annual or medical) and employee. They open on "All", so the page
  looks as before until one is chosen.
- The All, Approved and Declined counts follow the chosen filters.
- When nothing matches, the page says so and offers a Clear filters button.
- Filters reset when you leave the page. Filtering happens on the screen only; what each role may
  see is unchanged.

## 2026-11-19 — One badge for each status on every screen

### Summary
A status now has one label and one colour wherever it is shown. The labels live in
`src/lib/workflows/labels.ts`, next to the status tables, and every screen draws them through the
`StatusBadge` component. The timesheet delete rule joined the other rules in
`src/lib/workflows/timesheet.ts`, and the timesheets route reads it with the same replies as before.

### What people see
- Timesheet, leave, claim and cafe statuses are one badge each: Draft, Awaiting manager, Awaiting
  owner, Approved, Declined (cafes: Awaiting approval, Active, Suspended). This covers the part-timer
  timesheet list and detail, the admin timesheet list and detail, leave and claim cards, the leave
  archive, and the super admin cafe list and cafe page.
- "Awaiting owner" is purple on leave requests and claims (it was light grey on leave and amber on claims).
  "Awaiting manager" is amber everywhere.
- The admin timesheet tabs read "Awaiting manager" and "Awaiting owner".
- The leave archive shows the plain badge, without the small icon, and now tells all four leave
  statuses apart.
- On the admin timesheet page an approved timesheet shows a line saying it is kept as the pay record
  and can't be deleted, in place of the Delete button.
- A visitor sent back to sign in from a suspended or a pending cafe sees a short notice above the
  form saying which one it is.

### Behaviour
- New tests for the timesheet delete rule (every status for every kind of person) and for the label
  table. The reply pins did not change.
- No schema change, no new dependency.

## 2026-11-18 — The status is checked again inside the write

### Summary
Six routes read a row's status and then wrote in a separate step. Each now checks the status again as
part of the write, the way adding a timesheet entry and deleting a claim already did. Editing and
deleting a timesheet entry lock the entry's timesheet first and check its owner and draft status on
the locked row. Deleting a leave request decides again on the locked row. Deleting a timesheet, rejecting
a cafe and suspending a cafe carry the status in the `DELETE` or `UPDATE` itself and read the row again
when it changed nothing.

### Behaviour
- A request that meets a status change answers what the check before the write answers for that route,
  so no screen meets a new reply.
- Suspending is now for every cafe except a pending one (400 "Pending cafes cannot be suspended"; the
  cafe screen does not offer it for a pending cafe). Suspending an active or an already suspended cafe
  answers and stamps as before. Rejecting a cafe checks the id format first and answers 400
  "Invalid id" for a malformed one, as suspend does.
- `src/lib/workflows/cafe.ts` and `tests/workflows-cafe.test.ts` carry the changed suspend row.
- New tests: replies for forward and approve from a status they do not start from, a manager or owner
  moving their own timesheet, a manager acting on their own leave request at the owner stage, and cases
  where the parent row is changed from the test's own connection while the request is waiting on it.
- No schema change, no new dependency.

## 2026-11-18 — The PIN write and the cafe-access queries each have one home

### Summary
The statements that store a new PIN hash on a profile are now in `src/lib/pinWrite.ts`: one for change
PIN, reset with a code and the owner's reset, and one for the first PIN issued to an owner when a cafe
is approved. The three queries in `src/lib/auth.ts` that read a person's cafe access (the two lists of
a person's cafes and the per-request check) are now functions in `src/lib/cafeAccess.ts`, and
`auth.ts` is off the cafe-access guard's allow-list.

### Behaviour
- No change for callers: reply bodies, status codes, the order of checks, cookies and the stored
  columns are the same. The two PIN writes keep their own column lists; `pin_reset_tokens` follow-up
  statements stay in the routes that make them; the owner's reset still runs as one statement outside a
  transaction. `requireTenantUser` keeps its own ordered checks and messages and still runs one query.
- New tests: the columns stored after each of the four PIN writes, the reply bodies of the sign-in and
  access routes, which reply a tenant route gives when several access facts are off at once, and
  right-PIN requests queued on one profile row.
- No schema change, no new dependency.

## 2026-11-18 — Workflow moves in one table per workflow

### Summary
For each workflow, "who may move a row from one status to another" is now written once, in a small
pure module under `src/lib/workflows/`: `timesheet.ts`, `leave.ts`, `claim.ts`, `task.ts` and
`cafe.ts`. Each holds the status list (the status type is derived from it), a table of moves
(from status, to status, which kind of person may make it), and a decision function that answers
"ok" or a short reason code. `actor.ts` holds the shared actor kinds. The routes for timesheet
PATCH, leave PATCH and DELETE, claim PATCH and DELETE, task PATCH, and cafe approve and reject ask
the table and map the reason code to their own message and status code.

### Behaviour
- No change for callers: reply bodies, status codes, the order of checks and the stored rows are the
  same. The routes keep their own messages, signature rules, audit stamps, balance refunds,
  notifications and all SQL, including the status conditions inside SQL statements.
- Status types have one home each, next to their table. The copies in the API routes and in
  `src/lib/database.types.ts` now import them; `CafeStatus` moved out of `src/lib/billing.ts`.
  `database.types.ts` still exports `TimesheetStatus`, as a pointer to the workflow type, because
  three timesheet screens import it from there.
- The cafe suspend route does not read the cafe's status, so it is unchanged; the cafe table lists
  suspend as open from every status.
- One reply that was pinned before now reaches its own check: the two claim-submit cases for a
  missing or foreign receipt URL send a past receipt date, so their pinned replies are the
  receipt-URL replies.
- New tests: one table-driven unit test per workflow module (`tests/workflows-*.test.ts`).
- No schema change, no new dependency, no write added.

## 2026-11-18 — One shared cafe-access rule

### Summary
"May this person act in this cafe" is now written once, in `src/lib/cafeAccess.ts`: the person's
membership status is `active`, their access switch (`employment_active`) is on, their profile is
active, and the cafe is active. People whose access is switched off are treated the same
everywhere. The Telegram recipient lists (`getManagerRecipients`, `getOwnerRecipients`), the cafe
picker (`select-cafe`), cafe switch (`switch-cafe`), view-as (`impersonate`) and the task
assignee check (create and edit) now call it.
`src/lib/auth.ts` already applied the full rule and is not touched here.

### Behaviour
- Each caller keeps its own wording and status codes. Picker and switch answer the
  "no active membership" 403 (a cafe that is not active keeps its own 403); view-as answers its
  existing 404; the task assignee check answers "Assignee is inactive".
- Telegram lists use the three facts about the person (membership, access switch, profile) in the
  same roles as before. They do not check the cafe's status, so the billing alert still reaches
  the owners of a cafe that is not active.
- New tests: HTTP cases in `tests/http/cases/cafe-access.ts` (including the recipients list, run
  against the per-run database), a table test of the verdict function, and a guard test that
  fails when a new hand-written copy of the membership condition appears under `src/`. The files
  that still hold the condition are allow-listed there with a reason each.
- No schema change, no new dependency, no write added.

### Rejected alternative
Putting the rule in `auth.ts` next to `requireTenantUser`: that file imports `next/headers`, so
tests and scripts could not load it, and it moves in a later change.

## 2026-11-18 — Count sign-in attempts in one statement, shared by login and change-PIN

### Summary
Login and the current-PIN check in change-PIN each had their own copy of the attempt counting.
Both now call one small module, `src/lib/pinAttempts.ts`, which counts the attempt in a single
conditional UPDATE before the PIN is compared (and which now holds the threshold of 5 and the
15 minutes, once). New HTTP cases in `tests/http/cases/sign-in-attempts.ts` pin the behaviour
for one request at a time and for many at once.

### Behaviour
- Unchanged, one request at a time: every status, error text and resulting `failed_attempts` /
  `locked_until`; the count is still not reset when a lock runs out.
- One decided difference: in change-PIN, a right current PIN now resets the count to 0 even when
  the request is then refused for another reason (for example the new PIN equals the old one).
- Every sign-in attempt now writes the profile row (the count, then the reset on a right PIN),
  so `profiles.updated_at` moves on each sign-in. Nothing reads that column.
- No schema change, no new dependency; the four places that write a new PIN hash are untouched.

### Rejected alternative
Holding a transaction and row lock across the PIN comparison: it would serialise attempts but
keeps a database connection busy for the whole bcrypt comparison. The single conditional UPDATE
needs no lock held.

## 2026-11-18 — HTTP characterization tests for the workflow routes

### Summary
Tests only, no app change (nothing under `src/` or `db/`, no new dependency). A new suite,
`tests/http/workflows.test.ts`, calls the real route handlers over HTTP on a local `next dev`
server with a throwaway Postgres, and pins what they do today: timesheets (every starting
status x actor x action, entries, delete), leave (apply, two-stage approve/reject, cancel and
delete, balances), medical claims (approve in full and lower, reject, cancel, owner purge),
tasks (tick/untick for one person and for everyone), cafe status (sign-up, approve, reject,
suspend) and access (signed out, other cafe, employment switched off, cafe picker, super admin).
The point: a later server refactor can be proven behaviour-neutral by these staying green.

### Behaviour
- Skipped unless `TEST_DATABASE_URL` is set, so CI (no database) is unchanged.
- Refuses any database that is not local; makes and drops its own database per run.
- Server environment is explicit (random `JWT_SECRET`, empty Telegram/Stripe/Blob/Postgres variables).
- How to run: `docs/LOCAL_DEV.md`, "Running the HTTP tests".

### Rejected alternative
Calling the route handler functions directly in-process: faster, but it bypasses the middleware
and cookie handling, which a refactor can also break. Real HTTP covers them.

## 2026-09-03 — Medical claims

### Summary
Employees submit medical receipts with an amount; the owner approves (optionally at a lower
amount) or rejects; approval deducts a per-employee yearly cap set on the staff page.
Delivered in two PRs: PR #10 (attachment helpers keyed by kind + migration file, no behaviour
change) and PR #11 (feature). Migration applied to prod between the two.

### Schema (applied BEFORE PR #11)
- `db/migrations/2026-09-03-medical-claims.sql` — `cafe_memberships.medical_claim_balance`
  NUMERIC(10,2) DEFAULT 0; `medical_claims` table (amount_claimed, amount_approved ≤ claimed,
  status pending/approved/rejected with a consistency CHECK, receipt_url, decision fields);
  `touch_updated_at` + `log_claim_change` audit triggers + the Phase H `trg_assert_cafe_match` tenant tripwire (guarded, migration-only); `medical_claim_balance` capped at 99,999.99; named constraint `medical_claims_amount_approved_within_claimed`. Reversible with DROP TABLE / DROP COLUMN.

### Behaviour
- Submit reserves nothing; over-submit check = balance − pending, under FOR UPDATE on the membership.
- Approve re-checks balance under lock (cap may have changed), deducts `amount_approved`.
- Reject / cancel-pending: no balance change. Owner purge of an approved claim refunds `amount_approved`.
- Owner's own claim auto-approves. Managers read the queue only.
- Receipts: same 5 MB / type gate as MCs, prefix `claim-receipts/`, served only via `/api/claims/[id]/receipt`.
- Telegram: owners on submit, claimant on decision; all dynamic text HTML-escaped.

### Verification
`npm test` (new harness: storage URL rules, money parsing, claim serialiser, SQL-level tests on a
throwaway local Postgres incl. two-connection concurrency), `tsc`, `eslint --quiet`, `next build`,
and the 10-step browser walk recorded in PR #11.

## 2026-08-06 — Timesheet 0-hours fix, payroll-integrity hardening, PIN reset shipped

### Summary
Three merges after the outage work: PR #7 (timesheet hours), PR #8 (self-service PIN reset,
built by a separate session). One production schema migration applied. All deployed and
verified live; the PIN reset flow was confirmed end to end including Telegram delivery.

### Schema change (applied to prod BEFORE the merge that needs it)
- `db/migrations/2026-08-06-pin-reset-tokens.sql` — new `pin_reset_tokens` table: HMACed
  `code_hash`, hashed `request_ip_hash`, `attempts_remaining` 0–5 CHECK, `expires_at`,
  `used_at`, FK to `profiles` ON DELETE CASCADE, two indexes. Applied ahead of PR #8
  because this repo deploys on merge — the table sat unused until the code shipped.
  Verified after: 8 columns, 3 indexes, 3 constraints, existing data untouched.
  Reversible with `DROP TABLE pin_reset_tokens`.

### PR #7 — timesheet showed 0 hours (`f6422ab` → `80a9b9f`)
Reported from the floor: a saved timesheet showed `0` in HRS and TOTAL HOURS despite correct
clock times; tapping any time field made the real figure appear, which looked like a saving
fault. It was not — the times always saved; the hours were never *calculated*.

- **Root cause** — `computeHours()` required exactly `"HH:MM"` and returned **0** for anything
  else, silently. Postgres renders a `time` column as `"12:30:00"`, so every value loaded from
  the API arrived with seconds and scored zero. A blur re-normalised it to `"HH:MM"`, which is
  why touching a field appeared to repair the row. Fixed to accept both forms (and `24:00`)
  while still rejecting genuine rubbish.
- **Payroll-integrity hole closed** — `PATCH /api/timesheet-entries/[id]` stored whatever
  `total_hours` the client sent, using that same broken calculation. Editing only the break on
  a saved row would have written **0 payable hours**, which the manager view and Excel export
  both read. It now derives server-side from the **merged** row under `FOR UPDATE` (deriving
  from the request body alone would zero the hours whenever a single field is sent). The POST
  path already enforced this rule; the two paths disagreed.
- **Duplicate calculation collapsed** — the server had a near-copy of `computeHours` that
  tolerated seconds *by accident*. That is how the two drifted apart unnoticed. Now one shared
  `deriveTotalHours()` in `lib/timeUtils`.
- **`isDbUnavailable()` corrected** — only a real 5-char SQLSTATE may decide; `@vercel/postgres`
  puts word codes (`invalid_connection_string`) in `err.code`, which the previous version read
  as a SQLSTATE and classified a misconfigured database as a code bug (500) not infrastructure
  (503). **Found by running the app against a broken database, not by reading it.**
- **No production rows were affected**: 0 of 26 entries with both times had hours stored as 0.

### PR #8 — self-service PIN reset (`3a0a717`)
Built by a separate Claude Code session and left uncommitted in the shared checkout; committed
to a branch, reviewed for security, and merged at Nyan's explicit direction.

- `pin_reset_tokens` + `lib/pinReset`: 6-digit codes, HMAC-SHA256 (never plaintext at rest),
  constant-time compare, 10-minute TTL, single-use, 5 attempts, 3/hour per account, 10/hour
  per IP, hashed IPs. Success bumps `profiles.token_version` (revokes live sessions), clears
  `failed_attempts`/`locked_until`, invalidates outstanding tokens, clears cookies.
- Routes: `pin-reset/request`, `pin-reset/confirm`, `change-pin`. Pages: `/login/reset`,
  per-cafe account page. Plus a UI refresh (`globals.css` +290, Header, BottomNav, layout).
- **Caveat on record:** ~400 lines of account-recovery code merged with **no human review**.

### Verification
No test suite in this repo. PR #7 was verified on a **throwaway local Postgres** (production
never written to): 10 PATCH cases incl. break-only, remarks-only, single-clock-time, cleared
time and overnight — with the SQL **extracted from the route file rather than retyped**, so the
test cannot pass against a stale query; plus 17 hours cases and 17 classifier cases. `tsc`,
`eslint --quiet` and `next build` clean throughout.

PR #8 verified live in production: unknown number returns the same generic message as a real
one (no account enumeration), a bad code returns 400 not 500, and a real request created a
token and **delivered the code to Telegram** (confirmed received). Only confirm-with-a-valid-code
is unexercised. The test token was invalidated afterwards; no account was altered.

### Operational note
**Two PIN flows, easily confused.** `/c/<slug>/account` → `change-pin` is for a **logged-in**
user and deliberately sends **no** Telegram code (identity already proven). `/login/reset` →
`pin-reset/request` is for a **locked-out** user and is the only one that sends a code.
Telegram is the only private channel CafeOS has — no email, no SMS — so an unlinked profile can
never self-recover, and currently **only 2 of 9 profiles are linked**. Those 7 users will see
the same "a verification code is on its way" message and receive nothing, because the wording
is deliberately generic to prevent phone-number enumeration.

## 2026-08-06 — Production outage (stale DB credential) + login error-message fix

### Summary
Production returned `Login failed` to every user. The cause was infrastructure, not code: the Neon
credentials were re-provisioned ~31 Jul, but the live deployment dated from 14 Jul and Vercel binds
env vars into a deployment **at build time** — so the running build kept presenting the old password.
Restored by redeploying, with no code change. A follow-up PR then fixed how the failure *presented*.

### Incident
- **Symptom** — `Login failed` under the PIN field on `/login`. Because that string sits beside a
  credentials form, staff read a total outage as their own typo and retried correct PINs.
- **Root cause** — `NeonDbError: password authentication failed for user 'neondb_owner'` on every
  query. `vercel env ls production` showed all Postgres vars 6 days old; the newest Production
  deployment was 23 days old. That age gap is the whole diagnosis.
- **Fix** — `vercel redeploy <prod-url>`: same source, rebuilt against current env. Verified live —
  login went 500 → 401 for a nonexistent number, and `/api/auth/me` went 503 → 200.
- **Diagnostics worth reusing** — (1) probe with knowingly-invalid credentials: a 500 where a 401 is
  expected proves the failure precedes credential evaluation, so it affects every user rather than
  the one complaining; (2) hash-compare the stored env value against a known-working local one to
  tell "stored value is stale" from "stored value is fine, needs a redeploy", without printing a
  secret; (3) `profiles.failed_attempts` still at 0 proves the PIN check was never reached.

### Code changes (PR #5, squash `f6422ab`)
- `src/lib/db.ts` — new `isDbUnavailable()`: SQLSTATE first (connection class `08`, authorization
  class `28`, `53300`, `57P03`), then message matching. The fallback is load-bearing, not
  belt-and-braces — Neon's HTTP driver reported this outage with `severity: ''` and **`code: ''`**,
  so a code-only classifier misses precisely the failure that caused the incident.
- `src/app/api/auth/login/route.ts` — database unreachable → **503** `service_unavailable`; a genuine
  bug → 500 `server_error`. Both messages state that the PIN is not the problem. A malformed query
  or missing column deliberately stays a 500, so real defects are not disguised as outages.
- `src/context/AuthContext.tsx` — the two client-side fallbacks also said `Login failed`. They now
  cover what the server never sees: a platform 502 with no JSON body, and a dropped connection
  (whose raw `Failed to fetch` means nothing to a barista at the till).

### Verification
This repo has **no test suite**. The outage was reproduced locally (real Neon host, deliberately
wrong password) → 503 with the new message; with a healthy DB, login still returns 401 for bad
credentials and 400 for a malformed PIN. A 15-case standalone classifier script passes, including
the negatives that matter (42703 missing column, 42601 syntax error, 23505 unique violation, plain
`TypeError`, non-`Error` values). `tsc --noEmit`, `eslint . --quiet`, and `next build` all clean;
the 12 `react-hooks/exhaustive-deps` warnings are pre-existing in untouched files.

Not verified in production: the 503 path itself, since observing it would mean breaking the live
database. It is proven by local reproduction only.

### Carry forward
Rotating a credential in Vercel does not reach a running deployment — **redeploy immediately after
any rotation**, and treat "env var newer than the last deployment" as a standing production alarm.
Also confirmed this session: **this project auto-deploys on merge to `main`** (the branch push built
a preview; the merge deployed production without touching the CLI), so a merge *is* the deploy.

## 2026-07-14 — Security remediation from code review (Phases 0–3)

### Summary
Fixed all five critical merge-blockers plus the payroll-integrity core surfaced by a
full-codebase security review. Deployed to production (`cafe-os` on Vercel) and verified
live; both schema migrations applied to Neon (`neondb`).

### Schema changes (applied to prod)
- `db/migrations/2026-07-13-employment-to-membership.sql` — moves café-scoped employment
  data (`job_title`, `annual_leave_balance`, `medical_leave_balance`, `hourly_rate`,
  `employment_active`) from the global `profiles` row onto `cafe_memberships`; adds
  `profiles.token_version` for session revocation. Additive + idempotent; backfilled 8
  memberships. Old `profiles` employment columns kept (deprecated) pending soak.
- `db/migrations/2026-07-13-telegram-link-codes.sql` — new `telegram_link_codes` table for
  authenticated, single-use, short-lived Telegram link codes.

### Blockers fixed
- **Stripe webhook auth** — `/api/webhooks/stripe` added to middleware public prefix; it was
  401'd before signature verification could run (`src/middleware.ts`).
- **Cross-tenant account takeover** — Option A data-model split: employment now lives on the
  membership, so a café owner can only edit a person's terms in their own café. Owner "disable"
  maps to per-café `employment_active`, not the global account. PIN reset restricted to
  single-café users and bumps `token_version` (`admin/users/[id]/route.ts`, `reset-pin`).
- **Session revocation / stale access** — `requireTenantUser` now rechecks `profiles.is_active`,
  `employment_active`, membership + café status, and `token_version` live on every request;
  `requireSuperAdmin` trusts the DB role, not the JWT (`src/lib/auth.ts`).
- **Attachment SSRF / stored XSS** — attachment URLs validated for https + exact Blob host +
  own-cert path on write (all leave types); stream endpoint re-validates host, forces
  `Content-Disposition: attachment` + `nosniff` + a path-derived type allowlist
  (`src/lib/storage.ts`, `leave-requests/[id]/attachment/route.ts`).
- **Telegram hijack** — removed phone-based `/link`; new session-gated `POST /api/telegram-link`
  mints a single-use code consumed atomically by the webhook, private-chat only. UI:
  `TelegramLinkButton` on the leave page.

### Other fixes
- Impersonation reversibility — new `POST /api/auth/stop-impersonating` reconstructs the admin
  session from `impersonator_id` after re-checking DB super-admin status; disabled users can no
  longer be impersonated; impersonation token capped at 1h.
- Super-admin sign-out now POSTs (was a GET returning 405).
- `APP_BASE_URL` — removed the wrong `cafeos.app` default; resolved at call time, throws in prod
  if unset.
- Payroll integrity — `total_hours` derived server-side (no client trust); `entry_date` must fall
  in the timesheet month; entry writes lock the parent timesheet and re-check status in-tx.
- Offboarding — staff removal soft-suspends the membership (preserves pay/leave history) instead
  of hard-deleting it.

### Decisions
- **Option A over guard-only** for the employment data model — moving fields to the membership
  fixes the takeover at the root rather than bolting on authorization checks that the global PIN
  would still defeat.
- **PIN reset: single-café restriction** over a must-change-PIN flow — since the PIN is a global
  credential, blocking owners from resetting multi-café users' PINs actually closes the
  cross-café hijack, which must-change alone would not.
- **Impersonation: reconstruct from `impersonator_id`** over stashing the admin token — re-checks
  the live DB role instead of restoring stale privilege.

### Remaining (tracked in tasks/todo.md)
Phase 3 tail (approve/reject serialization, signature bounds, client autosave ordering),
Phase 4 (billing/onboarding atomicity), Phase 5 (notification reliability + profile privacy),
Phase 6 (PWA icons/service worker, a11y, product bugs, security headers, repo health).

## 2026-05-04 — Multi-tenant Rewrite "Mighty Creek" (Phases A–H)

### Summary
Full multi-tenant conversion of CafeOS. Multiple independent cafes can now share the same deployment with complete data isolation, self-serve onboarding, and a super admin control plane.

### Schema changes (run on Neon before deploying app)
- `db/migrations/2026-05-04-multitenant-additive.sql` — additive migration: new `cafes` + `cafe_memberships` tables, `cafe_id` on all business tables (backfilled from seeded Main Cafe), `is_super_admin` on profiles, `impersonator_id` on audit_log, GUC helper, updated audit triggers, composite indexes
- `db/bootstrap-super-admin.sql` — one-time script to promote a profile to super admin

### Phase H migrations (run ≥1 week after prod soak)
- `db/migrations/2026-05-04-drop-profile-role.sql` — drops `profiles.role` column
- `db/migrations/2026-05-04-tripwire-triggers.sql` — installs `assert_cafe_match()` BEFORE INSERT/UPDATE on 6 tables

### New files
- `src/lib/cafeContext.ts` — server-side `getActiveCafe()` helper
- `src/app/c/[slug]/layout.tsx` — per-cafe server layout with metadata + impersonation banner
- `src/app/c/[slug]/manifest.json/route.ts` — dynamic per-cafe PWA manifest
- `src/app/login/select/page.tsx` — multi-membership cafe picker
- `src/app/start/page.tsx` + `src/app/api/start/route.ts` — self-serve cafe onboarding with IP rate limiting
- `src/app/super/layout.tsx`, `page.tsx`, `cafes/[id]/page.tsx`, `admins/page.tsx` — super admin UI
- `src/app/api/super/cafes/route.ts`, `[id]/route.ts`, `[id]/approve/route.ts`, `[id]/suspend/route.ts`, `[id]/impersonate/route.ts` — super admin APIs
- `src/app/api/super/admins/route.ts` — super admin grant/revoke
- `src/app/api/auth/select-cafe/route.ts`, `switch-cafe/route.ts` — multi-cafe session management

### Modified files
- `src/lib/auth.ts` — JWT carries cafe_id/slug/role/is_super_admin/impersonator_id; `requireTenantUser()` / `requireSuperAdmin()` / `requireManagerInCafe()` / `requireOwnerInCafe()`; `profiles.role` removed from SELECT
- `src/lib/db.ts` — `withTenantTx()` with parameterised GUC set_config
- `src/lib/validators.ts` — `MembershipRole` primary, `Role` backward-compat alias
- `src/lib/notifications.ts` — all queries scope through cafe_memberships; `APP_BASE_URL` env var; `notifyCafeSignup` added
- `src/lib/storage.ts` — `cafeId` required; path `medical-certificates/{cafeId}/{userId}/...`
- `src/middleware.ts` — slug-vs-JWT enforcement, legacy redirect block removed (Phase H)
- `src/context/AuthContext.tsx` — active_cafe, memberships, switchCafe()
- `src/app/layout.tsx` — generic platform metadata
- `src/app/login/page.tsx` — "Apply for access" link to /start
- `src/app/api/auth/login/route.ts`, `me/route.ts` — multi-membership aware
- All routes under `src/app/c/[slug]/...` — moved from flat paths; all queries gain `AND cafe_id = ctx.cafeId`
- All API routes — `requireTenantUser()`, `cafe_id` in every query/insert, `withTenantTx()`
- `src/app/api/leave-requests/route.ts` + `[id]/route.ts` — JOIN cafe_memberships for role
- `src/app/api/timesheets/route.ts` + `[id]/route.ts` — JOIN cafe_memberships for role
- `src/app/api/admin/users/route.ts` — removed `role` from INSERT INTO profiles

### New env var required
- `APP_BASE_URL` — public base URL (e.g. `https://cafeos.app`)

### Known open item
- Medical cert download route: old blobs (pre-Phase E) use 2-segment paths and will fail `ownerFromPath` ownership check. Needs blob migration or backward-compat handling before Phase H migration.
