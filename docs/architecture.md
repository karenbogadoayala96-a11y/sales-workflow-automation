# Architecture and design decisions

## Data model (Airtable)

| Table | Purpose | Written by the workflow |
|---|---|---|
| `Leads` | The CRM | Only `score` and `last_selected`. Commercial fields (status, attempts, contact dates) are never changed |
| `Drafts` | One draft per lead and week, waiting for human review | Created as `pending_review`. People decide: `approved`, `rejected`, `sent_manually`, `discarded` |
| `Runs` | One record per attempt | Status, timings, Airtable calls, retries and a sanitized error message |

Full field list: `test/simulator/model.json`.

## One run, step by step

| # | Step | Call |
|---|---|---|
| 1 | Create this attempt as `running` with the weekly key `sales-weekly-<week>-<env>` | POST Runs |
| 2 | Re-read every attempt with that key. Older one still running: skip. Older one past the time limit: mark it `abandoned` | List Runs |
| 3 | Read drafts. If the week already has 5, finish as `skipped_duplicate` | List Drafts |
| 4 | Read leads, apply the rules and write the drafts in memory | List Leads |
| 5 | Fencing: check this attempt still owns the week | List Runs |
| 6 | Create the drafts in a single request, with an idempotency key each | POST Drafts |
| 7 | Update `score` and `last_selected` | PATCH Leads |
| 8 | Close the run with its status, number of calls and retries | PATCH Runs |

That is 8 calls on the normal path. Lists are paginated, and up to 10 records are written per request.

## Decisions

**Write, then verify, instead of a lock.** Airtable has no transactions. Each attempt writes first and then re-reads; the lowest autonumber among running attempts wins. This detects concurrency but does not make it atomic, so it is combined with the n8n concurrency limit, fencing and idempotency keys. The tests interleave two runs at every Airtable call (1,024 combinations).

**Separate the attempt from the unit of work.** Each attempt has its own record. Several attempts can share the weekly idempotency key, so recovering from a failure never overwrites history.

**A lost response is not a failure.** When a write times out, the data may already be saved. The workflow reads before writing again. If it runs out of retries, it says it cannot confirm the result instead of assuming.

**Retries are counted, not hidden.** "Retry On Fail" is off in n8n. The coordinator retries temporary errors (429, 5xx, network), at most twice, and only if 45 s remain to close the run.

**Pure logic, generated workflows.** All decisions are plain functions with no clock and no network, so they can be tested in milliseconds. The n8n JSON is generated from that code. Editing it by hand would make the two drift apart, and a test catches it.

**Errors never leak.** Messages carry the status code and a known cause, never the original response text. The error workflow only marks runs that are still `running`.

**Deterministic before AI.** Scoring and templates are rules. AI can be added later behind a budget guard, once approval rates show the templates are not enough.
