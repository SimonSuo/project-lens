const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const vscode = require('vscode');

async function waitFor(predicate, seconds = 40) {
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    const value = predicate();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw Error('Timed out waiting for the sidebar');
}

async function run() {
  const extension = vscode.extensions.getExtension('local-lab.project-lens');
  assert.ok(extension, 'Extension was discovered');
  const api = await extension.activate();
  const folder = vscode.workspace.workspaceFolders[0];
  const results = [];
  async function show(relative) {
    const uri = vscode.Uri.joinPath(folder.uri, ...relative.split('/'));
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri));
    const output = await waitFor(() => {
      const snapshot = api.snapshot();
      if (snapshot.state.relative === relative && snapshot.state.facts) return snapshot;
      return null;
    });
    for (const title of ['架构位置', '核心作用', '调用关系']) assert.ok(output.html.includes(title));
    results.push({
      relative, role: output.state.facts.role, count: output.state.facts.count,
      incoming: output.state.facts.incoming?.length, outgoing: output.state.facts.outgoing?.length,
      linkCount: output.links.length,
    });
    return output;
  }
  await vscode.commands.executeCommand('projectLens.show');
  const scheduler = await show('omlx/scheduler.py');
  const entry = scheduler.state.facts.incoming.find(edge => edge.source === 'omlx/engine_core.py' && edge.target === 'Scheduler.step');
  assert.ok(entry);
  assert.ok(scheduler.links.some(link => link.path === entry.source && link.line === entry.line));
  const source = await vscode.workspace.openTextDocument(vscode.Uri.joinPath(folder.uri, 'omlx', 'engine_core.py'));
  assert.match(source.lineAt(entry.line - 1).text, /scheduler\.step\(/);
  assert.ok(scheduler.state.facts.count > 1000);

  const cache = await show('omlx/cache/paged_cache.py');
  assert.ok(cache.state.facts.incoming.some(edge => edge.source === 'omlx/scheduler.py'));
  assert.ok(cache.state.facts.tests.some(item => item.path === 'tests/test_paged_cache.py'));
  assert.ok((await show('omlx/server.py')).state.facts.incoming.some(edge => edge.source === 'omlx/cli.py'));
  const readme = await vscode.workspace.openTextDocument(vscode.Uri.joinPath(folder.uri, 'README.md'));
  const article = await vscode.window.showTextDocument(readme);
  const firstLine = readme.lineAt(0).range;
  article.selection = new vscode.Selection(firstLine.start, firstLine.end);
  await waitFor(() => api.snapshot().state.facts?.summarySource === '文本文档' && api.snapshot().state.focus);
  assert.match(api.snapshot().html, /选区导读/);
  article.selection = new vscode.Selection(firstLine.end, firstLine.end);
  await waitFor(() => !api.snapshot().state.focus);
  if (process.env.PROJECT_LENS_CAPTURE) {
    await vscode.commands.executeCommand('workbench.action.closeAuxiliaryBar');
    await show('omlx/scheduler.py');
  }
  await fs.writeFile(process.env.PROJECT_LENS_TEST_RESULT, JSON.stringify(results, null, 2) + '\n');
  if (process.env.PROJECT_LENS_CAPTURE) {
    await waitFor(() => vscode.window.activeTextEditor?.document.uri.path.endsWith('/omlx/engine_core.py'));
    assert.equal(vscode.window.activeTextEditor.selection.active.line, entry.line - 1);
    await fs.writeFile(process.env.PROJECT_LENS_TEST_RESULT + '.navigation', 'Verified source jump in VS Code\n');
  }
}

module.exports = { run };
