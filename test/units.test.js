// Unit tests for the pure modules: dates, run control, Airtable helpers, selection rules and templates.
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { csv, config } = require('./csv.js');
const { toDay, isoWeek, today } = require('../src/dates.js');
const { evaluateAttempt } = require('../src/runControl.js');
const { request, literal, interpret, html } = require('../src/airtableHttp.js');
const { selectLeads } = require('../src/selection.js');
const { writeDraft } = require('../src/templates.js');

const NOW = '2027-03-10T15:00:00.000Z';
const cfg = config();
const leads = csv('leads.csv');
const drafts = csv('drafts.csv');

describe('dates', () => {
  test('converts to the configured time zone', () => {
    assert.equal(toDay('2027-03-15T03:30:00Z', 'America/New_York'), '2027-03-14');
    assert.equal(toDay('2027-03-15T04:30:00Z', 'America/New_York'), '2027-03-15');
  });
  test('rejects impossible dates and times without a zone', () => {
    assert.equal(toDay('2027-02-30', 'UTC'), undefined);
    assert.equal(toDay('2027-03-10T10:00', 'UTC'), undefined);
    assert.equal(toDay('', 'UTC'), null);
  });
  test('ISO weeks across year boundaries', () => {
    assert.equal(isoWeek('2027-03-10'), '2027-W10');
    assert.equal(isoWeek('2027-01-03'), '2026-W53');
    assert.equal(isoWeek('2026-12-28'), '2026-W53');
    assert.equal(isoWeek('2027-01-04'), '2027-W01');
  });
  test('Sunday night and Monday morning fall in different weeks', () => {
    const c = { time_zone: 'America/New_York' };
    assert.equal(isoWeek(today(c, '2027-03-15T03:30:00Z')), '2027-W10');
    assert.equal(isoWeek(today(c, '2027-03-15T04:30:00Z')), '2027-W11');
  });
  test('a fixed reference date is only accepted in test', () => {
    assert.equal(today({ env: 'test', reference_date: '2027-03-10', time_zone: 'UTC' }, NOW), '2027-03-10');
    assert.throws(() => today({ env: 'prod', reference_date: '2027-03-10', time_zone: 'UTC' }, NOW), /only allowed/);
  });
});

describe('run control (write, then verify)', () => {
  const run = (id, number, status, started = NOW) => ({ n8n_execution_id: id, autonumber: number, status, started_at: started });
  test('the oldest running attempt continues and the newer one skips', () => {
    const attempts = [run('1', 1, 'running'), run('2', 2, 'running')];
    assert.equal(evaluateAttempt({ attempts, executionId: '1', now: NOW, maxSeconds: 120 }).decision, 'continue');
    assert.equal(evaluateAttempt({ attempts, executionId: '2', now: NOW, maxSeconds: 120 }).decision, 'skip');
  });
  test('an older attempt past the time limit is abandoned and no longer blocks', () => {
    const attempts = [run('1', 1, 'running', '2027-03-10T14:50:00.000Z'), run('2', 2, 'running')];
    const r = evaluateAttempt({ attempts, executionId: '2', now: NOW, maxSeconds: 120 });
    assert.equal(r.decision, 'continue');
    assert.equal(r.abandon.length, 1);
  });
  test('fencing: an attempt marked as abandoned stops without writing', () => {
    const r = evaluateAttempt({ attempts: [run('1', 1, 'abandoned')], executionId: '1', now: NOW, maxSeconds: 120 });
    assert.equal(r.decision, 'stop');
  });
  test('an attempt whose own record is missing stops', () => {
    assert.equal(evaluateAttempt({ attempts: [], executionId: '1', now: NOW, maxSeconds: 120 }).decision, 'stop');
  });
  test('finished attempts never block', () => {
    const attempts = [run('1', 1, 'failed'), run('2', 2, 'succeeded'), run('3', 3, 'running')];
    assert.equal(evaluateAttempt({ attempts, executionId: '3', now: NOW, maxSeconds: 120 }).decision, 'continue');
  });
});

describe('Airtable helpers', () => {
  test('only the configured base and allowed tables', () => {
    assert.throws(() => request('REPLACE_BASE_ID', 'POST', 'Runs', {}), /base_id/);
    assert.throws(() => request('appABCDEFGHIJKLMN', 'POST', 'Payments', {}), /not allowed/);
    assert.match(request('appABCDEFGHIJKLMN', 'POST', 'Leads', {}, true).url, /\/Leads\/listRecords$/);
  });
  test('formula literals are escaped', () => {
    assert.equal(literal("O'Brien\\x"), "'O\\'Brien\\\\x'");
  });
  test('errors are classified and never echo the original message', () => {
    const body = { error: { type: 'INVALID_PERMISSIONS', message: 'SECRET token=abc' } };
    const cases = [
      [{ statusCode: 401, body }, false, false],
      [{ statusCode: 422, body }, false, false],
      [{ statusCode: 429, body }, true, false],
      [{ statusCode: 503, body }, true, true],
      [{ error: { message: 'ECONNRESET SECRET' } }, true, true],
    ];
    for (const [response, temporary, ambiguous] of cases) {
      const r = interpret(response);
      assert.equal(r.ok, false);
      assert.equal(r.temporary, temporary);
      assert.equal(r.ambiguous, ambiguous);
      assert.doesNotMatch(r.detail, /SECRET|abc/);
    }
  });
  test('a 2xx without records is treated as ambiguous', () => {
    assert.equal(interpret({ statusCode: 200, body: {} }).ambiguous, true);
  });
  test('html escaping', () => assert.equal(html('<b>&'), '&lt;b&gt;&amp;'));
});

