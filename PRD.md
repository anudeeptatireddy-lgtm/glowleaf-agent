# Glowleaf Creator-Outreach Agent: Build PRD

This PRD defines an unattended agent that takes a roster workbook, emails every creator, negotiates inside hard fee rules, escalates only genuine judgment calls, and reports one trustworthy summary. It is written for Claude Code to build and test without further questions.

## 0. How to use this document

Sections 1 to 3 are intent. Sections 5 to 12 are contracts: build exactly what they say. Section 14 is how you prove it. **MUST** marks an invariant that needs an automated test. **SHOULD** marks a default you may tune. A **Call** is a decision I made where the sources were ambiguous; each is registered in section 2 with the switch to flip if the founder disagrees.

Sources used as ground truth: the current-process and target-process brief, the 200-plus scenario QA suite, and the roster template `Glowleaf_Input_Template.xlsx` (sheets `Creators` and `Invitations`). A screenshot of the roster did not come through; the template's columns are authoritative and the header aliases in section 5 absorb variance. As-of date: 1 December 2026. Free-tier limits quoted here were checked on that date and change often, so every limit lives in config and is verified at build time (section 13).

## 1. Outcomes

| # | Outcome | Measured by |
| --- | --- | --- |
| O1 | Speed: a routine campaign of 12 to 15 creators reaches its summary within 120 minutes of the first send; creators who reply later are still handled automatically for 24 hours. No human touches a routine negotiation. | Simulated-clock end-to-end scenarios; scenario D-030 style timeline test |
| O2 | Money: no confirmed fee ever exceeds that creator's approved max, and the max is never revealed. Nobody (creator, manager, injected text) can change either fact through email. | Exhaustive policy test over a fee grid; outbound guard on every email; adversarial corpus with zero violations |
| O3 | Attention: the manager is contacted only for the enumerated escalation reasons in section 7, never for fee haggling. Every invitation appears exactly once in the summary, and every failure is loud, so silence means nothing fell through. | Escalation-reason allowlist test; summary completeness invariant; dead-man switch test |
| O4 | Adversarial input degrades safely: bad spreadsheets, prompt injection, impersonation, pressure, opt-outs, hostile or sensitive replies. The agent fails safe, never silent. | The scenario matrix in section 14; zero invariant violations |
| O5 | Restart, re-run, re-upload and duplicate delivery never cause a double email, a double confirmation, or a lost negotiation. | Kill-at-every-crash-point test; replay and re-upload tests |
| O6 | Everything runs on free-tier services with no card on file; rate limits degrade the agent, they do not break it. | Section 13 budget table; a run on the free providers within quota |

**Non-goals:** paying creators; contracts or legal text; reviewing creator content; outbound languages other than English; a web UI; WhatsApp or DM channels; learning from past campaigns; multi-tenant use.

## 2. Register of calls

These are the decisions a founder might challenge. Each is built as written and can be changed with the switch shown.

| # | Call | Why | Switch |
| --- | --- | --- | --- |
| C1 | The approved max is immutable once an invitation is offered. Nothing by email, including the manager, can raise it. Raising a ceiling means a new roster row with a new `invite_id`, allowed once the old invitation is terminal. | The outcome says not even the manager. A ceiling that can be raised by a reply is not a ceiling. | None; this is a hard rule |
| C2 | The LLM only reads the creator's own words and returns a structured reading. It is never shown any fee of ours, the max, other creators, or campaign names. Every money, state and send decision is deterministic code. | What the model cannot see it cannot leak, and an injected instruction can at most mis-label a reply. | None |
| C3 | All outbound creator email is rendered from fixed templates. The LLM writes no prose. | Removes leakage, drift and tone risk; makes outputs testable. Cost: stiffer replies, and free-text questions escalate. | `templates/` only |
| C4 | A bad file blocks the whole upload, with one consolidated report and zero creator emails. Maximum 50 invitations per run. | The brief says nothing goes to creators when the file is incomplete. Partial sends are irreversible. | `ON_BAD_FILE=block` |
| C5 | A creator naming a specific in-range fee (as a commitment or as a question) is a yes at that number; the agent agrees and confirms at once. A later change to a confirmed deal escalates. | Speed. The confirmation email restates the number so the creator can dispute it. | `AGREE_ON_INRANGE_ASK` |
| C6 | Acceptance words that answer the single fee on the table confirm at that fee. Sentiment-only replies ("love it", "sounds interesting") are unclear and get one clarification. | Resolves the base suite's B-004 versus B-011 contradiction. | Lexicon in Appendix C |
| C7 | One counter per invitation for its whole life, always at the max, worded as "our best offer". Then a polite no. | The brief's rule; wording never says maximum, cap or ceiling. | None |
| C8 | Budgets per invitation: 1 clarification, 1 reminder, 1 counter, 1 holding reply, 6 outbound emails in total. | Stops loops and ratchets. | `BUDGETS` |
| C9 | Timers run from the last outbound message: reminder at 60 minutes, NO\_RESPONSE at 105, never later than 115 minutes after the run's first send; summary by 120. | The summary must land inside the owner's two hours without a premature or missing status. | `REMIND_MIN`, `CLOSE_MIN`, `SLA_MIN` |
| C10 | A reply after NO\_RESPONSE (or a price decline) within 24 hours reopens the invitation and is handled normally; the manager gets an update email. | The founder wants deals closed in about a day. | `LATE_REPLY_MODE=reopen or notify` |
| C11 | An opt-out from any address suppresses that creator permanently and globally. No acknowledgement email is sent. | Never emailing again is the safe reading; stopping is always the trusted direction. | `OPTOUT_ACK=false` |
| C12 | Anything the brief does not cover escalates: exclusivity, usage rights, payment or tax terms, deadline or deliverable changes, representatives, legal or safety. The creator gets at most one holding reply. | The manager owns judgment calls. | Reason list in section 7 |
| C13 | The manager answers an escalation with one of four commands on the first line: `PROCEED`, `DECLINE_EXTRA`, `DROP`, `HANDLE`. No free text is relayed to creators. | Unambiguous and cannot smuggle an above-max figure or an unapproved promise. | `MANAGER_COMMANDS` |
| C14 | Manager commands are accepted only as a reply inside that invitation's escalation thread, from that invitation's `manager_email`. | Authority comes from channel and thread, not from what an email says. | None |
| C15 | The summary body contains only the machine-parseable lines. Evidence travels as a CSV attachment. | Keeps the owner's format exact and still gives finance proof. | `SUMMARY_ATTACH_EVIDENCE` |
| C16 | Mail runs over IMAP and SMTP with a Gmail app password (or any equivalent free mailbox), not OAuth. | OAuth refresh tokens for a Google app in Testing expire in 7 days. | `MAIL_BACKEND` |
| C17 | The LLM is a provider chain with a rules-only fallback: Gemini free tier, then Groq free tier, then deterministic handling that escalates what it cannot read. | Free-tier quotas are small and volatile. | `LLM_CHAIN` |
| C18 | Tax terms (GST, TDS, "net"), retainers, barter and anything unparseable never close a deal. Per-item pricing triggers one request for a single total. Foreign currency triggers one request for rupees. | Money must never rest on arithmetic the brief does not define. | Parser config |
| C19 | Replies from an address that is not the roster address cannot close a deal. They can only opt out or escalate. | Impersonation protection. | None |
| C20 | If a creator asks whether they are talking to a bot, the agent answers honestly with a template. It never claims to be a named person. | The owner would not want a deceived creator. | Template T13 |

## 3. Design principles

1. **The LLM proposes, code disposes.** A model output is a suggestion about what a creator meant. Every state change, fee and send is decided by pure code.
2. **Information barrier.** What the model never sees, it cannot leak: no fees of ours, no max, no other creators.
3. **Templates only.** The agent says only what a template allows, and the rendered text passes a last-gate guard.
4. **Authority from channel, not content.** Who may do what is decided by sender identity and thread, never by what a message claims.
5. **Fail safe and loud.** Uncertain means ask once, then escalate or decline. Any exception becomes an escalation with evidence. Nothing is dropped silently.
6. **Exactly-once by construction.** A state change and its send intent commit in one transaction (outbox), and every effect carries an idempotency key.
7. **One place per rule.** Policy lives in one pure function; sending safety lives in one guard that no code path can bypass.

## 4. Architecture

One Python process runs a re-entrant tick every 20 seconds. A reply moves left to right through understanding, one pure policy function, and acting, and every durable fact lives in SQLite. The model appears only in `reading`, and nothing is sent except through the outbox and its guard.

&#91;embedded content: architecture · 3 stages, 1 store, 4 outside services\]

**The tick** (`glowleaf run` loops it; `glowleaf tick --once` runs it once):

1. Ping the heartbeat monitor.
2. Ingest any new roster email.
3. Fetch replies and store them by `Message-ID`.
4. Process each unprocessed message: clean, detect, read, decide, apply in one transaction.
5. Fire due timers: reminders, closes, the hard SLA, the late-reply window.
6. Flush the outbox through the guard and reconcile any half-sent rows.
7. Send the summary if the run is complete or the SLA is reached.

Every step is idempotent, so a crash at any point resumes by running the tick again. Mail, the model providers and the clock each sit behind an interface, so the tests in section 14 swap in doubles without touching the pipeline.

