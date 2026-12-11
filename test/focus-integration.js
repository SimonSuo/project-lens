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
    await new Promise(resolve => setTimeout(resolve, 80));
  }
  throw new Error('Timed out waiting for focused analysis');
}

async function run() {
  const stage = process.env.PROJECT_LENS_TEST_RESULT;
  const workspace = vscode.workspace.workspaceFolders[0];
  const fixture = chatGPTFixture();
  const originalFetch = globalThis.fetch;
  const originalSignIn = ChatGPTSessions.prototype.signIn;
  ChatGPTSessions.prototype.signIn = function (options) {
    return originalSignIn.call(this, { ...options, openBrowser: url => fixture.browser(url, originalFetch) });
  };
  globalThis.fetch = async (url, options) => {
    const { origin } = new URL(url);
    return origin === 'https://auth.openai.com' || origin === 'https://api.openai.com'
      ? fixture.fetcher(url, options) : originalFetch(url, options);
  };
  try {
    const api = await vscode.extensions.getExtension('local-lab.project-lens').activate();
    await vscode.commands.executeCommand('projectLens.show');
    const file = await vscode.workspace.openTextDocument(vscode.Uri.joinPath(workspace.uri, 'omlx', 'engine_core.py'));
    const editor = await vscode.window.showTextDocument(file);
    const lines = file.getText().split('\n');
    const method = lines.findIndex(line => line.includes('def _step_burst('));
    const budget = lines.findIndex(line => line.includes('if budget <= 0:'));
    const assignment = lines.findIndex(line => line.trim() === 'budget = (');
    const deadline = lines.findIndex(line => line.trim() === 'deadline = now + budget');
    function move(line, word) {
      const character = word ? lines[line].indexOf(word) : 0;
      assert.ok(line >= 0 && character >= 0);
      editor.selection = new vscode.Selection(line, character, line, character);
      editor.revealRange(new vscode.Range(line, 0, line, 0), vscode.TextEditorRevealType.InCenter);
    }
    await waitFor(() => api.snapshot().state.facts?.relative === 'omlx/engine_core.py');
    move(budget, 'budget');
    let found = await waitFor(() => api.snapshot().state.focus?.chosen?.name === 'budget' && api.snapshot());
    assert.equal(found.state.focus.name, 'EngineCore._step_burst');
    assert.equal(found.state.focus.chosen.writes[0].line, assignment + 1);
    assert.ok(found.state.focus.chosen.behavior.includes('参与分支或循环判断'));
    assert.equal(fixture.requests.length, 0);
    move(0);
    await waitFor(() => !api.snapshot().state.focus);
    const enabling = vscode.commands.executeCommand('projectLens.connectChatGPT');
    await fs.writeFile(stage + '.setting-up', 'ready\n');
    await enabling;
    await waitFor(() => api.snapshot().state.guide);
    move(method);
    await waitFor(() => api.snapshot().state.focusGuide?.variables.some(variable => variable.name === 'budget'));
    assert.equal(fixture.requests.length, 2, 'one file guide and one method guide');
    move(budget, 'budget');
    found = await waitFor(() => {
      const current = api.snapshot();
      return current.state.focus?.chosen?.name === 'budget' && current.html.includes('控制本轮连续调度的时间上限') && current;
    });
    assert.equal(fixture.requests.length, 2, 'known variable reuses the method response');
    const expected = found.state.focusGuide.variables.find(variable => variable.name === 'budget').sources[0];
    assert.equal(expected.line, assignment + 1);
    await fs.writeFile(stage + '.guide', JSON.stringify({ expected }) + '\n');
    await waitFor(() => editor.selection.active.line === assignment);
    move(deadline, 'deadline');
    await waitFor(() => api.snapshot().state.variableGuide?.name === 'deadline');
    assert.equal(fixture.requests[2].focus.selected, 'deadline');
    assert.deepEqual(fixture.requests[2].focus.variables.map(variable => variable.name), ['deadline']);
    move(budget, 'budget');
    await waitFor(() => api.snapshot().state.focus?.chosen?.name === 'budget');
    assert.equal(fixture.requests.length, 3, 'returning to a known variable uses cached analysis');
    await fs.writeFile(stage, JSON.stringify({ verified: true, mockedRequests: fixture.requests.length }) + '\n');
  } finally {
    globalThis.fetch = originalFetch;
    ChatGPTSessions.prototype.signIn = originalSignIn;
  }
}

module.exports = { run };
