/** 画板：Obsidian Canvas 的 DOM 实现。
 *
 * · 点阵背景用 CSS radial-gradient，平移缩放只改 background-position/size —— 由合成器完成，60fps；
 * · 卡片是 DOM（border-radius / 彩色描边 / 标题条 + 渲染后的正文）；
 * · 连线是 SVG path（二次贝塞尔 + 箭头 marker）；
 * · 世界层 `transform: translate() scale()`，所以缩放时卡片和文字一起变。
 */

import * as G from './geometry.js';
import { render as renderMarkdown, stripImageEmbeds, noteText } from './markdown.js';

const HEADER_H = 32;
const PAD = 12;
const MIN_W = 120;
const MAX_W = 720;
const MIN_H = 40;
const MIN_H_COMPACT = 30;   // 折叠后只剩标题条
const minHOf = (note) => (note && note.hideBody ? MIN_H_COMPACT : MIN_H);
const MAX_H = 760;
const DEFAULT_LINES = 5;
const LINE_H = 21;
const ZOOM_MIN = 0.25;
const ZOOM_MAX = 2.6;
const SNAP_PX = 6;
const GRID = 24;

const ICON = '<svg class="card-icon" viewBox="0 0 11 13" fill="none" stroke="currentColor" ' +
  'stroke-width="1"><path d="M1.5 1.5h5l3 3v7h-8z"/><path d="M6.5 1.5v3h3"/></svg>';

const SIDE_ALIAS = { n: 'top', s: 'bottom', w: 'left', e: 'right' };


export class Canvas {
  constructor(dom, ws, hooks = {}) {
    this.root = dom.canvas;
    this.world = dom.world;
    this.cardsEl = dom.cards;
    this.framesEl = dom.frames;
    this.edgeLayer = dom.edgeLayer;
    this.edgeHit = dom.edgeHitLayer;
    this.emptyEl = dom.empty;
    this.ws = ws;
    this.hooks = hooks;

    this.zoom = 1;
    this.cam = [0, 0];
    this.records = new Map();   // id -> { note, x, y, w, h, explicit }
    this.selected = null;
    this.hover = null;
    this.selectedLink = null;   // {src, dst}
    this.multi = new Set();     // 多选：被一起选中的卡片 id
    this.tool = 'pan';          // 左键工具：pan=拖动画布（默认）/ select=画框选取
    this.hoverLink = null;
    this.query = '';
    this.focusOnly = false;
    this.needsFit = false;

    this._drag = null;
    this._guides = [];
    this._ctx = document.createElement('canvas').getContext('2d');
    this._previewEl = null;

    // 画布尺寸变化（窗口缩放、分栏拖动）必须重算变换，否则 DOM 与命中测试会对不上
    if (typeof ResizeObserver !== 'undefined') {
      this._ro = new ResizeObserver(() => this.applyView());
      this._ro.observe(this.root);
    }

    this._bind();
  }

  /** 合成事件里 pointerId 不在活动指针里，setPointerCapture 会抛异常 */
  _capture(e) {
    try { this.root.setPointerCapture(e.pointerId); } catch (_err) { /* ignore */ }
  }

  // ---------------------------------------------------------------- 基础
  get canvasRect() { return this.root.getBoundingClientRect(); }

  /** 卡片四边圆点用 n/s/w/e 标记，几何模块只认 top/right/bottom/left */
  normSide(side) {
    return SIDE_ALIAS[side] || side;
  }

  toScreen(p) {
    const r = this.canvasRect;
    return [(p[0] + this.cam[0]) * this.zoom + r.width / 2, (p[1] + this.cam[1]) * this.zoom + r.height / 2];
  }

  /** 事件坐标 → 画布局部坐标（画布不在页面左上角，必须先减掉 rect） */
  localPoint(e) {
    const r = this.canvasRect;
    return [e.clientX - r.left, e.clientY - r.top];
  }

  toWorld(sx, sy) {
    const r = this.canvasRect;
    return [(sx - r.width / 2) / this.zoom - this.cam[0], (sy - r.height / 2) / this.zoom - this.cam[1]];
  }

  /** 鼠标最后停在画布上的那个点（世界坐标）；鼠标不在画布上时返回 null */
  pointerWorld() {
    if (!this._lastPoint) return null;
    return this.toWorld(this._lastPoint[0], this._lastPoint[1]);
  }

  /** 画布视口中心的世界坐标（没有鼠标位置时新建笔记用它） */
  centerWorld() {
    const r = this.canvasRect;
    return this.toWorld(r.width / 2, r.height / 2);
  }

  record(id) { return this.records.get(id) || null; }

  note(id) { return this.ws.note(id); }

  visible(note) {
    if (!this.records.has(note.id)) return false;
    const q = this.query.trim().toLowerCase();
    if (q && !(note.title + '\n' + noteText(note.content)).toLowerCase().includes(q)) return false;
    if (this.focusOnly && this.selected && note.id !== this.selected) {
      return this.neighbours(this.selected).has(note.id);
    }
    return true;
  }

  neighbours(id) {
    const out = new Set();
    const note = this.note(id);
    if (!note) return out;
    for (const tid of this.ws.outgoing(note).keys()) out.add(tid);
    for (const other of this.ws.notesOf(note.graph)) {
      if (this.ws.outgoing(other).has(id)) out.add(other.id);
    }
    return out;
  }

  // ---------------------------------------------------------------- 视图
  applyView() {
    const r = this.canvasRect;
    const tx = r.width / 2 + this.cam[0] * this.zoom;
    const ty = r.height / 2 + this.cam[1] * this.zoom;
    this.world.style.transform = `translate(${tx}px, ${ty}px) scale(${this.zoom})`;
    // 缩得太小时点会糊成一片：按比例减少点的个数（网格间距翻倍/三倍）
    const step = this.zoom >= 0.7 ? 1 : this.zoom >= 0.45 ? 2 : 3;
    const grid = GRID * this.zoom * step;
    this.root.style.backgroundSize = `${grid}px ${grid}px`;
    this.root.style.backgroundPosition = `${tx}px ${ty}px`;
    this.root.style.setProperty('--z', String(this.zoom));
    // 缩小时点会显得又密又白：按缩放把点的颜色压暗一点
    // 基准色本身也调暗（#2a2a2a），缩小时再轻微收敛，整体不刺眼
    const dim = this.zoom < 0.55 ? 0.78 : this.zoom < 0.75 ? 0.85 : this.zoom < 0.95 ? 0.93 : 1;
    const c = Math.round(0x2a * dim);
    this.root.style.setProperty('--dot', `rgb(${c}, ${c}, ${c})`);
    if (this.hooks.onView) this.hooks.onView();
  }

