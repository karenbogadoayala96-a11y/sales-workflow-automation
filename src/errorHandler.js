// Safety net (n8n Error Workflow): marks the failed run as failed and sends an alert. It never retries anything.

/* eslint-disable no-undef */
if (typeof require !== 'undefined' && typeof request === 'undefined') {
  Object.assign(globalThis, require('./airtableHttp.js'));
}

function errorAlert(event, note) {
  const ex = event?.execution ?? {};
  // Only the kind of error is used: its text could contain data or headers
  const timeout = /time[d]?\s?-?out|cancel/i.test(`${ex.error?.name ?? ''} ${ex.error?.message ?? ''}`);
  return [
    '⚠️ <b>A workflow run failed</b>',
    html(`Workflow: ${event?.workflow?.name ?? 'unknown'}`),
    html(`Node: ${ex.lastNodeExecuted ?? 'unknown'}`),
    timeout ? 'Likely cause: time limit reached or run cancelled.' : 'Cause: unexpected error.',
    html(`Details in n8n, execution ${ex.id ?? 'without id'}.`),
    html(note),
  ].join('\n');
}

/** Three turns at most: find the record, mark it, alert. No retries. */
function stepError({ state, response, event, cfg, now }) {
  const end = (note) => ({ action: 'finish', request: null, message: errorAlert(event, note), state: null });
  try {
    if (!state) {
      const id = event?.execution?.id;
      if (!id) return end('No related record in Airtable.');
      return {
        action: 'call', message: '', state: { step: 'find' },
        request: request(cfg.base_id, 'POST', 'Runs', {
          filterByFormula: `AND({n8n_execution_id}=${literal(id)},{status}='running')`, fields: ['run_id', 'status'], pageSize: 1,
        }, true),
      };
    }
    const r = interpret(response);
    if (!r.ok) return end(`Could not update Runs: ${r.detail}.`);
    if (state.step === 'mark') return end('Run marked as failed in Airtable.');
    const [record] = r.body.records;
    // A run that is already closed is left alone: its result stands even if a later step failed
    if (!record) return end('No running record to mark.');
    return {
      action: 'call', message: '', state: { step: 'mark' },
      request: request(cfg.base_id, 'PATCH', 'Runs', {
        records: [{ id: record.id, fields: { status: 'failed', finished_at: now, error_message: `Failed at node "${String(event.execution.lastNodeExecuted ?? 'unknown').slice(0, 80)}". Details in n8n.` } }],
      }),
    };
  } catch {
    return end('Could not update Runs: check the configuration.');
  }
}

if (typeof module !== 'undefined') module.exports = { stepError };
