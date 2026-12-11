const vscode = require('vscode');

const services = new Map([
  ['cpp', 'clangd 或 Microsoft C/C++'], ['objective-c', 'clangd'], ['objective-cpp', 'clangd'],
  ['javascript', '内置 JavaScript/TypeScript 语言服务'], ['typescript', '内置 JavaScript/TypeScript 语言服务'],
  ['javascriptreact', '内置 JavaScript/TypeScript 语言服务'], ['typescriptreact', '内置 JavaScript/TypeScript 语言服务'],
  ['rust', 'rust-analyzer'], ['go', 'Go 扩展和 gopls'], ['java', 'Language Support for Java'],
  ['lua', 'Lua Language Server（LuaLS）'],
]);
const methods = new Set([
  vscode.SymbolKind.Function, vscode.SymbolKind.Method, vscode.SymbolKind.Constructor, vscode.SymbolKind.Operator,
]);
const variableKinds = new Map([
  ['variable', '变量'], ['parameter', '参数'], ['property', '成员变量'],
  ['localVariable', '局部变量'], ['memberVariable', '成员变量'], ['globalVariable', '全局变量'],
]);

async function readSymbolDocument(document) {
  const command = name => vscode.commands.executeCommand(name, document.uri);
  const [symbols, legend, tokens] = await Promise.all([
    command('vscode.executeDocumentSymbolProvider'),
    command('vscode.provideDocumentSemanticTokensLegend').then(value => value, () => undefined),
    command('vscode.provideDocumentSemanticTokens').then(value => value, () => undefined),
  ]);
  const variables = new Map();
  if (legend && tokens?.data.length) {
    const declaration = legend.tokenModifiers.indexOf('declaration');
    const definition = legend.tokenModifiers.indexOf('definition');
    let row = 0, column = 0;
    for (let i = 0; i < tokens.data.length; i += 5) {
      const delta = tokens.data[i];
      row += delta;
      column = (delta ? 0 : column) + tokens.data[i + 1];
      const kind = variableKinds.get(legend.tokenTypes[tokens.data[i + 3]]);
      if (!kind) continue;
      const modifiers = tokens.data[i + 4];
      const declared = (declaration >= 0 && !!(modifiers & (1 << declaration))) ||
        (definition >= 0 && !!(modifiers & (1 << definition)));
      if (!variables.has(row)) variables.set(row, []);
      variables.get(row).push({ column, end: column + tokens.data[i + 2], kind, declared });
    }
  }
  return { symbols: symbols || [], variables, hasTokens: !!tokens?.data.length && !!legend };
}

function methodAt(symbols, position, document) {
  let best;
  function visit(symbol) {
    const range = symbol.range || symbol.location?.range;
    if (!range?.contains(position)) return;
    const jsBinding = /^(javascript|typescript)/.test(document.languageId) &&
      [vscode.SymbolKind.Variable, vscode.SymbolKind.Constant, vscode.SymbolKind.Property, vscode.SymbolKind.Field].includes(symbol.kind);
    const nameEnd = symbol.selectionRange?.end;
    const bindingText = jsBinding && nameEnd && document.getText(new vscode.Range(nameEnd,
      document.positionAt(Math.min(document.offsetAt(range.end), document.offsetAt(nameEnd) + 500))));
    const callable = methods.has(symbol.kind) || (bindingText && /^\s*(?::[^=;{]+)?[:=]\s*(?:async\s+)?(?:function\b|(?:<[^>]+>\s*)?(?:\([^)]*\)|[\w$]+)\s*(?::[^=;{]+)?=>)/.test(bindingText));
    if (callable && (!best || best.range.contains(range))) {
      best = { name: symbol.name, range, selection: symbol.selectionRange || range };
    }
    for (const child of symbol.children || []) visit(child);
  }
  for (const symbol of symbols) visit(symbol);
  return best;
}

async function symbolFocus(document, active, selection, syntax, method) {
  const { range } = method;
  const line = method.selection.start.line + 1;
  const signatureEnd = document.lineAt(method.selection.start.line).range.end;
  const signature = document.getText(new vscode.Range(range.start, signatureEnd.isBefore(range.end) ? signatureEnd : range.end));
  const focus = {
    name: method.name, line, start: range.start.line + 1, end: range.end.line + 1,
    doc: signature.trim().slice(0, 500), variables: [], incoming: [], outgoing: [], calls: [], returns: [],
  };
  // A double-click selection ends just after the identifier. Query inside the word.
  const position = !selection.isEmpty && selection.isSingleLine ? selection.start : active;
  const token = syntax.variables.get(position.line)?.find(t => t.column <= position.character && position.character <= t.end);
  const word = token ? new vscode.Range(position.line, token.column, position.line, token.end)
    : !syntax.hasTokens && document.getWordRangeAtPosition(position);
  if (!word || !range.contains(word) || (!selection.isEmpty && !word.contains(selection))) return focus;
  const name = document.getText(word);
  if (!token && !/^[\p{L}_][\p{L}\p{N}_]*$/u.test(name)) return focus;
  const highlights = await vscode.commands.executeCommand('vscode.executeDocumentHighlights', document.uri, word.start)
    .then(value => value || [], () => []);
  if (!token && !highlights.length) return focus;
  const selected = { name, kind: token?.kind || '所选符号', behavior: [], writes: [], reads: [] };
  const uses = highlights.filter(h => range.contains(h.range) && document.getText(h.range) === name);
  if (!uses.length) uses.push({ range: word });
  uses.sort((a, b) => a.range.start.compareTo(b.range.start));
  const hasDeclaration = at => syntax.variables.get(at.line)?.some(t => t.column === at.character && t.declared);
  let definitionStarts = [];
  if (token && uses.some(hit => hit.kind === vscode.DocumentHighlightKind.Text) &&
      !uses.some(hit => hasDeclaration(hit.range.start))) {
    // Some language services report every occurrence as a plain text highlight.
    const definitions = await vscode.commands.executeCommand('vscode.executeDefinitionProvider', document.uri, word.start)
      .then(value => value || [], () => []);
    definitionStarts = definitions.flatMap(definition => {
      const uri = definition.targetUri || definition.uri;
      const selection = definition.targetSelectionRange || definition.range;
      return uri?.toString() === document.uri.toString() && selection && range.contains(selection.start)
        ? [selection.start] : [];
    });
  }
  for (const hit of uses) {
    const at = hit.range.start;
    const declared = hasDeclaration(at) || definitionStarts.some(position => position.isEqual(at));
    const use = declared ? 'declaration' : hit.kind === vscode.DocumentHighlightKind.Write ? 'write'
      : hit.kind === vscode.DocumentHighlightKind.Read ? 'read' : 'reference';
    const target = use === 'write' || declared ? selected.writes : selected.reads;
    target.push({ line: at.line + 1, column: Buffer.byteLength(document.lineAt(at.line).text.slice(0, at.character)), use });
  }
  focus.chosen = selected;
  return focus;
}

module.exports = { services, readSymbolDocument, methodAt, symbolFocus };
