const documentLanguages = new Set(['plaintext', 'markdown', 'mdx', 'restructuredtext', 'rst', 'asciidoc', 'org', 'latex', 'tex']);

function isReadingDocument(document) {
  return documentLanguages.has(document.languageId) || /\.(?:md|mdx|markdown|txt|rst|adoc|asciidoc|org|tex)$/i.test(document.fileName);
}

const heading = /^\s*(?:#{1,6}\s+|={1,6}\s+|\*{1,6}\s+|第[\d一二三四五六七八九十]+[章节]\s*|\\(?:sub)*section\{)(.+?)[}\s]*$/u;
const core = /^(?:[\s#>*=【\[（(-]*)(?:摘要|核心(?:结论|要求|目标|观点)|结论|决定|决议|目标|验收标准|必须满足|summary\b|decision\b|conclusion\b|requirements?\b)/i;
const illustration = /^(?:例如|举例|比如|示例|例[：:]|for example\b|e\.g\.|example\b)/i;
const boilerplate = /^(?:[-_=·＊*\s]{3,}|(?:返回顶部|点击这里订阅|广告位招租|back to top|subscribe to our newsletter)[。.!！\s]*)$/i;

function excerpt(text, limit) {
  if (text.length <= limit) return text;
  const side = Math.floor((limit - 3) / 2);
  return text.slice(0, side) + ' … ' + text.slice(-side);
}

function terms(text) {
  const tokens = new Set();
  for (const part of text.toLowerCase().match(/[\p{Script=Han}]+|[\p{L}\p{N}]+/gu) || []) {
    if (/\p{Script=Han}/u.test(part)) {
      const chars = [...part];
      for (let i = 1; i < chars.length; i++) tokens.add(chars[i - 1] + chars[i]);
    } else if (part.length > 2) tokens.add(part);
  }
  return tokens;
}

function readPassage(document, selection, relative) {
  if (selection.isEmpty) return;
  const from = document.offsetAt(selection.start), to = document.offsetAt(selection.end);
  const text = document.getText(), raw = text.slice(from, to), selected = raw.trim();
  if (!selected) return;
  const start = selection.start.line + 1;
  const end = Math.max(start, selection.end.line + (selection.end.character ? 1 : 0));
  // Compare non-overlapping passages so the selection can never match itself.
  const position = from + raw.length - raw.trimStart().length;
  let other = -1;
  if (selected.length >= 8) {
    const earlier = text.indexOf(selected);
    other = earlier + selected.length <= position ? earlier : -1;
    if (other < 0) other = text.indexOf(selected, position + selected.length);
  }
  const repeated = other < 0 ? 0 : document.positionAt(other).line + 1;
  let section, title, thesis;
  const evidence = [];
  const add = (line, label, value, limit = 350) => {
    if (!value || !value.trim()) return;
    const clip = excerpt(value.trim(), limit);
    if (evidence.some(item => item.line === line && item.excerpt === clip)) return;
    evidence.push({ id: 'E' + (evidence.length + 1), path: relative, line, label, excerpt: clip });
  };
  add(start, '选区', selected, 2400);
  const selectedTerms = terms(excerpt(selected, 800));
  let related, bestScore = 0;
  const stride = Math.max(1, Math.ceil(document.lineCount / 6000));
  for (let n = 0; n < document.lineCount; n++) {
    const row = document.lineAt(n).text.trim();
    if (!row) continue;
    const item = { line: n + 1, value: excerpt(row, 240) };
    if (!title && /^#\s+|^=\s+/.test(row)) title = item;
    if (!thesis && core.test(row) && !heading.test(row) && n + 1 !== start) thesis = item;
    if (heading.test(row)) {
      if (n + 1 <= start) section = item;
    }
    if (n % stride === 0 && (n + 1 < start || n + 1 > end) && n + 1 !== repeated && selectedTerms.size >= 2) {
      const rowTerms = terms(item.value);
      let matches = 0;
      for (const t of rowTerms) if (selectedTerms.has(t)) matches++;
      const score = matches / Math.sqrt(rowTerms.size * selectedTerms.size || 1);
      if (matches >= 2 && score >= 0.3 && score > bestScore) {
        bestScore = score;
        related = item;
      }
    }
  }
  if (title) add(title.line, '文档标题', title.value);
  if (section) add(section.line, '所属章节', section.value);
  if (thesis) add(thesis.line, '文中标明的主要观点或要求', thesis.value);
  if (repeated) add(repeated, '同文匹配', selected);
  if (related) add(related.line, '用词相关的段落，需核对语义', related.value);
  // Keep surrounding text even when an entire document is written on one line.
  const before = document.lineAt(start - 1).text.slice(0, selection.start.character).slice(-350);
  const after = document.lineAt(selection.end.line).text.slice(selection.end.character, selection.end.character + 350);
  add(start, '选区所在行的上文', before);
  if (selection.end.line + 1 === end) add(end, '选区所在行的下文', after);
  let category = '待判断', reason = '这段文字的贡献需要结合文章主张和上下文判断。';
  if (boilerplate.test(selected)) {
    category = '可能的噪声'; reason = '选区呈现为分隔符或导航、推广用语。若文档本身在讨论这类文字，它仍可能是必要例证。';
  } else if (core.test(selected)) {
    category = '核心信息候选'; reason = '选区明确标出了结论、目标或要求，值得先读。';
  } else if (repeated) {
    category = '可能冗余'; reason = '第 ' + repeated + ' 行出现了相同文字。若此处承担摘要、对照或强调作用，重复仍有价值。';
  } else if (illustration.test(selected)) {
    category = '支撑信息'; reason = '选区以举例引入，帮助读者把相邻观点与具体情形联系起来。';
  } else if (heading.test(selected) && start === end) {
    category = '结构信息'; reason = '这行标题划分了文档的阅读范围。';
  }
  const location = section ? '位于「' + section.value.replace(heading, '$1') + '」' : '全文共 ' + document.lineCount + ' 行';
  return {
    start, end, selection: excerpt(selected, 220), location, category, reason, repeated,
    context: { activeFile: relative, passage: { fromLine: start, toLine: end, totalLines: document.lineCount,
      selectedLength: selected.length, coverage: '仅选区和与它相关的节选，长选区仅取首尾' }, evidence },
  };
}

module.exports = { isReadingDocument, readPassage };
