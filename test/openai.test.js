const test = require('node:test');
const assert = require('node:assert/strict');
const { DEFAULT_MODEL, buildGuideContext, requestOpenAI } = require('../src/openai');
const { render } = require('../src/render');

const facts = {
  relative: 'scheduler.py', module: 'scheduler', role: '请求编排与调度',
  summary: 'Schedules work.', summaryLine: 1, symbols: [{ name: 'run', line: 8 }],
  upstream: { source: 'server.py', line: 41, caller: 'serve', target: 'run', targetLine: 8 },
  downstream: { path: 'worker.py', line: 14, caller: 'run', target: 'start', targetLine: 9 },
  incoming: [{ source: 'server.py', line: 41, caller: 'serve', target: 'run' }], outgoing: [],
  imports: [], importers: [],
  tests: [{ path: 'tests/test_scheduler.py', line: 2, label: 'test_run' }],
};

test('requests a structured guide and offers only locally verified citation targets', async () => {
  const context = await buildGuideContext(facts, async (path, line) => path + ':' + line);
  const caller = context.evidence.find(item => item.path === 'server.py');
  assert.ok(caller && caller.line === 41);
  const reply = {
    architecture: { text: '接收服务层的任务', evidence_ids: [caller.id, caller.id, 'invented-file.py:99'] },
    purpose: { text: '处理排队任务', evidence_ids: [] },
    relationships: { text: '从服务入口追踪到 run', evidence_ids: [caller.id] },
  };
  const result = await requestOpenAI({
    key: 'TEST_KEY', model: DEFAULT_MODEL, context,
    fetcher: async (url, request) => {
      assert.equal(url, 'https://api.openai.com/v1/responses');
      assert.equal(request.headers.Authorization, 'Bearer TEST_KEY');
      assert.ok(!request.body.includes('TEST_KEY'));
      const payload = JSON.parse(request.body);
      assert.equal(payload.model, 'gpt-6.2-sol');
      assert.deepEqual(payload.reasoning, { effort: 'low' });
      assert.equal(payload.store, false);
      assert.equal(payload.text.format.type, 'json_schema');
      assert.equal(payload.text.format.strict, true);
      assert.equal(JSON.parse(payload.input).evidence.find(item => item.path === 'server.py').line, 41);
      return Response.json({
        status: 'completed',
        output: [
          { type: 'reasoning' },
          { type: 'message', content: [{ type: 'output_text', text: JSON.stringify(reply) }] },
        ],
      });
    },
  });
  assert.deepEqual(result.architecture.sources, [{ path: 'server.py', line: 41 }]);
  assert.deepEqual(result.purpose.sources, []);
  const view = render({ relative: 'scheduler.py', model: DEFAULT_MODEL, provider: 'openai', facts, guide: result });
  assert.match(view.html, /接收服务层的任务/);
  assert.match(view.html, /server\.py:41/);
  assert.ok(!view.html.includes('invented-file'));
});

test('reports authentication and incomplete responses without displaying the upstream error body', async () => {
  const context = await buildGuideContext(facts, async () => 'example');
  await assert.rejects(requestOpenAI({
    key: 'TEST_KEY', model: DEFAULT_MODEL, context,
    fetcher: async () => new Response('body echo TEST_KEY', { status: 401 }),
  }), { message: 'OpenAI API Key 无效。请在插件里重新设置。' });
  await assert.rejects(requestOpenAI({
    key: 'TEST_KEY', model: DEFAULT_MODEL, context,
    fetcher: async () => Response.json({ status: 'incomplete', output: [] }),
  }), /未完成/);
});

test('requests an article guide and links its claims to real document passages', async () => {
  const relative = 'article.md';
  const context = {
    activeFile: relative,
    passage: { fromLine: 4, toLine: 4 },
    evidence: [{ id: 'E1', path: relative, line: 4, excerpt: '例如，先读摘要。' }],
  };
  const sections = ['role', 'assessment', 'comparison'];
  const reply = Object.fromEntries(sections.map(name => [
    name, { text: '这是一个例子。', evidence_ids: ['E1', 'unknown'] },
  ]));
  const guide = await requestOpenAI({
    key: 'TEST_KEY', model: DEFAULT_MODEL, context,
    fetcher: async (_url, request) => {
      const payload = JSON.parse(request.body);
      assert.equal(payload.text.format.name, 'project_passage_guide');
      assert.deepEqual(payload.text.format.schema.required, sections);
      assert.deepEqual(JSON.parse(payload.input), context);
      return Response.json({
        status: 'completed',
        output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(reply) }] }],
      });
    },
  });
  assert.deepEqual(guide.role.sources, [{ path: relative, line: 4 }]);
  const view = render({
    relative, facts: { relative, summarySource: '文本文档' },
    focus: { start: 4, end: 4, selection: context.evidence[0].excerpt, location: '示例' },
    focusGuide: guide,
  });
  assert.match(view.html, /略读会漏掉什么/);
  assert.deepEqual(view.links[0], { path: relative, line: 4 });
});
