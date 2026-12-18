// Example lead-selection rules. Pure functions: no service calls and no AI.
// The rules and weights are illustrative; they live in config.json so they can be changed without code.
// When a value that could exclude a lead is unreadable, the lead is excluded and the reason is reported.

/* eslint-disable no-undef */
if (typeof require !== 'undefined' && typeof isBlank === 'undefined') {
  Object.assign(globalThis, require('./dates.js'));
}

/** Accepts Airtable records ({ id, fields }) and flat rows (CSV). */
function normalize(record) {
  if (record && record.fields) return { recordId: record.id, created: record.createdTime, f: record.fields };
  return { recordId: null, created: record.created, f: record };
}

function text(v) {
  return isBlank(v) ? '' : String(v).trim();
}

/** true / false, or undefined when unreadable. Airtable omits unchecked checkboxes. */
function bool(v) {
  if (isBlank(v) || v === false) return false;
  if (v === true) return true;
  const t = text(v).toLowerCase();
  if (['true', '1', 'yes', 'checked'].includes(t)) return true;
  if (['false', '0', 'no'].includes(t)) return false;
  return undefined;
}

function compareIds(a, b) {
  return a.localeCompare(b, 'en', { numeric: true });
}

const CHANNEL_FIELD = { Email: 'email', Phone: 'phone' };

function pickChannel(f, cfg) {
  const available = cfg.channel_order.filter((c) => !isBlank(f[CHANNEL_FIELD[c]]));
  if (!available.length) return null;
  const preferred = text(f.preferred_channel);
  if (available.includes(preferred)) return { channel: preferred, note: null };
  return {
    channel: available[0],
    note: preferred ? `Preferred channel (${preferred}) has no contact data; using ${available[0]}` : `No preferred channel; using ${available[0]}`,
  };
}

/** Draft key: draft-<lead_id>-<week>. A retry that finds the key never creates the draft again. */
const DRAFT_KEY = /^draft-(.+)-(\d{4}-W\d{2})$/;

function draftKey(leadId, week) {
  return `draft-${leadId}-${week}`;
}

function readDrafts(drafts, cfg, week, warnings) {
  return drafts.map(normalize)
    .filter(({ f }) => text(f.env) === cfg.env)
    .map(({ created, f }) => {
      const name = text(f.draft_id) || text(f.idempotency_key) || 'without id';
      const m = text(f.idempotency_key).match(DRAFT_KEY);
      const refs = new Set([].concat(f.lead ?? []).map(text).filter(Boolean));
      if (m) refs.add(m[1]);

      let createdWeek = m ? m[2] : null;
      if (!createdWeek) {
        const d = toDay(created, cfg.time_zone);
        createdWeek = d ? isoWeek(d) : week;
        warnings.push(`Draft ${name}: key without a week; counted in ${createdWeek}`);
      }
      if (!refs.size) warnings.push(`Draft ${name}: no lead reference`);

      const status = text(f.status);
      const decided = toDay(f.decision_date, cfg.time_zone);
      const closed = ['rejected', 'discarded'].includes(status);
      return {
        refs,
        createdWeek,
        // An unknown status counts as open: it is safer not to contact the lead twice
        open: !closed && status !== 'sent_manually',
        closedThisWeek: closed && (createdWeek === week || (decided && isoWeek(decided) === week)),
      };
    });
}

/** Exclusion reason, or null when the lead is eligible. The order decides which reason is shown. */
function exclusionReason(lead, ctx) {
  const { f, recordId } = lead;
  const { cfg, day, week, duplicateIds, drafts } = ctx;
  const id = text(f.lead_id);

  if (!id) return 'Missing lead_id';
  if (duplicateIds.has(id)) return 'Duplicate lead_id: check which record is correct';

  const dnc = bool(f.do_not_contact);
  if (dnc === undefined) return 'Unreadable do_not_contact';
  if (dnc) return 'Asked not to be contacted';
  if (!cfg.eligible_statuses.includes(text(f.status))) return `Status not eligible: ${text(f.status) || 'blank'}`;

  const own = drafts.filter((d) => d.refs.has(id) || (recordId && d.refs.has(recordId)));
  if (own.some((d) => d.open)) return 'Has an open draft';
  if (own.some((d) => d.closedThisWeek)) return 'Draft rejected or discarded this week';
  if (own.some((d) => d.createdWeek === week)) return 'Already has a draft this week';

  const next = toDay(f.next_step_date, cfg.time_zone);
  if (next === undefined) return 'Unreadable next_step_date';
  if (next && next > day) return `Next step scheduled for ${next}`;

  const attempts = isBlank(f.attempts) ? 0 : Number(f.attempts);
  if (!Number.isFinite(attempts) || attempts < 0) return 'Unreadable attempts';
  if (attempts >= cfg.max_contact_attempts) return `${attempts} attempts: needs manual review`;

  if (!pickChannel(f, cfg)) return 'No contact channel';
  return null;
}

