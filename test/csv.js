// Reads the fictitious CSV files in data/ the way the engine receives them.
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');

function csv(name) {
  const t = fs.readFileSync(path.join(root, 'data', name), 'utf8').replace(/^﻿/, '');
  const rows = [[]];
  let field = '';
  let quoted = false;
  for (let i = 0; i < t.length; i++) {
    const ch = t[i];
    if (quoted) {
      if (ch === '"' && t[i + 1] === '"') { field += '"'; i++; } else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { rows.at(-1).push(field); field = ''; } else if (ch === '\n') {
      rows.at(-1).push(field); field = ''; rows.push([]);
    } else if (ch !== '\r') field += ch;
  }
  if (field || rows.at(-1).length) rows.at(-1).push(field);
  const [header, ...rest] = rows.filter((r) => r.length > 1);
  return rest.map((r) => {
    if (r.length !== header.length) throw new Error(`${name}: row with ${r.length} fields, expected ${header.length}`);
    return Object.fromEntries(header.map((h, i) => [h, r[i]]));
  });
}

const config = (extra = {}) => ({ ...JSON.parse(fs.readFileSync(path.join(root, 'src/config.json'), 'utf8')), ...extra });

module.exports = { csv, config, root };
