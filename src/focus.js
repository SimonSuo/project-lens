const { runPython } = require('./analysis');

const DWELL_MS = 1800;
const KINDS = { local: '局部变量', parameter: '参数', field: '对象字段', external: '外部变量' };

async function parseFocus(python, script, source) {
  if (Buffer.byteLength(source) > 2_000_000) return [];
  return runPython(python, script, source, 10000);
}

function summarizeVariable(variable) {
  const reads = [], writes = [];
  for (const [line, column, , use, end] of variable.uses) {
    const target = ['read', 'return', 'condition'].includes(use) ? reads : writes;
    if (!target.some(item => item.line === line && item.use === use)) target.push({ line, column, use, end });
  }
  const behavior = [];
  if (reads.some(item => item.use === 'condition')) behavior.push('参与分支或循环判断');
  if (reads.some(item => item.use === 'return')) behavior.push('参与构造返回值');
  if (writes.some(item => item.use === 'mutation')) behavior.push('对象属性在方法内被更新');
  return {
    name: variable.name, kind: KINDS[variable.kind], reads, writes, behavior,
    score: Math.min(15, reads.length) + Math.min(6, writes.length) * 1.5
      + (variable.kind === 'parameter' ? 1 : 0),
  };
}

function findFocus(entries, line, column, facts) {
  const method = entries.filter(entry => entry.start <= line && entry.end >= line)
    .sort((a, b) => b.start - a.start || a.end - b.end)[0];
  if (!method) return null;
  const pick = includeEnd => method.variables.find(item => item.uses.some(([row, left, right]) =>
    row === line && column >= left && (includeEnd ? column === right : column < right)));
  const at = pick(false) || pick(true);
  const variables = method.variables.map(summarizeVariable).sort((a, b) => b.score - a.score);
  const chosen = at ? variables.find(variable => variable.name === at.name) : undefined;
  const relevant = variables.filter(v => v.score > 1);
  const top = relevant.slice(0, 5);
  const incoming = (facts.incoming || []).filter(edge => edge.target === method.name).slice(0, 2);
  const outgoing = (facts.outgoing || []).filter(edge => edge.caller === method.name).slice(0, 3);
  const calls = [...new Map(method.calls.map(([line, name]) => [name, { line, name }])).values()].slice(0, 4);
  return {
    name: method.name, line: method.line, start: method.start, end: method.end, doc: method.doc,
    variables: top, chosen, incoming, outgoing, calls, returns: method.returns.slice(0, 4),
  };
}

module.exports = { DWELL_MS, parseFocus, findFocus };
