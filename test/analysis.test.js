const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { indexPython, describeFile } = require('../src/analysis');
const { render } = require('../src/render');

test('links a typed instance method across project files and keeps plain imports separate', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'project-lens-'));
  try {
    await fs.mkdir(path.join(root, 'app'));
    const files = {
      'app/engine.py': 'from .queue import Queue as JobQueue\nfrom .settings import LIMIT\nclass Engine:\n    def __init__(self):\n        self.jobs = JobQueue()\n    def run(self):\n        self.jobs.step()\n',
      'app/queue.py': '"""Advance pending jobs.\n\nUsed by the engine loop."""\nclass Queue:\n    def step(self):\n        return True\n',
      'app/settings.py': 'LIMIT = 3\n',
      'app/broken.py': 'def incomplete(\n',
    };
    await Promise.all(Object.entries(files).map(([name, content]) => fs.writeFile(path.join(root, name), content)));
    const index = await indexPython('python3', path.resolve(__dirname, '../src/index_python.py'), root, Object.keys(files));
    const engine = describeFile(index, 'app/engine.py');
    const queue = describeFile(index, 'app/queue.py');
    assert.deepEqual(index.skipped, ['app/broken.py']);
    assert.ok(index.count === 3);
    assert.ok(engine.outgoing.some(edge => edge.caller === 'Engine.run' && edge.target === 'Queue.step' && edge.line === 7 && edge.targetLine === 5));
    assert.ok(queue.incoming.some(edge => edge.source === 'app/engine.py' && edge.target === 'Queue.step'));
    assert.ok(engine.imports.some(link => link.path === 'app/settings.py'));
    assert.ok(engine.outgoing.every(edge => edge.path !== 'app/settings.py'));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('renders untrusted text as text and keeps jumps associated with a known source location', () => {
  const result = render({
    relative: 'app/queue.py', project: 'Demo', ai: '<img src=x>', model: 'Example',
    facts: {
      relative: 'app/queue.py', module: 'app.queue', role: '缓存与存储', summary: '<script>example</script>',
      summarySource: '模块文档', summaryLine: 1, symbols: [], incoming: [], outgoing: [], tests: [],
      imports: [], importers: [], count: 2,
    },
  });
  assert.ok(!result.html.includes('<script>') && !result.html.includes('<img'));
  assert.ok(result.html.includes('&lt;script&gt;'));
  assert.deepEqual(result.links, [{ path: 'app/queue.py', line: 1 }]);
});
