// Runs the real generated workflow JSON with the n8n behaviour these workflows rely on.
// Only the expected node types are supported. It does not replace testing in n8n: it checks logic,
// expressions and connections.
const vm = require('node:vm');

const compiled = new Map();
/** Runs code with only the given variables: no require, process or fetch. */
function run(body, ctx) {
  const blocked = ['require', 'process', 'fetch'];
  if (!compiled.has(body)) compiled.set(body, new Function(...Object.keys(ctx), ...blocked, body));
  return compiled.get(body)(...Object.values(ctx));
}
/** Same, in a fresh context with nothing from Node. Slower: used by one test. */
function runIsolated(body, ctx) {
  return vm.runInNewContext(`(function () {${body}\n})()`, ctx);
}

class TimedOut extends Error {
  constructor(node) {
    super('The execution was cancelled because it timed out');
    this.node = node;
  }
}

/** Generator: pauses before every Airtable call, where another run could interleave. */
function* execute(workflow, { airtable, clock, input, executionId, telegram, maxNodes = 200, isolated = false }) {
  const byName = Object.fromEntries(workflow.nodes.map((n) => [n.name, n]));
  const outputs = {};
  const path = [];
  const startMs = clock.ms;
  const queue = [[workflow.nodes.find((n) => /Trigger$/.test(n.type)).name, [{ json: input }]]];

  const context = (name, items) => ({
    $json: items[0].json,
    $input: { first: () => items[0] },
    $runIndex: (outputs[name] ?? []).length,
    $execution: { id: executionId },
    $now: { toISO: () => clock.iso() },
    // As in n8n: returns the latest run and fails if the node has not run yet
    $: (n) => {
      if (!outputs[n]) throw new Error(`Node ${n} has not run`);
      return { first: () => outputs[n].at(-1)[0] };
    },
  });
  const evaluate = (value, ctx) => {
    if (typeof value !== 'string' || !value.startsWith('=')) return value;
    const m = value.slice(1).match(/^\{\{([\s\S]*)\}\}$/);
    if (!m) throw new Error(`Unsupported expression: ${value}`);
    return run(`return (${m[1]})`, ctx);
  };

  while (queue.length) {
    const [name, items] = queue.shift();
    const node = byName[name];
    if (path.length >= maxNodes) throw new Error('Loop: too many nodes');
    if ((clock.ms - startMs) / 1000 > workflow.settings.executionTimeout) throw new TimedOut(name);
    path.push(name);
    const ctx = context(name, items);
    const p = node.parameters;
    let out = items;
    let branch = 0;

    switch (node.type.replace('n8n-nodes-base.', '')) {
      case 'telegramTrigger':
      case 'errorTrigger':
      case 'noOp':
        break;
      case 'set':
        out = [{ json: JSON.parse(p.jsonOutput) }];
        break;
      case 'if':
        branch = p.conditions.conditions.every((c) => {
          if (c.operator.operation !== 'equals') throw new Error('Unsupported operator');
          return String(evaluate(c.leftValue, ctx)) === String(evaluate(c.rightValue, ctx));
        }) ? 0 : 1;
        break;
      case 'code':
        out = JSON.parse(JSON.stringify((isolated ? runIsolated : run)(p.jsCode, ctx)));
        break;
      case 'wait':
        clock.ms += evaluate(p.amount, ctx) * 1000;
        break;
      case 'httpRequest':
        yield name;
        out = [{ json: JSON.parse(JSON.stringify(airtable.call({
          method: evaluate(p.method, ctx), url: evaluate(p.url, ctx), body: JSON.parse(evaluate(p.jsonBody, ctx)),
        }))) }];
        // No response at all: worst case, the node waits for its full timeout
        clock.ms += out[0].json.statusCode ? 300 : p.options.timeout;
        break;
      case 'telegram':
        telegram.push({ chatId: evaluate(p.chatId, ctx), text: evaluate(p.text, ctx), mode: p.additionalFields.parse_mode });
        break;
      default:
        throw new Error(`Unexpected node: ${node.type}`);
    }
    (outputs[name] ??= []).push(out);
    for (const d of workflow.connections[name]?.main[branch] ?? []) queue.push([d.node, out]);
  }
  return { path, outputs };
}

/** Runs to the end without interleaving. */
function complete(gen) {
  let r = gen.next();
  while (!r.done) r = gen.next();
  return r.value;
}

function createClock(start) {
  return { ms: Date.parse(start), iso() { return new Date(this.ms).toISOString(); } };
}

module.exports = { execute, complete, createClock, TimedOut };
