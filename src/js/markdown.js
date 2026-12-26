/** Markdown → HTML（画板卡片和右栏预览共用同一套渲染）。
 *
 * 支持：标题、粗体、斜体、删除线、行内代码、代码块、引用、有序/无序列表、
 * 任务清单、表格、分隔线，以及本程序特有的 `[[双向链接]]` 与 `#标签`。
 */

import { INK_LINE, inkLine, inkSvg, readInk } from './handwriting.js';
import { fenceFor } from './code.js';

/** 一行是不是代码围栏的结束行：至少和开始行一样长的反引号，后面只能有空白 */
function isFenceClose(line, fenceLen) {
  const m = /^(`{3,})\s*$/.exec(String(line).trim());
  return Boolean(m) && m[1].length >= fenceLen;
}

/** 一行是不是代码围栏的开始行：返回 { len, info }，不是则返回 null */
function fenceOpen(line) {
  const m = /^(`{3,})([^`]*)$/.exec(String(line).trim());
  if (!m) return null;
  return { len: m[1].length, info: m[2].trim() };
}

const INLINE_SRC = [
  '(?<esc>\\\\(?<escch>[\\\\`*_{}\\[\\]()#+\\-.!~>|$]))',        // \* 之类的转义
  '|(?<!\\$)\\$(?<tex>[^$\\n]{1,400})\\$(?!\\$)',            // $行内公式$
  '|!\\[\\[(?<embed>[^\\[\\]\\n]{1,200})\\]\\]',             // ![[图片]]（Obsidian 式嵌入）
  '|!\\[(?<alt>[^\\]\\n]{0,200})\\]\\((?<imgsrc>[^)\\n]{1,400})\\)', // ![](图片)
  '|\\[\\[(?<wiki>[^\\[\\]\\n]{1,80})\\]\\]',                // [[双链]]
  '|`(?<code>[^`\\n]+)`',                                  // `代码`
  '|\\*\\*(?<bold>[^\\n]+?)\\*\\*',                          // **粗**
  '|(?<![0-9A-Za-z])__(?<bold2>[^_\\n]+)__(?![0-9A-Za-z])',  // __粗__
  '|~~(?<strike>[^~\\n]+)~~',                              // ~~删~~
  '|\\*(?<em>[^*\\n]+)\\*',                                 // *斜*
  '|(?<![0-9A-Za-z])_(?<em2>[^_\\n]+)_(?![0-9A-Za-z])',      // _斜_
  '|(?<tagpre>^|\\s)#(?<tag>[0-9A-Za-z_\\u4e00-\\u9fa5-]{1,30})', // #标签
].join('');

const IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp|svg|avif)$/i;

/** LaTeX 公式：用本地 KaTeX 渲染。没有 KaTeX 时返回 null，调用方按原文显示 */
export function mathHtml(tex, display = false) {
  const katex = typeof globalThis !== 'undefined' ? globalThis.katex : null;
  if (!katex || typeof katex.renderToString !== 'function') return null;
  try {
    return katex.renderToString(String(tex), {
      displayMode: Boolean(display),
      throwOnError: false,
      strict: 'ignore',
      output: 'html',
    });
  } catch (_e) {
    return null;
  }
}

export function escapeHtml(text) {
  return String(text == null ? '' : text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** 是不是一张图片（按扩展名判断） */
export function isImageName(text) {
  return IMAGE_EXT.test(String(text == null ? '' : text).trim());
}

/** 图片文件名 → 私有协议地址。只取文件名，路径不进界面 */
export function imageSrc(name) {
  const base = String(name == null ? '' : name).trim().split(/[\\/]/).pop();
  return `fyn-img://local/${encodeURIComponent(base)}`;
}

function imageHtml(name, alt) {
  const base = String(name).trim().split(/[\\/]/).pop();
  const label = escapeHtml(alt && alt.trim() ? alt.trim() : base);
  return `<img class="note-img" src="${imageSrc(base)}" alt="${label}" ` +
    `data-img="${escapeHtml(base)}" loading="lazy" draggable="false">`;
}

const CJK_CHAR = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;
const ASCII_CHAR = /[A-Za-z0-9]/;

/** 中文与英文 / 数字交界处加一个纯展示用的空隙节点（不进入 markdown 原文）。 */
function autoSpaceHtml(text) {
  const s = String(text == null ? '' : text);
  let out = '';
  let prev = 0;
  for (const ch of s) {
    const type = CJK_CHAR.test(ch) ? 1 : (ASCII_CHAR.test(ch) ? 2 : 0);
    if (prev && type && prev !== type) out += '<span class="cjk-gap" aria-hidden="true"></span>';
    out += escapeHtml(ch);
    prev = type;
  }
  return out;
}

/** 行内：返回 HTML 片段。exists(title) 用来区分"链接目标是否存在"。
 *  递归调用必须用**独立的**正则实例，否则共享的 lastIndex 会把循环搞死。 */
const safeColor = (value) => {
  const c = String(value || '').trim();
  return /^#[0-9a-f]{3,8}$/i.test(c) || /^[a-z]{3,20}$/i.test(c) ? c : '';
};

/** 颜色 token 可以嵌套，不能用非贪婪正则从外层直接吃到内层结尾 */
function extractColorTokens(src, exists, colorHtml) {
  const text = String(src);
  let out = '';
  let i = 0;
  while (i < text.length) {
    const start = text.indexOf('{{color:', i);
    if (start < 0) { out += text.slice(i); break; }
    out += text.slice(i, start);
    const bar = text.indexOf('|', start + 8);
    if (bar < 0) { out += text.slice(start); break; }
    const c = safeColor(text.slice(start + 8, bar));
    if (!c) {
      out += text.slice(start, start + 8);
      i = start + 8;
      continue;
    }
    let depth = 1;
    let j = bar + 1;
    while (j < text.length) {
      if (text.startsWith('{{color:', j)) { depth += 1; j += 8; continue; }
      if (text.startsWith('}}', j)) {
        depth -= 1;
        if (!depth) break;
        j += 2;
        continue;
      }
      j += 1;
    }
    if (depth) { out += text.slice(start); break; }
    colorHtml.push(`<span class="fyn-color" data-color="${escapeHtml(c)}" style="color:${c}">`
      + `${inline(text.slice(bar + 1, j), exists)}</span>`);
    out += `\uE000${colorHtml.length - 1}\uE001`;
    i = j + 2;
  }
  return out;
}

export function inline(text, exists = () => true) {
  let src = String(text == null ? '' : text);
  const colorHtml = [];
  if (src.includes('{{color:')) src = extractColorTokens(src, exists, colorHtml);
  const re = new RegExp(INLINE_SRC, 'g');
  let out = '';
  let pos = 0;
  let m = re.exec(src);
  while (m) {
    if (m.index > pos) out += autoSpaceHtml(src.slice(pos, m.index));
    const g = m.groups || {};
    if (g.esc !== undefined) {
      out += escapeHtml(g.escch);                  // \* → *
    } else if (g.tex !== undefined) {
      const html = mathHtml(g.tex, false);
      // 渲染不了就原样显示；data-tex 让富文本编辑能还原回 $...$
      out += html
        ? `<span class="math-inline" data-tex="${escapeHtml(g.tex)}">${html}</span>`
        : escapeHtml(m[0]);
    } else if (g.embed !== undefined) {
      // ![[...]]：图片就渲染成图，否则当作普通双链
      if (isImageName(g.embed)) out += imageHtml(g.embed, '');
      else {
        const title = escapeHtml(g.embed.trim());
        const cls = exists(g.embed.trim()) ? 'wl' : 'wl missing';
        out += `<a class="${cls}" data-title="${title}">${title}</a>`;
      }
    } else if (g.alt !== undefined) {
      // ![alt](src)：只渲染本库里的图片（文件名或相对路径），外链/data: 一律当普通文字
      const raw = String(g.imgsrc || '').trim();
      const remote = /^[a-z][a-z0-9+.\-]*:/i.test(raw) && !/^fyn-img:/i.test(raw);
      if (!remote && isImageName(raw)) out += imageHtml(raw, g.alt);
      else out += escapeHtml(m[0]);
    } else if (g.wiki !== undefined) {
      const title = escapeHtml(g.wiki.trim());
      const cls = exists(g.wiki.trim()) ? 'wl' : 'wl missing';
      out += `<a class="${cls}" data-title="${title}">${title}</a>`;
    } else if (g.code !== undefined) {
      out += `<code>${escapeHtml(g.code)}</code>`;
    } else if (g.bold !== undefined || g.bold2 !== undefined) {
      out += `<strong>${inline(g.bold !== undefined ? g.bold : g.bold2, exists)}</strong>`;
    } else if (g.strike !== undefined) {
      out += `<del>${inline(g.strike, exists)}</del>`;
    } else if (g.em !== undefined || g.em2 !== undefined) {
      out += `<em>${inline(g.em !== undefined ? g.em : g.em2, exists)}</em>`;
    } else if (g.tag !== undefined) {
      const tag = escapeHtml(g.tag);
      out += `${g.tagpre || ''}<span class="tag" data-tag="${tag}">#${tag}</span>`;
    }
    pos = m.index + m[0].length;
    m = re.exec(src);
  }
  if (pos < src.length) out += autoSpaceHtml(src.slice(pos));
  return out.replace(/\uE000(\d+)\uE001/g, (all, i) => colorHtml[Number(i)] || '');
}

const HEADING = /^(#{1,6})\s+(.*)$/;
const HR = /^\s{0,3}(-{3,}|\*{3,}|_{3,})\s*$/;
const BULLET = /^(\s*)[-*+]\s+(.*)$/;
const ORDERED = /^(\s*)(\d+)[.)]\s+(.*)$/;
const TASK = /^(\s*)[-*+]\s+\[([ xX])\]\s+(.*)$/;
const QUOTE = /^\s*>\s?(.*)$/;
const TABLE_SEP = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/;
const SPLIT_LINE = /^\s*<!--fyn-split:([^>]+)-->\s*$/;
const EXPAND_LINE = /^\s*<!--fyn-expand:([^>]+)-->\s*$/;
const SPLIT_TYPES = ['p', 'h1', 'h2', 'h3', 'bullet', 'num', 'task', 'quote', 'code', 'math', 'table', 'hr'];
// 搜索和计数需要块内容，不能直接使用 URI 编码的存储字符串。
export function noteText(content, includeCode = true) {
  const text = String(content || '');
  if (!text.includes('<!--fyn-') && includeCode) return text;
  return parseBlocks(text)
    .filter(b => includeCode || b.type !== 'code')
    .map(b => b.inline || b.src || '').join('\n');
}

// 只替换正文里的双链。保留原始换行、代码、图片和未修改块的序列化格式。
export function mapWikiLinks(content, visit) {
  const raw = String(content || '');
  if (!raw.includes('[[') && !raw.includes('<!--fyn-')) return raw;
  const transform = text => text.replace(
    /\\.|\x60+[^\x60\n]*\x60+|\$[^$\n]+\$|!\[\[[^\]\n]+\]\]|\[\[([^\[\]\n]{1,80})\]\]/g,
    (match, title) => title && !isImageName(title.trim()) ? visit(title.trim(), match) : match,
  );
  let fence = 0;
  let math = false;
  return raw.split('\n').map(line => {
    if (fence) {
      if (isFenceClose(line, fence)) fence = 0;
      return line;
    }
    if (math || line.trim().startsWith('$$')) {
      math = !line.trim().endsWith('$$') || (!math && line.trim() === '$$');
      return line;
    }
    const open = fenceOpen(line);
    if (open) { fence = open.len; return line; }
    const marker = SPLIT_LINE.exec(line) || EXPAND_LINE.exec(line);
    if (!marker) return transform(line);
    let data;
    try { data = JSON.parse(decodeURIComponent(marker[1])); }
    catch (_err) { return line; }
    let changed = false;
    for (const part of [data?.left, data?.right, data?.head, data?.body]) {
      if (!part || ['code', 'math'].includes(part.type)) continue;
      const key = part.type === 'table' ? 'src' : 'inline';
      if (typeof part[key] !== 'string') continue;
      const next = transform(part[key]);
      if (part[key] !== next) { part[key] = next; changed = true; }
    }
    return changed ? line.replace(marker[1], encodeURIComponent(JSON.stringify(data))) : line;
  }).join('\n');
}

function splitMarker(block) {
  const clean = (s) => {
    const side = s && typeof s === 'object' ? s : {};
    const type = SPLIT_TYPES.includes(side.type) ? side.type : 'p';
    const out = { type };
    if (['code', 'math', 'table'].includes(type)) {
      out.src = String(side.src || '');
      if (type === 'code') out.lang = String(side.lang || '');
    } else if (type !== 'hr') {
      out.inline = String(side.inline || '');
    }
    if (side.depth) out.depth = side.depth;
    if (type === 'task') out.done = Boolean(side.done);
    if (type === 'num') out.num = Number(side.num) || 1;
    return out;
  };
  const payload = { left: clean(block.left), right: clean(block.right) };
  if (Number.isFinite(Number(block.splitRatio))) {
    payload.ratio = Math.max(0.2, Math.min(0.8, Number(block.splitRatio)));
  }
  return '<!--fyn-split:' + encodeURIComponent(JSON.stringify(payload)) + '-->';
}
function blockPayload(b) {
  const out = { type: b.type || 'p' };
  if (['code', 'math', 'table'].includes(out.type)) {
    out.src = String(b.src || '');
    if (out.type === 'code') out.lang = String(b.lang || '');
  } else if (out.type !== 'hr') {
    out.inline = String(b.inline || '');
    if (b.depth) out.depth = b.depth;
    if (out.type === 'task') out.done = Boolean(b.done);
    if (out.type === 'num') out.num = Number(b.num) || 1;
  }
  return out;
}

function expandMarker(block) {
  return '<!--fyn-expand:' + encodeURIComponent(JSON.stringify({
    open: block.open !== false,
    head: blockPayload(block.head || {}),
    body: blockPayload(block.body || {}),
  })) + '-->';
}

function sideToBlock(side) {
  const s = side && typeof side === 'object' ? side : {};
  const type = SPLIT_TYPES.includes(s.type) ? s.type : 'p';
  const b = { type };
  if (['code', 'math', 'table'].includes(type)) {
    b.src = String(s.src || '');
    if (type === 'code') b.lang = String(s.lang || '');
  } else if (type !== 'hr') {
    b.inline = String(s.inline || '');
    if (s.depth) b.depth = s.depth;
    if (type === 'task') b.done = Boolean(s.done);
    if (type === 'num') b.num = Number(s.num) || 1;
  }
  return b;
}

function splitRow(line) {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|')) s = s.slice(0, -1);
  return s.split('|').map((c) => c.trim());
}

/** Markdown → HTML */
/** 按块切分：返回 [{ start, end, html }]，start/end 是源码行区间（左闭右开）。
 *  右栏"点哪块编哪块"就靠这个区间把 HTML 和源文本对上。 */
export function renderBlocks(md, exists = () => true) {
  const lines = String(md == null ? '' : md).replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let i = 0;
  const n = lines.length;
  while (i < n) {
    const start = i;
    const line = lines[i];
    if (!line.trim()) {
      // 连续空行里，除了块之间那一行分隔，其余每两行代表**一个空块**。
      // 于是"一直按回车"能堆出任意多个空块，序列化再解析也不会被压掉。
      let j = i;
      while (j < n && !String(lines[j]).trim()) j += 1;
      const blanks = j - i;
      if (blanks >= 2) {
        const atEdge = i === 0 || j === n;               // 文档开头 / 结尾没有"分隔行"
        const count = atEdge
          ? Math.floor(blanks / 2)
          : (blanks === 2 ? 1 : Math.floor((blanks - 1) / 2));
        for (let k = 0; k < count; k += 1) {
          out.push({ start: i + k, end: i + k, type: 'empty', inline: '' });
        }
      }
      i = j;
      continue;
    }

    const ink = readInk(line);
    if (ink) {
      out.push({ start, end: i + 1, html: inkSvg(ink) });
      i += 1;
      continue;
    }
    const splitMatch = SPLIT_LINE.exec(line);
    if (splitMatch) {
      try {
        const data = JSON.parse(decodeURIComponent(splitMatch[1]));
        const side = (s) => {
          if (!s) return '';
          if (s.type === 'table') {
            const head = String(s.src || '').split('\n')[0] || '';
            const cells = head.replace(/^\s*\|?/, '').replace(/\|?\s*$/, '').split('|')
              .map((c) => c.trim()).filter(Boolean);
            return '<span class="split-card-kind">表格</span> ' + inline(cells.join(' · '), exists);
          }
          if (s.type === 'code') {
            const first = String(s.src || '').split('\n').find((l) => l.trim()) || '';
            return '<span class="split-card-kind">代码</span> ' + inline(first.trim(), exists);
          }
          if (s.type === 'math') return '<span class="split-card-kind">公式</span>';
          if (s.type === 'hr') return '<span class="split-card-kind">分割线</span>';
          return s.inline ? inline(String(s.inline), exists) : '';
        };
        out.push({
          start, end: i + 1,
          html: '<div class="split-card-preview"><div>' + side(data.left)
            + '</div><i></i><div>' + side(data.right) + '</div></div>',
        });
        i += 1;
        continue;
      } catch (_e) { /* 坏标记按普通段落处理 */ }
    }

    const expandMatch = EXPAND_LINE.exec(line);
    if (expandMatch) {
      try {
        const data = JSON.parse(decodeURIComponent(expandMatch[1]));
        const head = data.head && (data.head.inline || data.head.src) ? String(data.head.inline || data.head.src) : '';
        out.push({
          start, end: i + 1,
          html: '<div class="expand-card"><span class="split-card-kind">展开块</span> '
            + inline(head, exists) + '</div>',
        });
        i += 1;
        continue;
      } catch (_e) { /* 坏标记按普通段落处理 */ }
    }

    // $$ ... $$ 独立公式块（可以跨行）
    if (line.trim().startsWith('$$')) {
      const oneLine = line.trim();
      let body;
      if (oneLine.length > 2 && oneLine.endsWith('$$')) {
        body = oneLine.slice(2, -2);
        i += 1;
      } else {
        i += 1;
        const buf = [];
        while (i < n && !lines[i].trim().endsWith('$$')) { buf.push(lines[i]); i += 1; }
        if (i < n) { buf.push(lines[i].trim().slice(0, -2)); i += 1; }
        body = buf.join('\n');
      }
      const html = mathHtml(body, true);
      out.push({ start, end: i, html: html
        ? `<div class="math-block">${html}</div>`
        : `<pre class="math-fallback">${escapeHtml('$$' + body + '$$')}</pre>` });
      continue;
    }

    const fence = fenceOpen(line);
    if (fence) {
      i += 1;
      const body = [];
      while (i < n && !isFenceClose(lines[i], fence.len)) { body.push(lines[i]); i += 1; }
      if (i < n) i += 1;                      // 吃掉结束围栏
      out.push({ start, end: i, html: `<pre><code>${escapeHtml(body.join('\n'))}</code></pre>` });
      continue;
    }
    let m = HEADING.exec(line);
    if (m) {
      const level = Math.min(3, m[1].length);
      out.push({ start, end: i + 1, html: `<h${level}>${inline(m[2].trim(), exists)}</h${level}>` });
      i += 1;
      continue;
    }
    if (HR.test(line)) { out.push({ start, end: i + 1, html: '<hr>' }); i += 1; continue; }

    if (line.includes('|') && i + 1 < n && TABLE_SEP.test(lines[i + 1])) {
      const rows = [splitRow(line)];
      const aligns = splitRow(lines[i + 1]).map((s) => {
        const left = s.startsWith(':');
        const right = s.endsWith(':');
        if (left && right) return 'center';
        if (right) return 'right';
        if (left) return 'left';
        return '';
      });
      i += 2;
      while (i < n && lines[i].trim() && lines[i].includes('|')) { rows.push(splitRow(lines[i])); i += 1; }
      let html = '<table>';
      rows.forEach((row, ri) => {
        const cell = ri === 0 ? 'th' : 'td';
        html += '<tr>' + row.map((c, ci) => {
          const al = aligns[ci] ? ` style="text-align:${aligns[ci]}"` : '';
          return `<${cell}${al}>${inline(c, exists)}</${cell}>`;
        }).join('') + '</tr>';
      });
      out.push({ start, end: i, html: html + '</table>' });
      continue;
    }

    if (QUOTE.test(line)) {
      const body = [];
      while (i < n && QUOTE.test(lines[i])) { body.push(QUOTE.exec(lines[i])[1]); i += 1; }
      // 逐行渲染再拼 <br>：整段丢进 inline() 的话 <br> 会被转义成文字
      out.push({ start, end: i, html: `<blockquote>${body.map((l) => (l.trim()
        ? inline(l, exists) : '')).join('<br>')}</blockquote>` });
      continue;
    }

    if (BULLET.test(line) || ORDERED.test(line) || TASK.test(line)) {
      const firstOrdered = ORDERED.test(line) && !TASK.test(line);
      const items = [];
      while (i < n) {
        const cur = lines[i];
        if (!cur.trim()) {
          const next = lines[i + 1];
          const nextIsItem = next && (BULLET.test(next) || ORDERED.test(next) || TASK.test(next));
          if (nextIsItem) {
            const nextOrdered = ORDERED.test(next) && !TASK.test(next);
            if (nextOrdered === firstOrdered) { i += 1; continue; }
          }
          break;
        }
        const t = TASK.exec(cur);
        const o = t ? null : ORDERED.exec(cur);
        const isOrderedItem = Boolean(o);
        // 列表类型变了（- 变 1. 或反过来）就另起一个列表
        if (items.length && isOrderedItem !== firstOrdered) break;
        const depthOf = (spaces) => Math.min(6, Math.floor(String(spaces || '').length / 2));
        if (t) { items.push({ kind: 'task', depth: depthOf(t[1]), done: t[2].toLowerCase() === 'x', text: t[3] }); i += 1; continue; }
        if (o) { items.push({ kind: 'num', depth: depthOf(o[1]), text: o[3] }); i += 1; continue; }
        const b = BULLET.exec(cur);
        if (b) { items.push({ kind: 'bullet', depth: depthOf(b[1]), text: b[2] }); i += 1; continue; }
        if (items.length && /^\s+/.test(cur)) { items[items.length - 1].text += ' ' + cur.trim(); i += 1; continue; }
        break;
      }
      if (!items.length) break;
      const tag = firstOrdered ? 'ol' : 'ul';
      let html = `<${tag}>`;
      for (const it of items) {
        // 缩进的条目往右挪，嵌套才看得出来
        const pad = it.depth ? ` style="margin-left:${it.depth * 20}px"` : '';
        if (it.kind === 'task') {
          html += `<li class="task"${pad}><input type="checkbox" disabled ${it.done ? 'checked' : ''}> ${inline(it.text, exists)}</li>`;
        } else {
          html += `<li${pad}>${inline(it.text, exists)}</li>`;
        }
      }
      out.push({ start, end: i, html: html + `</${tag}>` });
      continue;
    }

    const para = [line.trim()];
    i += 1;
    while (i < n && lines[i].trim() &&
           !INK_LINE.test(lines[i]) && !HEADING.test(lines[i]) && !HR.test(lines[i]) && !QUOTE.test(lines[i]) &&
           !BULLET.test(lines[i]) && !ORDERED.test(lines[i]) && !TASK.test(lines[i]) &&
           !lines[i].trim().startsWith('```')) {
      para.push(lines[i].trim());
      i += 1;
    }
    out.push({ start, end: i, html: `<p>${inline(para.join(' '), exists)}</p>` });
  }
  return out;
}

/** 整篇渲染（画板卡片与旧调用点用）。等价于把所有块的 html 拼起来。 */
export function render(md, exists = () => true) {
  return renderBlocks(md, exists).map((b) => b.html).join('\n');
}

/** 纯文本行（画板卡片的高度估算、摘要用） */
export function plainLines(md, limit = 12) {
  const out = [];
  for (const raw of String(md == null ? '' : md).replace(/\r\n?/g, '\n').split('\n')) {
    if (INK_LINE.test(raw)) {
      out.push('[手写块]');
      if (out.length >= limit) break;
      continue;
    }
    const splitMatch = SPLIT_LINE.exec(raw);
    if (splitMatch) {
      try {
        const data = JSON.parse(decodeURIComponent(splitMatch[1]));
        const plainSide = (s) => {
          if (!s) return '';
          if (s.type === 'table') {
            const head = String(s.src || '').split('\n')[0] || '';
            return head.replace(/^\s*\|?/, '').replace(/\|?\s*$/, '').split('|')
              .map((c) => c.trim()).filter(Boolean).join(' · ');
          }
          if (s.type === 'code') return (String(s.src || '').split('\n').find((l) => l.trim()) || '').trim();
          if (s.type === 'math') return '公式';
          if (s.type === 'hr') return '分割线';
          return s.inline || '';
        };
        const text = [plainSide(data.left), plainSide(data.right)].filter(Boolean).join(' ');
        if (text) out.push(String(text).replace(/\s{2,}/g, ' ').trim());
        if (out.length >= limit) break;
        continue;
      } catch (_e) { /* 按普通文本 */ }
    }
    const expandMatch = EXPAND_LINE.exec(raw);
    if (expandMatch) {
      try {
        const data = JSON.parse(decodeURIComponent(expandMatch[1]));
        const text = data.head && (data.head.inline || data.head.src)
          ? String(data.head.inline || data.head.src) : '';
        if (text) out.push(String(text).replace(/\s{2,}/g, ' ').trim());
        if (out.length >= limit) break;
        continue;
      } catch (_e) { /* 按普通文本 */ }
    }
    let line = raw.trim();
    if (!line || line.startsWith('```')) continue;
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(line)) continue;
    line = line.replace(/^#{1,6}\s+/, '').replace(/^(>\s*)+/, '')
      .replace(/^[-*+]\s+\[[ xX]\]\s*/, '').replace(/^(?:[-*+]|\d+[.)])\s+/, '')
      .replace(/!\[\[([^\[\]\n]{1,200})\]\]/g, '[图片 $1]')
      .replace(/!\[([^\]\n]*)\]\([^)\n]*\)/g, '[图片 $1]')
      .replace(/\[\[([^\[\]\n]{1,80})\]\]/g, '$1')
      .replace(/(^|\s)#[0-9A-Za-z_\u4e00-\u9fa5-]{1,30}/g, '')
      .replace(/\*\*([^*]+)\*\*/g, '$1').replace(/\*([^*]+)\*/g, '$1')
      .replace(/~~([^~]+)~~/g, '$1').replace(/`([^`]+)`/g, '$1')
      .replace(/\s{2,}/g, ' ').trim();
    if (line) out.push(line);
    if (out.length >= limit) break;
  }
  return out;
}

/** 摘要（卡片默认高度估算用） */
export function summary(md, limit = 60) {
  const lines = plainLines(md, 1);
  const text = lines[0] || '';
  return text.length > limit ? text.slice(0, limit) + '…' : text;
}

/** 行内 markdown → HTML；换行当软换行（<br>） */
export function renderInlineLines(mdInline, exists = () => true) {
  return String(mdInline == null ? '' : mdInline)
    .split('\n')
    .map((line) => inline(line, exists))
    .join('<br>');
}

/** 富文本编辑框里的 HTML → 行内 markdown。
 *  只认我们自己渲染出来的那几种标签，其它一律取纯文本。 */
export function htmlToInline(html) {
  if (typeof document === 'undefined') return String(html == null ? '' : html);
  const host = document.createElement('div');
  host.innerHTML = String(html == null ? '' : html);
  return nodesToInline(host.childNodes);
}

function nodesToInline(nodes) {
  let out = '';
  for (const node of nodes) {
    if (node.nodeType === 3) { out += node.nodeValue; continue; }
    if (node.nodeType !== 1) continue;
    const tag = String(node.nodeName || '').toLowerCase();
    const inner = nodesToInline(node.childNodes);
    if (tag === 'br') { out += '\n'; continue; }
    if (tag === 'strong' || tag === 'b') { out += '**' + inner + '**'; continue; }
    if (tag === 'em' || tag === 'i') { out += '*' + inner + '*'; continue; }
    if (tag === 'del' || tag === 's') { out += '~~' + inner + '~~'; continue; }
    if (tag === 'code') { out += '`' + inner + '`'; continue; }
    if (tag === 'a') { out += '[[' + ((node.dataset && node.dataset.title) || inner) + ']]'; continue; }
    if (tag === 'img') { out += node.dataset && node.dataset.img ? '![[' + node.dataset.img + ']]' : ''; continue; }
    if (tag === 'span') {
      if (node.dataset && node.dataset.tex !== undefined) { out += '$' + node.dataset.tex + '$'; continue; }
      if (node.classList && node.classList.contains('fyn-color')) {
        const c = safeColor((node.dataset && node.dataset.color) || node.style.color);
        if (c) { out += '{{color:' + c + '|' + inner + '}}'; continue; }
      }
      if (node.classList && node.classList.contains('tag')) {
        out += '#' + ((node.dataset && node.dataset.tag) || inner);
        continue;
      }
      out += inner;
      continue;
    }
    out += inner;
  }
  return out;
}

/** 把 markdown 切成"块"，给富文本块编辑器用。
 *  列表每一项单独成块（Notion 那样），代码/公式/表格/分隔线留给源码块。 */
export function parseBlocks(md) {
  const lines = String(md == null ? '' : md).replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let i = 0;
  const n = lines.length;
  const depthOf = (spaces) => Math.min(6, Math.floor(String(spaces || '').length / 2));

  while (i < n) {
    const start = i;
    const line = lines[i];
    if (!line.trim()) {
      // 连续空行里，除了块之间那一行分隔，其余每两行代表一个空块
      // → 一直按回车可以堆出任意多个空块，存回去再解析也不会被压掉
      let j = i;
      while (j < n && !String(lines[j]).trim()) j += 1;
      const blanks = j - i;
      if (blanks >= 2) {
        const atEdge = i === 0 || j === n;              // 文档开头 / 结尾没有"分隔行"
        const count = atEdge
          ? Math.floor(blanks / 2)
          : (blanks === 2 ? 1 : Math.floor((blanks - 1) / 2));
        for (let k = 0; k < count; k += 1) {
          out.push({ start: i + k, end: i + k, type: 'empty', inline: '' });
        }
      }
      i = j;
      continue;
    }

    const ink = readInk(line);
    if (ink) {
      out.push({ start, end: i + 1, type: 'handwriting', ...ink });
      i += 1;
      continue;
    }
    const splitMatch = SPLIT_LINE.exec(line);
    if (splitMatch) {
      try {
        const data = JSON.parse(decodeURIComponent(splitMatch[1]));
        const group = {
          ratio: Number.isFinite(Number(data.ratio)) ? Math.max(0.2, Math.min(0.8, Number(data.ratio))) : 0.5,
        };
        const left = sideToBlock(data.left);
        const right = sideToBlock(data.right);
        left._splitGroup = group;
        left._splitSide = 'left';
        right._splitGroup = group;
        right._splitSide = 'right';
        group.left = left;
        group.right = right;
        out.push(left, right);
        i += 1;
        continue;
      } catch (_e) { /* 坏标记按普通段落处理 */ }
    }

    const expandMatch = EXPAND_LINE.exec(line);
    if (expandMatch) {
      try {
        const data = JSON.parse(decodeURIComponent(expandMatch[1]));
        const head = sideToBlock(data.head);
        const body = sideToBlock(data.body);
        const group = { kind: 'expand', open: data.open !== false, head, body };
        head._expandGroup = group;
        head._expandPart = 'head';
        body._expandGroup = group;
        body._expandPart = 'body';
        out.push(head, body);
        i += 1;
        continue;
      } catch (_e) { /* 坏标记按普通段落处理 */ }
    }

    if (line.trim().startsWith('$$')) {
      const oneLine = line.trim();
      let body;
      if (oneLine.length > 2 && oneLine.endsWith('$$')) {
        body = oneLine.slice(2, -2);
        i += 1;
      } else {
        i += 1;
        const buf = [];
        while (i < n && !lines[i].trim().endsWith('$$')) { buf.push(lines[i]); i += 1; }
        if (i < n) { buf.push(lines[i].trim().slice(0, -2)); i += 1; }
        body = buf.join('\n');
      }
      out.push({ start, end: i, type: 'math', src: body });
      continue;
    }

    const openFence = fenceOpen(line);
    if (openFence) {
      i += 1;
      const body = [];
      while (i < n && !isFenceClose(lines[i], openFence.len)) { body.push(lines[i]); i += 1; }
      if (i < n) i += 1;                      // 吃掉结束围栏
      out.push({ start, end: i, type: 'code', src: body.join('\n'), lang: openFence.info });
      continue;
    }

    const h = HEADING.exec(line);
    if (h) {
      out.push({ start, end: i + 1, type: `h${Math.min(3, h[1].length)}`, inline: h[2].trim() });
      i += 1;
      continue;
    }
    if (HR.test(line)) { out.push({ start, end: i + 1, type: 'hr' }); i += 1; continue; }

    if (line.includes('|') && i + 1 < n && TABLE_SEP.test(lines[i + 1])) {
      i += 2;
      while (i < n && lines[i].trim() && lines[i].includes('|')) i += 1;
      out.push({ start, end: i, type: 'table', src: lines.slice(start, i).join('\n') });
      continue;
    }

    if (QUOTE.test(line)) {
      const body = [];
      while (i < n && QUOTE.test(lines[i])) { body.push(QUOTE.exec(lines[i])[1]); i += 1; }
      out.push({ start, end: i, type: 'quote', inline: body.join('\n') });
      continue;
    }

    const t = TASK.exec(line);
    if (t) {
      out.push({ start, end: i + 1, type: 'task', inline: t[3], depth: depthOf(t[1]), done: t[2].toLowerCase() === 'x' });
      i += 1;
      continue;
    }
    const o = ORDERED.exec(line);
    if (o) {
      out.push({ start, end: i + 1, type: 'num', inline: o[3], depth: depthOf(o[1]), num: Number(o[2]) || 1 });
      i += 1;
      continue;
    }
    const b = BULLET.exec(line);
    if (b) {
      out.push({ start, end: i + 1, type: 'bullet', inline: b[2], depth: depthOf(b[1]) });
      i += 1;
      continue;
    }

    // 普通段落保留行首空格；否则在段首敲的空格会在重排后消失
    const keepLeft = (s) => String(s).replace(/\s+$/g, '');
    const para = [keepLeft(line)];
    i += 1;
    while (i < n && lines[i].trim()
           && !INK_LINE.test(lines[i]) && !HEADING.test(lines[i]) && !HR.test(lines[i]) && !QUOTE.test(lines[i])
           && !BULLET.test(lines[i]) && !ORDERED.test(lines[i]) && !TASK.test(lines[i])
           && !lines[i].trim().startsWith('```') && !lines[i].trim().startsWith('$$')
           && !(lines[i].includes('|') && i + 1 < n && TABLE_SEP.test(lines[i + 1]))) {
      para.push(keepLeft(lines[i]));
      i += 1;
    }
    out.push({ start, end: i, type: 'p', inline: para.map(unescapeOrderedStart).join('\n') });
  }
  return out;
}