  setZoom(z, anchor) {
    const next = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, z));
    if (Math.abs(next - this.zoom) < 1e-9) return;
    const r = this.canvasRect;
    const ax = anchor ? anchor[0] : r.width / 2;
    const ay = anchor ? anchor[1] : r.height / 2;
    const wx = (ax - r.width / 2) / this.zoom - this.cam[0];
    const wy = (ay - r.height / 2) / this.zoom - this.cam[1];
    this.zoom = next;
    this.cam[0] = (ax - r.width / 2) / this.zoom - wx;
    this.cam[1] = (ay - r.height / 2) / this.zoom - wy;
    this.applyView();
    this.persistView();
    if (this.hooks.onZoom) this.hooks.onZoom(this.zoom);
  }

  zoomBy(factor, anchor) { this.setZoom(this.zoom * factor, anchor); }

  fit() {
    if (!this.records.size) {
      this.zoom = 1; this.cam = [0, 0]; this.applyView(); return;
    }
    let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
    for (const rec of this.records.values()) {
      x1 = Math.min(x1, rec.x); y1 = Math.min(y1, rec.y);
      x2 = Math.max(x2, rec.x + rec.w); y2 = Math.max(y2, rec.y + rec.h);
    }
    const r = this.canvasRect;
    const margin = 56;
    const zx = (r.width - margin * 2) / Math.max(1, x2 - x1);
    const zy = (r.height - margin * 2) / Math.max(1, y2 - y1);
    this.zoom = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, Math.min(zx, zy)));
    this.cam = [-(x1 + x2) / 2, -(y1 + y2) / 2];
    this.applyView();
    this.persistView();
    if (this.hooks.onZoom) this.hooks.onZoom(this.zoom);
  }

  persistView() {
    const g = this.ws.graph();
    if (!g) return;
    g.zoom = Math.round(this.zoom * 1e6) / 1e6;
    g.cam = [Math.round(this.cam[0] * 1000) / 1000, Math.round(this.cam[1] * 1000) / 1000];
    this.ws.markDirty(null);
  }

  // ---------------------------------------------------------------- 数据
  attach(gid) {
    if (gid) this.ws.switchGraph(gid);
    const g = this.ws.graph();
    this.zoom = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, g.zoom || 1));
    this.cam = Array.isArray(g.cam) ? [g.cam[0] || 0, g.cam[1] || 0] : [0, 0];
    this.multi.clear();
    this.selectedFrame = null;
    this._drag = null;
    this.hideMarquee();
    this.hooks.onLinkSelect?.(null);
    this.selected = this.ws.note(this.ws.state.selected)?.graph === g.id ? this.ws.state.selected : null;
    this.selectedLink = null;
    this.query = this.ws.state.query || '';
    this.focusOnly = Boolean(this.ws.state.focus);
    this._repairOnBuild = true;
    this.rebuild();
  }

  rebuild({ layout = true } = {}) {
    const g = this.ws.graph();
    const stored = g.pos || {};
    const sizes = g.size || {};
    this.records.clear();
    this.needsFit = Object.keys(stored).length === 0;
    for (const note of this.ws.notesOf()) {
      const [w0, h0] = this.defaultSize(note);
      const hasSize = Array.isArray(sizes[note.id]);
      const w = hasSize ? Math.max(MIN_W, Math.min(MAX_W, sizes[note.id][0])) : w0;
      let h = hasSize ? Math.max(minHOf(note), Math.min(MAX_H, sizes[note.id][1])) : h0;
    // 折叠卡无论历史高度是多少，一律收成标题条
    if (note.hideBody && h > 40) h = 40;
      const p = Array.isArray(stored[note.id]) ? stored[note.id] : [0, 0];
      this.records.set(note.id, {
        note, x: p[0], y: p[1], w, h, explicit: hasSize,
      });
    }
    if (layout && this.needsFit && this.records.size) {
      this.seedSpiral();
      this.simulate(220);
      this.separate();
      this.persistPositions();
    } else if (layout && this._repairOnBuild && this.hasOverlaps()) {
      // 旧版本卡片更小，升级后按老坐标摆会互相压住：轻推一次并记下来。
      // 只在打开这张图时做一次，平时 rebuild（新建笔记等）不能因为"有重叠"就乱挪。
      this._repairOnBuild = false;
      this.separate();
      this.persistPositions();
    }
    this.render();
    // 相机是每张图各存一份的，attach 之后必须重新套用，否则 DOM 还停在上一次的变换上
    this.applyView();
    if (layout && this.needsFit) this.fit();
  }

  reload() {
    // 数据变了但视图不变：重建卡片尺寸（没手动拉伸过的跟着标题变）
    const g = this.ws.graph();
    const sizes = g.size || {};
    for (const [id, rec] of this.records) {
      const note = this.ws.note(id);
      if (!note) continue;
      rec.note = note;
      if (!rec.explicit && !Array.isArray(sizes[id])) {
        const [w, h] = this.defaultSize(note);
        rec.w = w; rec.h = h;
      }
    }
    this.render();
  }

  /** 默认尺寸：宽度按标题、高度按正文前几行（和 Obsidian 的文件卡观感一致） */
  defaultSize(note) {
    this._ctx.font = '600 14px "Segoe UI", "Microsoft YaHei UI", "Microsoft YaHei", sans-serif';
    const titleW = this._ctx.measureText(note.title || '未命名').width;
    const w = Math.max(MIN_W, Math.min(MAX_W, Math.round(titleW + 30 + 26)));
    this._ctx.font = '400 14px "Segoe UI", "Microsoft YaHei UI", "Microsoft YaHei", sans-serif';
    const inner = w - PAD * 2;
    let lines = 0;
    for (const plain of htmlLines(noteText(note.content))) {
      const words = plain;
      let line = '';
      for (const ch of words) {
        if (this._ctx.measureText(line + ch).width > inner) { lines += 1; line = ch; }
        else line += ch;
        if (lines >= DEFAULT_LINES) break;
      }
      if (line) lines += 1;
      if (lines >= DEFAULT_LINES) break;
    }
    lines = Math.max(1, Math.min(DEFAULT_LINES, lines));
    const h = HEADER_H + PAD * 2 + lines * LINE_H;
    return [w, Math.max(MIN_H, Math.round(h))];
  }

  positions() {
    const out = {};
    for (const [id, rec] of this.records) out[id] = [rec.x, rec.y];
    return out;
  }

  sizes() {
    const out = {};
    for (const [id, rec] of this.records) if (rec.explicit) out[id] = [rec.w, rec.h];
    return out;
  }

  persistPositions() {
    this.ws.setPositions(this.ws.graphId, this.positions());
    this.ws.setSizes(this.ws.graphId, this.sizes());
  }

  // ---------------------------------------------------------------- 渲染
  /** 画框层：永远在所有卡片下面 */
  renderFrames() {
    if (!this.framesEl) return;
    const list = this.ws.frames ? this.ws.frames() : [];
    this.framesEl.innerHTML = list.map((f) => {
      const sel = f.id === this.selectedFrame ? ' selected' : '';
      return `<div class="frame${sel}" data-frame="${f.id}"
        style="left:${f.x}px;top:${f.y}px;width:${f.w}px;height:${f.h}px;border-color:${f.border};background:${f.fill}">
        <div class="frame-handle" data-corner="se"></div>
      </div>`;
    }).join('');
  }

  /** 选中画框：卡片和连线都取消（互斥） */
  selectFrame(id) {
    this.clearSelection();
    this.selectedFrame = id;
    this.renderFrames();
  }

  frameById(id) {
    return (this.ws.frames ? this.ws.frames() : []).find((f) => f.id === id) || null;
  }

  frameAt(clientX, clientY) {
    const [lx, ly] = this.localPoint({ clientX, clientY });
    const [wx, wy] = this.toWorld(lx, ly);
    const list = (this.ws.frames ? this.ws.frames() : []).slice().reverse();
    for (const f of list) {
      if (wx >= f.x && wx <= f.x + f.w && wy >= f.y && wy <= f.y + f.h) return f;
    }
    return null;
  }

  render() {
    this.renderFrames();
    for (const rec of this.records.values()) {
      if (rec.note && rec.note.hideBody && rec.h > 40) rec.h = 40;
    }
    const html = [];
    const order = [...this.records.keys()].filter((id) => this.visible(this.records.get(id).note));
    order.sort((a, b) => (a === this.selected ? 1 : 0) - (b === this.selected ? 1 : 0));
    for (const id of order) html.push(this.cardHtml(this.records.get(id)));
    this.cardsEl.innerHTML = html.join('');
    this.renderEdges();
    this.renderEmpty();
    if (this.hooks.onView) this.hooks.onView();
  }

  cardHtml(rec) {
    const note = rec.note;
    const exists = (t) => Boolean(this.ws.findTitle(t, note.graph));
    const cls = ['card'];
    if (note.hideBody) cls.push('compact');
    if (note.color) cls.push('colored');
    if (note.id === this.selected || (this.multi && this.multi.has(note.id))) cls.push('selected');
    if (note.id === this.hover) cls.push('hover');
    if (!this.visible(note)) cls.push('dim');
    const style = [`--t-size:${note.titleSize || 14}px`, `--t-off:${note.titleOffset || 0}px`, 
      `left:${rec.x}px`, `top:${rec.y}px`, `width:${rec.w}px`, `height:${rec.h}px`,
      note.color ? `--c:${note.color}` : '',
    ].filter(Boolean).join(';');
    // 跳转按钮节点：一个圆角按钮，点了就切到目标图
    if (note.jumpTo) {
      const g = this.ws.graphs().find((x) => x.id === note.jumpTo);
      const label = escapeHtml((g && g.name) || '图已删除');
      return `<div class="card jump${note.id === this.selected ? ' selected' : ''}" data-id="${note.id}" style="${style}">
        <div class="card-inner"><span class="jump-pill">⤴ ${label}</span></div>
      </div>`;
    }
    const body = renderMarkdown(stripImageEmbeds(note.content), exists);
    return `<div class="${cls.join(' ')}" data-id="${note.id}" style="${style}">
      <div class="card-inner">
        <div class="card-head">${ICON}<span class="card-title">${escapeHtml(note.title || '未命名')}</span>${note.todo ? '<span class="card-mark" title="待办"></span>' : ''}</div>
        ${note.hideBody ? '' : `<div class="card-body">${body}</div>`}
      </div>
      <div class="handle" data-corner="nw"></div><div class="handle" data-corner="ne"></div>
      <div class="handle" data-corner="sw"></div><div class="handle" data-corner="se"></div>
      <div class="dot" data-side="n"></div><div class="dot" data-side="s"></div>
      <div class="dot" data-side="w"></div><div class="dot" data-side="e"></div>
    </div>`;
  }

  renderEmpty() {
    if (!this.emptyEl) return;
    if (this.records.size === 0 && !this.ws.frames().length && !this.query) {
      this.emptyEl.hidden = false;
    } else {
      this.emptyEl.hidden = true;
    }
  }

  /** 所有连线（属性连接 ∪ 正文链接） */
  allLinks() {
    const out = [];
    for (const [id, rec] of this.records) {
      if (!this.visible(rec.note)) continue;
      for (const [dst, link] of this.ws.outgoing(rec.note)) {
        if (!this.records.has(dst) || !this.visible(this.records.get(dst).note)) continue;
        out.push({ src: id, dst, link });
      }
    }
    return out;
  }

  renderEdges() {
    const paths = [];
    const hits = [];
    const ports = [];
    for (const { src, dst, link } of this.allLinks()) {
      const a = this.records.get(src);
      const b = this.records.get(dst);
      if (!a || !b) continue;
      const ra = { x: a.x, y: a.y, w: a.w, h: a.h };
      const rb = { x: b.x, y: b.y, w: b.w, h: b.h };
      // 接口是定死的：没有记录时按连接时的几何算一次并记下来，之后再怎么挪都不换边
      let sides = this.ws.getSides(src, dst);
      if (sides) sides = { from: this.normSide(sides.from), to: this.normSide(sides.to) };
      if (!sides) {
        const [from, to] = G.facingSides(ra, rb);
        sides = { from, to };
        this.ws.setSides(src, dst, sides);
      }
      const path = G.linkPath(ra, rb, link.shape, sides);
      const sel = this.selectedLink && this.selectedLink.src === src && this.selectedLink.dst === dst;
      const hov = this.hoverLink && this.hoverLink.src === src && this.hoverLink.dst === dst;
      const hideThis = this._hideEdge && this._hideEdge.src === src && this._hideEdge.dst === dst;
    const cls = ['edge', sel ? 'selected' : '', hov ? 'hover' : '', hideThis ? 'is-hidden' : ''].filter(Boolean).join(' ');
      const width = Math.max(1, Math.min(10, Number(link.width) || 4));
      const arrowSize = Math.max(4, Math.min(40, Number(link.arrowSize) || 14));
      const markerId = link.arrow === 'none' ? ''
        : ` marker-end="url(#${this.ensureMarker(sel ? 'sel' : 'normal', arrowSize)})"`;
      const strokeAttr = ` stroke-width="${width}"`;
      // 选中这条线时，把两端真正落在哪个"接口"画出来（换边时一眼能看见）
      if (sel) {
        [path.start, path.end].forEach((p, ei) => {
          ports.push(`<circle class="port" cx="${p[0]}" cy="${p[1]}" r="${10 / this.zoom}" data-end="${ei === 0 ? 'from' : 'to'}" />`);
        });
      }
      paths.push(`<path class="${cls}" d="${path.d}"${markerId}${strokeAttr} data-src="${src}" data-dst="${dst}"></path>`);
      hits.push(`<path class="hit" d="${path.d}" data-hitsrc="${src}" data-hitdst="${dst}"></path>`);
    }
    this.edgeLayer.innerHTML = paths.join('');
    // 端点小圆点放进最上面的命中层，否则会被 path.hit 盖住、点不到
    this.edgeHit.innerHTML = hits.join('') + ports.join('');
  }

  /** 箭头大小可以逐条调，所以按 (状态 + 尺寸) 动态建 marker */
  ensureMarker(kind, size) {
    const id = `arrow-${kind}-${size}`;
    if (this.root.querySelector(`#${id}`)) return id;
    const sel = kind === 'sel';
    const color = sel ? '#a882ff' : '#5a5a5a';
    const m = document.createElementNS('http://www.w3.org/2000/svg', 'marker');
    m.setAttribute('id', id);
    m.setAttribute('viewBox', '0 0 10 10');
    // viewBox 是 0..10，箭头尖在 (9,5)：refX/refY 用常量，箭头永远钉在线头上
    m.setAttribute('refX', '9');
    m.setAttribute('refY', '5');
    m.setAttribute('markerWidth', String(size));
    m.setAttribute('markerHeight', String(size));
    m.setAttribute('markerUnits', 'userSpaceOnUse');
    m.setAttribute('orient', 'auto-start-reverse');
    m.innerHTML = `<path d="M0,0.6 L9,5 L0,9.4 z" fill="${color}"></path>`;
    const defs = this.root.querySelector('defs') || this.root.querySelector('svg defs');
    if (defs) defs.appendChild(m);
    return id;
  }

  /** 尺寸变了：把涉及这张卡片的连线接口解冻，下次渲染会按新几何重新对准 */
  repinAround(id) {
    for (const note of this.ws.notesOf()) {
      for (const link of note.links || []) {
        if (note.id === id || link.id === id) this.ws.clearSides(note.id, link.id);
      }
    }
  }

  /** 拖拽时只更新受影响的几何，不做整树重建 */
  updateCardPosition(id) {
    const rec = this.records.get(id);
    const el = this.cardsEl.querySelector(`.card[data-id="${id}"]`);
    if (!rec || !el) return;
    el.style.left = `${rec.x}px`;
    el.style.top = `${rec.y}px`;
  }

  updateCardSize(id) {
    const rec = this.records.get(id);
    const el = this.cardsEl.querySelector(`.card[data-id="${id}"]`);
    if (!rec || !el) return;
    el.style.width = `${rec.w}px`;
    el.style.height = `${rec.h}px`;
  }

  // ---------------------------------------------------------------- 选择
  // 仅允许操作当前图实际可见的卡片，防止搜索或切图后误删。
  selectedIds() {
    const ids = this.multi.size ? [...this.multi] : [this.selected];
    return ids.filter(id => {
      const note = this.ws.note(id);
      return note && note.graph === this.ws.graphId && this.visible(note);
    });
  }

  selectGroup(ids) {
    if (this.selectedFrame) { this.selectedFrame = null; this.renderFrames(); }
    this.multi = new Set(ids);
    this.selected = ids.at(-1) || null;
    this.ws.graph().selected = this.ws.state.selected = this.selected;
    this.selectedLink = null;
    this.hooks.onLinkSelect?.(null);
    this.ws.markDirty(null);
    this.paintSelection();
    this.hooks.onSelect?.(this.selected);
    this.hooks.onView?.();
  }

  select(id, { scroll = false } = {}) {
    if (this.selectedFrame) { this.selectedFrame = null; this.renderFrames(); }
    if (this.multi.size) { this.multi.clear(); }
    if (this.selected === id && !this.selectedLink) { this.paintSelection(); return; }
    const hadLink = Boolean(this.selectedLink);
    this.selected = id;
    this.selectedLink = null;
    if (hadLink && this.hooks.onLinkSelect) this.hooks.onLinkSelect(null);
    const g = this.ws.graph();
    if (g) g.selected = id;
    this.ws.state.selected = id;
    this.ws.markDirty(null);
    this.paintSelection();
    if (this.hooks.onSelect) this.hooks.onSelect(id);
  }

  /** 点空白：取消选中（笔记和连线都取消），右栏回到"还没选中笔记" */
  clearSelection() {
    if (this.multi.size) this.multi.clear();
    if (this.selected === null && !this.selectedLink) { this.paintSelection(); return; }
    this.selected = null;
    this.selectedLink = null;
    this.hoverLink = null;
    this.hooks.onLinkSelect?.(null);
    const g = this.ws.graph();
    if (g) g.selected = null;
    this.ws.state.selected = null;
    this.ws.markDirty(null);
    this.paintSelection();
    if (this.hooks.onSelect) this.hooks.onSelect(null);
  }

  paintSelection() {
    for (const el of this.cardsEl.querySelectorAll('.card')) {
      const on = el.dataset.id === this.selected || this.multi.has(el.dataset.id);
      el.classList.toggle('selected', on);
    }
    for (const el of this.cardsEl.querySelectorAll('.card')) {
      el.classList.toggle('dim', !this.visible(this.records.get(el.dataset.id).note));
    }
    this.renderEdges();
  }

  paintHover() {
    for (const el of this.cardsEl.querySelectorAll('.card')) {
      el.classList.toggle('hover', el.dataset.id === this.hover);
    }
  }

  /** 只让"离鼠标最近的那一个圆点"出现（超过阈值就四个都不显示） */
  paintDotNear(cx, cy) {
    for (const d of this.cardsEl.querySelectorAll('.dot.near')) d.classList.remove('near');
    const card = this.hover ? this.cardsEl.querySelector('.card[data-id="' + this.hover + '"]') : null;
    if (!card || cx == null) return;
    const r = card.getBoundingClientRect();
    const pts = {
      n: [r.left + r.width / 2, r.top],
      s: [r.left + r.width / 2, r.bottom],
      w: [r.left, r.top + r.height / 2],
      e: [r.right, r.top + r.height / 2],
    };
    let best = null;
    let bestD = Infinity;
    for (const [side, [x, y]] of Object.entries(pts)) {
      const d = Math.hypot(cx - x, cy - y);
      if (d < bestD) { bestD = d; best = side; }
    }
    const LIMIT = 34;
    if (best && bestD <= LIMIT) {
      const dot = card.querySelector('.dot[data-side="' + best + '"]');
      if (dot) dot.classList.add('near');
    }
  }

  hasOverlaps() {
    const recs = [...this.records.values()];
    for (let i = 0; i < recs.length; i += 1) {
      for (let j = i + 1; j < recs.length; j += 1) {
        const a = recs[i];
        const b = recs[j];
        const ox = (a.w + b.w) / 2 - Math.abs(a.x + a.w / 2 - (b.x + b.w / 2));
        const oy = (a.h + b.h) / 2 - Math.abs(a.y + a.h / 2 - (b.y + b.h / 2));
        if (ox > 2 && oy > 2) return true;
      }
    }
    return false;
  }

  // ---------------------------------------------------------------- 布局
  seedSpiral() {
    const degree = new Map();
    for (const [id, rec] of this.records) degree.set(id, this.ws.outgoing(rec.note).size);
    const order = [...this.records.keys()].sort((a, b) =>
      (degree.get(b) - degree.get(a)) || (a < b ? -1 : 1));
    const step = 118;
    order.forEach((id, i) => {
      const rec = this.records.get(id);
      const angle = i * 1.35;
      const radius = step * Math.sqrt(i + 0.6);
      rec.x = Math.cos(angle) * radius;
      rec.y = Math.sin(angle) * radius;
    });
  }

  simulate(iterations = 220) {
    const ids = [...this.records.keys()];
    if (!ids.length) return;
    const idx = new Map(ids.map((id, i) => [id, i]));
    const links = [];
    for (const [id, rec] of this.records) {
      for (const dst of this.ws.outgoing(rec.note).keys()) {
        if (idx.has(dst) && idx.get(id) < idx.get(dst)) links.push([idx.get(id), idx.get(dst)]);
      }
    }
    const REPEL = 90000, SPRING = 0.05, REST = 260, GRAVITY = 0.048, STEP = 0.55;
    const pos = ids.map((id) => [this.records.get(id).x, this.records.get(id).y]);
    const size = ids.map((id) => [this.records.get(id).w, this.records.get(id).h]);
    const n = ids.length;
    for (let it = 0; it < iterations; it += 1) {
      const fx = new Array(n).fill(0);
      const fy = new Array(n).fill(0);
      for (let i = 0; i < n; i += 1) {
        for (let j = i + 1; j < n; j += 1) {
          let dx = pos[i][0] - pos[j][0];
          let dy = pos[i][1] - pos[j][1];
          let d2 = dx * dx + dy * dy;
          if (d2 < 1e-6) { dx = 1; dy = 1; d2 = 2; }
          const d = Math.sqrt(d2);
          const f = REPEL / Math.max(d2, 1e-3) / d;
          fx[i] += dx * f; fy[i] += dy * f;
          fx[j] -= dx * f; fy[j] -= dy * f;
        }
      }
      for (const [i, j] of links) {
        const dx = pos[j][0] - pos[i][0];
        const dy = pos[j][1] - pos[i][1];
        const d = Math.max(1, Math.hypot(dx, dy));
        const f = SPRING * (d - REST) / d;
        fx[i] += dx * f; fy[i] += dy * f;
        fx[j] -= dx * f; fy[j] -= dy * f;
      }
      for (let i = 0; i < n; i += 1) {
        fx[i] -= pos[i][0] * GRAVITY;
        fy[i] -= pos[i][1] * GRAVITY;
        pos[i][0] += Math.max(-90, Math.min(90, fx[i] * STEP));
        pos[i][1] += Math.max(-90, Math.min(90, fy[i] * STEP));
      }
      for (let i = 0; i < n; i += 1) {
        for (let j = i + 1; j < n; j += 1) {
          const w = (size[i][0] + size[j][0]) / 2 + 40 - Math.abs(pos[i][0] + size[i][0] / 2 - (pos[j][0] + size[j][0] / 2));
          const h = (size[i][1] + size[j][1]) / 2 + 40 - Math.abs(pos[i][1] + size[i][1] / 2 - (pos[j][1] + size[j][1] / 2));
          if (w <= 0 || h <= 0) continue;
          if (w < h) {
            const push = (w / 2 + 0.5) * (pos[i][0] < pos[j][0] ? 1 : -1);
            pos[i][0] -= push; pos[j][0] += push;
          } else {
            const push = (h / 2 + 0.5) * (pos[i][1] < pos[j][1] ? 1 : -1);
            pos[i][1] -= push; pos[j][1] += push;
          }
        }
      }
    }
    ids.forEach((id, i) => {
      const rec = this.records.get(id);
      rec.x = Math.round(pos[i][0] * 100) / 100;
      rec.y = Math.round(pos[i][1] * 100) / 100;
    });
  }

  separate() {
    const ids = [...this.records.keys()];
    for (let round = 0; round < 120; round += 1) {
      let moved = false;
      for (let i = 0; i < ids.length; i += 1) {
        for (let j = i + 1; j < ids.length; j += 1) {
          const a = this.records.get(ids[i]);
          const b = this.records.get(ids[j]);
          const ox = (a.w + b.w) / 2 + 24 - Math.abs(a.x + a.w / 2 - (b.x + b.w / 2));
          const oy = (a.h + b.h) / 2 + 24 - Math.abs(a.y + a.h / 2 - (b.y + b.h / 2));
          if (ox <= 0 || oy <= 0) continue;
          moved = true;
          if (ox < oy) {
            const push = ox / 2;
            if (a.x < b.x) { a.x -= push; b.x += push; } else { a.x += push; b.x -= push; }
          } else {
            const push = oy / 2;
            if (a.y < b.y) { a.y -= push; b.y += push; } else { a.y += push; b.y -= push; }
          }
        }
      }
      if (!moved) break;
    }
  }

  arrange(randomize = false) {
    if (!this.records.size) return;
    if (randomize) {
      for (const rec of this.records.values()) {
        rec.x = (Math.random() - 0.5) * 900;
        rec.y = (Math.random() - 0.5) * 640;
      }
    } else {
      this.seedSpiral();
    }
    this.simulate(260);
    this.separate();
    this.persistPositions();
    this.render();
    this.fit();
  }

  // ---------------------------------------------------------------- 吸附
  snap(id, x, y, w, h) {
    const tol = SNAP_PX / this.zoom;
    const xs = [], ys = [];
    for (const [other, rec] of this.records) {
      if (other === id) continue;
      xs.push(rec.x, rec.x + rec.w / 2, rec.x + rec.w);
      ys.push(rec.y, rec.y + rec.h / 2, rec.y + rec.h);
    }
    let dx = 0, gx = null, bx = tol + 1e-9;
    for (const target of xs) {
      for (const mine of [x, x + w / 2, x + w]) {
        const d = target - mine;
        if (Math.abs(d) <= bx) { bx = Math.abs(d); dx = d; gx = target; }
      }
    }
    let dy = 0, gy = null, by = tol + 1e-9;
    for (const target of ys) {
      for (const mine of [y, y + h / 2, y + h]) {
        const d = target - mine;
        if (Math.abs(d) <= by) { by = Math.abs(d); dy = d; gy = target; }
      }
    }
    this._guides = [];
    if (gx !== null) this._guides.push(['x', gx]);
    if (gy !== null) this._guides.push(['y', gy]);
    return [x + dx, y + dy];
  }

  drawGuides() {
    this.root.querySelectorAll('.guide').forEach((el) => el.remove());
    for (const [axis, coord] of this._guides) {
      const el = document.createElement('div');
      el.className = 'guide ' + (axis === 'x' ? 'v' : 'h');
      const [sx, sy] = this.toScreen(axis === 'x' ? [coord, 0] : [0, coord]);
      if (axis === 'x') el.style.left = `${sx}px`; else el.style.top = `${sy}px`;
      this.root.appendChild(el);
    }
  }

  clearGuides() {
    this._guides = [];
    this.root.querySelectorAll('.guide').forEach((el) => el.remove());
  }

  // ---------------------------------------------------------------- 命中测试
  hitCard(clientX, clientY, pad = 0) {
    const r = this.canvasRect;
    const [wx, wy] = this.toWorld(clientX - r.left, clientY - r.top);
    const ids = [...this.records.keys()].reverse();
    for (const id of ids) {
      const rec = this.records.get(id);
      if (!this.visible(rec.note)) continue;
      if (wx >= rec.x - pad && wx <= rec.x + rec.w + pad &&
          wy >= rec.y - pad && wy <= rec.y + rec.h + pad) return id;
    }
    return null;
  }

  // ---------------------------------------------------------------- 事件
  _bind() {
    this.root.addEventListener('pointerdown', (e) => this.onPointerDown(e));
    // 右键菜单关掉 / 用户点了别处之后，把"右键提示"的清掉
    document.addEventListener('pointerdown', () => this.clearContextCard(), true);
    // 记住鼠标最后落在画布的哪一点：Ctrl+N 新建的笔记就出现在那儿
    this.root.addEventListener('pointermove', (e) => {
      this._lastPoint = this.localPoint(e);
    });
    window.addEventListener('pointermove', (e) => this.onPointerMove(e));
    window.addEventListener('pointerup', (e) => this.onPointerUp(e));
    this.root.addEventListener('wheel', (e) => this.onWheel(e), { passive: false });
    this.root.addEventListener('dblclick', (e) => this.onDoubleClick(e));
    this.root.addEventListener('contextmenu', (e) => this.onContextMenu(e));
    this.root.addEventListener('pointerover', (e) => this.onHover(e));
    // pointerover 只在进入元素时触发一次；圆点"跟着鼠标走"要靠 pointermove
    this.root.addEventListener('pointermove', (e) => {
      if (this._drag) return;
      const card = e.target.closest ? e.target.closest('.card') : null;
      if (card) this.hover = card.dataset.id;
      this.paintDotNear(e.clientX, e.clientY);
    });
    this.root.addEventListener('pointerleave', () => {
      if (this.hover) { this.hover = null; this.paintHover(); }
      this._lastPoint = null;   // 鼠标离开画布后，"光标位置"就不作数了
    });
  }

  onHover(e) {
    if (this._drag) return;
    const card = e.target.closest('.card');
    const id = card ? card.dataset.id : null;
    if (id !== this.hover) {
      this.hover = id;
      this.paintHover();
    }
    this.paintDotNear(e.clientX, e.clientY);
  }

  onPointerDown(e) {
    if (e.button === 2) return;
    if (e.button === 1) {
      // 中键：平移画布（左键已经改成画框多选）
      e.preventDefault();
      this._drag = {
        kind: 'pan', startX: e.clientX, startY: e.clientY,
        camX: this.cam[0], camY: this.cam[1], moved: false,
      };
      this.root.classList.add('panning');
      this._capture(e);
      return;
    }
    const t = e.target;
    // 画框：按住右下角改大小，按住框体移动（它在卡片下面，先判它）
    const frameHandle = t.closest && t.closest('.frame-handle');
    const frameEl = t.closest && t.closest('.frame');
    if (frameHandle && frameEl) {
      const f = this.frameById(frameEl.dataset.frame);
      if (f) {
        e.preventDefault();
        this.selectFrame(f.id);
        this.root.focus();
        this._drag = { kind: 'frameResize', id: f.id, startX: e.clientX, startY: e.clientY, fw: f.w, fh: f.h, moved: false };
        this._capture(e);
        return;
      }
    }
    if (frameEl) {
      const f = this.frameById(frameEl.dataset.frame);
      if (f) {
        e.preventDefault();
        this.selectFrame(f.id);
        this.root.focus();
        this._drag = { kind: 'frameMove', id: f.id, startX: e.clientX, startY: e.clientY, fx: f.x, fy: f.y, moved: false };
        this._capture(e);
        return;
      }
    }
    // 画布上浮着的控件（缩放条 / 左下工具条 / 卡片工具条）自己处理点击；
    // 以前这里会把它们当成"空白处按下"，接着 setPointerCapture 抢走指针，
    // 结果按钮的 click 永远不来 —— 表现就是"缩放条点了没反应"。
    if (t.closest && t.closest('.pill, .toolbar, .node-toolbar')) return;
    // 选中连线后，按在两端小圆点上 → 拖着重定这一端的落点
    const port = t.closest && t.closest('circle.port');
    if (port && this.selectedLink) {
      e.preventDefault();
      const d = this.selectedLink;
      this._drag = {
        kind: 'repin', end: port.dataset.end, link: { src: d.src, dst: d.dst },
        startX: e.clientX, startY: e.clientY, moved: false,
      };
      try { this.root.setPointerCapture(e.pointerId); } catch { /* ignore */ }
      return;
    }
    const handle = t.closest('.handle');
    const dot = t.closest('.dot');
    const cardEl = t.closest('.card');
    const hit = t.closest('path.hit');

    if (handle && this.selected) {
      const rec = this.records.get(this.selected);
      this._drag = {
        kind: 'resize', id: this.selected, corner: handle.dataset.corner,
        startX: e.clientX, startY: e.clientY, x: rec.x, y: rec.y, w: rec.w, h: rec.h,
        moved: false,
      };
      this._capture(e);
      e.preventDefault();
      return;
    }
    if (dot) {
      const card = dot.closest('.card');
      const id = card.dataset.id;
      const rec = this.records.get(id);
      const side = this.normSide(dot.dataset.side);
      // 已选中某条连线，且按的正是它某一端的接口 → 拖着换落点
      const sel = this.selectedLink;
      if (sel && (id === sel.src || id === sel.dst)) {
        const end = id === sel.src ? 'from' : 'to';
        const sidesNow = this.ws.getSides(sel.src, sel.dst) || {};
        const cur = end === 'from' ? sidesNow.from : sidesNow.to;
        if (!cur || cur === side) {
          this._drag = {
            kind: 'repin', end, link: { src: sel.src, dst: sel.dst },
            startX: e.clientX, startY: e.clientY, moved: false,
          };
          this._capture(e);
          e.preventDefault();
          return;
        }
      }
      const anchor = G.anchor({ x: rec.x, y: rec.y, w: rec.w, h: rec.h }, side);
      this._drag = { kind: 'link', src: id, side, start: this.toScreen(anchor) };
      this.hideEdgeFrom(id, side);
      this.showPreviewLine(this.toScreen(anchor), this.localPoint(e));
      this._capture(e);
      e.preventDefault();
      return;
    }
    if (hit) {
      this.multi.clear();
      if (this.selectedFrame) { this.selectedFrame = null; this.renderFrames(); }
      // 线和卡片不能同时选中
      if (this.selected !== null) {
        this.selected = null;
        const g0 = this.ws.graph();
        if (g0) g0.selected = null;
        this.ws.state.selected = null;
        this.paintSelection();
        if (this.hooks.onSelect) this.hooks.onSelect(null);   // 让卡片工具条收起
      }
      this.selectedLink = { src: hit.dataset.hitsrc, dst: hit.dataset.hitdst };
      this.renderEdges();
      this.root.focus();
      if (this.hooks.onLinkSelect) {
        this.hooks.onLinkSelect(this.selectedLink, e.clientX, e.clientY);
      }
      e.preventDefault();
      return;
    }
    if (cardEl) {
      const id = cardEl.dataset.id;
      // 自己识别双击（pointerdown 里 preventDefault 之后，浏览器不一定再发 dblclick）
      const now = Date.now();
      if (!e.ctrlKey && !e.metaKey && !e.shiftKey && this._lastTap && this._lastTap.id === id && now - this._lastTap.t < 350) {
        this._lastTap = null;
        this.select(id);
        this.fitWidthToTitle(id);
        if (this.hooks.onOpen) this.hooks.onOpen(id);
        e.preventDefault();
        return;
      }
      this._lastTap = { id, t: now };
      if (e.ctrlKey || e.metaKey || e.shiftKey) {
        this.root.focus();
        this._lastTap = null;
        const group = new Set(this.selectedIds());
        if (group.has(id)) group.delete(id);
        else group.add(id);
        this.selectGroup([...group]);
        e.preventDefault();
        return;
      }
      const rec = this.records.get(id);
      const [lx, ly] = this.localPoint(e);
      const [wx, wy] = this.toWorld(lx, ly);
      // 点卡片就把键盘焦点收回画布：笔记那边会据此自动切回预览
      this.root.focus();
      // 点在"多选里已有的卡片"上：保留多选，直接整体拖
      if (!(this.multi.size && this.multi.has(id)) && this.selected !== id) this.select(id);
      const group = this.multi.size && this.multi.has(id) ? [...this.multi] : null;
      this._drag = {
        kind: 'move', id, startX: e.clientX, startY: e.clientY,
        x: rec.x, y: rec.y, w: rec.w, h: rec.h, moved: false,
        group: group ? group.map((gid) => {
          const r2 = this.records.get(gid);
          return r2 ? { id: gid, x: r2.x, y: r2.y } : null;
        }).filter(Boolean) : null,
      };
      this._capture(e);
      e.preventDefault();
      return;
    }
    // 点到空白：画框的选中也一起清掉
    if (this.selectedFrame) { this.selectedFrame = null; this.renderFrames(); }
    // 空白处左键：按当前工具决定是"画框选取"还是"拖动画布"
    if (this.tool === 'pan') {
      this._drag = {
        kind: 'pan', startX: e.clientX, startY: e.clientY,
        camX: this.cam[0], camY: this.cam[1], moved: false,
      };
      this.root.classList.add('panning');
      this._capture(e);
      this.root.focus();
      e.preventDefault();
      return;
    }
    this._drag = {
      kind: 'marquee', startX: e.clientX, startY: e.clientY, moved: false,
      additive: e.shiftKey || e.ctrlKey || e.metaKey,
      base: new Set(this.selectedIds()),
    };
    this._capture(e);
    this.root.focus();
    e.preventDefault();
  }

  onPointerMove(e) {
    if (!this._drag) return;
    const d = this._drag;
    if (d.kind === 'frameMove' || d.kind === 'frameResize') {
      const f = this.frameById(d.id);
      if (!f) return;
      const dx = (e.clientX - d.startX) / this.zoom;
      const dy = (e.clientY - d.startY) / this.zoom;
      if (!d.moved && Math.abs(dx) + Math.abs(dy) <= 1) return;
      if (!d.moved) this.hooks.onBeforeChange?.();
      d.moved = true;
      if (d.kind === 'frameMove') {
        this.ws.setFrame(d.id, { x: Math.round(d.fx + dx), y: Math.round(d.fy + dy) });
      } else {
        this.ws.setFrame(d.id, {
          w: Math.max(80, Math.round(d.fw + dx)),
          h: Math.max(60, Math.round(d.fh + dy)),
        });
      }
      this.renderFrames();
      return;
    }
    if (d.kind === 'marquee') {
      const r = this.canvasRect;
      const x1 = Math.min(d.startX, e.clientX) - r.left;
      const y1 = Math.min(d.startY, e.clientY) - r.top;
      const x2 = Math.max(d.startX, e.clientX) - r.left;
      const y2 = Math.max(d.startY, e.clientY) - r.top;
      if (Math.abs(e.clientX - d.startX) > 3 || Math.abs(e.clientY - d.startY) > 3) d.moved = true;
      this.showMarquee(x1, y1, x2 - x1, y2 - y1);
      const hits = new Set();
      for (const [id, rec] of this.records) {
        if (!this.visible(rec.note)) continue;
        const sr = this.screenRectOf(id);
        if (!sr) continue;
        if (sr.x < x2 && sr.x + sr.w > x1 && sr.y < y2 && sr.y + sr.h > y1) hits.add(id);
      }
      this.multi = new Set([...(d.additive ? d.base : []), ...hits]);
      this.paintSelection();
      return;
    }
    if (d.kind === 'pan') {
      if (Math.hypot(e.clientX - d.startX, e.clientY - d.startY) > 3) d.moved = true;
      this.cam[0] = d.camX + (e.clientX - d.startX) / this.zoom;
      this.cam[1] = d.camY + (e.clientY - d.startY) / this.zoom;
      this.applyView();
      return;
    }
    if (d.kind === 'move') {
      // 拖动卡片时先把卡片工具条收起来，松手后再按新位置放回去
      this.root.classList.add('card-dragging');
      const dx = (e.clientX - d.startX) / this.zoom;
      const dy = (e.clientY - d.startY) / this.zoom;
      const rec = this.records.get(d.id);
      const [x, y] = this.snap(d.id, d.x + dx, d.y + dy, rec.w, rec.h);
      if (!d.moved && this.hooks.onBeforeChange) this.hooks.onBeforeChange();
      rec.x = Math.round(x * 100) / 100;
      rec.y = Math.round(y * 100) / 100;
      if (d.group) {
        for (const item of d.group) {
          if (item.id === d.id) continue;
          const r2 = this.records.get(item.id);
          if (!r2) continue;
          r2.x = Math.round((item.x + dx) * 100) / 100;
          r2.y = Math.round((item.y + dy) * 100) / 100;
          this.updateCardPosition(item.id);
        }
      }
      d.moved = true;
      this.updateCardPosition(d.id);
      this.renderEdges();
      this.drawGuides();
      return;
    }
    if (d.kind === 'resize') {
      // 尺寸变了，原来的"接口"可能已经对着空气 → 让相关连线按新几何重新对准
      this.repinAround && this.repinAround(d.id);
      const dx = (e.clientX - d.startX) / this.zoom;
      const dy = (e.clientY - d.startY) / this.zoom;
      const rec = this.records.get(d.id);
      if (!d.moved && this.hooks.onBeforeChange) this.hooks.onBeforeChange();
      d.moved = true;
      let { x, y, w, h } = d;
      if (d.corner.includes('e')) w = Math.max(MIN_W, Math.min(MAX_W, d.w + dx));
      if (d.corner.includes('s')) h = Math.max(minHOf(rec.note), Math.min(MAX_H, d.h + dy));
      if (d.corner.includes('w')) {
        const nw = Math.max(MIN_W, Math.min(MAX_W, d.w - dx));
        x = d.x + (d.w - nw); w = nw;
      }
      if (d.corner.includes('n')) {
        const nh = Math.max(minHOf(rec.note), Math.min(MAX_H, d.h - dy));
        y = d.y + (d.h - nh); h = nh;
      }
      rec.x = Math.round(x * 100) / 100; rec.y = Math.round(y * 100) / 100;
      rec.w = Math.round(w * 100) / 100; rec.h = Math.round(h * 100) / 100;
      rec.explicit = true;
      this.updateCardPosition(d.id);
      this.updateCardSize(d.id);
      this.renderEdges();
      return;
    }
    if (d.kind === 'repin') {
      const target = this.hitCard(e.clientX, e.clientY);
      const other = d.end === 'from' ? d.link.dst : d.link.src;
      // 预览线：从固定不动的那一端连到鼠标
      const sides = this.ws.getSides(d.link.src, d.link.dst) || {};
      const fixedId = d.end === 'from' ? d.link.dst : d.link.src;
      const fixedSide = d.end === 'from' ? sides.to : sides.from;
      const fr = this.records.get(fixedId);
      if (fr) {
        const anchor = G.anchor({ x: fr.x, y: fr.y, w: fr.w, h: fr.h }, fixedSide || 'left');
        this.showPreviewLine(this.toScreen(anchor), this.localPoint(e));
      }
      this.hover = target && target !== other ? target : null;
      this.paintHover();
      if (this.hover) this.showTargetPort(this.hover, other, e.clientX, e.clientY);
      else this.showTargetPort(null, other);
      return;
    }
    if (d.kind === 'link') {
      const srcRec = this.records.get(d.src);
      const anchor = this.toScreen(G.anchor(srcRec, d.side));
      const over = this.hitCard(e.clientX, e.clientY);
      this.hover = over && over !== d.src ? over : null;
      this.paintHover();
      const targetRec = this.hover ? this.records.get(this.hover) : null;
      if (targetRec) {
        // 悬停在目标卡上：预览线吸附到"四个点里离鼠标最近的那个"
        const side = this.sideAtPoint(targetRec, e.clientX, e.clientY)
          || G.facingSides(srcRec, targetRec)[1];
        this.showPreviewLine(anchor, this.toScreen(G.anchor(targetRec, side)));
      } else {
        this.showPreviewLine(anchor, this.localPoint(e));
      }
      this.showTargetPort(this.hover, d.src, e.clientX, e.clientY);
      return;
    }
  }

  onPointerUp(e) {
    const d = this._drag;
    this._drag = null;
    this.root.classList.remove('card-dragging');
    if (d && d.kind === 'link') this.showHiddenEdge();
    this.root.classList.remove('panning');
    this.clearGuides();
    this.hidePreviewLine();
    this.hideTargetPort();
    if (!d) return;
    if (d.kind === 'marquee') {
      this.hideMarquee();
      if (!d.moved) this.clearSelection();
      else this.selectGroup([...this.multi]);
      return;
    }
    if (d.kind === 'pan') {
      this.persistView();
      // 只点不拖：把选中取消掉（拖动平移时保留选中）
      if (!d.moved) this.clearSelection();
    }
    // 跳转按钮节点：点一下（不拖）就切到目标图
    if (d.kind === 'move' && !d.moved) {
      const jn = this.ws.note(d.id);
      if (jn && jn.jumpTo) {
        this.select(d.id);
        if (this.hooks.onJumpGraph) this.hooks.onJumpGraph(jn.jumpTo);
        return;
      }
    }
    // 多选状态下"点一下不拖"某张卡片 → 收成只选这一张
    if (d.kind === 'move' && !d.moved && this.multi.size && this.multi.has(d.id)) {
      this.multi.clear();
      this.selected = d.id;
      this.ws.graph().selected = this.ws.state.selected = d.id;
      this.ws.markDirty(null);
      this.paintSelection();
      if (this.hooks.onSelect) this.hooks.onSelect(d.id);
      if (this.hooks.onView) this.hooks.onView();
      return;
    }
    if (d.kind === 'move' && d.moved) {
      this.persistPositions();
      this.ws.markDirty(null);
      this.renderEdges();
      if (this.hooks.onNodeMoved) this.hooks.onNodeMoved(d.id);
    }
    if (d.kind === 'resize') {
      this.persistPositions();
      this.ws.markDirty(null);
      this.renderEdges();
      if (this.hooks.onResize) this.hooks.onResize(d.id);
    }
    if (d.kind === 'link') {
      const target = this.hitCard(e.clientX, e.clientY);
      this.hover = null;
      this.paintHover();
      if (target && target !== d.src && this.hooks.onLinkDrop) {
        const toSide = this.sideAtPoint(this.records.get(target), e.clientX, e.clientY);
        this.hooks.onLinkDrop(d.src, target, d.side, toSide);
      }
    }
    // 重定落点：松手时落在哪张卡片的哪条边
    if (d.kind === 'repin') {
      this.hover = null;
      this.paintHover();
      const target = this.hitCard(e.clientX, e.clientY);
      const other = d.end === 'from' ? d.link.dst : d.link.src;
      if (target && target !== other && this.hooks.onLinkRepin) {
        const side = this.sideAtPoint(this.records.get(target), e.clientX, e.clientY);
        this.hooks.onLinkRepin(d.link, d.end, target, side);
      }
    }
  }

  onWheel(e) {
    if (e.ctrlKey) return; // Ctrl+滚轮 = 右栏字号，交给 app
    e.preventDefault();
    const r = this.canvasRect;
    const anchor = [e.clientX - r.left, e.clientY - r.top];
    const factor = Math.pow(1.1, e.deltaY > 0 ? -1 : 1);
    this.zoomBy(factor, anchor);
  }

  onDoubleClick(e) {
    if (e.target.closest('.handle') || e.target.closest('.dot')) return;
    const card = e.target.closest('.card');
    if (!card) return;
    const id = card.dataset.id;
    this.select(id);
    // 双击：把卡片宽度收到"刚好放下标题"，同时照旧把焦点交给笔记
    this.fitWidthToTitle(id);
    if (this.hooks.onOpen) this.hooks.onOpen(id);
  }

  /** 宽度自适应标题长度（双击卡片触发） */
  fitWidthToTitle(id) {
    const rec = this.records.get(id);
    const el = this.cardsEl.querySelector(`.card[data-id="${id}"] .card-title`);
    if (!rec || !el) return;
    const text = (rec.note && rec.note.title) || '未命名';
    // 用同样的字体量一遍文字宽度
    const span = document.createElement('span');
    const cs = getComputedStyle(el);
    span.textContent = text;
    span.style.cssText = 'position:absolute;left:-9999px;top:0;white-space:nowrap;visibility:hidden;'
      + `font:${cs.font};letter-spacing:${cs.letterSpacing}`;
    document.body.appendChild(span);
    const textW = Math.ceil(span.getBoundingClientRect().width);
    span.remove();
    const padding = 10 * 2;   // .card-head 左右内边距
    const icon = 11 + 7;      // 图标 + 间距
    const extra = 16;   // 右边多留一点空隙，别贴着边框
    const next = Math.round(Math.max(MIN_W, Math.min(MAX_W, textW + padding + icon + 2 + extra)));
    if (Math.abs(next - rec.w) < 1) return;
    if (this.hooks.onBeforeChange) this.hooks.onBeforeChange();
    rec.w = next;
    rec.explicit = true;
    this.updateCardSize(id);
    this.renderEdges();
    this.persistPositions();
    this.ws.markDirty(null);
  }

  /** 右键时把落点那张卡片淡淡标一下（只是提示，不是"选中"） */
  markContextCard(id) {
    this._ctxCard = id || null;
    this.paintContextCard();
  }

  clearContextCard() {
    if (!this._ctxCard) return;
    this._ctxCard = null;
    this.paintContextCard();
  }

  paintContextCard() {
    for (const el of this.cardsEl.querySelectorAll('.card')) {
      el.classList.toggle('ctx', el.dataset.id === this._ctxCard);
    }
  }

  /**
   * 右键：**只弹菜单，不改变当前选中的笔记**。
   * 菜单里的操作针对右键的那一张卡片（payload 带 id），选中的笔记和右栏都保持原样。
   */
  onContextMenu(e) {
    e.preventDefault();
    const card = e.target.closest('.card');
    if (card) {
      this.markContextCard(card.dataset.id);
      if (this.hooks.onContext) this.hooks.onContext('node', card.dataset.id, e.clientX, e.clientY);
      return;
    }
    const frameEl = e.target.closest('.frame');
    if (frameEl) {
      this.selectFrame(frameEl.dataset.frame);
      if (this.hooks.onContext) this.hooks.onContext('frame', frameEl.dataset.frame, e.clientX, e.clientY);
      return;
    }
    const hit = e.target.closest('path.hit');
    if (hit) {
      this.selectedLink = { src: hit.dataset.hitsrc, dst: hit.dataset.hitdst };
      this.renderEdges();
      if (this.hooks.onContext) {
        this.hooks.onContext('link', this.selectedLink, e.clientX, e.clientY);
      }
      return;
    }
    // 落点被工具条 / 手柄 / 浮层接走了？按坐标找回那张卡片，同样只弹菜单
    const id = this.hitCard(e.clientX, e.clientY);
    if (id) {
      this.markContextCard(id);
      if (this.hooks.onContext) this.hooks.onContext('node', id, e.clientX, e.clientY);
      return;
    }
    const [lx, ly] = this.localPoint(e);
    const [wx, wy] = this.toWorld(lx, ly);
    if (this.hooks.onContext) this.hooks.onContext('canvas', [wx, wy], e.clientX, e.clientY);
  }

  // ---------------------------------------------------------------- 预览线
  showPreviewLine(from, toLocal) {
    if (!this._previewEl) {
      this._previewEl = document.createElement('div');
      this._previewEl.className = 'preview-line';
      this.root.appendChild(this._previewEl);
    }
    const r = this.canvasRect;
    const x1 = from[0], y1 = from[1];
    const x2 = toLocal[0], y2 = toLocal[1];
    const len = Math.hypot(x2 - x1, y2 - y1);
    const ang = Math.atan2(y2 - y1, x2 - x1);
    this._previewEl.style.width = `${len}px`;
    this._previewEl.style.transform = `translate(${x1}px, ${y1}px) rotate(${ang}rad)`;
  }

  hidePreviewLine() {
    if (this._previewEl) { this._previewEl.remove(); this._previewEl = null; }
  }

  /** 拖新连线时，在目标卡片"将要连接的那个接口"上亮一个点 */
  showTargetPort(targetId, srcId, cx, cy) {
    if (!targetId || !this.records.has(targetId) || !this.records.has(srcId)) {
      if (this._portDot) { this._portDot.remove(); this._portDot = null; }
      for (const el of this.cardsEl.querySelectorAll('.card')) {
        el.querySelectorAll('.dot.near').forEach((d) => d.classList.remove('near'));
      }
      return;
    }
    const rt = this.records.get(targetId);
    const rs = this.records.get(srcId);
    // 鼠标在卡片上时，按鼠标最近的边；否则用"面向源卡片"的那条边
    const autoSide = G.facingSides(
      { x: rt.x, y: rt.y, w: rt.w, h: rt.h },
      { x: rs.x, y: rs.y, w: rs.w, h: rs.h },
    )[0];
    // 鼠标给出的边优先；鼠标在卡片中间给不出边时，退回"面向源卡片"的那条
    // 目标端 = 四个点里离鼠标最近的那个（鼠标在卡片中间时退回面向边）
    const side = (cx != null && cy != null && this.sideAtPoint(rt, cx, cy)) || autoSide;
    // 只显示"离鼠标最近"的那一个落点（跟普通悬停一致），不整排点亮
    for (const el of this.cardsEl.querySelectorAll('.card')) {
      const want = el.dataset.id === targetId;
      el.querySelectorAll('.dot').forEach((d) => {
        d.classList.toggle('near', want && this.normSide(d.dataset.side) === side);
      });
    }
    const [lx, ly] = this.toScreen(G.anchor({ x: rt.x, y: rt.y, w: rt.w, h: rt.h }, side));
    if (!this._portDot) {
      this._portDot = document.createElement('div');
      this._portDot.className = 'preview-dot';
      this.root.appendChild(this._portDot);
    }
    this._portDot.style.left = `${lx}px`;
    this._portDot.style.top = `${ly}px`;
  }

  hideTargetPort() {
    if (this._portDot) { this._portDot.remove(); this._portDot = null; }
  }

  /** 鼠标位置离哪条边最近，就用哪个接口（屏幕坐标） */
  sideAtPoint(rec, clientX, clientY) {
    // 传进来的是 client 坐标，screenRectOf 用的是画布内坐标，先换算
    const cr = this.canvasRect || this.root.getBoundingClientRect();
    const x = clientX - cr.left;
    const y = clientY - cr.top;
    const r = this.screenRectOf(rec.note ? rec.note.id : rec.id) || null;
    const box = r || { x: rec.x, y: rec.y, w: rec.w * this.zoom, h: rec.h * this.zoom };
    const pts = {
      top: [box.x + box.w / 2, box.y],
      bottom: [box.x + box.w / 2, box.y + box.h],
      left: [box.x, box.y + box.h / 2],
      right: [box.x + box.w, box.y + box.h / 2],
    };
    let best = 'left';
    let bestD = Infinity;
    for (const [side, [px, py]] of Object.entries(pts)) {
      const d = Math.hypot(x - px, y - py);
      if (d < bestD) { bestD = d; best = side; }
    }
    return best;   // 永远是四个点里离鼠标最近的那个
  }

  /** 拉新线期间先把已有连线藏起来，只留预览线 */
  /** 只隐藏"从这条边引出的那一条旧连线"（拉新线时） */
  hideEdgeFrom(srcId, side) {
    const sides = (l) => this.ws.getSides(srcId, l.id) || {};
    const link = (this.ws.note(srcId)?.links || []).find((l) => (sides(l).from || '') === side);
    this._hideEdge = link ? { src: srcId, dst: link.id } : null;
    if (this._hideEdge) this.renderEdges();
  }

  showHiddenEdge() {
    if (!this._hideEdge) return;
    this._hideEdge = null;
    this.renderEdges();
  }

  showEdgesAfterConnect() {
    this.edgeLayer.style.opacity = '';
    this.edgeHit.style.display = '';
  }

  showMarquee(x, y, w, h) {
    if (!this._marqueeEl) {
      this._marqueeEl = document.createElement('div');
      this._marqueeEl.className = 'marquee';
      this.root.appendChild(this._marqueeEl);
    }
    const el = this._marqueeEl;
    el.style.display = 'block';
    el.style.left = x + 'px';
    el.style.top = y + 'px';
    el.style.width = Math.max(1, w) + 'px';
    el.style.height = Math.max(1, h) + 'px';
  }

  hideMarquee() {
    if (this._marqueeEl) this._marqueeEl.style.display = 'none';
  }

  screenRectOf(id) {
    const rec = this.records.get(id);
    if (!rec) return null;
    const [sx, sy] = this.toScreen([rec.x, rec.y]);
    return { x: sx, y: sy, w: rec.w * this.zoom, h: rec.h * this.zoom };
  }
}

function escapeHtml(text) {
  return String(text == null ? '' : text)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** 估算高度用：把 Markdown 压成若干纯文本行 */
function htmlLines(md) {
  const out = [];
  for (const raw of String(md || '').split('\n')) {
    let line = raw.trim();
    if (!line || line.startsWith('```')) continue;
    line = line.replace(/^#{1,6}\s+/, '').replace(/^(>\s*)+/, '')
      .replace(/^[-*+]\s+\[[ xX]\]\s*/, '').replace(/^(?:[-*+]|\d+[.)])\s+/, '')
      .replace(/\[\[([^\[\]\n]{1,80})\]\]/g, '$1')
      .replace(/(^|\s)#[0-9A-Za-z_\u4e00-\u9fa5-]{1,30}/g, '')
      .replace(/\*\*([^*]+)\*\*/g, '$1').replace(/\*([^*]+)\*/g, '$1')
      .replace(/~~([^~]+)~~/g, '$1').replace(/`([^`]+)`/g, '$1');
    if (line.trim()) out.push(line);
    if (out.length > 8) break;
  }
  return out;
}
