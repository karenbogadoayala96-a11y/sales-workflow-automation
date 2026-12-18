# Sales workflow automation

A weekly sales-prep workflow built with **n8n**, **Airtable** and **Telegram**. A single `/drafts` command:

1. scores the leads in a CRM table with transparent, deterministic rules;
2. picks up to 5 leads for the week;
3. writes a personalized draft message for each one;
4. saves the drafts for human review and reports back in Telegram.

Nothing is ever sent to a lead automatically, and the workflow makes no AI calls.

> This is a demo version of an automation built and tested for a real business. The rules, templates and data here are **examples with fictitious data**; the engineering is the same.

## Why it is harder than it looks

Airtable has no transactions or locks, n8n can retry or cut a run at any point, and network responses get lost. The workflow still has to guarantee that:

| Problem | What could go wrong | How it is handled |
|---|---|---|
| Two runs at the same time | 10 drafts instead of 5 | **Write, then verify:** each attempt writes a `running` record and re-reads all attempts for the week; only the oldest continues. A limit of one concurrent production run in n8n adds a second layer |
| A run that dies halfway | The week stays locked forever | Attempts older than the timeout plus a grace period are marked `abandoned` by the next run |
| An abandoned run that wakes up | It writes after someone else took over | **Fencing:** ownership is checked again right before writing |
| A response lost after Airtable saved the data | Duplicates on retry | Before retrying a write, the workflow checks what was saved. Each draft has an idempotency key |
| Partial failure | Missing or duplicated drafts | The weekly batch is idempotent: a new run only completes what is missing |
| Rate limits, 5xx errors, network errors | Infinite retries, or a run past the time limit | Up to 2 retries, only for temporary errors, and only if time is left to close the run |
| Timeouts | A run stuck as "running" | n8n cuts runs at 120 s; an error workflow marks them `failed` and alerts |
| Error messages | Tokens or personal data leaked in alerts | Alerts carry only the error type, never the original text |
| Unauthorized users | Anyone could trigger it | User, chat and command are checked before any Airtable call |
| Cost control | Hidden API usage | Every Airtable call and retry is counted and stored with the run |

## Architecture

```mermaid
flowchart LR
    T["Telegram Trigger"] --> C["cfg"] --> A{"Authorized<br/>command?"}
    A -->|no| N["Ignore silently"]
    A -->|yes| K["Coordinator<br/>(pure JavaScript)"]
    K --> F{"Finish?"}
    F -->|yes| M["Telegram · notify"]
    F -->|no| W{"Wait?"}
    W -->|no| H["Airtable<br/>HTTP Request"] --> K
    W -->|yes| S["Wait"] --> H
```

- **One loop, one HTTP node.** The coordinator is a pure state machine: it receives the last Airtable response and returns the next action (`call`, `wait` or `finish`). It never touches the network. The HTTP Request node is the only access point to Airtable, and n8n adds the token from a stored credential.
- **Logic lives in plain JavaScript** (`src/`) and is bundled into the n8n Code node by `build/build.js`. The committed workflow JSON is generated, and a test fails if it is out of date.
- **Tested without external accounts:** a strict Airtable simulator validates field names, types and options and can inject failures. A small n8n runner executes the real generated workflow JSON.

More detail in [docs/architecture.md](docs/architecture.md).

## Run it

Requires Node.js 22 or later. There are no dependencies.

```
npm test          # 55 automated tests
npm run build     # regenerate workflows/*.json after changing src/
```

The tests cover the rules, templates, failure injection (429, 401, lost responses, network errors), partial recovery, abandoned runs, fencing, the 120 s timeout with the error workflow, and **1,024 interleavings of two concurrent runs**. Each one ends with exactly 5 drafts and a single successful run.

To try it in n8n, see [docs/n8n-setup.md](docs/n8n-setup.md).

## Project layout

| Path | Contents |
|---|---|
| `src/` | Coordinator, selection rules, templates, run control, Airtable helpers, error handler, config |
| `build/build.js` | Generates the n8n workflows from `src/` |
| `workflows/` | Generated workflows, with placeholders and no credentials |
| `data/` | Fictitious leads, drafts and runs |
| `test/` | Unit and end-to-end tests, Airtable and n8n simulators |

## Limitations

- The scoring rules and templates are examples. A real deployment needs its own, reviewed by the business and, for outreach, against local consent and opt-out laws.
- The simulators reproduce the behaviour these workflows rely on, not all of n8n or Airtable. The original workflow was also tested end to end in a real n8n test environment.
- Airtable cannot lock records, so concurrency safety relies on the protections described above plus the n8n concurrency limit.

## License

[MIT](LICENSE), for the code in this repository.
