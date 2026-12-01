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

Milestones M2–M7 (policy, outbound, pipeline/timers, LLM chain,
reliability, live smoke test) land in that order per PRD section 15; each
has its own exit check before the next starts.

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
