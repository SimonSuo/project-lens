const { spawn } = require('node:child_process');
const path = require('node:path');

function runPython(python, script, input, timeout = 90000) {
  return new Promise((resolve, reject) => {
    const child = spawn(python, ['-I', script], {
      cwd: path.dirname(script), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    });
    const output = [];
    const errors = [];
    let size = 0;
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('Python 分析超时'));
    }, timeout);
    child.stdout.on('data', chunk => {
      size += chunk.length;
      if (size > 100 * 1024 * 1024) {
        child.kill();
        reject(new Error('项目索引超过 100 MB'));
        return;
      }
      output.push(chunk);
    });
    child.stderr.on('data', chunk => errors.push(chunk));
    child.stdin.on('error', () => {});
    child.on('error', error => {
      clearTimeout(timer);
      reject(error.code === 'ENOENT' ? new Error('找不到 Python。请在 Project Lens 设置中指定 Python 路径。') : error);
    });
    child.on('close', code => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(Buffer.concat(errors).toString().trim().split('\n').at(-1) || 'Python 索引失败'));
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(output).toString()));
      } catch (error) {
        reject(error);
      }
    });
    child.stdin.end(JSON.stringify(input));
  });
}

async function indexPython(python, script, root, files) {
  return prepareIndex(await runPython(python, script, { root, files }));
}

function prepareIndex(index) {
  const incoming = new Map();
  const importers = new Map();
  for (const [source, file] of Object.entries(index.files)) {
    for (const call of file.calls) {
      if (!incoming.has(call.path)) incoming.set(call.path, []);
      incoming.get(call.path).push({ ...call, source });
    }
    for (const link of file.imports) {
      if (!importers.has(link.path)) importers.set(link.path, []);
      importers.get(link.path).push({ path: source, line: link.line });
    }
  }
  return { ...index, incoming, importers, count: Object.keys(index.files).length };
}

const roles = [
  ['测试与验证', /(?:^|[\/._-])tests?(?:[\/._-]|$)|(?:^|\/)conftest\.py$/i],
  ['文档与示例', /(?:^|\/)(docs|examples)\/|\.(md|rst)$/i],
  ['接口与服务', /(?:^|[\/._-])(?:api|server|routes?|controller|handlers?|views?)(?:[\/._-]|$)/i],
  ['请求编排与调度', /(?:^|[\/._-])(?:scheduler|scheduling|engine|orchestration|worker|queue)(?:[\/._-]|$)/i],
  ['缓存与存储', /(?:^|[\/._-])(?:cache|storage|store|database|repository|persistence)(?:[\/._-]|$)/i],
  ['配置与构建', /(?:^|[\/._-])(?:settings|config|configuration|setup|build)(?:[\/._-]|$)|\.(toml|ya?ml|ini|json)$/i],
  ['命令行与启动', /(?:^|[\/._-])(?:cli|main|launcher)(?:[\/._-]|$)/i],
  ['模型与数据结构', /(?:^|[\/._-])(?:models?|schemas?|types)(?:[\/._-]|$)/i],
];

function roleFor(file) {
  return roles.find(([, pattern]) => pattern.test(file))?.[0] || '项目模块';
}

function uniqueImports(links, cap = 10) {
  const seen = new Set();
  return links.filter(link => {
    if (seen.has(link.path)) return false;
    seen.add(link.path);
    return true;
  }).slice(0, cap);
}

function summarizeCalls(calls, incoming) {
  const groups = new Map();
  for (const call of calls) {
    const path = incoming ? call.source : call.path;
    const key = [path, call.caller, call.target].join('\0');
    if (!groups.has(key)) {
      groups.set(key, {
        ...call,
        file: path,
        count: 0,
      });
    }
    groups.get(key).count++;
  }
  return [...groups.values()].sort((left, right) => {
    const leftTest = roleFor(left.file) === '测试与验证';
    const rightTest = roleFor(right.file) === '测试与验证';
    return Number(leftTest) - Number(rightTest) || right.count - left.count || left.line - right.line;
  });
}

function describeFile(index, relative) {
  const file = index.files[relative];
  if (!file) return null;
  const incoming = summarizeCalls(index.incoming.get(relative) || [], true);
  const outgoing = summarizeCalls(file.calls, false);
  const uses = new Map();
  for (const call of incoming) uses.set(call.target, (uses.get(call.target) || 0) + call.count);
  const symbols = file.symbols.filter(symbol => !symbol.name.split('.').some(name => name.startsWith('_')));
  const ranked = symbols.map(symbol => ({
    ...symbol,
    score: (uses.get(symbol.name) || 0) * 10 + (symbol.kind === 'class' ? 6 : 0)
      + (symbol.name.includes('.') ? 0 : 3) + (symbol.doc ? 2 : 0),
  })).sort((a, b) => b.score - a.score || a.line - b.line);
  const listed = ranked.slice(0, 4);
  const prominent = listed.slice(0, 2).map(symbol => symbol.name).join('、');
  let summary = file.doc;
  let summarySource = file.docLine ? '模块文档' : '静态推断';
  if (!summary && prominent) {
    summary = '本文件定义了 ' + prominent + '。可通过下方入口和已解析的调用追踪其职责。';
  }
  if (!summary) {
    summary = file.imports.length ? '本文件主要通过项目内导入连接其他模块。' : '已定位文件。可从源码检查模块级行为。';
  }
  const tests = new Map();
  for (const call of incoming) {
    if (roleFor(call.source) === '测试与验证' && !tests.has(call.source)) {
      tests.set(call.source, { path: call.source, line: call.line, label: call.caller });
    }
  }
  for (const importer of index.importers.get(relative) || []) {
    if (roleFor(importer.path) === '测试与验证' && !tests.has(importer.path)) {
      tests.set(importer.path, { path: importer.path, line: importer.line, label: '导入该模块' });
    }
  }
  const production = incoming.filter(call => roleFor(call.source) !== '测试与验证');
  const upstream = production[0] || incoming[0];
  const downstream = outgoing.find(call => upstream && call.caller === upstream.target) || outgoing[0];
  return {
    relative, module: file.module, role: roleFor(relative), summary, summarySource, summaryLine: file.docLine,
    symbols: listed, incoming, outgoing, upstream, downstream,
    imports: uniqueImports(file.imports), importers: uniqueImports(index.importers.get(relative) || []),
    tests: [...tests.values()].slice(0, 5), count: index.count, skipped: index.skipped.length,
  };
}

module.exports = { indexPython, runPython, prepareIndex, roleFor, describeFile };
