// Coordinator: decides the next step from the current state and the last Airtable response.
// Pure function: it calls nothing. The workflow performs the action it returns: call, wait or finish.

/* eslint-disable no-undef */
if (typeof require !== 'undefined' && typeof request === 'undefined') {
  Object.assign(globalThis, require('./dates.js'), require('./selection.js'), require('./templates.js'),
    require('./runControl.js'), require('./airtableHttp.js'));
}

const LEAD_FIELDS = ['lead_id', 'company', 'contact_name', 'segment', 'email', 'phone', 'preferred_channel', 'priority',
  'status', 'last_contact', 'attempts', 'next_step_date', 'do_not_contact', 'env'];
const DRAFT_FIELDS = ['draft_id', 'lead', 'status', 'decision_date', 'idempotency_key', 'env'];
const RUN_FIELDS = ['run_id', 'autonumber', 'n8n_execution_id', 'status', 'started_at'];

function list(s, table, filter, fields) {
  return request(s.cfg.base_id, 'POST', table, {
    filterByFormula: filter, fields, pageSize: 100, ...(s.offset ? { offset: s.offset } : {}),
  }, true);
}

function newRun(s) {
  return {
    workflow: s.cfg.workflow, n8n_execution_id: s.executionId, trigger: 'telegram', idempotency_key: s.key,
    started_at: s.startedAt, status: 'running', units: 0, airtable_calls: 0, retries: 0, env: s.cfg.env,
  };
}

function fieldsOf(r) { return r.fields ?? {}; }

function finishWith(s, status, summary, error = '') {
  s.outcome = { status, summary, error };
  return 'close';
}

function ownership(s, records, now) {
  return evaluateAttempt({ attempts: records, executionId: s.executionId, now, maxSeconds: s.cfg.max_seconds });
}

