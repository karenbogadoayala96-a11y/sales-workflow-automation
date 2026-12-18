// Airtable access shared by every workflow: builds requests and interprets responses.
// It never makes calls and never sees the token: the n8n HTTP Request node adds it from a stored credential.

const TABLES = ['Runs', 'Drafts', 'Leads'];

function request(baseId, method, table, body, list = false) {
  if (!/^app[A-Za-z0-9]{14}$/.test(String(baseId))) throw new Error('base_id is not configured');
  if (!TABLES.includes(table)) throw new Error(`Table not allowed: ${table}`);
  return { method, url: `https://api.airtable.com/v0/${baseId}/${table}${list ? '/listRecords' : ''}`, body };
}

/** Safe string literal inside an Airtable formula. */
function literal(v) {
  return `'${String(v).replace(/[\\']/g, '\\$&')}'`;
}

const CAUSES = {
  401: 'invalid or expired token',
  403: 'no permission on the base or table',
  404: 'base, table or record not found',
  422: 'field or option not accepted',
  429: 'rate limit',
};

/**
 * @returns {{ ok: true, body: object } | { ok: false, temporary: boolean, ambiguous: boolean, detail: string }}
 * temporary: retrying makes sense. ambiguous: Airtable may have saved the data anyway.
 * detail: never includes the original message, which could contain data or headers.
 */
function interpret(response) {
  const code = Number(response?.statusCode);
  if (!code) return { ok: false, temporary: true, ambiguous: true, detail: 'no response from Airtable (network or timeout)' };
  let body = response.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = null; } }
  if (code >= 200 && code < 300) {
    if (Array.isArray(body?.records)) return { ok: true, body };
    return { ok: false, temporary: true, ambiguous: true, detail: `unexpected response from Airtable (${code})` };
  }
  const type = String(body?.error?.type ?? body?.error ?? '');
  const cause = CAUSES[code] ?? (code >= 500 ? 'service failure' : 'request rejected');
  const server = code >= 500 || code === 408;
  return {
    ok: false,
    temporary: server || code === 429,
    ambiguous: server,
    detail: `Airtable ${code}: ${cause}${/^[A-Z_]{3,60}$/.test(type) ? ` (${type})` : ''}`,
  };
}

/** Escapes text for Telegram messages in HTML mode. */
function html(v) {
  return String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

if (typeof module !== 'undefined') module.exports = { request, literal, interpret, html, TABLES };