function score(f, ctx, warnings) {
  const { cfg, day } = ctx;
  const id = text(f.lead_id);
  const breakdown = [];
  const add = (criterion, points) => { if (points) breakdown.push({ criterion, points }); };

  const priority = text(f.priority);
  const weight = Object.hasOwn(cfg.weights.priority, priority) ? cfg.weights.priority[priority] : 0;
  if (!Object.hasOwn(cfg.weights.priority, priority)) warnings.push(`${id}: unknown priority (${priority || 'blank'}); scores 0`);
  add(`Priority ${priority}`, weight);

  const next = toDay(f.next_step_date, cfg.time_zone);
  if (next && next < day) add(`Overdue next step (${next})`, cfg.weights.overdue_next_step);

  const last = toDay(f.last_contact, cfg.time_zone);
  if (last === undefined) warnings.push(`${id}: unreadable last_contact; scores 0`);
  else if (last === null) add('Never contacted', cfg.weights.stale_contact);
  else if (daysBetween(last, day) >= cfg.stale_after_days) add(`Last contact ${daysBetween(last, day)} days ago`, cfg.weights.stale_contact);

  return { score: breakdown.reduce((t, x) => t + x.points, 0), priority: weight, breakdown };
}

/**
 * @param {object} x
 * @param {object[]} x.leads
 * @param {object[]} x.drafts
 * @param {object} x.cfg see config.json
 * @param {string} x.now ISO date-time
 */
function selectLeads({ leads, drafts, cfg, now }) {
  const warnings = [];
  const day = today(cfg, now);
  const week = isoWeek(day);
  const parsed = readDrafts(drafts, cfg, week, warnings);

  const createdThisWeek = parsed.filter((d) => d.createdWeek === week).length;
  const slots = Math.max(0, cfg.max_drafts_per_week - createdThisWeek);

  const list = leads.map(normalize).filter(({ f }) => text(f.env) === cfg.env);
  if (list.length < leads.length) warnings.push(`${leads.length - list.length} leads ignored: other environment`);
  const seen = new Set();
  const duplicateIds = new Set();
  for (const { f } of list) {
    const id = text(f.lead_id);
    if (id && seen.has(id)) duplicateIds.add(id);
    seen.add(id);
  }

  const ctx = { cfg, day, week, duplicateIds, drafts: parsed };
  const excluded = [];
  const ranking = [];
  for (const lead of list) {
    const reason = exclusionReason(lead, ctx);
    const id = text(lead.f.lead_id);
    if (reason) { excluded.push({ id, reason }); continue; }
    const s = score(lead.f, ctx, warnings);
    const { channel, note } = pickChannel(lead.f, cfg);
    ranking.push({
      id, recordId: lead.recordId, score: s.score, priority: s.priority, channel, lead: lead.f,
      reason: [
        `Score ${s.score}: ${s.breakdown.map((b) => `${b.criterion} ${b.points}`).join(' + ') || 'no points'}.`,
        note && `${note}.`,
      ].filter(Boolean).join(' '),
      idempotency_key: draftKey(id, week),
    });
  }
  // Ties: higher priority first, then the lowest id, so the result is always the same
  ranking.sort((a, b) => b.score - a.score || b.priority - a.priority || compareIds(a.id, b.id));
  excluded.sort((a, b) => compareIds(a.id, b.id));

  return { day, week, createdThisWeek, slots, selected: ranking.slice(0, slots), ranking, excluded, warnings };
}

if (typeof module !== 'undefined') module.exports = { selectLeads };
