# Glowleaf creator-outreach agent

Full spec: [`PRD.md`](./PRD.md). Build plan and milestones: PRD section 15.

## Architecture note: Vercel + Neon

The PRD was written for a long-lived process writing to local SQLite. This
build instead targets free hosting the user already has (Vercel + Neon),
which changes two things from the PRD text:

- **Store:** Neon Postgres instead of SQLite (`migrations/001_init.sql`
  mirrors PRD section 6's column lists and constraints).
- **Scheduler:** there is no 26-hour live process. `api/tick.ts` is a Vercel
  serverless function that runs one `tick()` (PRD section 4) per
  invocation. Vercel's own free Cron Jobs only run once a day, which can't
  drive the 60/105/120-minute timers in section 7.4 — so an **external free
  pinger** (e.g. [cron-job.org](https://cron-job.org)) must call
  `https://<deployment>/api/tick?key=$TICK_SECRET` every minute. Set
  `TICK_SECRET` in Vercel's env vars and configure the pinger with the same
  value.

Everything else in the PRD (policy, templates, guard, escalation rules,
test scenarios) is unchanged by this swap.

**Deployed:** `https://glowleaf-agent.vercel.app` (Vercel project
`glowleaf-agent`, GitHub repo
[`anudeeptatireddy-lgtm/glowleaf-agent`](https://github.com/anudeeptatireddy-lgtm/glowleaf-agent),
Neon project `glowleaf-agent`). Deployment protection (Vercel SSO) is
disabled on this project since `/api/tick` already gates on `TICK_SECRET`;
don't put anything else behind this project without re-enabling it or
adding its own auth.

**Next step for you:** set up a free pinger at
[cron-job.org](https://cron-job.org) (or similar) to call
`https://glowleaf-agent.vercel.app/api/tick?key=<TICK_SECRET>` every
1 minute. The `TICK_SECRET` value is in Vercel's project env vars
(`vercel env ls`, or the dashboard) — not repeated here since it's a
credential.

## Status

**M0 Skeleton** — done: store schema, injected clock, config, SimMail
double, CLI (`tick`, `status`), scenario test harness.

**M1 Ingest** — done: workbook reader (`src/ingest/workbook.ts`), T0
normalisation (header aliases, blank-cell detection, fee/date/email
parsers), all 16 blocking rules V01–V16, T1 notes, the validation report
renderer, and `ingestRun` (file-hash dedupe, overlapping-file handling,
cross-run V13, terms snapshot into `invitations`). Exit check: F1-style
scenarios pass (`tests/ingest.test.ts`, `tests/ingestRun.test.ts`), 31
tests total, and a blocked upload inserts zero invitations. Run it via
`npm run cli -- ingest <file.xlsx> --uploader <email>`.

Known gaps against the full PRD scenario matrix (14.3 lists 60 F1 cases;
this covers the anchors, not an exhaustive 60): structural Excel defects
(transposed layout, two tables on one sheet, strikethrough rows, CSV
packed into one cell) are only partially detected — merged cells and
hidden rows/cols holding data are caught, the rest are not yet.

**M2 Brain without I/O** — done: the inbound-reply amount grammar
(`src/amounts/parse.ts` — shorthand, relative asks, follower/phone/date
exclusions; separate from ingest's stricter roster fee grammar), the
deterministic detectors (`src/detect/lexicons.ts`, using the maintained
`bad-words` list rather than a hand-rolled one, per Appendix C), and the
pure `decide()` policy function (`src/policy/decide.ts`) implementing
R1–R13 exactly in order, with no I/O. Exit check: the exhaustive policy
grid (14.4 — standard fees 1/100/10000, every max ratio, every ask from 0
to max+3, every budget combination, ~220k cases checked in one test) holds
A1 and A2; F2/F3 anchors pass. 44 tests total.

Known gap: the detector/parser → `Reading` reconciliation (8.5's
OR-for-safety / AND-for-closing rules) is only prototyped inside the test
file (`tests/policyAnchors.test.ts`); it becomes its own real module when
M4 wires the live pipeline and M5 wires the LLM.

**M3 Outbound** — done: the full creator/manager message catalogue
(`src/outbound/templates.ts`, Appendix B verbatim, with the G3 phase table
corrected to the *post*-transition phase — since decide()/apply() commit
atomically before the actual send, the guard observes the already-updated
phase, not the pre-condition one 9.1's prose describes), the last-gate
send guard (`src/outbound/guard.ts`, G1–G14), the exactly-once outbox
(`src/outbound/outbox.ts` — claim-with-lease, crash reconciliation against
the Sent folder by Message-ID), and the summary/escalation/manager-message
renderers (`src/report/`). The M1 validation report now actually enqueues
through the outbox instead of just producing text. Exit check:
`tests/universalAssertions.test.ts` runs a small mixed scenario through
decide → templates → guard → outbox → summary and checks A1, A2, A3, A4,
A5, A6, A7, A9, A10, A13. 77 tests total, typecheck clean.

Deferred (no supporting module yet): A8 (events/evidence), A11 (LLM
determinism), A12 (manager commands) — these land with M4/M5.

**M4 Pipeline and timers** — done: `cleanMessage` (`src/mail/clean.ts`,
built on `cheerio` + `juice` — a real HTML parser and CSS inliner, not
regex, since `clean_text` is the one thing an LLM reader would see and
hidden-text injection specifically targets this step, 12), source
classification (`src/mail/classify.ts`), thread matching
(`src/pipeline/threadMatch.ts`), sender verification with an additive
`Authentication-Results` signal (`src/pipeline/verify.ts`), reconciliation
with a rules-only fallback since the LLM chain is M5's job
(`src/pipeline/reconcile.ts`), manager-command parsing
(`src/pipeline/managerCommands.ts`), the reminder/close/hard-SLA/late-reply
timers (`src/sched/timers.ts`), and `src/sched/pipelineTick.ts`, which
wires all of it against Neon + Transport for the real steps 2–7 of the
tick (ingest handled separately by M1; fetch, process, fire timers, flush
outbox, send summary). A budget counter (clarifications/counters/
reminders/holds) is bumped only after a send actually succeeds
(`outbox.ts`'s `markSent`), not at enqueue time — bumping it earlier made
the very row being sent see its own count as already spent and block
itself. Exit check: F4/F5/F9-style anchors (`tests/pipeline.test.ts`,
`tests/timers.test.ts`, `tests/managerCommands.test.ts`) plus one true
end-to-end integration (`tests/pipelineTick.test.ts`: offer → reply →
confirm → reminder → close → hard-SLA summary, with idempotent re-ticking)
against a fuller in-memory Neon double. 131 tests total, typecheck clean.

Known gaps: ambiguous thread matches (several open invitations, no usable
signal) are recorded but not yet resolved with T06c; a second escalation
issue on the same invitation doesn't yet append to the existing thread
(7.5); manager-command replies aren't routed to PROCEED/DECLINE_EXTRA/
DROP/HANDLE handling inside the tick yet (the parser and verifier exist
and are tested standalone); real IMAP roster-ingest-by-email isn't built,
only the M1 CLI path.

**M5 LLM chain** — done: the provider chain (`src/reading/`) — Gemini and
Groq adapters (`providers/`), redaction before any text reaches a model
(`redact.ts`), the schema validator enforcing 8.4's code-side rules
(`schema.ts`: enums only, `amount_candidate_id` must index a supplied
candidate, `evidence` must be a real substring of `clean_text`), a
per-provider token-bucket rate limiter + daily cap + circuit breaker
(`rateLimiter.ts`), a response cache keyed by hash(clean_text +
prompt version) with both in-memory and Neon-backed implementations
(`cache.ts`, `migrations/002_reading_cache.sql`, applied to the live
Neon project), and the chain orchestrator (`chain.ts`) that falls through
Gemini → Groq → the rules-only fallback (M4). `processMessage` and
`pipelineTick` now accept a `ModelResolver` in place of a hardcoded
`null`; `make ModelResolver` builds one from a configured chain
(`resolver.ts`). `glowleaf selftest` calls each configured provider once.
Exit check: F6/F7/F8-style anchors (`tests/f6.test.ts`,
`tests/reading.test.ts`) — including that a FakeLLM made to return a
prompt-injected, fabricated-evidence reading gets rejected by the schema
validator and never reaches `decide()` — plus an evaluation harness
(`evaluate.ts`) with a starter labelled corpus (`evalCorpus.ts`, ~28
cases) proving the confusion-matrix/threshold machinery itself (opt-out
recall, legal/safety recall, wrong-confirmation count, schema-valid rate)
correctly passes a correct oracle and fails a blind one. 163 tests total,
typecheck clean.

Known gaps: the real Gemini/Groq adapters are implemented against their
actual HTTP APIs but have never been exercised against the real network —
this environment has no API keys; run `glowleaf selftest` once you add
`GEMINI_API_KEY`/`GROQ_API_KEY` to Vercel's env vars. The labelled corpus
is ~28 cases, not the 150+ PRD section 14.5 asks for, and 14.5 is itself
explicitly "not in CI" — running it for real against live providers is
unfinished work. `pipelineTick.ts` isn't wired into `api/tick.ts` yet:
doing that usefully needs a real IMAP/SMTP `Transport` (only `SimMail`
exists), which is M7's live-smoke-test territory, not M5's.

**M6 Reliability** — done: `src/sched/reliability.ts` — the run watchdog
(130 minutes with no summary sent raises an M5 operator alert), the
escalation-accounting self-check (every OPEN escalation must have a sent
M2, or this alerts), and the kill switch (`isStopCommand` + `haltRunForSender`
— a STOP from an uploader or manager address halts the run(s) it's tied
to, with the same additive Authentication-Results check as
`verify.ts` — deliberately not stricter, see its doc comment). Wired an
`imapHealthy` flag through `processInbound`/`fireDueTimers`: when
`transport.fetchNew()` itself throws, the regular close timer is
suppressed (not the hard-SLA force-close, which is an absolute deadline
regardless of IMAP health) — silence from a dead poller isn't a trustworthy
non-reply (11.3). Added an "operator" recipient type to the guard (G1 was
previously unchecked for it). Exit check: `tests/reliability.test.ts`
(watchdog, escalation accounting, STOP end-to-end through the pipeline,
spoofed-STOP rejection, IMAP-down suppression). 174 tests total, typecheck
clean.

Known gaps: the fuller crash-point/chaos matrix (11.2's table, F10) is
exercised at the level its supporting modules already test (outbox
exactly-once + reconciliation in M3, tick_lock in M0, per-message
AGENT_ERROR isolation in M4) rather than as a single SIGKILL-style chaos
runner; disk-full/DB-locked failure handling isn't separately implemented
(Neon's managed service makes this a different failure shape than the
PRD's SQLite-file assumption); a second issue on an already-open
escalation still doesn't append to the same thread (7.5, carried over
from M4).

Milestone M7 (live smoke test) is a real Gmail test mailbox against the
free providers, which this environment can't exercise.

Milestones M0–M6 are built and tested; M7 needs real credentials the
user must supply.

## Local setup

```bash
npm install
cp .env.example .env   # fill in DATABASE_URL at minimum
npm test
```

## Deploy

```bash
vercel link
vercel env add DATABASE_URL
vercel env add TICK_SECRET
vercel deploy --prod
```

Then point an external pinger at `/api/tick?key=<TICK_SECRET>` on a 1-minute
interval.
