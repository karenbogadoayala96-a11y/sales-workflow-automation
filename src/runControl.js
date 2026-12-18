// Run ownership on top of a database without atomic locks ("write, then verify").
//
// Every attempt first writes its own "running" record, then re-reads all records that share the same
// idempotency key. The oldest running attempt owns the work; the others step aside. Before every write the
// owner checks again that it still owns the key (fencing), so an attempt that was declared abandoned
// cannot keep writing.

/**
 * @param {object} x
 * @param {object[]} x.attempts Runs records sharing one idempotency key ({ id, fields } or flat objects)
 * @param {string} x.executionId n8n execution id of this attempt
 * @param {string} x.now ISO date-time
 * @param {number} x.maxSeconds maximum workflow runtime (n8n timeout)
 * @param {number} [x.graceSeconds]
 * @returns {{ decision: 'continue'|'skip'|'stop', reason: string, abandon: object[] }}
 */
function evaluateAttempt({ attempts, executionId, now, maxSeconds, graceSeconds = 60 }) {
  const list = attempts.map((r) => {
    const f = r.fields ?? r;
    return {
      recordId: r.fields ? r.id : null,
      number: Number(f.autonumber),
      execution: String(f.n8n_execution_id ?? ''),
      status: f.status,
      started: Date.parse(f.started_at),
    };
  });
  const own = list.filter((a) => a.execution === String(executionId));
  if (own.length !== 1 || !Number.isFinite(own[0].number)) {
    return { decision: 'stop', reason: 'The record of this attempt was not found', abandon: [] };
  }
  const me = own[0];
  if (me.status !== 'running') {
    return { decision: 'stop', reason: `This attempt is marked as ${me.status}`, abandon: [] };
  }

  const limit = (maxSeconds + graceSeconds) * 1000;
  const older = list.filter((a) => a !== me && a.status === 'running' && !(a.number > me.number));
  // Without a readable start time an attempt cannot be proven abandoned: treat it as active
  const expired = (a) => Date.parse(now) - a.started > limit;
  const abandon = older.filter(expired);
  if (older.some((a) => !expired(a))) {
    return { decision: 'skip', reason: 'An older attempt is still running', abandon };
  }
  return { decision: 'continue', reason: 'This is the oldest running attempt', abandon };
}

if (typeof module !== 'undefined') module.exports = { evaluateAttempt };
