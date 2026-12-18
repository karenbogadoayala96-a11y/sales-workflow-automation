// End to end: runs the generated n8n workflow JSON against a strict simulated Airtable.
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { csv, root } = require('./csv.js');
const { Airtable, BASE } = require('./simulator/airtable.js');
const { execute, complete, createClock, TimedOut } = require('./simulator/n8n.js');
const { buildSales, buildErrorHandler, readConfig, toText, FILES } = require('../build/build.js');

const USER = '111';
const NOW = '2027-03-10T15:00:00.000Z';
const simCfg = (extra = {}) => ({ ...readConfig(), base_id: BASE, allowed_user_id: USER, allowed_chat_id: USER, ...extra });
const message = (text, from = USER, chat = USER, type = 'private', date = Date.parse(NOW) / 1000) => ({
  update_id: 1, message: { text, date, from: { id: Number(from) }, chat: { id: Number(chat), type } },
});

function setup({ cfg = simCfg(), pageSize } = {}) {
  const clock = createClock(NOW);
  const airtable = new Airtable({ clock: () => clock.iso(), pageSize }).load(csv);
  const env = { clock, airtable, telegram: [], n: 5000 };
  const workflow = buildSales(cfg);
  env.open = (text = '/drafts', ...who) => {
    env.n += 1;
    return execute(workflow, { airtable, clock, input: message(text, ...who), executionId: String(env.n), telegram: env.telegram });
  };
  env.run = (text, ...who) => {
    const before = { d: airtable.tables.Drafts.length, c: airtable.calls.length, t: env.telegram.length };
    complete(env.open(text, ...who));
    return {
      record: airtable.tables.Runs.find((r) => r.fields.n8n_execution_id === String(env.n))?.fields,
      drafts: airtable.tables.Drafts.slice(before.d).map((r) => r.fields),
      calls: airtable.calls.length - before.c,
      messages: env.telegram.slice(before.t).map((m) => m.text),
    };
  };
  env.leadOf = (d) => airtable.tables.Leads.find((l) => l.id === d.lead[0]).fields.lead_id;
  env.weekDrafts = () => airtable.tables.Drafts.filter((d) => d.fields.idempotency_key.endsWith('2027-W10'));
  return env;
}
const is = (table, method, listing = false) => (req) => req.url.includes(`/${table}`) && req.method === method && req.url.endsWith('/listRecords') === listing;
const httpError = (statusCode, type = 'SERVER_ERROR') => ({ statusCode, body: { error: { type, message: 'SENSITIVE-DATA' } } });

describe('normal run and weekly batch', () => {
  test('creates the expected 5 drafts, pending review, with 8 Airtable calls', () => {
    const e = setup();
    const r = e.run();
    assert.deepEqual(r.drafts.map(e.leadOf), ['L-003', 'L-001', 'L-002', 'L-011', 'L-004']);
    assert.ok(r.drafts.every((d) => d.status === 'pending_review' && d.method === 'template'));
    assert.equal(r.record.status, 'succeeded');
    assert.equal(r.calls, 8);
    assert.equal(r.record.airtable_calls, 8);
    assert.match(r.messages[0], /Verified in Airtable: 5 of 5/);
  });
  test('running again the same week creates nothing', () => {
    const e = setup();
    e.run();
    const r = e.run();
    assert.equal(r.drafts.length, 0);
    assert.equal(r.record.status, 'skipped_duplicate');
    assert.match(r.messages[0], /already complete: 5 of 5/);
  });
  test('only score and last_selected are written on leads', () => {
    const e = setup();
    const before = JSON.parse(JSON.stringify(e.airtable.tables.Leads));
    e.run();
    e.airtable.tables.Leads.forEach((l, i) => {
      const changed = Object.keys(l.fields).filter((k) => JSON.stringify(l.fields[k]) !== JSON.stringify(before[i].fields[k]));
      assert.ok(changed.every((k) => ['score', 'last_selected'].includes(k)), changed.join());
    });
  });
  test('pagination: reads every page', () => {
    const r = setup({ pageSize: 4 }).run();
    assert.equal(r.drafts.length, 5);
  });
});

