const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const vscode = require('vscode');
const { ChatGPTSessions } = require('../src/chatgpt-sessions');
const { chatGPTFixture } = require('./chatgpt-fixture');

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
  const fixture = chatGPTFixture();
  const originalFetch = globalThis.fetch;
  const originalSignIn = ChatGPTSessions.prototype.signIn;
  let browserOpens = 0;
  ChatGPTSessions.prototype.signIn = function (options) {
    return originalSignIn.call(this, { ...options, openBrowser: url => {
      browserOpens++;
      return fixture.browser(url, originalFetch);
    } });
  };
  globalThis.fetch = async (url, options) => {
    const { origin } = new URL(url);
    return origin === 'https://auth.openai.com' || origin === 'https://api.openai.com'
      ? fixture.fetcher(url, options) : originalFetch(url, options);
  };
  try {
    const extension = vscode.extensions.getExtension('local-lab.project-lens');
    const api = await extension.activate();
    await vscode.commands.executeCommand('projectLens.show');
    const file = await vscode.workspace.openTextDocument(vscode.Uri.joinPath(workspace.uri, 'omlx', 'scheduler.py'));
    await vscode.window.showTextDocument(file);
    await waitFor(() => api.snapshot().state.relative === 'omlx/scheduler.py' && api.snapshot().state.facts);
    assert.equal(fixture.requests.length, 0);
    assert.match(api.snapshot().html, /Continue with ChatGPT/);
    const enabling = vscode.commands.executeCommand('projectLens.connectChatGPT');
    await fs.writeFile(stage + '.setting-up', 'ready\n');
    await enabling;
    const interrupted = await waitFor(() => api.snapshot().state.chatgptSetup?.phase === 'ready' && api.snapshot());
    assert.match(interrupted.html, /选择 ChatGPT 模型/);
    assert.equal(browserOpens, 1);
    assert.equal(fixture.requests.length, 0);
    await fs.writeFile(stage + '.resumable', 'ready\n');
    const guide = await waitFor(() => api.snapshot().state.guide && api.snapshot());
    assert.equal(guide.state.provider, 'chatgpt');
    assert.equal(browserOpens, 1, 'Resuming setup uses the saved connection');
    assert.equal(guide.state.relative, 'omlx/scheduler.py');
    assert.match(guide.html, /调度层接收引擎推进请求/);
    assert.match(guide.html, /管理用量/);
    const expected = guide.state.guide.architecture.sources[0];
    assert.equal(expected.path, 'omlx/engine_core.py');
    assert.ok(fixture.requests[0].evidence.some(item => item.path === expected.path && item.excerpt.includes('scheduler.step')));
    await fs.writeFile(stage + '.guide', JSON.stringify({ expected, count: guide.state.facts.count }) + '\n');
    await waitFor(() => vscode.window.activeTextEditor?.document.uri.path.endsWith('/omlx/engine_core.py'));
    assert.equal(vscode.window.activeTextEditor.selection.active.line, expected.line - 1);
    await waitFor(() => api.snapshot().state.relative === 'omlx/engine_core.py' && api.snapshot().state.guide);
    await vscode.commands.executeCommand('projectLens.disableModel');
    await waitFor(() => !api.snapshot().state.model && api.snapshot().state.facts);
    await fs.writeFile(stage, JSON.stringify({ verified: true, mockedRequests: fixture.requests.length, browserOpens }) + '\n');
  } finally {
    globalThis.fetch = originalFetch;
    ChatGPTSessions.prototype.signIn = originalSignIn;
  }
}

module.exports = { run };
