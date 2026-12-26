'use strict';
/**
 * 数据层：笔记 / 图 / 工作区状态的读写、自动备份、旧数据迁移。
 *
 * 数据目录：
 *   %LOCALAPPDATA%\TuyuNotes\data\
 *     notes\<id>.json
 *     app.json
 *     image\
 *     backups\backup-YYYYMMDD-HHMMSS.json
 *
 * 写入一律「临时文件 + rename」，不会写一半断电留下坏文件。
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const KEEP_BACKUPS = 30;
const BACKUP_INTERVAL = 120; // 秒

function nowMs() {
  return Date.now();
}

function newId(prefix) {
  return prefix + String(Math.floor(Math.random() * 1e12));
}

function defaultDataDir() {
  const base = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  return path.join(base, 'TuyuNotes', 'data');
}

/** 更名前的数据目录：首次启动时复制到 TuyuNotes，旧目录保留。 */
function legacyDefaultDataDir() {
  const base = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  return path.join(base, 'ForYouNotes', 'data');
}

function readText(file) {
  try { return fs.readFileSync(file, 'utf8'); }
  catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

class Store {
  constructor(dataDir) {
    this.dataDir = path.resolve(dataDir || defaultDataDir());
    this.notesDir = path.join(this.dataDir, 'notes');
    this.backupsDir = path.join(this.dataDir, 'backups');
    // 图片统一放在整个笔记库下的 image 目录（界面里不显示这个路径）
    this.imageDir = path.join(this.dataDir, 'image');
    this.statePath = path.join(this.dataDir, 'app.json');
    this._known = new Map();
    this._stateText = null;
    this._unreadable = [];
    this._lastSig = '';
    this._lastTs = 0;
  }

  ensureDirs() {
    for (const dir of [this.dataDir, this.notesDir, this.backupsDir, this.imageDir]) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  // ---------------------------------------------------------------- 读
  load() {
    this.ensureDirs();
    this._stateText = readText(this.statePath);
    const state = this._stateText === null ? {} : JSON.parse(this._stateText);
    const notes = {};
    this._known.clear();
    this._unreadable = [];
    for (const name of fs.readdirSync(this.notesDir)) {
      if (!name.endsWith('.json')) continue;
      try {
        const raw = readText(path.join(this.notesDir, name));
        const data = JSON.parse(raw);
        if (!data?.id || data.id + '.json' !== name) throw new Error('笔记文件名与 ID 不符');
        notes[data.id] = normalizeNote(data);
        this._known.set(name, raw);
      } catch (_err) {
        // 未读入的文件不属于本次编辑，不能从缺失的记录推断用户要删除它。
        this._unreadable.push(name);
      }
    }
    const normalized = normalizeState(state, notes);
    return { state: normalized, notes, unreadable: [...this._unreadable] };
  }

  // ---------------------------------------------------------------- 写
  _atomicWrite(file, text) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = path.join(path.dirname(file), '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2));
    fs.writeFileSync(tmp, text, 'utf8');
    fs.renameSync(tmp, file);
  }

  saveNote(note) {
    this.ensureDirs();
    const name = note.id + '.json';
    const text = JSON.stringify(note, null, 2);
    this._atomicWrite(path.join(this.notesDir, name), text);
    this._known.set(name, text);
  }

  saveState(state) {
    this.ensureDirs();
    const text = JSON.stringify(state, null, 2);
    this._atomicWrite(this.statePath, text);
    this._stateText = text;
  }

  // 只删除本实例成功读取过的文件。先检查完整批次，避免旧窗口部分覆盖新内容。
  saveAll(state, notes) {
    this.ensureDirs();
    const live = new Map(Object.values(notes).map(n => [n.id + '.json', n]));
    if (readText(this.statePath) !== this._stateText) {
      throw new Error('工作区已被其他程序修改，已停止覆盖。请先备份当前内容。');
    }
    for (const name of new Set([...this._known.keys(), ...live.keys()])) {
      const file = path.join(this.notesDir, name);
      if (readText(file) !== (this._known.get(name) ?? null)) {
        throw new Error('笔记文件已在外部更改，已停止覆盖：' + name);
      }
    }
    for (const [name, note] of live) {
      if (JSON.stringify(note, null, 2) !== this._known.get(name)) this.saveNote(note);
    }
    this.saveState(state);
    for (const name of this._known.keys()) {
      if (live.has(name)) continue;
      fs.unlinkSync(path.join(this.notesDir, name));
      this._known.delete(name);
    }
  }

  deleteNoteFile(id) {
    fs.unlinkSync(path.join(this.notesDir, id + '.json'));
    this._known.delete(id + '.json');
  }

  // ---------------------------------------------------------------- 图片
  /** 存一张图到 data/image/，返回文件名（笔记里只记文件名，不记路径） */
  saveImage(buffer, ext = 'png') {
    this.ensureDirs();
    const safeExt = String(ext || 'png').toLowerCase().replace(/[^a-z0-9]/g, '') || 'png';
    const name = `img-${nowMs().toString(36)}-${crypto.randomBytes(3).toString('hex')}.${safeExt}`;
    fs.writeFileSync(path.join(this.imageDir, name), Buffer.from(buffer));
    return name;
  }

  /** 只允许读 image 目录里的普通文件名，杜绝 ../ 之类的路径穿越 */
  imagePath(name) {
    const base = path.basename(String(name || ''));
    if (!base || base !== String(name) || base.startsWith('.')) return null;
    const file = path.join(this.imageDir, base);
    if (!file.startsWith(this.imageDir + path.sep)) return null;
    return fs.existsSync(file) ? file : null;
  }

  listImages() {
    this.ensureDirs();
    try {
      return fs.readdirSync(this.imageDir).filter((n) => !n.startsWith('.')
        && fs.statSync(path.join(this.imageDir, n)).isFile());
    } catch (_e) {
      return [];
    }
  }

  /** 清掉没有被任何笔记引用的图片；返回 { removed, kept } */
  pruneImages(notes) {
    if (this._unreadable.length || fs.readdirSync(this.notesDir).some(name =>
      name.endsWith('.json') && !this._known.has(name))) {
      throw new Error('有笔记未加载，已取消图片清理');
    }
    const used = new Set();
    for (const note of Object.values(notes || {})) {
      const text = String(note?.content || '').replace(/<!--fyn-(?:split|expand):([^>]+)-->/g, (_, raw) => {
        // 中线块和展开块存的是 URI 编码的 JSON，必须先还原引用。
        const data = JSON.parse(decodeURIComponent(raw));
        return [data.left, data.right, data.head, data.body]
          .flatMap(part => [part?.inline, part?.src]).join('\n');
      });
      for (const m of text.matchAll(/!\[\[([^\[\]\n]{1,200})\]\]|!\[[^\]\n]*\]\(([^)\n]{1,400})\)/g)) {
        const raw = (m[1] || m[2] || '').trim();
        const base = raw.split(/[\\/]/).pop();
        if (base) used.add(base);
      }
    }
    let removed = 0;
    let kept = 0;
    for (const name of this.listImages()) {
      if (used.has(name)) { kept += 1; continue; }
      try { fs.unlinkSync(path.join(this.imageDir, name)); removed += 1; } catch (_e) { /* ignore */ }
    }
    return { removed, kept };
  }

  // ---------------------------------------------------------------- 备份
  signature(state, notes) {
    const payload = JSON.stringify({
      state,
      notes: Object.values(notes).sort((a, b) => (a.id < b.id ? -1 : 1)),
    });
    return crypto.createHash('sha1').update(payload).digest('hex');
  }

  backup(state, notes, reason = 'auto', force = false) {
    this.ensureDirs();
    const sig = this.signature(state, notes);
    const now = nowMs();
    if (!force) {
      if (sig === this._lastSig) return null;
      if (this._lastTs && now / 1000 - this._lastTs < BACKUP_INTERVAL) return null;
    }
    const stamp = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const name = `backup-${stamp.getFullYear()}${pad(stamp.getMonth() + 1)}${pad(stamp.getDate())}` +
      `-${pad(stamp.getHours())}${pad(stamp.getMinutes())}${pad(stamp.getSeconds())}.json`;
    const file = path.join(this.backupsDir, name);
    const payload = {
      saved: now,
      reason,
      state,
      notes: Object.values(notes).sort((a, b) => (a.created || 0) - (b.created || 0)),
    };
    this._atomicWrite(file, JSON.stringify(payload, null, 2));
    this._lastSig = sig;
    this._lastTs = now / 1000;
    this._prune();
    return file;
  }

  _prune() {
    let names = [];
    try {
      names = fs.readdirSync(this.backupsDir)
        .filter((n) => n.startsWith('backup-') && n.endsWith('.json')).sort();
    } catch (_e) { return; }
    for (const name of names.slice(0, Math.max(0, names.length - KEEP_BACKUPS))) {
      try { fs.unlinkSync(path.join(this.backupsDir, name)); } catch (_e) { /* ignore */ }
    }
  }

  backups() {
    try {
      return fs.readdirSync(this.backupsDir)
        .filter((n) => n.startsWith('backup-') && n.endsWith('.json')).sort()
        .map((n) => path.join(this.backupsDir, n));
    } catch (_e) { return []; }
  }

  // ---------------------------------------------------------------- 迁移
  /** 旧版把数据放在程序目录 data\：只在用户目录还空着时复制一次，旧目录不删。 */
  migrateLegacy(legacyDir) {
    if (!legacyDir) return false;
    const legacyNotes = path.join(legacyDir, 'notes');
    if (!fs.existsSync(legacyNotes)) return false;
    const hasOwn = fs.existsSync(this.notesDir) &&
      fs.readdirSync(this.notesDir).some((n) => n.endsWith('.json'));
    if (hasOwn || fs.existsSync(this.statePath)) return false;
    this.ensureDirs();
    let copied = 0;
    for (const name of fs.readdirSync(legacyNotes)) {
      if (!name.endsWith('.json')) continue;
      try {
        fs.copyFileSync(path.join(legacyNotes, name), path.join(this.notesDir, name));
        copied += 1;
      } catch (_e) { /* ignore */ }
    }
    const legacyState = path.join(legacyDir, 'app.json');
    if (fs.existsSync(legacyState) && !fs.existsSync(this.statePath)) {
      try { fs.copyFileSync(legacyState, this.statePath); } catch (_e) { /* ignore */ }
    }
    // 图片和备份也一起搬，否则旧笔记里的 ![[图片]] 会变成空图
    for (const sub of ['image', 'backups']) {
      const from = path.join(legacyDir, sub);
      const to = path.join(this.dataDir, sub);
      if (!fs.existsSync(from)) continue;
      try {
        fs.mkdirSync(to, { recursive: true });
        for (const name of fs.readdirSync(from)) {
          const target = path.join(to, name);
          if (!fs.existsSync(target)) fs.copyFileSync(path.join(from, name), target);
        }
      } catch (_e) { /* ignore */ }
    }
    return copied > 0;
  }
}