describe('access control', () => {
  for (const [label, args] of [
    ['another user', ['/drafts', '999']],
    ['a group chat', ['/drafts', USER, '-100', 'group']],
    ['another command', ['/drafts now']],
  ]) {
    test(`ignores ${label} with zero Airtable calls`, () => {
      const e = setup();
      const r = e.run(...args);
      assert.equal(r.calls, 0);
      assert.equal(r.messages.length, 0);
    });
  }
  test('a stale message delivered late is not processed', () => {
    const e = setup();
    const r = e.run('/drafts', USER, USER, 'private', Date.parse(NOW) / 1000 - 3600);
    assert.equal(r.calls, 0);
    assert.match(r.messages[0], /old message/);
  });
  test('Telegram only writes to the authorized chat', () => {
    const e = setup();
    e.run();
    assert.ok(e.telegram.every((m) => m.chatId === USER));
  });
});

describe('failures and recovery', () => {
  test('a 429 is retried after waiting and counted', () => {
    const e = setup();
    e.airtable.faults.push({ when: is('Leads', 'POST', true), respond: httpError(429, 'RATE_LIMIT'), times: 1 });
    const r = e.run();
    assert.equal(r.drafts.length, 5);
    assert.equal(r.record.retries, 1);
    assert.equal(r.record.airtable_calls, 9);
  });
  test('a 401 stops immediately, without retries, and the alert has no original text', () => {
    const e = setup();
    e.airtable.faults.push({ when: is('Drafts', 'POST'), respond: httpError(401, 'AUTHENTICATION_REQUIRED') });
    const r = e.run();
    assert.equal(r.drafts.length, 0);
    assert.equal(r.record.status, 'failed');
    assert.equal(r.record.retries, 0);
    assert.doesNotMatch(r.messages[0] + r.record.error_message, /SENSITIVE/);
  });
  test('lost response after saving: verifies before retrying and never duplicates', () => {
    const e = setup();
    e.airtable.faults.push({ when: is('Drafts', 'POST'), respond: { error: { message: 'ETIMEDOUT' } }, times: 1, save: true });
    const r = e.run();
    assert.equal(e.weekDrafts().length, 5);
    assert.equal(new Set(e.weekDrafts().map((d) => d.fields.idempotency_key)).size, 5);
    assert.equal(r.record.status, 'succeeded');
  });
  test('partial failure: the next run only completes what is missing', () => {
    const e = setup();
    // Two drafts are saved by a previous attempt that then failed
    const first = e.run();
    const keep = e.weekDrafts().slice(0, 2).map((d) => d.id);
    e.airtable.tables.Drafts = e.airtable.tables.Drafts.filter((d) => !d.fields.idempotency_key.endsWith('2027-W10') || keep.includes(d.id));
    first.record.status = 'failed';
    const r = e.run();
    assert.equal(r.drafts.length, 3);
    assert.equal(e.weekDrafts().length, 5);
  });
  test('an abandoned run is marked and no longer blocks', () => {
    const e = setup();
    e.airtable.insert('Runs', { workflow: 'x', n8n_execution_id: 'old', idempotency_key: 'sales-weekly-2027-W10-test', started_at: '2027-03-10T14:40:00.000Z', status: 'running', env: 'test' });
    const r = e.run();
    assert.equal(r.drafts.length, 5);
    assert.equal(e.airtable.tables.Runs.find((x) => x.fields.n8n_execution_id === 'old').fields.status, 'abandoned');
  });
  test('fencing: an attempt declared abandoned while running stops before writing', () => {
    const e = setup();
    const gen = e.open();
    // Pauses before calls 1 to 5; the 5th is the ownership check right before creating drafts
    for (let i = 0; i < 5; i++) gen.next();
    e.airtable.tables.Runs.find((r) => r.fields.n8n_execution_id === String(e.n)).fields.status = 'abandoned';
    complete(gen);
    assert.equal(e.weekDrafts().length, 0);
    assert.match(e.telegram.at(-1).text, /marked as abandoned\. Stopped without creating drafts/);
  });
  test('a run still in progress blocks a newer one', () => {
    const e = setup();
    e.airtable.insert('Runs', { workflow: 'x', n8n_execution_id: 'active', idempotency_key: 'sales-weekly-2027-W10-test', started_at: NOW, status: 'running', env: 'test' });
    const r = e.run();
    assert.equal(r.drafts.length, 0);
    assert.equal(r.record.status, 'skipped_duplicate');
  });
  test('repeated network failures give up within the time limit and close the run', () => {
    const e = setup();
    e.airtable.faults.push({ when: is('Leads', 'POST', true), respond: { error: { message: 'ECONNRESET' } } });
    const r = e.run();
    assert.equal(r.record.status, 'failed');
    assert.equal(r.record.retries, 2);
    assert.ok((e.clock.ms - Date.parse(NOW)) / 1000 < 120);
  });
});