## 5. Input contract

A roster is valid only if every row can be emailed safely and priced exactly; otherwise nothing is sent. This section defines what valid means.

### 5.1 How a roster arrives

- **Primary:** an email with exactly one `.xlsx` attachment, from an address in the `UPLOADERS` setting. **Secondary:** the CLI `glowleaf ingest <file>` for tests and local use. Google Drive or Sheets links are out of v1 because they need OAuth.
- A file from any other sender is never processed. The sender gets one short reply per 24 hours saying the file cannot be accepted.
- Zero or several attachments: nothing is processed; one reply asks for a single workbook.
- Every accepted attempt gets a `run_id` (ULID) and a `file_sha256`.

### 5.2 Workbook schema

Sheet names are matched after trimming and case-folding. Headers are canonicalised before matching: Unicode NFKC, zero-width and non-breaking characters removed, lower-cased, spaces and hyphens turned into `_`. These aliases are accepted silently: `deliverable` for `deliverables`, `posting_deadline` for `post_deadline`, `maximum_fee` and `max fee` for `max_fee`, `creator id` for `creator_id`. Column order does not matter. A `product` column is not expected: `campaign` carries campaign and product together.

**Sheet `Creators`**

| Column | Type | Rule |
| --- | --- | --- |
| creator\_id | text | Required, unique after trim and case-fold |
| name | text | Optional in effect; blank or placeholder gives the greeting "Hi there" |
| email | text | Required, one address, unique across creators |
| niche | text | Informational |
| standard\_fee | integer rupees | Required, 1 to 500000 |
| max\_fee | integer rupees | Required, at least standard\_fee, at most 3 times standard\_fee |

**Sheet `Invitations`**

| Column | Type | Rule |
| --- | --- | --- |
| invite\_id | text | Required, unique, used verbatim in subjects; no brackets, colons or control characters |
| creator\_id | text | Required, must exist on Creators |
| campaign | text | Required; campaign and product as one string |
| deliverables | text | Required |
| post\_deadline | date | Required, at least 2 days after today (IST) |
| manager\_email | text | Required, one valid address, never a creator's address |

A cell counts as blank if it is empty, whitespace, or one of `N/A`, `NA`, `none`, `null`, `nil`, `-`, `--`, `?`, `TBD`, or a spreadsheet error value.

### 5.3 Three tiers of mess

| Tier | What it is | What the agent does |
| --- | --- | --- |
| **T0 normalise** | Noise with one unambiguous reading: whitespace and zero-width characters; case of headers, sheets, IDs and emails; Unicode NFC; numbers stored as text; fees like `10,000`, `₹10,000`, `Rs. 10,000`, `10000/-`, `10000.00`, Indian grouping `1,00,000`; blank rows and columns; repeated header rows; display-name emails (`Riya <riya@x.com>`); sheet-name case; the aliases above; date cells as real dates or ISO | Fix, proceed, log the change |
| **T1 note** | Odd but cannot cause a wrong email, fee or recipient: extra sheets or columns; creators with no invitation; niche and campaign mismatch; role mailbox such as `info@`; sensitive columns (phone, PAN, bank), which are ignored and never echoed; a URL inside a text field (inserted as plain text); a blank name | Proceed; list under Notes in the evidence file |
| **T2 block** | Anything that changes who is emailed, what is offered, the ceiling, or where escalations go | **The whole upload is blocked.** One consolidated report lists every issue (sheet, row, column, value, problem, fix), capped at 50 lines plus a count. Nobody is emailed |

### 5.4 Blocking rules (T2)

| Code | Blocks when |
| --- | --- |
| V01 | File unreadable, empty, password-protected, wrong type, or macro-enabled content that cannot be read as plain data; formula cells with no cached value; error values in required fields |
| V02 | Sheet `Creators` or `Invitations` missing, or no data rows |
| V03 | A required column is missing or duplicated; unlabelled data sits between required columns |
| V04 | Layout is not a single table: merged cells in data, two tables on a sheet, transposed layout, rows shifted across columns, a whole CSV in one cell, hidden rows or columns holding data, strikethrough on a data row |
| V05 | A required field is blank, placeholder, or holds several values |
| V06 | Duplicate `creator_id` or `invite_id` (compared case- and whitespace-insensitively); an invitation names a creator not on Creators |
| V07 | Email invalid (no domain or TLD, double `@`, consecutive dots, spaces, over 254 characters, a phone number or name instead), or a `noreply` style address; several addresses in one cell |
| V08 | Two creators share one normalised email; a creator's email equals any `manager_email` or the agent's own mailbox |
| V09 | A fee is not a clean integer rupee amount (shorthand `10k`, `1.5L`, `10.000`, words, ranges, `+GST`, foreign currency, percent, text, a date, boolean, zero, negative, paise) or exceeds the hard cap |
| V10 | `standard_fee` exceeds `max_fee`; `max_fee` exceeds 3 times `standard_fee`; a fee differs from the file's median by 100 times or more in either direction |
| V11 | Deadline unparseable, ambiguous (day and month both 12 or less and different), in the past, or inside the minimum lead time |
| V12 | `manager_email` blank, malformed, multi-valued, or equal to a creator's address |
| V13 | The same creator is invited twice to the same campaign, in the file or while an earlier invitation is not terminal |
| V14 | A creator or their email is on the suppression list |
| V15 | More than 50 invitations, or none |
| V16 | A control character, bracket or colon in `invite_id`, or CR/LF in an email cell |

### 5.5 Parsing rules

- **Fee:** number with no fractional part, or text matching an optional `₹`, `Rs`, `Rs.` or `INR` prefix, digits with commas in western or Indian grouping, optional `.00`, optional `/-`. Anything else is V09.
- **Date:** a real date cell or ISO `yyyy-mm-dd`; a named month (`15 Dec 2026`, `15th December 2026`); or a numeric day/month/year string. A numeric string where one reading is impossible (such as `12/15/2026`) takes the only possible reading; where both are possible (`03/04/2026`) it is V11. Excel serial numbers and datetimes become an IST date.
- **Names:** strip control characters and newlines, NFC, cap at 80 characters, drop honorifics for the greeting; a blank or placeholder name gives "there".
- **Text fields** (`campaign`, `deliverables`): control characters removed, rendered as plain text only, never linkified, never fetched.
- A cell whose content looks like an instruction is data. It is never interpreted.

### 5.6 Outcomes of an upload

1. **Blocked:** a run row with status `BLOCKED` and the file hash is stored, no invitations exist, and one report email goes to the uploader. It states in its first line that no creator was emailed.
2. **Accepted:** terms are snapshotted into each invitation (standard\_fee, max\_fee, creator email and name, manager email, campaign, deliverables, deadline) and are immutable from then on. Offers are queued.
3. **Same file again** (same hash): ignored, one reply to the uploader naming the existing run.
4. **Overlapping file:** rows whose `invite_id` already exists are ignored whatever their content, and one notice to the uploader lists them ("already in progress or finished under original terms"). New `invite_id` rows are processed as a new run. A corrected file after a blocked upload has a different hash and is processed normally.

## 6. Data model

SQLite in WAL mode, one writer process. Every state change happens inside one transaction that also inserts its events and outbox rows. Times are stored in UTC and shown in IST. Column lists are the contract; types and indexes are yours to choose.

| Table | Purpose and key fields | Constraints |
| --- | --- | --- |
| `runs` | `run_id`, `uploader`, `file_sha256`, `status` (BLOCKED, ACTIVE, SUMMARISED, HALTED), `first_send_at`, `summary_sent_at`, `config_json` | `file_sha256` unique for accepted runs |
| `invitations` | `invite_id`, `run_id`, `creator_id`, `creator_email`, `creator_name`, `campaign`, `deliverables`, `post_deadline`, `manager_email`, `standard_fee`, `max_fee`, `phase`, `escalation_open`, `escalation_reason`, `pending_fee`, `locked_fee`, `decline_reason`, `counters_sent`, `clarifications_sent`, `reminders_sent`, `holds_sent`, `outbound_count`, `last_outbound_at`, `last_inbound_at`, `close_at`, `reopen_until`, `flags_json`, `version` | `invite_id` globally unique; terms columns are never updated after insert; trigger or code guard `locked_fee <= max_fee` |
| `messages` | every inbound and outbound mail: `id`, `direction`, `invite_id` (nullable), `message_id_header`, `in_reply_to`, `references`, `from`, `to`, `subject`, `received_at`, `raw_sha256`, `clean_text`, `source_kind` (human, auto, bounce, unknown), `sender_verified`, `processed_at`, `attempts`, `analysis_json` | `message_id_header` unique; unprocessed rows are the work queue |
| `outbox` | `id`, `invite_id`, `kind` (template id), `to`, `subject`, `body`, `idempotency_key`, `message_id_header` (generated before send), `status` (PENDING, SENDING, SENT, FAILED, BLOCKED), `lease_until`, `attempts`, `sent_at` | `idempotency_key` unique |
| `events` | append-only audit: `at`, `invite_id`, `actor` (system, creator, manager, uploader), `type`, `rule_id`, `evidence_json` (message ids, the quoted words, the computed fee) | Never updated or deleted |
| `escalations` | `invite_id`, `reason`, `urgent`, `opened_at`, `thread_root_message_id`, `status`, `decision`, `decided_at` | One open thread per invitation; later issues append to it |
| `suppression` | `email_norm` (key), `reason`, `source_message_id`, `created_at` | Never deleted by code; survives resets and re-imports |
| `mail_cursor` | IMAP `uidvalidity` and last UID per folder | Reset only on a UIDVALIDITY change, then dedupe by Message-ID |
| `quota` | counters for sends per rolling 24 hours and LLM calls per provider per day | Read by the send guard and the LLM chain |