// Each step: build() prepares the request; receive() stores the result and returns the next step.
// expect: number of records the response must contain. ifAmbiguous: step that checks whether the data
// was saved before trying again, so a lost response never creates duplicates.
const STEPS = {
  create_run: {
    build: (s) => request(s.cfg.base_id, 'POST', 'Runs', { records: [{ fields: newRun(s) }] }),
    expect: 1,
    ifAmbiguous: 'find_run',
    receive: (s, [r]) => {
      s.run = { recordId: r.id, name: fieldsOf(r).run_id ?? '' };
      return 'reread_runs';
    },
  },
  find_run: {
    build: (s) => list(s, 'Runs', `AND({n8n_execution_id}=${literal(s.executionId)},{idempotency_key}=${literal(s.key)})`, RUN_FIELDS),
    receive: (s, records) => (records.length ? STEPS.create_run.receive(s, records) : 'create_run'),
  },
  reread_runs: {
    build: (s) => list(s, 'Runs', `{idempotency_key}=${literal(s.key)}`, RUN_FIELDS),
    receive: (s, records, now) => {
      const { decision, reason, abandon } = ownership(s, records, now);
      if (decision === 'skip') return finishWith(s, 'skipped_duplicate', 'Another run for this week is in progress. This one stopped without creating anything.');
      if (decision === 'stop') return stopWithoutWriting(s, reason);
      s.abandon = abandon.map((a) => a.recordId).slice(0, 10);
      return s.abandon.length ? 'mark_abandoned' : 'read_drafts';
    },
  },
  mark_abandoned: {
    build: (s, now) => request(s.cfg.base_id, 'PATCH', 'Runs', {
      records: s.abandon.map((id) => ({ id, fields: { status: 'abandoned', finished_at: now, error_message: 'Exceeded the time limit without finishing. Marked by a later attempt.' } })),
    }),
    expect: (s) => s.abandon.length,
    receive: (s) => {
      s.warnings.push(`${s.abandon.length} earlier unfinished run marked as abandoned`);
      return 'read_drafts';
    },
  },
  read_drafts: {
    build: (s) => list(s, 'Drafts', `{env}=${literal(s.cfg.env)}`, DRAFT_FIELDS),
    receive: (s, records) => {
      const { slots, createdThisWeek } = selectLeads({ leads: [], drafts: records, cfg: s.cfg, now: s.startedAt });
      s.previous = createdThisWeek;
      if (!slots) return finishWith(s, 'skipped_duplicate', `This week's batch is already complete: ${createdThisWeek} of ${s.cfg.max_drafts_per_week} drafts.`);
      s.drafts = records;
      return 'read_leads';
    },
  },
  read_leads: {
    build: (s) => list(s, 'Leads', `{env}=${literal(s.cfg.env)}`, LEAD_FIELDS),
    receive: (s, records) => {
      const r = selectLeads({ leads: records, drafts: s.drafts, cfg: s.cfg, now: s.startedAt });
      s.warnings.push(...r.warnings);
      s.day = r.day;
      s.pending = r.selected.map((x) => ({
        recordId: x.recordId, company: String(x.lead.company ?? x.id), score: x.score, channel: x.channel,
        content: writeDraft(x.lead, x.channel, s.cfg), key: x.idempotency_key, reason: x.reason,
      }));
      delete s.drafts;
      if (!s.pending.length) return finishWith(s, 'succeeded', 'No eligible leads this week.');
      return 'check_ownership';
    },
  },
  // Fencing: right before writing, confirm this attempt still owns the week
  check_ownership: {
    build: (s) => STEPS.reread_runs.build(s),
    receive: (s, records, now) => {
      const { decision, reason } = ownership(s, records, now);
      return decision === 'continue' ? 'create_drafts' : stopWithoutWriting(s, reason);
    },
  },
  create_drafts: {
    build: (s) => request(s.cfg.base_id, 'POST', 'Drafts', {
      records: s.pending.map((p) => ({ fields: {
        lead: [p.recordId], channel: p.channel, content: p.content, method: 'template', template_version: s.cfg.template_version,
        selection_reason: p.reason, status: 'pending_review', idempotency_key: p.key, run: [s.run.recordId], env: s.cfg.env,
      } })),
    }),
    expect: (s) => s.pending.length,
    ifAmbiguous: 'verify_drafts',
    receive: (s, records) => {
      // Check what Airtable reports as saved, not what was sent
      const saved = Object.fromEntries(records.map((r) => [fieldsOf(r).idempotency_key, fieldsOf(r)]));
      s.created.push(...s.pending.map(({ recordId, company, score, channel, key, content }) => {
        const g = saved[key] ?? {};
        return {
          recordId, company, score, channel, name: g.draft_id ?? '',
          verified: g.template_version === s.cfg.template_version && String(g.content ?? '').trim() === content.trim(),
        };
      }));
      s.pending = [];
      return 'update_leads';
    },
  },
  verify_drafts: {
    build: (s) => list(s, 'Drafts', `OR(${s.pending.map((p) => `{idempotency_key}=${literal(p.key)}`).join(',')})`, ['draft_id', 'idempotency_key', 'template_version', 'content']),
    receive: (s, records) => {
      const keys = new Set(records.map((r) => fieldsOf(r).idempotency_key));
      const missing = s.pending.filter((p) => !keys.has(p.key));
      s.pending = s.pending.filter((p) => keys.has(p.key));
      STEPS.create_drafts.receive(s, records);
      s.pending = missing;
      return missing.length ? 'create_drafts' : 'update_leads';
    },
  },
  // The only lead fields this workflow may write. Commercial fields are never touched.
  update_leads: {
    build: (s) => request(s.cfg.base_id, 'PATCH', 'Leads', {
      records: s.created.map((c) => ({ id: c.recordId, fields: { score: c.score, last_selected: s.day } })),
    }),
    expect: (s) => s.created.length,
    receive: (s) => finishWith(s, 'succeeded', ''),
  },
  close: {
    build: (s, now) => request(s.cfg.base_id, 'PATCH', 'Runs', {
      records: [{ id: s.run.recordId, fields: {
        status: s.outcome.status, finished_at: now, units: s.created.length,
        // Includes this very call
        airtable_calls: s.calls + 1, retries: s.retries, error_message: s.outcome.error,
      } }],
    }),
    expect: 1,
    receive: () => 'end',
  },
};

function stopWithoutWriting(s, reason) {
  s.outcome = { status: 'stopped', summary: `${reason}. Stopped without creating drafts.`, error: reason };
  return 'end';
}

function finalMessage(s) {
  const o = s.outcome;
  const icon = { succeeded: '✅', skipped_duplicate: 'ℹ️' }[o.status] ?? '⚠️';
  const l = [`${icon} <b>Sales drafts · week ${s.week}</b>`];
  if (o.error) l.push(html(`Could not complete. ${o.error}`));
  if (o.summary) l.push(html(o.summary));
  if (s.created.length) {
    l.push(`New drafts: ${s.created.length} (batch: ${s.previous + s.created.length} of ${s.cfg.max_drafts_per_week})`, '');
    s.created.forEach((x, i) => l.push(html(`${i + 1}. ${x.name ? `${x.name} · ` : ''}${x.company} · ${x.score} points · ${x.channel}`)));
    const ok = s.created.filter((x) => x.verified).length;
    l.push('', html(`${ok === s.created.length ? '✅' : '⚠️'} Verified in Airtable: ${ok} of ${s.created.length}.`));
    l.push('', 'They are waiting for your review in Airtable. Nothing was sent to any lead.');
  }
  if (s.warnings.length) {
    l.push('', '<b>Warnings</b>', ...s.warnings.slice(0, 5).map((w) => html(`- ${w}`)));
    if (s.warnings.length > 5) l.push(`- and ${s.warnings.length - 5} more`);
  }
  l.push('', html([s.run?.name, `Airtable calls: ${s.calls}`, `retries: ${s.retries}`, s.cfg.template_version].filter(Boolean).join(' · ')));
  return l.join('\n').slice(0, 4000);
}