describe('concurrency (two runs interleaved at every Airtable call)', () => {
  test('1,024 interleavings: never more than 5 drafts and never two successful runs', () => {
    for (let mask = 0; mask < 1024; mask++) {
      const e = setup();
      const runs = [e.open(), e.open()];
      const ids = [String(e.n - 1), String(e.n)];
      const done = [false, false];
      for (let i = 0; !done.every(Boolean); i++) {
        const k = done[0] ? 1 : done[1] ? 0 : (mask >> (i % 10)) & 1;
        done[k] = runs[k].next().done;
      }
      assert.equal(e.weekDrafts().length, 5, `mask ${mask}`);
      const statuses = ids.map((id) => e.airtable.tables.Runs.find((r) => r.fields.n8n_execution_id === id).fields.status);
      assert.equal(statuses.filter((s) => s === 'succeeded').length, 1, `mask ${mask}: ${statuses}`);
    }
  });
});

describe('timeout and error workflow', () => {
  test('a run cut by the 120 s timeout is marked as failed and a sanitized alert is sent', () => {
    // A misconfigured retry budget lets the run go past the n8n timeout: n8n must cut it
    const e = setup({ cfg: simCfg({ max_seconds: 1000, max_retries: 10 }) });
    e.airtable.faults.push({ when: is('Leads', 'POST', true), respond: { error: { message: 'no response' } } });
    let error;
    try { complete(e.open()); } catch (x) { error = x; }
    assert.ok(error instanceof TimedOut);
    const id = String(e.n);
    complete(execute(buildErrorHandler(simCfg()), {
      airtable: e.airtable, clock: e.clock, executionId: '9999', telegram: e.telegram,
      input: { execution: { id, lastNodeExecuted: error.node, error: { message: `${error.message} SENSITIVE-DATA` } }, workflow: { name: 'Sales · weekly drafts' } },
    }));
    const record = e.airtable.tables.Runs.find((r) => r.fields.n8n_execution_id === id).fields;
    assert.equal(record.status, 'failed');
    assert.match(e.telegram.at(-1).text, /time limit reached/);
    assert.doesNotMatch(e.telegram.at(-1).text + record.error_message, /SENSITIVE/);
  });
  test('the error workflow never touches a run that already finished', () => {
    const e = setup();
    const r = e.run();
    complete(execute(buildErrorHandler(simCfg()), {
      airtable: e.airtable, clock: e.clock, executionId: '9999', telegram: e.telegram,
      input: { execution: { id: String(e.n), lastNodeExecuted: 'Telegram · notify', error: { message: 'x' } }, workflow: { name: 'w' } },
    }));
    assert.equal(r.record.status, 'succeeded');
    assert.match(e.telegram.at(-1).text, /No running record/);
  });
});

describe('generated workflow files', () => {
  for (const [name, build] of FILES) {
    const file = fs.readFileSync(path.join(root, 'workflows', `${name}.json`), 'utf8').replace(/\r\n/g, '\n');
    const w = JSON.parse(file);
    test(`${name}.json matches the code in src/ (run "npm run build" after changes)`, () => {
      assert.equal(file, toText(build(readConfig())));
    });
    test(`${name}.json: no credentials, pinned data, real identifiers or unexpected nodes`, () => {
      assert.deepEqual(w.pinData, {});
      assert.equal(w.active, false);
      assert.ok(w.nodes.every((n) => !n.credentials));
      assert.doesNotMatch(file, /\bapp[A-Za-z0-9]{14}\b(?<!appendAttribution)|Bearer |\bpat[A-Za-z0-9]{14}\./);
      const allowed = ['telegramTrigger', 'errorTrigger', 'set', 'if', 'noOp', 'code', 'wait', 'httpRequest', 'telegram'];
      assert.ok(w.nodes.every((n) => allowed.includes(n.type.replace('n8n-nodes-base.', ''))));
      assert.equal(w.settings.executionTimeout, 120);
    });
  }
  test('the coordinator code also runs in an isolated context without Node', () => {
    const clock = createClock(NOW);
    const airtable = new Airtable({ clock: () => clock.iso() }).load(csv);
    complete(execute(buildSales(simCfg()), { airtable, clock, input: message('/drafts'), executionId: '1', telegram: [], isolated: true }));
    assert.equal(airtable.tables.Drafts.length, 7);
  });
});