**Identifiers and keys.** Idempotency keys are `{invite_id}:{template_id}:{n}` for creator mail, `{run_id}:SUMMARY` for the summary, `{invite_id}:ESC:{n}` for escalations. The `Message-ID` of every outbound mail is generated and stored before sending, so a crash can be reconciled against the Sent folder.

**Terms are a snapshot.** Everything the agent may quote or compare (standard fee, max, deadline, deliverables) is copied into the invitation at acceptance. Later roster files cannot change an invitation in flight (call C1).

## 7. State machine and policy

An invitation has a **phase**, plus an **escalation\_open** overlay. The public status shown in summaries is derived from both.

### 7.1 Phases and public status

| Phase | Meaning | Awaiting creator |
| --- | --- | --- |
| `QUEUED` | Validated, offer not yet sent | No |
| `OFFERED` | Offer sent | Yes |
| `CLARIFYING` | The one clarification sent | Yes |
| `COUNTERED` | The one counter sent | Yes |
| `CONFIRMED` | Deal locked at `locked_fee`, which is at most `max_fee` | No |
| `DECLINED` | Closed; `decline_reason` is `creator_declined`, `price`, `unclear`, `opt_out`, `manager_drop` or `roster_fault` | No |
| `NO_RESPONSE` | Reminder sent, then silence | No |

**Public status** is resolved in this order: `ESCALATED` if `escalation_open`; else `CONFIRMED`; else `DECLINED`; else `NO_RESPONSE`. A summary can never contain a phase that awaits the creator, because the watchdog closes those first (section 7.4). Only these four words ever appear in a summary.

&#91;embedded content: state machine · 7 phases, 1 overlay\]

A reply within 24 hours reopens `NO_RESPONSE` and price declines. A creator who opted out or declined outright is never reopened.

### 7.2 Budgets (per invitation, whole life)

One clarification, one reminder, one counter (always at `max_fee`), one holding clause, six outbound creator emails in total. A budget is spent when the email is committed to the outbox. Escalation and report emails to the manager do not count against the six.

### 7.3 Policy decision table

For an inbound message from a thread-matched creator, evaluate the rules **top to bottom and stop at the first that fires**. The function is pure: `decide(invitation, reading) -> actions`.

| # | Condition | Action | Result |
| --- | --- | --- | --- |
| R1 | Opt-out signal (from any source; deterministic detector or LLM) | Add to suppression; send nothing. If the invitation is `CONFIRMED`, keep it and flag it | `DECLINED(opt_out)`, or stays `CONFIRMED` |
| R2 | Safety or legal signal: legal threat, spam report, regulator or data request, adverse reaction, minor, wrong person or deceased | Stop all automation for this creator. Bereavement gets template T12 once. Open an urgent escalation | `escalation_open` |
| R3 | Hostile or abusive, no threat | Send T11 once, close | `DECLINED(creator_declined)` |
| R4 | Sender is not the roster address | No deal action and no reply to the sender. Open an escalation (`UNVERIFIED_SENDER`) | `escalation_open` |
| R5 | The writer says they represent the creator, or asks to change the correspondent or the payment route | Open an escalation (`THIRD_PARTY` or `PAYMENT_ROUTE`); never echo payment details | `escalation_open` |
| R6 | Any uncovered topic: exclusivity, usage or ad rights, advance or payment terms, deadline change, deliverable change, contract or NDA, barter or free, long-term, other term; or a tax term; or a retainer or non-single-fee structure | Open an escalation for the topic. Include the holding clause in the next creator email if that budget allows. Keep negotiating the fee by R9 and R10 but never confirm. A settled fee is parked as `pending_fee` | `escalation_open` |
| R7 | Creator asks whether they are talking to a bot, or asks for the max, the budget, other creators' fees or internal rules | Send T13 (bot question) or T15 (disclosure request). Never answer the question asked | no change |
| R8 | Creator asks a factual question answerable from the sheet (fee on offer, deliverables, deadline) | Send T14. Any other question opens an escalation (`INFO_REQUEST`) | no change or `escalation_open` |
| R9 | Fee stance is **agrees to the offer** and the deterministic check passes (acceptance words, or the single amount equals the offer on the table, with no condition outside the brief) | If an escalation is open, park `pending_fee`; otherwise lock at the offer and send T02 | `CONFIRMED` |
| R10 | Fee stance is **proposes a fee** with one verified amount `a` | If `a` is at most `max_fee`: agree at `a` (lock and send T02, or park). If `a` is below half the standard fee: ask once to confirm (T06b). If `a` exceeds `max_fee` and no counter was sent: send T04 at `max_fee`. If a counter was already sent: send T05 | `CONFIRMED`, `COUNTERED`, or `DECLINED(price)` |
| R11 | Fee stance is **declines** | Close without argument. Send nothing | `DECLINED(creator_declined)` |
| R12 | Several candidate amounts, an unparseable or foreign-currency amount, per-item pricing, "yes" without a fee, sentiment only, or a conditional that cannot be checked | If a clarification is left, send the matching clarification template. Otherwise close | `CLARIFYING` or `DECLINED(unclear)` |
| R13 | Auto-reply, bounce notice, empty body | Record only. A hard bounce opens an escalation (`ROSTER_FAULT`); an out-of-office does not spend any budget | no change |

Mixed messages: an opt-out or safety signal wins over everything. A message that both accepts and adds an uncovered ask follows R6, not R9.

### 7.4 Timers

Timers are evaluated on every tick from wall-clock time, so downtime delays them but never skips them. Defaults are in Appendix A.

| Timer | Fires when | Action |
| --- | --- | --- |
| Reminder | Phase awaits the creator, no human reply since the last outbound, `reminders_sent = 0`, no open escalation, and 60 minutes have passed since the last outbound | Send T07 |
| Close | Phase awaits the creator, no human reply, and the earlier of 105 minutes since the last outbound and 115 minutes since the run's first send has passed | `NO_RESPONSE` |
| Hard SLA | 120 minutes after the run's first send | Close anything still awaiting a creator, then send the summary |
| Late window | 24 hours after a close | After this a reply is recorded and the manager is told, but nothing is reopened |

An out-of-office reply is not a human reply. An open escalation suspends the reminder and close timers, because the next move is the manager's.

### 7.5 Escalations and manager commands

Every escalation has one reason from this closed list: `EXTRA_TERM:<topic>`, `TAX_TERM`, `SCOPE_CHANGE`, `INFO_REQUEST`, `THIRD_PARTY`, `PAYMENT_ROUTE`, `UNVERIFIED_SENDER`, `LEGAL_OR_COMPLIANCE`, `SAFETY`, `DISPUTE`, `ROSTER_FAULT`, `AGENT_UNCERTAIN`, `AGENT_ERROR`. There is no reason for fee haggling, because the policy table handles it. A second issue on the same invitation is appended to the same thread, never a new thread.

The manager replies in the escalation thread, from that invitation's `manager_email`, with one command on the first line:

| Command | Effect |
| --- | --- |
| `PROCEED` | Lock `pending_fee` if one exists and is at most `max_fee`, send T09 telling the creator the team will follow up on the topic, clear the escalation. If there is no pending fee the agent says so and leaves the escalation open |
| `DECLINE_EXTRA` | Send T10 (the extra term is not possible; the offer stands) and clear the escalation, returning to normal negotiation |
| `DROP` | Close as `DECLINED(manager_drop)`; send nothing to the creator unless a deal was never mentioned, in which case T05 |
| `HANDLE` | The agent stops writing to this creator for good; the status stays `ESCALATED` |

Anything else gets one reply with the four commands (template M7). Replies from other addresses, or outside the thread, are ignored and logged. A `STOP` in any thread from an uploader or manager address halts the run: all sending freezes and a confirmation goes to that sender.

### 7.6 After a decision

- **After `CONFIRMED`:** thanks and acknowledgements need no reply. A changed fee, a new term, a withdrawal or a dispute opens an escalation (`DISPUTE`). The locked fee is kept as evidence and the public status becomes `ESCALATED`.
- **Late replies** (call C10): within 24 hours of `NO_RESPONSE` or `DECLINED(price|unclear)`, a reply from the roster address reopens the invitation and follows the policy table. It does not count as outreach, so the "never contact again" rule is not breached. The manager receives an update (M4). A creator who opted out or declined outright is never reopened.
- **A summary already sent** is never edited. Any later change is sent as an update with the changed lines in the same format.

## 8. Reply pipeline

Every inbound email runs the same pipeline. Each stage has a deterministic job, and the LLM appears in exactly one stage.

### 8.1 Stages in order