describe('selection rules', () => {
  const result = selectLeads({ leads, drafts, cfg, now: NOW });
  const reasonOf = (id) => result.excluded.find((x) => x.id === id)?.reason;

  test('expected batch, in order, with ties resolved by priority and id', () => {
    assert.equal(result.week, '2027-W10');
    assert.deepEqual(result.selected.map((x) => [x.id, x.score]),
      [['L-003', 45], ['L-001', 40], ['L-002', 30], ['L-011', 30], ['L-004', 20]]);
    assert.ok(result.ranking.some((x) => x.id === 'L-013'), 'L-013 is eligible but outside the batch');
  });
  test('on equal score, higher priority wins even with a larger id', () => {
    const high = { ...leads[0], lead_id: 'L-900', last_contact: '2027-03-08', status: 'Contacted', attempts: '1' }; // High 30, no bonus
    const medium = leads[1]; // L-002: Medium 20 + never contacted 10 = 30
    const r = selectLeads({ leads: [medium, high], drafts: [], cfg, now: NOW });
    assert.deepEqual(r.selected.map((x) => [x.id, x.score]), [['L-900', 30], ['L-002', 30]]);
  });
  test('each exclusion rule', () => {
    assert.match(reasonOf('L-005'), /not to be contacted/);
    assert.match(reasonOf('L-006'), /Status not eligible/);
    assert.match(reasonOf('L-007'), /3 attempts/);
    assert.match(reasonOf('L-008'), /Next step scheduled/);
    assert.match(reasonOf('L-009'), /No contact channel/);
    assert.match(reasonOf('L-010'), /open draft/);
    assert.match(reasonOf('L-012'), /rejected or discarded this week/);
  });
  test('excluded leads get no score', () => {
    const ids = new Set(result.ranking.map((x) => x.id));
    for (const x of result.excluded) assert.ok(!ids.has(x.id));
  });
  test('every selected lead explains its score', () => {
    for (const x of result.selected) assert.match(x.reason, /^Score \d+: /);
  });
  test('drafts created this week reduce the free slots', () => {
    const extra = [1, 2, 3].map((i) => ({ draft_id: `X-${i}`, lead: `L-00${i}`, status: 'rejected', idempotency_key: `draft-L-00${i}-2027-W10`, env: 'test' }));
    assert.equal(selectLeads({ leads, drafts: [...drafts, ...extra], cfg, now: NOW }).slots, 2);
  });
  test('an unreadable do_not_contact excludes the lead', () => {
    const r = selectLeads({ leads: [{ ...leads[0], do_not_contact: 'maybe' }], drafts: [], cfg, now: NOW });
    assert.match(r.excluded[0].reason, /Unreadable do_not_contact/);
  });
  test('an unknown draft status counts as open', () => {
    const d = [{ draft_id: 'X', lead: 'L-001', status: 'archived?', idempotency_key: 'draft-L-001-2027-W01', env: 'test' }];
    assert.match(selectLeads({ leads: [leads[0]], drafts: d, cfg, now: NOW }).excluded[0].reason, /open draft/);
  });
  test('duplicate ids are excluded', () => {
    const r = selectLeads({ leads: [leads[0], leads[0]], drafts: [], cfg, now: NOW });
    assert.equal(r.selected.length, 0);
  });
  test('leads from another environment are ignored', () => {
    const r = selectLeads({ leads: [{ ...leads[0], env: 'prod' }], drafts: [], cfg, now: NOW });
    assert.equal(r.ranking.length + r.excluded.length, 0);
  });
});

describe('templates', () => {
  const byId = Object.fromEntries(leads.map((l) => [l.lead_id, l]));
  test('only uses data present in the CRM', () => {
    const t = writeDraft(byId['L-004'], 'Email', cfg);
    assert.match(t, /^Subject: Elm Street Bakery/);
    assert.match(t, /\nHi,\n/); // no contact name: generic greeting, nothing invented
  });
  test('email: last sentence before the signature is an open question, opt-out footer kept apart', () => {
    const lines = writeDraft(byId['L-001'], 'Email', cfg).split('\n').filter(Boolean);
    assert.match(lines[lines.indexOf(cfg.sender) - 1], /\?$/);
    assert.equal(lines.at(-1), cfg.opt_out_text);
  });
  test('follow-up sentence only for contacted leads', () => {
    assert.match(writeDraft(byId['L-003'], 'Email', cfg), /Following up/);
    assert.doesNotMatch(writeDraft(byId['L-001'], 'Email', cfg), /Following up/);
  });
  test('phone script', () => assert.match(writeDraft(byId['L-002'], 'Phone', cfg), /Ask for Sam/));
  test('missing configuration is reported', () => {
    assert.throws(() => writeDraft(byId['L-001'], 'Email', { ...cfg, sender: '' }), /Missing sender/);
  });
});