// ---------------------------------------------------------------- 规范化
function normalizeNote(data) {
  const links = Array.isArray(data.links) ? data.links.map((raw) => {
    if (typeof raw === 'string') return { id: raw, shape: 'line', arrow: 'solid', width: 4, arrowSize: 14 };
    if (raw && raw.id) {
      return {
        id: raw.id,
        shape: raw.shape === 'curve' ? 'curve' : 'line',
      width: Math.max(1, Math.min(10, Number(raw.width) || 4)),
      arrowSize: Math.max(4, Math.min(40, Number(raw.arrowSize) || 14)),
        arrow: ['solid', 'hollow', 'none'].includes(raw.arrow) ? raw.arrow : 'solid',
      };
    }
    return null;
  }).filter(Boolean) : [];
  return {
    id: String(data.id),
    title: String(data.title || ''),
    content: String(data.content || ''),
    color: typeof data.color === 'string' ? data.color : '',
    todo: Boolean(data.todo),
    hideBody: Boolean(data.hideBody),
    jumpTo: String(data.jumpTo || ''),   // 跳转按钮节点：目标图 id     // 折叠正文：只显示标题
    titleSize: Math.max(10, Math.min(24, Number(data.titleSize) || 14)),   // 卡片标题字号
    titleOffset: Math.max(-12, Math.min(12, Number(data.titleOffset) || 0)), // 标题上下微调(px)
    prevH: Math.max(0, Number(data.prevH) || 0),   // 折叠前的高度，展开时还原
    created: Number(data.created) || nowMs(),
    updated: Number(data.updated) || nowMs(),
    graph: String(data.graph || ''),
    links,
  };
}