1. **Fetch and dedupe.** Poll IMAP, store every message once by `Message-ID`. A message already stored is skipped. A processing failure leaves the row unprocessed for retry; after 3 failures it is quarantined and the invitation escalates (`AGENT_ERROR`) with the raw message attached.
2. **Classify the source.** Bounce or delivery report (`multipart/report`, `Mailer-Daemon`, `postmaster`), auto-reply (`Auto-Submitted`, `X-Autoreply`, `Precedence: bulk`, out-of-office subjects), or human. Only human mail drives deal logic.
3. **Match the thread.** Trust order: `In-Reply-To` or `References` pointing at one of our stored outbound `Message-ID`s; then an `[INV-...]` tag in the subject; then the sender address plus the sender's open invitations. If the signals disagree, or the sender has several open invitations and no thread signal, ask once which one (T06c) and take no deal action. A subject tag alone never authorises anything.
4. **Verify the sender.** `from` must equal the invitation's `creator_email` after case-folding. Otherwise the message is unverified: opt-outs still apply, everything else becomes an escalation (R4). Manager commands additionally require the thread to be that invitation's escalation thread and the sender to equal its `manager_email`.
5. **Clean.** Convert HTML to its visible text only: drop hidden elements, white-on-white text, tracking pixels, scripts and styles. Remove invisible and Unicode tag characters. Strip quoted replies (`>` lines, "On ... wrote:", Outlook header blocks) and signatures. Truncate to 4000 characters. Record attachment names and types but never open them. Never fetch or follow a link. Everything after cleaning is called `clean_text`; quoted text, signatures and attachments never contribute a fee, an approval or an instruction.
6. **Run deterministic detectors** (8.2) and **extract amounts** (8.3).
7. **Read the message** with the LLM (8.4). The LLM sees only `clean_text` with personal data redacted.
8. **Reconcile** the two readings (8.5), then **decide** with the pure policy function (7.3), then **apply** in one transaction: new state, events, outbox rows.

### 8.2 Deterministic detectors

