// Example draft templates for a fictitious company. Deterministic: they only use data present in the CRM.
// When a field is missing, the sentence that needs it is left out instead of inventing a value.

/* eslint-disable no-undef */
if (typeof require !== 'undefined' && typeof isBlank === 'undefined') {
  Object.assign(globalThis, require('./dates.js'));
}

function clean(v) {
  return isBlank(v) ? '' : String(v).trim().replace(/\s+/g, ' ');
}

function firstName(fullName) {
  return clean(fullName).split(' ')[0];
}

const TEMPLATES = {
  Email: (f, cfg) => {
    const name = firstName(f.contact_name);
    const segment = clean(f.segment);
    return [
      `Subject: ${clean(f.company) ? `${clean(f.company)} · ` : ''}a quicker weekly routine`,
      '',
      name ? `Hi ${name},` : 'Hi,',
      '',
      `I'm ${cfg.sender} from ${cfg.company_name}. We help ${segment ? `${segment.toLowerCase()} teams` : 'small teams'} take repetitive admin work off their week.`,
      clean(f.status) === 'Contacted' ? 'Following up on my previous message.' : null,
      '',
      'Would a 15-minute call next week be useful to see if it fits?',
      '',
      cfg.sender,
      '',
      '--',
      cfg.opt_out_text,
    ].filter((l) => l !== null).join('\n');
  },
  Phone: (f, cfg) => {
    const name = firstName(f.contact_name);
    return [
      `Call script${clean(f.company) ? ` · ${clean(f.company)}` : ''}`,
      '',
      `- Ask for ${name || 'the person in charge of operations'}.`,
      `- Introduce yourself: ${cfg.sender} from ${cfg.company_name}.`,
      clean(f.status) === 'Contacted' ? '- Mention the previous contact.' : null,
      '- Ask: which weekly task takes your team the most time today?',
      `- If asked not to call again: thank them and mark do_not_contact.`,
    ].filter((l) => l !== null).join('\n');
  },
};

/** Returns the draft text for a lead and channel. */
function writeDraft(lead, channel, cfg) {
  for (const k of ['sender', 'company_name', 'opt_out_text']) {
    if (isBlank(cfg[k])) throw new Error(`Missing ${k} in config`);
  }
  const template = TEMPLATES[channel];
  if (!template) throw new Error(`No template for channel ${channel}`);
  return template(lead, cfg);
}

if (typeof module !== 'undefined') module.exports = { writeDraft, TEMPLATES };
