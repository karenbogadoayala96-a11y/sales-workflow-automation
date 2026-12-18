// Date helpers in a fixed time zone. No dependencies and no clock access: "now" is always passed in.

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/;

function isBlank(v) {
  return v === undefined || v === null || String(v).trim() === '';
}

/** YYYY-MM-DD in the given time zone. Blank -> null. Unreadable -> undefined. */
function toDay(value, timeZone) {
  if (isBlank(value)) return null;
  const text = value instanceof Date ? value.toISOString() : String(value).trim();
  if (DATE_ONLY.test(text)) {
    const d = new Date(`${text}T00:00:00Z`);
    // Rejects impossible dates such as 2026-02-30
    return !isNaN(d) && d.toISOString().slice(0, 10) === text ? text : undefined;
  }
  // A time without a zone is ambiguous: never guess
  if (!DATE_TIME.test(text) || isNaN(new Date(text))) return undefined;
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date(text));
  const p = Object.fromEntries(parts.map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}`;
}

/** Whole days from a to b (b - a). */
function daysBetween(a, b) {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 864e5);
}

/** ISO week YYYY-Www (Monday to Sunday) of a YYYY-MM-DD day. */
function isoWeek(day) {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 4 - (d.getUTCDay() || 7)); // Thursday of that week
  const year = d.getUTCFullYear();
  const n = Math.ceil(((d - Date.UTC(year, 0, 1)) / 864e5 + 1) / 7);
  return `${year}-W${String(n).padStart(2, '0')}`;
}

/** Today according to the configuration. A fixed reference date is only accepted in the test environment. */
function today(cfg, now) {
  if (!isBlank(cfg.reference_date)) {
    if (cfg.env !== 'test') throw new Error('reference_date is only allowed when env = test');
    const d = toDay(cfg.reference_date, cfg.time_zone);
    if (!d) throw new Error('reference_date is not a valid date');
    return d;
  }
  const d = toDay(now, cfg.time_zone);
  if (!d) throw new Error('No valid current date received');
  return d;
}

if (typeof module !== 'undefined') module.exports = { isBlank, toDay, daysBetween, isoWeek, today };