/** 普通段落里以 1. / 2) 开头的文字要转义，否则重新解析会变成有序列表 */
const escapeOrderedStart = (line) =>
  String(line).replace(/^(\s*)(\d{1,2})([.)])(\s+)/, '$1$2\\$3$4');
const unescapeOrderedStart = (line) =>
  String(line).replace(/^(\s*)(\d{1,2})\\([.)])(\s+)/, '$1$2$3$4');

/** 一个块存回 markdown 时的源码行 */
export function blockToLines(block) {
  const pad = '  '.repeat(block.depth || 0);
  switch (block.type) {
    // 空块加了字就变成普通段落（空块本身不占源码行）
    case 'empty': return block.inline ? String(block.inline).split('\n').map(escapeOrderedStart) : [];
    case 'handwriting': return [inkLine(block)];
    case 'hr': return ['---'];
    case 'code': {
      // 代码里本身出现 ``` 行时，围栏要更长，否则存回去会把代码截断
      const open = fenceFor(block.src || '', block.lang || '');
      return [open, block.src || '', open.replace(/[^`]+$/, '')];
    }
    case 'math': return ['$$', block.src || '', '$$'];
    case 'split': return [splitMarker(block)];
    case 'expand': return [expandMarker(block)];
    case 'table': return String(block.src || '').split('\n');
    case 'h1': case 'h2': case 'h3': {
      const marks = { h1: '#', h2: '##', h3: '###' }[block.type];
      return [marks + ' ' + (block.inline || '')];
    }
    case 'bullet': return [pad + '- ' + (block.inline || '')];
    case 'num': return [pad + (block.num || 1) + '. ' + (block.inline || '')];
    case 'task': return [pad + '- [' + (block.done ? 'x' : ' ') + '] ' + (block.inline || '')];
    case 'quote': return String(block.inline || '').split('\n').map((l) => '> ' + l);
    default: return String(block.inline || '').split('\n').map(escapeOrderedStart);
  }
}

/** 块 → 渲染好的 HTML（富文本块用内部行内 HTML，源码块用整段 HTML） */
export function blockToHtml(block, exists = () => true) {
  switch (block.type) {
    case 'empty': return '';
    case 'split': {
      const left = block.left && (block.left.inline || block.left.src) ? String(block.left.inline || block.left.src) : '';
      const right = block.right && (block.right.inline || block.right.src) ? String(block.right.inline || block.right.src) : '';
      return '<div class="split-card-preview"><div>' + inline(left, exists) + '</div><i></i><div>' + inline(right, exists) + '</div></div>';
    }
    case 'handwriting': return inkSvg(block);
    case 'hr': return '<hr>';
    case 'code': return '<pre><code>' + escapeHtml(block.src || '') + '</code></pre>';
    case 'math': {
      const html = mathHtml(block.src || '', true);
      return html
        ? '<div class="math-block">' + html + '</div>'
        : '<pre class="math-fallback">' + escapeHtml('$$' + (block.src || '') + '$$') + '</pre>';
    }
    case 'table': {
      const rows = String(block.src || '').split('\n').map(splitRow);
      if (!rows.length) return '';
      const aligns = (rows[1] || []).map((s) => {
        const left = String(s).startsWith(':');
        const right = String(s).endsWith(':');
        if (left && right) return 'center';
        if (right) return 'right';
        if (left) return 'left';
        return '';
      });
      const body = rows.filter((_, idx) => idx !== 1);
      let html = '<table>';
      body.forEach((row, ri) => {
        const cell = ri === 0 ? 'th' : 'td';
        html += '<tr>' + row.map((c, ci) => {
          const al = aligns[ci] ? ' style="text-align:' + aligns[ci] + '"' : '';
          return '<' + cell + al + '>' + inline(c, exists) + '</' + cell + '>';
        }).join('') + '</tr>';
      });
      return html + '</table>';
    }
    default:
      return renderInlineLines(block.inline || '', exists);
  }
}

/** 画板卡片上不画图片：只把"图片嵌入"整段去掉，文字原样保留。
 *  ![[笔记标题]] 这种不是图片，保持不动。 */
const IMAGE_NAME = /\.(png|jpe?g|gif|webp|svg|bmp|avif)$/i;
export function stripImageEmbeds(md) {
  return String(md == null ? '' : md)
    .replace(/!\[\[([^\[\]\n]{1,200})\]\]/g, (all, name) => (IMAGE_NAME.test(String(name).trim()) ? '' : all))
    .replace(/!\[[^\]\n]*\]\([^)\n]*\)/g, '');
}
