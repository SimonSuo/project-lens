const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const vscode = require('vscode');
const { DEFAULT_MODEL } = require('../src/openai');

async function waitFor(predicate) {
  const deadline = Date.now() + 45000;
  while (Date.now() < deadline) {
    const found = predicate();
    if (found) return found;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('Timed out waiting for the VS Code sidebar');
}

async function run() {
  const stage = process.env.PROJECT_LENS_TEST_RESULT;
  const workspace = vscode.workspace.workspaceFolders[0];
  const lens = vscode.extensions.getExtension('local-lab.project-lens');
  const api = await lens.activate();
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, options) => {
    if (String(url) !== 'https://api.openai.com/v1/responses') return originalFetch(url, options);
    const body = JSON.parse(options.body);
    const input = JSON.parse(body.input);
    requests.push({ body, input });
    assert.equal(options.headers.Authorization, 'Bearer sk-project-lens-fixture');
    assert.equal(body.model, DEFAULT_MODEL);
    assert.equal(body.store, false);
    const related = input.evidence.find(x => x.path === 'omlx/engine_core.py');
    if (input.activeFile === 'omlx/scheduler.py') {
      assert.ok(related?.excerpt.includes('scheduler.step'));
    }
    const section = (text, item) => ({ text, evidence_ids: item ? [item.id] : [] });
    const output = {
      architecture: section('调度层接收引擎推进请求。', related),
      purpose: section('把等待中的请求加入推理批次。', input.evidence[0]),
      relationships: section('从 EngineCore 跟到 Scheduler.step。', related),
    };
    return Response.json({ status: 'completed', output: [
      { type: 'message', content: [{ type: 'output_text', text: JSON.stringify(output) }] },
    ] });
  };
  const open = async relative => {
    const file = await vscode.workspace.openTextDocument(vscode.Uri.joinPath(workspace.uri, ...relative.split('/')));
    await vscode.window.showTextDocument(file);
    return waitFor(() => {
      const current = api.snapshot();
      return current.state.relative === relative && current.state.facts ? current : null;
    });
  };
  try {
    await vscode.commands.executeCommand('projectLens.show');
    await open('omlx/scheduler.py');
    assert.equal(requests.length, 0);
    const proposed = vscode.commands.executeCommand('projectLens.configureOpenAI');
    await fs.writeFile(stage + '.setting-up', 'ready\n');
    await proposed;
    const guide = await waitFor(() => api.snapshot().state.guide && api.snapshot());
    assert.equal(guide.state.relative, 'omlx/scheduler.py');
    assert.match(guide.html, /调度层接收引擎推进请求/);
    assert.match(guide.html, /把等待中的请求加入推理批次/);
    const expected = guide.state.guide.architecture.sources[0];
    assert.equal(expected.path, 'omlx/engine_core.py');
    await fs.writeFile(stage + '.guide', JSON.stringify({ expected, count: guide.state.facts.count }) + '\n');

    await waitFor(() => vscode.window.activeTextEditor?.document.uri.path.endsWith('/omlx/engine_core.py'));
    assert.equal(vscode.window.activeTextEditor.selection.active.line, expected.line - 1);
    await waitFor(() => api.snapshot().state.relative === 'omlx/engine_core.py' && api.snapshot().state.guide);
    const finalCount = requests.length;
    await open('omlx/scheduler.py');
    await waitFor(() => api.snapshot().state.guide);
    assert.equal(requests.length, finalCount, 'Returning to the same file reuses the cached guide');

    await vscode.commands.executeCommand('projectLens.disableModel');
    await waitFor(() => !api.snapshot().state.model && api.snapshot().state.facts);
    await vscode.commands.executeCommand('projectLens.forgetOpenAI');
    await fs.writeFile(stage, JSON.stringify({ verified: true, mockedRequests: requests.length }) + '\n');
  } finally {
    globalThis.fetch = originalFetch;
  }
}

module.exports = { run };
