const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { parseFocus, findFocus } = require('../src/focus');
const { buildFocusContext, parseText } = require('../src/openai');
const { render } = require('../src/render');

const source = [
  'class Engine:',
  '    def step(self, pending):',
  '        budget = self.limit',
  '        if budget > 0:',
  '            pending.count = budget',
  '        def nested():',
  '            budget = 80',
  '            return budget',
  '        return pending',
  '',
].join('\n');

test('follows the method and chooses the variable at the caret with scoped reads and writes', async () => {
  const entries = await parseFocus('python3', path.resolve(__dirname, '../src/focus_python.py'), source);
  const facts = { incoming: [{ source: 'app.py', line: 11, caller: 'main', target: 'Engine.step' }] };
  const reading = findFocus(entries, 4, 11, facts);
  assert.equal(reading.name, 'Engine.step');
  assert.equal(reading.chosen.name, 'budget');
  assert.deepEqual(reading.chosen.writes.map(use => use.line), [3]);
  assert.deepEqual(reading.chosen.reads.map(use => [use.line, use.use]), [[4, 'condition'], [5, 'read']]);
  assert.deepEqual(reading.returns, [9]);
  assert.equal(reading.incoming[0].source, 'app.py');
  assert.equal(findFocus(entries, 7, 13, facts).name, 'Engine.step.nested');
  assert.equal(findFocus(entries, 8, 20, facts).chosen.name, 'budget');
  assert.equal(findFocus(entries, 9, 16, facts).chosen.kind, '参数');
  assert.equal(findFocus(entries, 10, 0, facts), null);
  assert.equal(findFocus(entries, 4, 22, facts).chosen, undefined);
});

test('prepares a focused AI prompt and renders only recognized variable references', async () => {
  const entries = await parseFocus('python3', path.resolve(__dirname, '../src/focus_python.py'), source);
  const facts = {
    relative: 'engine.py', module: 'engine', role: '调度', summary: 'engine',
    symbols: [], imports: [], importers: [], tests: [], outgoing: [], incoming: [],
  };
  const focus = findFocus(entries, 4, 11, facts);
  const context = await buildFocusContext(facts, focus, true, async (_, line) => source.split('\n')[line - 1]);
  assert.equal(context.focus.selected, 'budget');
  assert.deepEqual(context.focus.variables.map(item => item.name), ['budget']);
  const origin = context.evidence.find(item => item.line === 3);
  assert.ok(origin.excerpt.includes('self.limit'));
  const part = text => ({ text, evidence_ids: [origin.id, 'invented'] });
  const guide = parseText(JSON.stringify({
    architecture: part('由引擎调用'), purpose: part('处理请求'), relationships: part('判断预算'),
    variables: [{ name: 'budget', ...part('控制本轮处理容量') }, { name: 'other', ...part('未知变量') }],
  }), context);
  assert.deepEqual(guide.variables.map(item => item.name), ['budget']);
  assert.deepEqual(guide.variables[0].sources, [{ path: 'engine.py', line: 3 }]);
  const view = render({ relative: 'engine.py', facts, focus, focusGuide: guide });
  assert.match(view.html, /当前变量/);
  assert.match(view.html, /控制本轮处理容量/);
  assert.doesNotMatch(view.html, /未知变量/);
  assert.ok(view.links.some(item => item.column === 8 && item.line === 3));
});