function output(s, action, extra = {}) {
  return { action, wait_s: 0, request: null, message: '', ...extra, state: s };
}

function emit(s, step, now, wait = 0) {
  s.step = step;
  if (step === 'end') return output(s, 'finish', { message: finalMessage(s) });
  if (s.turns >= s.cfg.max_turns) {
    s.outcome = { status: 'failed', summary: '', error: 'Maximum number of steps per run reached' };
    return output(s, 'finish', { message: finalMessage(s) });
  }
  s.turns += 1;
  return output(s, wait ? 'wait' : 'call', { request: STEPS[step].build(s, now), wait_s: wait });
}

function fail(s, detail, now) {
  const error = `${detail} at step "${s.step}"`;
  const closing = s.step === 'close';
  if (closing) s.warnings.push(`Run ${s.run.name} could not be closed (${detail}); the next run will recover it`);
  else s.outcome = { status: s.created.length ? 'partial' : 'failed', summary: '', error };
  return emit(s, s.run && !closing ? 'close' : 'end', now);
}

function start({ cfg, sentAt, executionId, now }) {
  const s = {
    cfg, executionId: String(executionId), startedAt: now, turns: 0, calls: 0, retries: 0,
    failures: {}, previous: 0, created: [], pending: [], warnings: [], run: null, week: '', outcome: null,
  };
  // Telegram may deliver late a command that was sent while nobody was listening
  const age = sentAt ? Date.parse(now) / 1000 - Number(sentAt) : 0;
  if (age > cfg.max_message_age_s) {
    return output(s, 'finish', { message: html(`An old message (${Math.round(age / 60)} min) was received and ignored. Send the command again.`) });
  }
  s.week = isoWeek(today(cfg, now));
  s.key = `sales-weekly-${s.week}-${cfg.env}`;
  return emit(s, 'create_run', now);
}

function proceed(s, response, now) {
  s.calls += 1;
  const step = STEPS[s.step];
  let r = interpret(response);
  const expected = typeof step.expect === 'function' ? step.expect(s) : step.expect;
  if (r.ok && expected !== undefined && r.body.records.length !== expected) {
    r = { ok: false, temporary: true, ambiguous: true, detail: 'Airtable returned an unexpected number of records' };
  }
  if (!r.ok) {
    const n = (s.failures[s.step] ?? 0) + 1;
    s.failures[s.step] = n;
    // After an ambiguous failure with no retries left, it is unknown whether data was saved: say so, never assume
    const uncertain = r.ambiguous && ['create_drafts', 'verify_drafts'].includes(s.step);
    const giveUp = (detail) => {
      if (uncertain) s.warnings.push('Some drafts may have been saved without confirmation. Check Airtable; the next run only adds the missing ones');
      return fail(s, detail, now);
    };
    if (!r.temporary || n > s.cfg.max_retries) return giveUp(r.detail);
    const wait = r.detail.startsWith('Airtable 429') ? s.cfg.wait_429_s : s.cfg.wait_error_s;
    const used = (Date.parse(now) - Date.parse(s.startedAt)) / 1000;
    // Keep time for the retry and for closing the run: each call can take up to the 20 s HTTP timeout
    if (used + wait > s.cfg.max_seconds - 45) return giveUp(`${r.detail}; no time left to retry`);
    s.retries += 1;
    return emit(s, r.ambiguous && step.ifAmbiguous ? step.ifAmbiguous : s.step, now, wait);
  }
  if (r.body.offset) {
    s.buffer = [...(s.buffer ?? []), ...r.body.records];
    s.offset = r.body.offset;
    return emit(s, s.step, now);
  }
  const records = [...(s.buffer ?? []), ...r.body.records];
  delete s.buffer;
  delete s.offset;
  return emit(s, step.receive(s, records, now), now);
}

/**
 * @param {object} x
 * @param {object|null} x.state state returned by the previous turn; null on the first one
 * @param {object|null} x.response full HTTP node response ({ statusCode, body }) or { error }
 */
function step({ state, response, cfg, sentAt, executionId, now }) {
  // Work on a copy: data handed over by n8n is never mutated
  const s = state ? JSON.parse(JSON.stringify(state)) : null;
  try {
    return s ? proceed(s, response, now) : start({ cfg: { ...cfg }, sentAt, executionId, now });
  } catch (err) {
    // The original message could contain data: only our own configuration errors are shown
    const known = /^(base_id|reference_date|Missing \w+ in config)/.test(err?.message ?? '') ? err.message : 'Internal coordinator error';
    if (!s) return { action: 'finish', wait_s: 0, request: null, message: `⚠️ ${html(known)}. Nothing was created.`, state: null };
    try { return fail(s, known, now); } catch {
      return { action: 'finish', wait_s: 0, request: null, message: `⚠️ ${html(known)}. Check the run in n8n.`, state: null };
    }
  }
}

if (typeof module !== 'undefined') module.exports = { step };