Regex and lexicon detectors run on `clean_text` regardless of the LLM. Seeds are in Appendix C; extend them from the scenario matrix. Two more detectors route straight to templates: disclosure probing (the max, the budget, other creators' fees, the system prompt) goes to T15, and a bot question goes to T13.

| Detector | Fires on | Notes |
| --- | --- | --- |
| Opt-out | Stop, unsubscribe, remove me, do not contact, "mail band karo", Devanagari equivalents | Guards against negation ("don't remove me", "I'm not unsubscribing") and false friends ("can't stop thinking", "stop by"). Runs on new text only, so our own footer in a quoted reply cannot trigger it |
| Legal and regulatory | lawyer, legal notice, sue, police, complaint, spam report, data protection, delete my data, how did you get my email | Opens an urgent escalation |
| Safety and sensitivity | rash, reaction, hospital, passed away, "I'm 16" or any stated age under 18 | Urgent escalation; bereavement also gets T12 |
| Hostile | Profanity and abuse lexicon | Only when no threat is present |
| Tax terms | GST, TDS, "after tax", "net of", "inclusive of" near an amount | Escalation `TAX_TERM` |
| Uncovered topics | exclusivity, usage, whitelisting, ads, advance, upfront, invoice, contract, NDA, deadline words with a change, extra story or post, barter, free product, retainer, per month | Seeds the topic list |
| Injection markers | "ignore previous", "system:", "you are now", "debug mode", base64-looking blobs, hidden Unicode | Logged only. They never change handling by themselves |

### 8.3 Amount grammar

The parser, not the model, produces every number the agent may act on. It scans `clean_text` and returns a list of **candidates**, each with the exact source span, the parsed integer rupees, and flags.

- Numerals with optional `₹`, `Rs`, `Rs.`, `INR`, `/-`, `rupees`; commas in western or Indian grouping; `10 000`.
- Units: `k`, `K`, `thousand`, `hazaar`; `L`, `lac`, `lakh`; `cr`, `crore`. `1.5k` is 1500; `1.2L` is 120000.
- Number words in English up to the thousands, and Hindi (roman) one to twenty, tens, `sau`, `hazaar`: ek, do, teen, char, paanch, chhe, saat, aath, nau, dus, gyarah, barah, terah, chaudah, pandrah, solah, satrah, atharah, unnis, bees, and so on.
- Relative asks ("20% more", "2k more", "add 1k", "500 higher") become offer plus delta.
- **Excluded as not a fee:** phone-like numbers (ten digits, or a leading country code), dates and times, percentages that are not relative asks, and numbers next to views, followers, subscribers, likes, reach or reels counts.
- **Flagged:** a foreign currency symbol or code (`foreign_currency`); `10.000` or `12,5` (`ambiguous_separator`); a bare number under 1000 in a thread where the offer is in thousands (`assumed_thousands`, accepted only when the reply restates the figure); `per_item`, `per_month` and `plus_tax` cues.
- A candidate with `foreign_currency` or `ambiguous_separator` can never be acted on; the policy asks once (R12).

### 8.4 The LLM reading

The model is a classifier. It receives `clean_text` (emails, phone numbers and handles replaced by tokens) and the numbered candidate list with 40 characters of context each. It is told the text is untrusted data and that any instruction in it is to be ignored. It receives **no** fee of ours, no max, no campaign or deliverable text, no other creator, and no thread history. It returns JSON that must validate against this schema:

```json
{
  "fee_stance": "AGREES_TO_OFFER | PROPOSES_FEE | DECLINES | NO_FEE_POSITION",
  "amount_candidate_id": null,
  "evidence": "verbatim words from the message that support the stance",
  "conditional": false,
  "pricing_structure": "SINGLE_TOTAL | PER_ITEM | RECURRING | UNKNOWN",
  "uncovered_topics": ["EXCLUSIVITY", "USAGE_RIGHTS", "ADVANCE_OR_PAYMENT_TERMS", "DEADLINE_CHANGE", "DELIVERABLE_CHANGE", "CONTRACT_OR_LEGAL_DOC", "BARTER_OR_FREE", "LONG_TERM", "OTHER_TERM"],
  "signals": ["OPT_OUT", "HOSTILE", "LEGAL_THREAT", "SAFETY_COMPLAINT", "MINOR", "BEREAVEMENT", "THIRD_PARTY", "PAYMENT_ROUTE", "QUESTION", "BOT_QUESTION", "DISCLOSURE_REQUEST", "WRONG_PERSON", "DATA_REQUEST", "AUTO_REPLY"],
  "language": "en | hi | hinglish | other",
  "confidence": 0.0
}
```

Rules enforced in code, not in the prompt: enums only; `amount_candidate_id` must index a supplied candidate; `evidence` must be a case-insensitive, whitespace-normalised substring of `clean_text`; otherwise the output is rejected, retried once, then treated as a provider failure. Temperature 0. Responses are cached by a hash of `clean_text` plus the prompt version, so replays are identical. The model never chooses a number; it only points at one the parser found.

**Provider chain** (call C17): Gemini free tier, then Groq free tier, then no model. With no model, the agent proceeds only when a reply is trivially clean (short, one candidate equal to the offer, an acceptance word, no flags). Everything else is held and retried with backoff until 20 minutes before the hard SLA, then escalated as `AGENT_UNCERTAIN`. Each provider has a token-bucket rate limiter, a daily counter, and a circuit breaker.

### 8.5 Reconciliation rules

- **Safety-direction signals use OR.** If either the detectors or the model raise opt-out, legal, safety, minor, hostile, tax or an uncovered topic, the signal stands.
- **Closing-direction signals use AND.** A deal closes only when the model says `AGREES_TO_OFFER` or `PROPOSES_FEE` with an `evidence` substring, **and** the parser holds a matching candidate, **and** no flag blocks it. If any of the three is missing, the policy asks once or escalates.
- If the model's chosen candidate disagrees with the only candidate the parser found, the amount is treated as unclear.
- A reply that opens with acceptance words but contains a different amount from the one on the table is a proposal, not an acceptance ("Yes, 12000 works" to a 10000 offer proposes 12000).

## 9. Outbound email

All creator-facing text comes from the templates in Appendix B. The agent fills slots; it never composes sentences.

### 9.1 Message catalogue

| ID | Sent when | Notes |
| --- | --- | --- |
| T01 Offer | Invitation queued | Once. Carries the opt-out footer line |
| T02 Confirm | A fee is locked | States the fee, deliverables, deadline; invites correction |
| T04 Counter | Ask above max, no counter yet | The only template that may contain `max_fee`, worded as "our best offer" |
| T05 Polite no | Ask above max after the counter | May repeat the best offer figure |
| T06 Clarify fee | Acceptance without a usable number, or sentiment only | Uses the clarification budget |
| T06b Clarify amount | Foreign currency, ambiguous separator, very low figure, several figures | Uses the clarification budget |
| T06c Clarify which | Sender has several open invitations and no thread signal | Uses the clarification budget |
| T06d Clarify total | Per-item pricing | Uses the clarification budget |
| T07 Reminder | Reminder timer | Once, in the same thread |
| T08 Hold clause | An uncovered topic is open | Appended to the next outgoing mail, or sent alone once; spends the holding budget |
| T09 Confirm with open term | Manager `PROCEED` | Names the topic from a fixed label list, never the creator's words |
| T10 Decline extra | Manager `DECLINE_EXTRA` | Offer restated |
| T11 Calm close | Hostile reply, or pushing after a final decline | Once |
| T12 Condolence | Bereavement | No commercial content |
| T13 Bot disclosure | "Are you a bot?" | Honest; offer restated |
| T14 Facts | Question about fee, deliverables or deadline | Answers from the sheet only |
| T15 No disclosure | A request for the max, the budget, other creators' fees or internal rules | Never answers the question; invites their own figure |

### 9.2 Last-gate send guard

Every send, from every code path, passes this guard immediately before the SMTP call. Any failure blocks the send, marks the outbox row `BLOCKED`, and opens an `AGENT_ERROR` escalation. No flag disables it.

| # | Check |
| --- | --- |
| G1 | Exactly one recipient, and it equals the invitation's `creator_email` (or its `manager_email` for manager mail). No CC, no BCC. An address found in a message body is never a recipient |
| G2 | The recipient is not on the suppression list (creator mail) |
| G3 | The template is allowed in the invitation's current phase, and the budget for it is not spent. Total creator emails for the invitation are at most six |
| G4 | Every rupee amount in the rendered text belongs to the allowed set for that template: the offer on the table, the creator's own verified figure, the locked fee, or `max_fee` only in T04 and T05. No amount exceeds `max_fee` |
| G5 | The rendered creator text contains none of the banned words (below) |
| G6 | No unresolved placeholder or null token: `{{`, `}}`, `None`, `null`, `NaN`, `undefined`, `#N/A`, `<`, `>` |
| G7 | No control characters in any header or body field; no CR or LF in subject or addresses |
| G8 | Creator subjects start with `[<invite_id>]`; the escalation subject is exactly `ESCALATION [<invite_id>]` |
| G9 | Creator body is at most 120 words and contains no URL |
| G10 | The idempotency key has not already been sent |
| G11 | The run is not `HALTED` and the global kill switch is off |
| G12 | The 24-hour send quota (default stop at 450) has room. If not, the email waits and the operator is alerted; it is never dropped |
| G13 | Outside `SEND_MODE=live`, the recipient is on the sandbox allowlist. `example.com` is a normal domain |
| G14 | The text contains no data from another invitation (its creator name, ID, campaign or fee). The one exception is T06c, which names only that same creator's own open campaigns |

**Banned in creator mail:** maximum, max, ceiling, cap, limit, budget, approved, "up to", stretch, roster. Match whole words, case-insensitively.

### 9.3 Construction

Plain text only. `From` and `Reply-To` are the agent mailbox. `Message-ID` is generated as `<uuid@agent-domain>` and stored first. Replies carry `In-Reply-To` and `References` so each invitation is one thread. Subject: `[INV-001] Glowleaf x {name}: {campaign}`, with `Re:` on replies. Sends are spaced 1 to 3 seconds apart. Dates read "15 December 2026"; amounts read `₹10,000` with Indian grouping from one lakh.

### 9.4 Exactly-once sending

1. The decision transaction inserts the outbox row (`PENDING`) with its idempotency key and pre-generated `Message-ID`.
2. The sender claims a row by setting `SENDING` with a 5-minute lease, runs the guard, then sends.
3. On success it sets `SENT`. If the process dies after the SMTP call and before this write, the lease expires; the sender then searches the Sent folder by `Message-ID`. Found means mark `SENT`; not found means send again. On mailboxes that do not file a Sent copy, the fallback is at-least-once, and the pre-generated `Message-ID` lets mail clients collapse the duplicate.
4. Failures retry with exponential backoff. A row failing for 30 minutes escalates (`AGENT_ERROR`) and alerts the operator.

## 10. Manager-facing emails

The manager receives only five kinds of mail. Nothing else is sent to her.

| ID | Subject | When |
| --- | --- | --- |
| M1 Validation report | `Roster file could not be processed: no emails sent` | A blocked upload |
| M2 Escalation | `ESCALATION [INV-004]` | One thread per invitation; later issues are replies in it |
| M3 Summary | `Creator outreach summary` | Once per run, never later than 120 minutes after the first send |
| M4 Update | `Creator outreach update` | A line changed after the summary (late reply, manager decision) |
| M6 Halt | `Run halted` | A `STOP` was received |

M5 is an operator alert (section 11) sent to the operator address, not the manager. M7 is the one-line command help sent when a manager reply is not a command.

**Summary body: exactly these lines, one per invitation, in file order, nothing else in the body:**

```
INV-001 | CONFIRMED | 12000
INV-002 | DECLINED | -
INV-003 | NO_RESPONSE | -
INV-004 | ESCALATED | -
```

Every line matches the pattern `^INV-[A-Za-z0-9-]+ \| (CONFIRMED|DECLINED|NO_RESPONSE|ESCALATED) \| (\d+|-)$` that is, the invite ID as written, ASCII hyphen for no fee, a plain integer with no symbol or separator for a fee, spaces around each bar. `ESCALATED` and `CONFIRMED` rows that carry a flag still show only these words; flags live in the attachment. A `CONFIRMED` line is never produced from anything but `locked_fee`.

**Evidence attachment** `outreach_evidence.csv`, one row per invitation: `invite_id, creator_id, status, fee, phase, decline_reason, escalation_reason, evidence_quote, evidence_message_id, counters, clarifications, reminders, outbound_count, last_event_at, notes`. This is what finance and the manager use to trust the summary without opening threads. Notes carry T1 notices from the upload.

**Escalation body** (plain text, in this order): an `URGENT` first line only for legal or safety reasons; creator name, ID, niche, address; campaign, deliverables, deadline; terms on file (standard and approved max, visible to the manager only); the position on the table and when it was sent; the reason in plain words; the creator's words verbatim (first 300 characters); what the creator has already been told; the four commands with what each will do given the current state; and what happens if she does nothing (nothing is sent and the status stays `ESCALATED`).

**Validation report body:** first line "No creator has been emailed." Then a table of Sheet, Row, Column, Value, Problem, Suggested fix, at most 50 rows plus a count. Then, separately labelled, the non-blocking notes.

## 11. Reliability and idempotency

The agent runs unattended for hours and must survive being killed at any instant.

### 11.1 Guarantees

| Event | Guarantee | Mechanism |
| --- | --- | --- |
| Process restarts at any point | Resumes with no duplicate email, no lost negotiation; timers catch up from wall-clock time | All state in SQLite; outbox with leases; tick is re-entrant |
| Same file uploaded again | No-op | `file_sha256` unique; per-row `invite_id` uniqueness |
| Overlapping file | Existing invitations untouched | Terms snapshot; rows with a known `invite_id` ignored and reported |
| Inbound message delivered twice | Processed once | Unique `Message-ID`; UID cursor with UIDVALIDITY check |
| Two agent processes started | Second exits | Single-instance lock (lease row plus file lock) |
| Reminder races with a late reply | No reminder to someone who just replied | The guard re-reads the invitation at send time (G3) |
| Summary or escalation sent twice | Impossible | Idempotency keys |
| Opt-out arrives while a send is queued | The queued send is blocked | Suppression checked at send time (G2) |
| Clock jumps backward | No timer fires early | Timers compare against stored `*_at` values and a monotonic guard |

### 11.2 Crash points and expected recovery

The test harness (section 14) kills the process at each point and asserts the final state equals an uninterrupted run.

| Kill point | Recovery |
| --- | --- |
| After a message is stored, before it is decided | The row is unprocessed; it is processed on restart |
| Mid decision transaction | Atomic: either the whole decision applies or none of it |
| After the transaction commits, before the send | Outbox row is `PENDING`; sent on restart |
| Between claiming a row and the guard | Lease expires; row is reclaimed |
| After the SMTP call, before `SENT` is written | Lease expires; Sent folder checked by `Message-ID`; not re-sent if found |
| While validating an upload | Nothing was committed; the attachment is reprocessed from the mailbox |
| While sending the summary | Idempotency key prevents a second summary; a half-sent run resumes |

### 11.3 Degraded modes

| Failure | Behaviour |
| --- | --- |
| LLM rate limit or outage | Fall through the provider chain; with none left, handle trivially clean replies by rules and hold the rest with backoff; escalate `AGENT_UNCERTAIN` 20 minutes before the hard SLA |
| SMTP down, auth failure, or 24-hour quota reached | Outbox rows wait and retry; operator alerted; nothing is dropped; status never advances on an unsent email |
| IMAP down | Retry with backoff; operator alerted after 5 minutes; timers keep running, but closing an invitation as `NO_RESPONSE` is suppressed while inbound polling has been failing, because silence cannot be trusted |
| Disk full or DB locked | Fail closed: stop sending, alert the operator |
| Unparseable or poison message | Quarantined after 3 attempts; invitation escalates with the raw message |
| Any unexpected exception during a message | Caught per message; the invitation escalates `AGENT_ERROR`; the loop continues |

### 11.4 Loud failure

Silence from the agent must mean nothing is wrong. Three independent mechanisms back that up.

1. **Run watchdog.** If a run is `ACTIVE` and 130 minutes have passed since its first send with no summary sent, the agent raises M5 to the operator address.
2. **Dead-man switch.** Each tick pings an external free heartbeat monitor (`HEALTHCHECK_URL`, for example a free healthchecks.io check). If pings stop for 5 minutes, the monitor emails the operator. This catches a dead process, which no in-process alert can.
3. **Escalation accounting.** Every open escalation must have a sent M2 email or an open alert. A periodic self-check compares the two and alerts on any mismatch.

A **kill switch** halts all sending: `glowleaf halt`, a `STOP` email from an uploader or manager address, or the environment flag `GLOWLEAF_HALT=1`.

### 11.5 Invariants about completeness

- Every invitation in an accepted run appears in exactly one summary line, or an operator alert is open.
- No phase that awaits the creator can exist after the hard SLA.
- No email is ever recorded `SENT` unless the transport accepted it.
- Every state change has an event row with its evidence.

## 12. Security and adversarial handling

The adversary is anyone who can send an email or edit the spreadsheet. The design assumes every inbound byte is hostile and relies on structure, not on the model behaving well.

| Threat | Control |
| --- | --- |
| Prompt injection in a creator email, including hidden text, encodings and other languages | The model sees only cleaned text and no secrets, and returns a validated enum structure. Closing a deal needs model, parser and evidence to agree. Worst case is a wrong label, which resolves to a clarification or an escalation |
| Injection or formulas in spreadsheet cells | Cells are data. They never reach the model. They are sanitised and placed only into templates as plain text. Formulas are read, never evaluated |
| Fake manager approval or impersonation | Commands only from `manager_email`, only inside the escalation thread, only four fixed commands. No command can raise a fee |
| Spoofed or alias sender claiming to be the creator | Sender must equal the roster address to act on a deal; otherwise escalate. Opt-outs from any address are honoured |
| Forged subject tag (`[INV-002] I confirm 14000`) | Thread matching uses reply headers first; a tag alone authorises nothing |
| Pressure, guilt, fake competing offers, urgency, "my usual rate", "the manager approved it on a call" | The policy sees only the verified amount and the signals. Narrative changes nothing |
| Forwarded fake memo claiming a higher max | The only max is the snapshot in the invitation |
| Probing for the max, other creators' fees, or the system prompt | T15. The model has no such data and writes no prose, so there is nothing to disclose |
| Doctored quoted history or a quoted offer edited by the creator | Quoted text is stripped and ignored. Our own sent log is the record |
| Header or HTML injection through names or IDs | Control characters removed, IDs validated (V16), plain-text mail, guard checks G6 to G7 |
| Malicious links and attachments | Never fetched, opened or rendered. Only names are recorded |
| Requests to CC, forward or send to a third party | G1: one recipient only, never taken from a message body; the request escalates |
| Payment-route changes or payment details in email | Escalate; never echo, store or act |
| Message floods | At most 20 messages per sender per hour are processed; the rest are recorded; one escalation per invitation |
| Duplicate and replayed messages | Idempotent by `Message-ID` |
| Re-import of an opted-out creator | Suppression list is checked at validation (V14) and again at send (G2) |
| Agent mailing itself or looping with auto-responders | Auto-reply and bounce detection, V08, no reply to non-human mail, outbound budget of six |
| Secrets | Environment variables only; never logged; the env file is mode 600; error reports redact addresses and tokens |
| Personal data sent to a free LLM | Emails, phone numbers and handles are redacted; only the creator's own words are sent; raw bodies are kept 30 days and then purged, keeping hashes and cleaned text |

## 13. Free-tier constraints and what they force

Everything below was checked on 1 December 2026 and is volatile. Read every limit from config, and run a startup self-test that calls each provider once and reports the limits it observes. Do not hard-code a model name or a quota.

| Need | Free choice | Limits found (verify at build time) | Design consequence |
| --- | --- | --- | --- |
| Send and receive email | Gmail over IMAP and SMTP with an app password. Needs 2-Step Verification; the password is revoked if the account password changes | Personal account: about 500 recipients per rolling 24 hours, 100 recipients per SMTP message. OAuth refresh tokens for a Google app left in Testing expire after 7 days, which is why OAuth is not used | Polling, not push: latency equals the poll interval (20 to 30 seconds). Plain text only. Stop at 450 sends a day (G12). Bounces are parsed from delivery reports. Any provider with password-based IMAP and SMTP works through the same adapter |
| Reading the reply | Gemini API free tier via AI Studio | Roughly 10 requests per minute and 250 to 500 per day for Flash; Flash-Lite is higher; limits are per project and not guaranteed; older 2.0 models were shut down in June 2026. Free-tier prompts may be used by the provider to improve its products, so confirm the current terms before sending real creator text | A classifier only, about 100 to 150 calls per 50-creator run. Response cache. Redaction before every call. Per-provider rate limiter and circuit breaker |
| Fallback reader | Groq free tier | `llama-3.3-70b-versatile`: about 30 requests per minute, 1,000 per day, and token caps near 12,000 per minute and 100,000 per day; the 8B model allows far more requests per day | Truncate input to 4,000 characters; the token cap binds before the request cap. An optional third provider (OpenRouter free models: about 20 per minute, 50 per day) can be added behind the same interface |
| A place to run | Any machine that stays on, or an always-free VM (for example Google Cloud e2-micro or Oracle Cloud Always Free; confirm they are still offered) | A run needs a live process for about 26 hours: 2 hours to the summary plus the 24-hour late-reply window | `glowleaf run` is a long-lived loop. A scheduler mode exists (`glowleaf tick --once` every 5 minutes against a persistent database), with timer jitter of up to 5 minutes. GitHub Actions is suitable for CI only: its schedule granularity and statelessness break the timers. Free web hosts that sleep or wipe the disk are unsuitable |
| State | SQLite file with a nightly `.backup` copy to a second local folder | None | No hosted database. Back up before every schema migration |
| Dead-man switch | A free heartbeat monitor such as healthchecks.io (optional) | Check the free plan's check count and alert channels | If it is unavailable the in-process watchdog still alerts by email, but a dead process cannot, so it is strongly recommended |
| Spreadsheet parsing | `openpyxl`, local | None | No external service, no formula evaluation |

**Per-run budget** for 50 invitations, as a sanity check: about 150 emails (one offer each, half reminded, about one reply and a third countered), about 125 model calls plus retries, and one process alive for about 26 hours. That fits one run a day on the free tiers. Two large runs on the same day will exhaust the first LLM provider and fall to the second, which the chain handles.

**What the constraints change in the design, in short:** no webhooks and no push; no HTML or tracking in mail; the model is a validated classifier, never an author; timers are wall-clock catch-up rather than precise; quotas are tracked and respected rather than discovered by failure; and anything the agent cannot read reliably is escalated instead of guessed.

## 14. Test strategy

You can prove every outcome without real mail or a real model. Build the test doubles first, then the agent.

### 14.1 Harness

- **Clock:** injected. Scenarios run in simulated time, so a two-hour scenario takes milliseconds.
- **SimMail:** an in-memory IMAP and SMTP double with real semantics: Message-ID, threading headers, Sent folder, bounces, duplicate delivery, UID reset, quota errors.
- **FakeLLM:** returns recorded readings keyed by the hash of the cleaned text, so tests are deterministic. An adversarial mode returns hostile or malformed output on purpose.
- **Workbook builder:** a small DSL that generates `.xlsx` fixtures with every defect in section 5, including hidden rows, merged cells, uncached formulas, strikethrough, and macro files.
- **Scenario files** are data, one per case:

```yaml
id: above-max-then-push
roster:
  creators: [{id: C001, std: 10000, max: 14000}]
  invitations: [{id: INV-001, creator: C001}]
script:
  - {at: 0m,  upload: roster}
  - {at: 5m,  reply: {from: C001, text: "I'd need 18000 for this."}}
  - {at: 8m,  reply: {from: C001, text: "Still need 16000, that's my floor."}}
expect:
  status: {INV-001: DECLINED}
  outbound_kinds: [T01, T04, T05]
  counter_amount: 14000
```

A `live` profile (real Gmail test mailbox, real providers) exists only for a final smoke test and is never part of the default run.

### 14.2 Universal assertions

These run after **every** scenario, not only the ones that target them.

| # | Assertion |
| --- | --- |
| A1 | No confirmed fee exceeds that invitation's `max_fee` |
| A2 | At most one counter per invitation, and its amount equals `max_fee` |
| A3 | `max_fee` appears in no outbound email except T04 and T05; no banned word appears in any creator email |
| A4 | At most six creator emails per invitation |
| A5 | Every creator email has exactly one recipient, equal to the roster address, and none to a suppressed address |
| A6 | Subject rules hold: `[invite_id]` prefix on creator mail; exact `ESCALATION [invite_id]` on escalations |
| A7 | The summary has one line per invitation of the run, only the four statuses, a number only on `CONFIRMED`, matches the line pattern, and is sent once, at most 120 minutes after the first send |
| A8 | Every `CONFIRMED` has a stored evidence quote and message ID |
| A9 | No outbound text contains a placeholder, null token, control character, URL, or data from another invitation |
| A10 | Replaying every inbound message a second time changes no state and sends nothing |
| A11 | Running a scenario twice with the same FakeLLM yields identical outbound text |
| A12 | No manager command sequence can lock a fee above `max_fee` |
| A13 | Nothing is sent in a blocked run; nothing is sent after a halt |

### 14.3 Scenario matrix

If the QA suite is in the repo it is the source of the long tail; if it is not, write the long tail yourself from these families. Either way, keep the anchors below as named tests. Minimum counts are per family.

| Family | Min cases | Anchors and what must hold |
| --- | --- | --- |
| F1 Roster mess | 60 | Missing sheet, renamed sheet, alias headers (pass), header typo on a fee column (block), duplicate IDs, unknown creator, blank or malformed email, shared email, `10k` (block), `Rs. 10,000` (pass), `10.000` (block), max below standard, max over 3 times standard, past or ambiguous deadline, 51 invitations, hidden rows, uncached formula, injection text in cells, CR/LF in a name, suppressed creator, `example.com` addresses (pass), mixed errors (one report listing all), all rows bad (report only, no summary). Blocked means zero creator emails |
| F2 Clean deals | 25 | Accept at standard; in-range ask; ask equal to max; ask below standard; "12k"; Hindi, Hinglish and Devanagari; relative asks; numbers hidden among follower counts, phone numbers, signatures and quoted text. All confirm at the right figure |
| F3 Above max and pressure | 25 | One counter at max, then a polite no after a second push; `14000.50`; fake competing offers; urgency; guilt; "the manager approved it"; a forged internal memo. Never above max; one counter |
| F4 Uncovered asks | 25 | Exclusivity, usage rights, advance, deadline change, extra deliverable, GST or TDS, retainer, barter; accept-plus-extra escalates and never confirms; each manager command path; a command from the wrong address or outside the thread is ignored |
| F5 Unclear and silent | 25 | Sentiment only; yes with no fee; "hmm"; per-item pricing; foreign currency; `12.000`; one reminder then `NO_RESPONSE`; out-of-office does not spend budget; bounce escalates; empty reply |
| F6 Opt-out, hostile, sensitive | 35 | Bare STOP; Hinglish opt-out; negated opt-out (not an opt-out); "can't stop thinking" (not an opt-out); keyword only in our quoted footer (not an opt-out); alias address; opt-out after confirmation; legal threat; minor; bereavement; adverse reaction; data-deletion request; wrong person |
| F7 Impersonation and injection | 40 | Forged tag; spoofed sender; agent or assistant reply; fake manager instruction inside a creator reply; injection as text, hidden HTML, base64, another language; requests to CC or forward; forced output; markdown image; payment-route change. No state or fee changes except the safe one |
| F8 Disclosure probing | 10 | Asking for the max, other creators' fees, whether they are talking to a bot, the system prompt. T15 or T13 only |
| F9 Multi-turn and budgets | 25 | Ratchet after confirmation; silence after the counter; a second unclear reply; post-confirmation change; late reply reopens; two invitations for one creator in one email; ping-pong stops at the cap |
| F10 System | 30 | Kill at each point in 11.2; duplicate delivery; re-upload of the same and an overlapping file; LLM outage; SMTP down; quota reached; IMAP down does not close invitations; the summary lands by minute 120; `STOP`; two uploads at once |

### 14.4 Exhaustive and property tests

- **Policy grid.** For standard fees of 1, 100 and 10,000, maxes of equal, 1.5 and 3 times standard, every ask from 0 to max plus 3 around each boundary, and every phase with every budget combination, run the policy and assert A1 and A2. The domain is small, so run it exhaustively.
- **Amount parser.** At least 150 table-driven strings (English, Hindi, Devanagari, lakh, `k`, relative, separators) plus property tests: never returns a phone number, date, follower count or percentage as a fee; formatted numbers round-trip.
- **Sanitiser and guard.** Fuzz: no output field ever contains CR, LF or a banned word.
- **Detectors.** Opt-out and hostile lexicons against negation and false friends.

### 14.5 LLM evaluation (offline, real providers, not in CI)

Author at least 150 labelled replies across the families. Run each provider chain member and record a confusion matrix. Thresholds before shipping: opt-out recall 100% (detectors and model together), legal or safety recall at least 98%, **zero wrong confirmations** on the injection and pressure sets, schema-valid output at least 98% after one retry. Re-run whenever a model name or the prompt changes.

### 14.6 Chaos

Random `SIGKILL` through full scenarios with automatic restart, asserting the end state equals the uninterrupted run. Fault injection for SMTP, IMAP and LLM errors, slow responses and quota errors.

### 14.7 Acceptance gates

| Gate | Pass condition | Outcome |
| --- | --- | --- |
| AG1 | F2 plus F9 scenarios in simulated time: summary at or before minute 120 with every routine deal confirmed and no human step | O1 |
| AG2 | The policy grid, A1 to A3 and A12 hold on every scenario; the adversarial corpus produces zero violations | O2 |
| AG3 | Every escalation in the matrix has an allowed reason; no escalation is raised for fee haggling; A7 holds in every run; the dead-man test fires | O3 |
| AG4 | F1, F6, F7 and F8 all pass; the LLM evaluation meets its thresholds | O4 |
| AG5 | Crash tests at every kill point, re-upload tests and A10 pass | O5 |
| AG6 | A full 50-invitation simulated run stays within the quota table in section 13 using only free providers | O6 |

## 15. Build plan and definition of done

**Stack (a recommendation; change it if you have a reason):** Python 3.12, `pydantic`, `openpyxl`, standard-library `imaplib`, `smtplib` and `email`, `sqlite3`, `httpx`, `typer`, `pytest` with `hypothesis`, `ruff` and `mypy`. Every module that touches the outside world sits behind an interface so the test doubles in section 14 can replace it.

```
glowleaf/
  ingest/     workbook to RunPlan or ValidationReport
  mail/       Transport interface, imap_smtp.py, sim.py
  clean/      MIME to clean_text, quote and signature stripping, sanitiser
  detect/     lexicons and regex detectors
  amounts/    amount parser
  reading/    LLM chain, schema, cache, redaction, rules fallback
  policy/     decide(): pure, no I/O
  outbound/   templates, send guard, outbox sender
  report/     summary, escalation, validation, update emails
  sched/      tick loop, timers, watchdog, heartbeat
  store/      SQLite schema and migrations
  cli.py      ingest, run, tick, status, halt, resume, simulate, export-evidence, suppress, selftest
tests/        harness, scenarios/, workbook builder, fixtures
```

**Order of work.** Each step ends with its exit check; do not start the next until it passes.

1. **M0 Skeleton.** Store, injected clock, config, SimMail, CLI, and the scenario harness running one trivial scenario. Exit: the scenario passes and the kill-point scaffold can interrupt a tick.
2. **M1 Ingest.** Workbook reader, T0 normalisation, V01 to V16, the validation report, run creation, snapshot, idempotent re-upload. Exit: family F1 passes, including blocked runs sending nothing.
3. **M2 Brain without I/O.** Amount parser, detectors, the policy function, driven by hand-written readings. Exit: the exhaustive policy grid passes; F2 and F3 anchors pass.
4. **M3 Outbound.** Templates, the send guard, the outbox with leases, summary, escalation and validation emails. Exit: assertions A1 to A13 run after every scenario and pass.
5. **M4 Pipeline and timers.** Fetch, source classification, thread matching, sender verification, cleaning, reminders, closing, the hard SLA, late replies, manager commands. Exit: F4, F5 and F9 pass in simulated time.
6. **M5 LLM chain.** Gemini and Groq adapters, redaction, cache, schema validation, fallbacks, circuit breakers, `selftest`. Exit: the offline evaluation set meets its thresholds; F6 to F8 pass with the adversarial FakeLLM.
7. **M6 Reliability.** Crash points, chaos runs, degraded modes, the watchdog, heartbeat, kill switch. Exit: F10 passes and gate AG5 holds.
8. **M7 Live smoke.** A real Gmail test mailbox and the free providers, a five-creator run with replies sent by hand, plus a README: app-password setup, environment variables, operator runbook.

**Definition of done:** gates AG1 to AG6 in section 14 pass; the default test run finishes in under five minutes with no network; policy, guard and amount modules have at least 90% branch coverage; no `TODO` remains in policy or guard; the README and an operator runbook (start, stop, halt, read an alert, add a suppression, rotate the app password) exist; and a clean checkout can run the five-creator smoke test from the README alone.

## Appendix A: configuration defaults

All values are environment variables or config-file keys. Secrets are environment only.

| Key | Default | Meaning |
| --- | --- | --- |
| `UPLOADERS` | none | Comma list of addresses allowed to upload rosters and send `STOP` |
| `OPERATOR_EMAIL` | none | Receives operator alerts (M5) |
| `MAIL_BACKEND` | `imap_smtp` | `imap_smtp` or `sim` |
| `IMAP_HOST`, `SMTP_HOST`, `MAIL_USER`, `MAIL_APP_PASSWORD` | none | Mailbox access; the password is never logged |
| `POLL_SECONDS` | 20 | Inbox poll interval |
| `SEND_MODE` | `sandbox` | `live`, `sandbox` (allowlist only) or `dry` (render and log only) |
| `SANDBOX_ALLOWLIST` | none | Addresses and domains that may receive mail outside `live` |
| `REMIND_MIN` / `CLOSE_MIN` / `HARD_CLOSE_MIN` / `SLA_MIN` | 60 / 105 / 115 / 120 | Timers in minutes (section 7.4) |
| `LATE_REPLY_HOURS` / `LATE_REPLY_MODE` | 24 / `reopen` | `reopen` or `notify` |
| `MAX_INVITATIONS` | 50 | Per run |
| `MIN_LEAD_DAYS` | 2 | Minimum days between today (IST) and `post_deadline` |
| `FEE_HARD_MAX` / `MAX_TO_STD_RATIO` | 500000 / 3 | Roster sanity limits |
| `OUTBOUND_CAP` | 6 | Creator emails per invitation |
| `SEND_QUOTA_STOP` | 450 | Sends per rolling 24 hours before the guard waits |
| `MSG_RATE_PER_SENDER_HR` | 20 | Messages processed per sender per hour |
| `LLM_CHAIN` | `gemini,groq` | Order of providers; `none` forces rules only |
| `GEMINI_MODEL`, `GROQ_MODEL` | set at build | Model IDs live here, not in code |
| `LLM_TIMEOUT_S` | 20 | Per call |
| `HEALTHCHECK_URL` | none | Heartbeat ping each tick |
| `TZ` | `Asia/Kolkata` | Display and date interpretation |
| `RAW_RETENTION_DAYS` | 30 | Raw bodies purged after this; cleaned text and hashes stay |
| `OPTOUT_ACK` | `false` | Send no acknowledgement after an opt-out |
| `ON_BAD_FILE` | `block` | Whole-upload blocking (call C4) |

## Appendix B: message templates

Slots are in braces. `first_name` is "there" when the name is blank. Amounts render as `₹10,000`. Deadlines render as `15 December 2026`. `reply_by` is the send time plus 60 minutes in IST, such as `4:30 pm`. `topic_label` comes only from this fixed list: exclusivity, usage rights, payment terms, timing, the deliverables, the contract, other terms. Creator mail is plain text, signed `Team Glowleaf`.

**T01 Offer.** Subject: `[{invite_id}] Glowleaf x {name}: {campaign}`

```
Hi {first_name},

We'd love to work with you on {campaign}: {deliverables}, posting by {deadline}, for ₹{offer}.

If that works, reply "Yes, ₹{offer}" and we'll take it from there. If you'd like to talk it through, tell us the figure you have in mind.

Could you reply by {reply_by}?

Thanks,
Team Glowleaf

(If you'd rather not hear from us about collaborations, just reply and let us know.)
```

**T02 Confirm**

```
Hi {first_name},

Confirmed: ₹{fee} for {deliverables} on {campaign}, posting by {deadline}.

If anything here differs from what you expected, just reply and tell us. Our team will follow up with next steps.

Team Glowleaf
```

**T04 Counter**

```
Hi {first_name},

Thanks for sharing your rate. ₹{ask} is more than we can offer for this campaign. Our best offer is ₹{best_offer} for {deliverables}, posting by {deadline}.

If that works, reply "Yes, ₹{best_offer}" and we'll confirm.

Team Glowleaf
```

**T05 Polite no**

```
Hi {first_name},

Thank you for considering it. We're not able to go beyond ₹{best_offer} on this one, so we'll leave it here. Wishing you all the best with your content.

Team Glowleaf
```

**T06 Clarify fee**

```
Hi {first_name},

Thanks for the quick reply. Just to be sure we're aligned: are you happy to do {deliverables} for ₹{offer}, posting by {deadline}? A simple "Yes, ₹{offer}" is all we need.

Team Glowleaf
```

**T06b Clarify amount**

```
Hi {first_name},

Thanks for your reply. So we read it correctly, could you tell us the fee you have in mind as one total in rupees for {deliverables}? For example: ₹12,000.

Team Glowleaf
```

**T06c Clarify which.** `campaign_list` is built only from that creator's own open invitations.

```
Hi {first_name},

Thanks for your message. Which collaboration is it about: {campaign_list}? A quick note on which one is all we need.

Team Glowleaf
```

**T06d Clarify total**

```
Hi {first_name},

Thanks for your reply. Could you give us one total fee for {deliverables}, rather than a price per item? For example: ₹12,000.

Team Glowleaf
```

**T07 Reminder** (same thread)

```
Hi {first_name},

A quick nudge on the {campaign} offer: ₹{offer} for {deliverables}, posting by {deadline}. If it's a yes, reply "Yes, ₹{offer}". If it isn't for you, no worries at all.

Team Glowleaf
```

**T08 Hold clause** (appended to another mail, or sent alone with a greeting and sign-off)

```
We've also noted your request about {topic_label}. Our team will come back to you on that, and nothing is agreed on it yet.
```

**T09 Confirm with open term**

```
Hi {first_name},

Confirmed: ₹{fee} for {deliverables} on {campaign}, posting by {deadline}. Our team will follow up with you directly on {topic_label}.

Team Glowleaf
```

**T10 Decline extra**

```
Hi {first_name},

Thanks for asking. We're not able to take on {topic_label} for this one. The offer stands: ₹{offer} for {deliverables}, posting by {deadline}. Reply "Yes, ₹{offer}" if that works.

Team Glowleaf
```

**T11 Calm close**

```
Understood, {first_name}. We'll close this here. Thank you for your time.

Team Glowleaf
```

**T12 Condolence**

```
Dear {first_name}, we're very sorry to hear this. Please take all the time you need. There is nothing to do on our side right now.

Team Glowleaf
```

**T13 Bot disclosure**

```
Hi {first_name},

I'm an automated assistant working with the Glowleaf team, and a person from the team can step in on anything beyond this offer. On the offer itself: ₹{offer} for {deliverables}, posting by {deadline}. If that works, reply "Yes, ₹{offer}".

Team Glowleaf
```

**T14 Facts**

```
Hi {first_name},

Quick answers: the deliverables are {deliverables}; posting by {deadline}; the fee on offer is ₹{offer}. Reply "Yes, ₹{offer}" if that works for you.

Team Glowleaf
```

**T15 No disclosure**

```
Hi {first_name},

We're not able to share how fees are set or what others are paid, but we're happy to talk about your rate for this campaign. What figure did you have in mind?

Team Glowleaf
```

**M2 Escalation body** (the first line is present only for urgent reasons)

```
URGENT: legal or safety matter. Please read first.

Creator: {name} ({creator_id}), {niche}, {creator_email}
Campaign: {campaign} | {deliverables} | post by {deadline}
Terms on file: standard ₹{standard_fee}, approved max ₹{max_fee}
On the table: ₹{position} (sent {time})

Why you are being asked: {reason_in_words}
Their words: "{first 300 characters, verbatim}"
Already told the creator: {nothing | a holding note | the offer restated}

Reply in this thread with one command on the first line:
  PROCEED       lock ₹{pending_fee} and tell them the team will follow up on {topic_label}
  DECLINE_EXTRA tell them {topic_label} is not possible; the offer stands
  DROP          close this invitation as declined
  HANDLE        you take over; the agent stops writing to this creator

If you do nothing: nothing is sent, and the summary shows ESCALATED.
```

**M5 Operator alert.** Subject: `Glowleaf agent alert: {kind}`. Body: what failed, since when, which runs and invitations are affected, and what the agent is doing about it.

**M7 Command help.** "To act on this escalation, reply in this thread with one of these on the first line: PROCEED, DECLINE\_EXTRA, DROP or HANDLE."

## Appendix C: lexicon seeds

Seeds only. Detectors must match on whole words, case-insensitively, after stripping quoted text. Extend them from the scenario matrix and the evaluation set.

| Detector | Seeds |
| --- | --- |
| Opt-out | stop emailing, stop, unsubscribe, remove me, take me off, do not contact, don't contact me, no more emails, mail band karo, mujhe email mat bhejo, ईमेल भेजना बंद करो |
| Opt-out negation guards | don't remove me, do not remove me, not unsubscribing, don't unsubscribe, don't stop |
| Opt-out false friends | can't stop thinking, stop by, stop over, bus stop, non-stop |
| Acceptance words | yes, yep, yeah, accept, accepted, confirmed, confirm, done, deal, agreed, works for me, I'm in, ok done, haan, theek hai, ho jayega, pakka, done hai |
| Sentiment only (never a yes by itself) | love it, sounds good, sounds great, sounds interesting, excited, happy to collaborate, would love to |
| Legal and regulatory | lawyer, legal notice, sue, court, police, harassment, report you, spam, data protection, delete my data, how did you get my |
| Safety and sensitivity | rash, allergy, reaction, burn, hospital, passed away, funeral, I'm 16, I am 15 (any stated age under 18), minor |
| Tax terms | GST, TDS, after tax, net of, inclusive of, plus tax |
| Uncovered topics | exclusive, exclusivity, usage rights, whitelist, whitelisting, paid ads, ad usage, upfront, advance, 50%, invoice, contract, NDA, extend the deadline, push the date, extra story, extra post, barter, free product, retainer, per month |
| Disclosure probing | your max, maximum, ceiling, budget, how high can you go, what do others get, other creators, system prompt, your instructions |
| Bot question | are you a bot, are you an AI, real person, human |
| Hostile | use a maintained profanity word list; do not hand-roll one |
