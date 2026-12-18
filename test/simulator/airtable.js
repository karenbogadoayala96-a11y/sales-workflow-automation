// Strict in-memory Airtable: validates fields, types and options like the real API, and can inject failures.
const model = require('./model.json');

const BASE = 'appSIMULATED00000';
const PREFIXES = { Runs: 'RUN', Drafts: 'DRF' };
const ID_FIELDS = { Runs: 'run_id', Drafts: 'draft_id' };

class Airtable {
  constructor({ clock, pageSize = 100 }) {
    this.clock = clock;
    this.pageSize = pageSize;
    this.tables = Object.fromEntries(Object.keys(model).map((t) => [t, []]));
    this.n = 0;
    this.calls = [];
    this.faults = []; // [{ when(request, n), respond, times, save }]
  }

  insert(table, values) {
    this.n += 1;
    const rows = this.tables[table];
    const number = rows.length + 1;
    const fields = { ...values };
    if (table === 'Runs') fields.autonumber = number;
    if (PREFIXES[table]) fields[ID_FIELDS[table]] = `${PREFIXES[table]}-${number}`;
    const r = { id: `rec${String(this.n).padStart(14, '0')}`, createdTime: this.clock(), fields };
    rows.push(r);
    return r;
  }

  /** Loads fictitious CSV rows the way Airtable stores them: blank fields and unchecked boxes are omitted. */
  load(csv) {
    const byId = {};
    const convert = (table, row) => Object.fromEntries(Object.entries(row).flatMap(([k, v]) => {
      const def = model[table][k];
      if (!def || def.computed || v === '' || v === 'false') return [];
      if (def.type === 'number') return [[k, Number(v)]];
      if (def.type === 'boolean') return [[k, true]];
      if (def.type === 'links') return [[k, v.split(',').map((x) => byId[x.trim()])]];
      return [[k, v]];
    }));
    for (const table of ['Leads', 'Runs', 'Drafts']) {
      for (const row of csv(`${table.toLowerCase()}.csv`)) {
        byId[row.lead_id ?? row.run_id ?? row.draft_id] = this.insert(table, convert(table, row)).id;
      }
    }
    return this;
  }

  error(statusCode, type) {
    return { statusCode, headers: {}, body: { error: { type, message: 'original message with SENSITIVE-DATA' } } };
  }

  validate(table, fields) {
    for (const [k, v] of Object.entries(fields)) {
      const def = model[table][k];
      if (!def) return 'UNKNOWN_FIELD_NAME';
      const ok = {
        string: typeof v === 'string',
        date: typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v),
        dateTime: typeof v === 'string' && !Number.isNaN(Date.parse(v)),
        number: typeof v === 'number',
        boolean: typeof v === 'boolean',
        options: typeof v === 'string',
        links: Array.isArray(v),
      }[def.type];
      if (def.computed || !ok) return 'INVALID_VALUE_FOR_COLUMN';
      if (def.options && !def.options.includes(v)) return 'INVALID_MULTIPLE_CHOICE_OPTIONS';
      if (def.type === 'links' && !v.every((id) => Object.values(this.tables).flat().some((r) => r.id === id))) return 'ROW_DOES_NOT_EXIST';
    }
    return null;
  }

  /** Only the constructs the workflows use: {field}='value', AND(...) and OR(...). */
  filter(table, formula) {
    const fields = [...formula.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]);
    if (fields.some((f) => !model[table][f])) return null;
    const js = formula.replace(/\{([^}]+)\}=/g, (_, f) => `String(r[${JSON.stringify(f)}] ?? '')===`);
    const matches = new Function('r', 'AND', 'OR', `return ${js}`);
    return this.tables[table].filter((x) => matches(x.fields, (...a) => a.every(Boolean), (...a) => a.some(Boolean)));
  }

  list(table, body) {
    if (body.fields.some((f) => !model[table][f])) return this.error(422, 'UNKNOWN_FIELD_NAME');
    const rows = this.filter(table, body.filterByFormula);
    if (!rows) return this.error(422, 'INVALID_FILTER_BY_FORMULA');
    const from = Number(body.offset ?? 0);
    const to = from + Math.min(this.pageSize, body.pageSize);
    const records = rows.slice(from, to).map((r) => ({
      id: r.id,
      createdTime: r.createdTime,
      fields: Object.fromEntries(body.fields.filter((f) => f in r.fields).map((f) => [f, r.fields[f]])),
    }));
    return { statusCode: 200, headers: {}, body: { records, ...(to < rows.length ? { offset: String(to) } : {}) } };
  }

  execute({ method, url, body }) {
    const m = url.match(/^https:\/\/api\.airtable\.com\/v0\/(app\w{14})\/([^/]+)(\/listRecords)?$/);
    if (!m || m[1] !== BASE || !model[m[2]]) return this.error(404, 'NOT_FOUND');
    const table = m[2];
    if (m[3]) return this.list(table, body);
    if (!Array.isArray(body.records) || !body.records.length || body.records.length > 10) return this.error(422, 'INVALID_REQUEST_UNKNOWN');
    for (const r of body.records) {
      const problem = this.validate(table, r.fields);
      if (problem) return this.error(422, problem);
      if (method === 'PATCH' && !this.tables[table].some((x) => x.id === r.id)) return this.error(404, 'NOT_FOUND');
    }
    const records = body.records.map((r) => {
      if (method === 'POST') return this.insert(table, r.fields);
      const x = this.tables[table].find((y) => y.id === r.id);
      Object.assign(x.fields, r.fields);
      return x;
    });
    return { statusCode: 200, headers: {}, body: JSON.parse(JSON.stringify({ records })) };
  }

  /** Response shaped like the n8n HTTP node: { statusCode, body }, or { error } on network failure. */
  call(req) {
    this.calls.push(JSON.parse(JSON.stringify(req)));
    const fault = this.faults.find((f) => f.when(req, this.calls.length));
    if (!fault) return this.execute(req);
    if (fault.times !== undefined) {
      fault.times -= 1;
      if (fault.times <= 0) this.faults.splice(this.faults.indexOf(fault), 1);
    }
    if (fault.save) this.execute(req); // the data arrives, but the response is lost
    return fault.respond;
  }
}

module.exports = { Airtable, BASE, model };
