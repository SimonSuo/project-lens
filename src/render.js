const path = require('node:path');

const escape = value => String(value ?? '').replace(/[&<>"']/g, mark => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[mark]);

function render(state) {
  const links = [];
  function source(file, line, label, row = false, column) {
    const key = links.push(column === undefined ? { path: file, line } : { path: file, line, column }) - 1;
    return '<button type="button" class="mono' + (row ? ' linkrow' : '') + '" data-action="source" data-key="' + key + '">' + escape(label) + '</button>';
  }
  function aiText(section) {
    if (!section) return '';
    return '<p class="ai-text">' + escape(section.text) + '</p><div class="evidence">'
      + (section.sources.length
        ? section.sources.map(item => source(item.path, item.line, item.path + ':' + item.line)).join(' ')
        : '<span class="hint">未关联到具体行</span>') + '</div>';
  }
  const aiSection = name => aiText(state.guide?.[name]);
  const title = state.relative ? path.posix.basename(state.relative) : '代码导读';
  let html = '<header><small class="mark">' + escape(state.project || 'Project Lens') + '</small>'
    + '<h1>' + escape(title) + '</h1>'
    + (state.relative ? '<p class="path muted mono">' + escape(state.relative) + '</p>' : '');
  if (state.message && !state.chatgptSetup?.config) {
    html += '</header><p class="loading muted" role="status">' + escape(state.message) + '</p>';
    return { html, links };
  }
  if (state.provider === 'chatgpt') {
    html += '<p class="hint provider">使用 ChatGPT 订阅 · ' + escape(state.model) + '</p>'
      + '<button type="button" data-action="usage">管理用量</button>';
    if (state.planPaused) html += ' <button type="button" data-action="resume-chatgpt">恢复解读</button>';
  } else if (state.model) {
    html += '<p class="hint provider">' + (state.provider === 'openai' ? 'OpenAI API · ' : 'VS Code · ') + escape(state.model) + '</p>';
  } else {
    const setup = state.chatgptSetup || {};
    const busy = ['initial', 'browser', 'checking', 'loading'].includes(setup.phase);
    const action = setup.next || setup.phase;
    const label = action === 'ready' ? '选择 ChatGPT 模型'
      : action === 'account' ? '管理 ChatGPT 连接'
      : action === 'authorize' ? '授权使用 ChatGPT 订阅' : 'Continue with ChatGPT';
    if (setup.message) html += '<p class="hint status" role="status">' + escape(setup.message) + '</p>';
    if (setup.config) {
      const key = JSON.stringify([setup.config.profileId, setup.config.id]);
      html += '<button type="button" class="provider primary" data-action="enable-saved-chatgpt" data-key="' + escape(key) + '">启用代码解读</button>';
    } else if (!busy) {
      html += '<button type="button" class="provider primary" data-action="' + (action === 'account' ? 'manage-chatgpt' : 'chatgpt') + '">' + escape(label) + '</button>';
    }
  }
  html += '</header>';
  if (state.message) return { html: html + '<p class="loading muted" role="status">' + escape(state.message) + '</p>', links };
  if (state.modelStatus) html += '<p class="hint status" role="status">' + escape(state.modelStatus) + '</p>';

  const facts = state.facts;
  if (facts?.summarySource === '文本文档') {
    const focus = state.focus, guide = state.focusGuide;
    if (!focus) {
      html += '<p class="hint">选中一句或一段文字，查看它在全文中的作用。</p>';
    } else {
      html += '<section><h2>选区导读</h2><p class="hint">' + escape(focus.location) + ' · 第 ' + focus.start
        + (focus.end === focus.start ? '' : '–' + focus.end) + ' 行</p><blockquote>' + escape(focus.selection) + '</blockquote>';
      if (guide) {
        html += '<h3>在全文中的作用</h3>' + aiText(guide.role) + '<h3>信息价值</h3>' + aiText(guide.assessment)
          + '<h3>略读会漏掉什么</h3>' + aiText(guide.comparison);
      } else {
        html += '<h3>' + escape(focus.category) + '</h3><p>' + escape(focus.reason) + '</p><small>本地初判</small>';
        if (focus.repeated) html += ' ' + source(facts.relative, focus.repeated, '相同文字 · 第 ' + focus.repeated + ' 行');
      }
      if (state.focusStatus) html += '<p class="hint" role="status">' + escape(state.focusStatus) + '</p>';
      html += '</section>';
    }
    if (state.dirty || !state.folder) html += '<p class="hint">保存到受信任的工作区后，可使用已启用的模型解读。</p>';
    if (!state.model) html += '<footer><button type="button" data-action="ai">使用 VS Code 提供的模型</button> '
      + '<button type="button" data-action="openai">配置 OpenAI API Key</button></footer>';
    return { html, links };
  }
  if (state.focusStatus && !state.focus) html += '<p class="hint status" role="status">' + escape(state.focusStatus) + '</p>';
  if (state.focus) {
    const focus = state.focus;
    const guide = state.focusGuide;
    const labels = { declaration: '声明', reference: '引用', parameter: '参数', write: '赋值', mutation: '改写属性', delete: '删除', read: '读取', condition: '判断', return: '返回' };
    const linkUse = use => source(facts.relative, use.line, (labels[use.use] || '使用') + ' ' + use.line, false, use.column);
    const variableInfo = variable => [variable.kind, ...variable.behavior].join(' · ');
    const variableAI = name => state.variableGuide?.name === name ? state.variableGuide : guide?.variables.find(item => item.name === name);
    const selected = focus.chosen;
    const keyVariables = focus.variables.filter(item => item.name !== selected?.name);
    html += '<section class="focus-section"><h2>当前函数／方法</h2><div class="method-name">'
      + source(facts.relative, focus.line, focus.name, true) + '</div>';
    if (guide) {
      html += aiText(guide.purpose)
        + '<details><summary>调用位置与执行过程</summary>' + aiText(guide.architecture) + aiText(guide.relationships) + '</details>';
    } else if (focus.doc) {
      const preview = focus.doc.replace(/\s+/g, ' ').trim();
      html += '<p>' + escape(preview.slice(0, 220)) + (preview.length > 220 ? '…' : '') + '</p>';
    }
    if (state.focusStatus) html += '<p class="hint" role="status">' + escape(state.focusStatus) + '</p>';
    if (focus.incoming.length || focus.outgoing.length || focus.calls.length || focus.returns.length) {
      const items = [
        ...focus.incoming.map(edge => source(edge.source, edge.line, '上游 · ' + edge.caller)),
        ...focus.outgoing.map(edge => source(edge.path, edge.targetLine, '下游 · ' + edge.target)),
        ...focus.calls.map(call => source(facts.relative, call.line, '调用 · ' + call.name)),
        ...focus.returns.map(line => source(facts.relative, line, '返回 · ' + line)),
      ];
      html += '<details><summary>源码路径</summary><ul>' + items.map(item => '<li>' + item + '</li>').join('') + '</ul></details>';
    }
    html += '</section>';
    if (selected) {
      html += '<section><h2>' + (selected.kind === '所选符号' ? '当前符号' : '当前变量') + '</h2><p><code>' + escape(selected.name) + '</code></p>'
        + '<p class="hint">' + escape(variableInfo(selected)) + '</p>' + aiText(variableAI(selected.name));
      if (selected.examples?.length) {
        html += '<ul>' + selected.examples.map(use => '<li>' + linkUse(use) + '<code class="excerpt">'
          + escape(use.code) + '</code></li>').join('') + '</ul>';
      }
      const uses = [...selected.writes, ...selected.reads].slice(0, 16);
      if (uses.length) html += '<details><summary>读写位置</summary><div class="evidence">'
        + uses.map(linkUse).join(' ') + '</div></details>';
      html += '</section>';
    }
    if (keyVariables.length) {
      html += '<section><h2>关键变量</h2><ul>' + keyVariables.map(variable => {
        const first = variable.writes[0] || variable.reads[0];
        return '<li>' + (first ? source(facts.relative, first.line, variable.name, false, first.column) : escape(variable.name))
          + '<div class="hint">' + escape(variableInfo(variable)) + '</div>' + aiText(variableAI(variable.name)) + '</li>';
      }).join('') + '</ul></section>';
    }
    html += '<details class="file-overview"><summary>文件架构与调用关系</summary>';
  }
  html += '<section><h2>架构位置</h2>' + aiSection('architecture') + '<p class="role">' + escape(facts.role) + '</p>'
    + '<div class="hint">按项目路径推断</div><div class="mono path">' + escape(facts.module) + '</div>';
  if (facts.upstream || facts.downstream) {
    html += '<div class="trace"><span class="hint">沿调用阅读</span>';
    if (facts.upstream) {
      const edge = facts.upstream;
      html += source(edge.source, edge.line, edge.caller) + ' <span aria-hidden="true">→</span> '
        + source(facts.relative, edge.targetLine, edge.target);
    } else {
      html += source(facts.relative, facts.downstream.line, facts.downstream.caller);
    }
    if (facts.downstream && (!facts.upstream || facts.upstream.target === facts.downstream.caller)) {
      html += ' <span aria-hidden="true">→</span> ' + source(facts.downstream.path, facts.downstream.targetLine, facts.downstream.target);
    }
    html += '</div>';
  }
  html += '</section><section><h2>核心作用</h2>' + aiSection('purpose');
  if (state.ai) html += '<p>' + escape(state.ai) + '</p><small>AI 解读 · ' + escape(state.model) + '</small>';
  const compact = facts.summary.replace(/\s+/g, ' ').trim();
  const preview = compact.length > 215 ? compact.slice(0, 212).trimEnd() + '…' : compact;
  const summaryLink = '<small>' + (facts.summaryLine
    ? source(facts.relative, facts.summaryLine, facts.summarySource + ' · 第 ' + facts.summaryLine + ' 行')
    : escape(facts.summarySource)) + '</small>';
  if (!state.guide) html += '<p>' + escape(preview) + '</p>' + summaryLink;
  if (state.guide || preview !== compact) html += '<details><summary>展开模块说明</summary><p class="summary note">'
    + escape(facts.summary) + '</p>' + (state.guide ? summaryLink : '') + '</details>';
  if (facts.symbols.length) {
    html += '<details><summary>核心符号 · ' + facts.symbols.length + '</summary><ul>' + facts.symbols.map(symbol => '<li>'
      + source(facts.relative, symbol.line, symbol.name + ':' + symbol.line, true)
      + (symbol.doc ? '<div class="hint">' + escape(symbol.doc) + '</div>' : '') + '</li>').join('') + '</ul></details>';
  }
  html += '</section><section><h2>调用关系</h2>' + aiSection('relationships');
  if (facts.limited) {
    html += '<p class="hint">' + escape(facts.limited) + '</p>';
  } else {
    const showEdge = (edge, incoming) => incoming
      ? source(edge.source, edge.line, edge.source + ':' + edge.line, true) + '<div class="hint mono">'
        + escape(edge.caller) + ' → ' + escape(edge.target) + '</div>'
      : source(edge.path, edge.targetLine, edge.path + ':' + edge.targetLine, true) + '<div class="hint mono">'
        + source(facts.relative, edge.line, edge.caller + ':' + edge.line) + ' → ' + escape(edge.target) + '</div>';
    function list(label, edges, incoming) {
      if (!edges.length) return '<p class="hint">' + label + ' · 暂无可静态解析的跨文件调用</p>';
      const items = rows => '<ul>' + rows.map(edge => '<li>' + showEdge(edge, incoming) + '</li>').join('') + '</ul>';
      return '<details open><summary>' + label + ' · ' + edges.length + '</summary>'
        + items(edges.slice(0, 2))
        + (edges.length > 2 ? '<details><summary>更多调用' + (edges.length > 20 ? ' · 前 20 条' : '') + '</summary>' + items(edges.slice(2, 20)) + '</details>' : '') + '</details>';
    }
    html += list('谁调用它', facts.incoming, true) + list('它调用谁', facts.outgoing, false);
    if (facts.imports.length || facts.importers.length) {
      html += '<details><summary>项目内导入</summary><ul>'
        + facts.imports.map(item => '<li>' + source(facts.relative, item.line, '导入 ' + item.path) + '</li>').join('')
        + facts.importers.map(item => '<li>' + source(item.path, item.line, '被 ' + item.path + ' 导入') + '</li>').join('')
        + '</ul></details>';
    }
  }
  html += '</section>';
  if (facts.tests.length) {
    html += '<section><h2>相关测试</h2><ul>' + facts.tests.map(test => '<li>'
      + source(test.path, test.line, test.path + ':' + test.line, true)
      + '<div class="hint mono">' + escape(test.label) + '</div></li>').join('') + '</ul></section>';
  }
  if (state.focus) html += '</details>';
  html += '<footer class="hint" role="status">'
    + (facts.count !== undefined ? '本地索引 · ' + facts.count + ' 个 Python 文件'
      + (facts.skipped ? ' · ' + facts.skipped + ' 个未解析' : '')
      + (facts.capped ? ' · 已达扫描上限' : '') : '本地文件概览')
    + (state.dirty ? '<br>保存后更新项目调用索引' : '')
    + (!state.model ? '<br><button type="button" data-action="ai">使用 VS Code 提供的模型</button>'
      + '<br><button type="button" data-action="openai">配置 OpenAI API Key</button>' : '')
    + '</footer>';
  return { html, links };
}

module.exports = { render, escape };