function normalizeState(state, notes) {
  const out = Object.assign({}, state || {});
  let graphs = Array.isArray(out.graphs) ? out.graphs.filter((g) => g && g.id) : [];
  graphs = graphs.map((g) => ({
    id: String(g.id),
    name: String(g.name || '知识体系图'),
    created: Number(g.created) || nowMs(),
    selected: g.selected || null,
    zoom: Number(g.zoom) || 1,
    cam: Array.isArray(g.cam) ? [Number(g.cam[0]) || 0, Number(g.cam[1]) || 0] : [0, 0],
    pos: g.pos && typeof g.pos === 'object' ? g.pos : {},
    size: g.size && typeof g.size === 'object' ? g.size : {},
    sides: g.sides && typeof g.sides === 'object' ? g.sides : {},
    last_note: g.last_note || null,
    frames: Array.isArray(g.frames) ? g.frames : [],
  }));
  if (!graphs.length) {
    graphs = [{
      id: newId('g'), name: '知识体系图', created: nowMs(),
      selected: null, zoom: 1, cam: [0, 0], pos: {}, size: {},
    }];
  }
  const known = new Set(graphs.map((g) => g.id));
  for (const note of Object.values(notes)) {
    if (!known.has(note.graph)) note.graph = graphs[0].id;
  }
  out.graphs = graphs;
  if (!known.has(out.graph_id)) out.graph_id = graphs[0].id;
  if (!notes[out.selected]) out.selected = null;
  if (!['edit', 'view'].includes(out.mode)) out.mode = 'edit';
  if (typeof out.query !== 'string') out.query = '';
  out.focus = Boolean(out.focus);
  out.zoom = Math.max(0.7, Math.min(2.4, Number(out.zoom) || 1));
  out.split = Math.min(0.78, Math.max(0.22, Number(out.split) || 0.5));
  return out;
}

module.exports = {
  Store, defaultDataDir, legacyDefaultDataDir, normalizeNote, normalizeState, newId, nowMs,
  KEEP_BACKUPS, BACKUP_INTERVAL,
};
