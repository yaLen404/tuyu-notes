import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store, normalizeState } from '../main/store.js';
import { Workspace, bodyTitles } from '../src/js/workspace.js';
import { blockToLines, noteText, parseBlocks } from '../src/js/markdown.js';

function library(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuyu-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  const { state, notes } = store.load();
  const ws = new Workspace(state, notes);
  return { dir, store, ws };
}

test('只移除明确删除的笔记，保留读失败的原文件及图片', t => {
  const { store, ws } = library(t);
  ws.createNote({ title: '待删除' });
  store.saveAll(ws.state, ws.notes);
  const bad = path.join(store.notesDir, 'bad.json');
  fs.writeFileSync(bad, '{"id":"bad",');
  const { state, unreadable } = store.load();
  assert.deepEqual(unreadable, ['bad.json']);
  store.saveAll(state, {});
  assert.deepEqual(fs.readdirSync(store.notesDir), ['bad.json']);
  assert.equal(fs.readFileSync(bad, 'utf8'), '{"id":"bad",');
  assert.throws(() => store.pruneImages({}), /未加载/);
});

test('旧实例不能覆盖另一个实例刚编辑的内容，也不能清掉新笔记', t => {
  const { store, ws, dir } = library(t);
  const a = ws.createNote({ title: '原有' });
  store.saveAll(ws.state, ws.notes);
  const old = new Store(dir);
  const stale = old.load();
  a.content = '新正文';
  const b = ws.createNote({ title: '新增' });
  store.saveAll(ws.state, ws.notes);
  assert.throws(() => old.saveAll(stale.state, stale.notes), /外部更改/);
  const { notes } = store.load();
  assert.equal(notes[a.id].content, '新正文');
  assert.ok(notes[b.id]);
});

test('其他实例只新增文件时，原实例保存仍保留新文件', t => {
  const { store, ws, dir } = library(t);
  store.saveAll(ws.state, ws.notes);
  const other = new Store(dir);
  other.saveNote(ws.createNote({ title: '另一个窗口新增' }));
  store.saveAll(ws.state, {});
  assert.equal(Object.keys(store.load().notes).length, 1);
});

for (const type of ['split', 'expand']) {
  test(type + ' 内的图文可搜索、重命名、断链，清理保留被引用的图片', t => {
    const { store, ws } = library(t);
    const image = store.saveImage([1]);
    store.saveImage([2]);
    const part = { type: 'p', inline: '正文 [[甲]] ![[' + image + ']]' };
    const code = { type: 'code', src: '[[甲]]' };
    const content = blockToLines({ type, left: part, right: code, head: part, body: code, open: false }).join('\n');
    const a = ws.createNote({ title: '甲' });
    const b = ws.createNote({ title: '乙', content });
    assert.match(noteText(b.content), /正文/);
    assert.equal(noteText(b.content, false).trim(), part.inline);
    assert.equal(ws.outgoing(b).size, 1);
    ws.renameNote(a.id, '新');
    const blocks = parseBlocks(b.content);
    assert.match(blocks[0].inline, /\[\[新\]\]/);
    assert.equal(blocks[1].src, '[[甲]]');
    ws.disconnect(b.id, a.id);
    assert.equal(ws.outgoing(b).size, 0);
    assert.match(parseBlocks(b.content)[0].inline, /正文 新 /);
    store.saveAll(ws.state, ws.notes);
    assert.deepEqual(store.pruneImages(ws.notes), { kept: 1, removed: 1 });
    assert.deepEqual(store.listImages(), [image]);
  });
}

test('撤销或重做画布操作均保留后续正文编辑', () => {
  const ws = new Workspace(normalizeState({}, {}), {});
  const a = ws.createNote();
  ws.pushUndo();
  a.color = 'blue';
  a.content = '已经保存的正文';
  ws.undo();
  assert.equal(ws.note(a.id).content, '已经保存的正文');
  ws.note(a.id).content += '，继续编辑';
  ws.redo();
  assert.equal(ws.note(a.id).content, '已经保存的正文，继续编辑');
  assert.equal(ws.note(a.id).color, 'blue');
});

test('断开连接会去掉全部真实链接，保留代码和图片，支持撤销重做', () => {
  const ws = new Workspace(normalizeState({}, {}), {});
  const literal = ['`[[甲]]`', '![[甲]]', '````js', '```', '[[甲]]', '````'].join('\n');
  const a = ws.createNote({ title: '甲' });
  const b = ws.createNote({ title: '乙', content: '[[甲]] [[甲]]\n' + literal });
  ws.addLink(b.id, a.id);
  assert.deepEqual(bodyTitles(literal), []);
  ws.pushUndo();
  ws.disconnect(b.id, a.id);
  assert.equal(b.content, '甲 甲\n' + literal);
  assert.equal(ws.outgoing(b).size, 0);
  ws.undo();
  assert.equal(ws.note(b.id).content, '[[甲]] [[甲]]\n' + literal);
  ws.redo();
  assert.equal(ws.note(b.id).content, '甲 甲\n' + literal);
});
