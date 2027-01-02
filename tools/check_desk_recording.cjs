/* node tools/check_desk_recording.cjs · 隔离数据库与录音界面，不需要麦克风或浏览器。 */
'use strict';
const fs = require('node:fs'), vm = require('node:vm'), assert = require('node:assert/strict');
const store = new Map(), State = {}, nodes = new Map(), noop = () => {};
let failSave = false;
const DB = {
  async get(table, id) {
    if (table === 'sessions') return { id, startedAt: id === 'old' ? 1 : 2 };
    return structuredClone(store.get(id));
  },
  async patch(table, id, fn) {
    if (failSave) throw Error('设备空间不足');
    const current = store.get(id);
    if (!current) return null;
    fn(current);
    return structuredClone(current);
  },
};
const { deskLive, linkDeskRecording } = vm.runInNewContext(
  fs.readFileSync(__dirname + '/../study.js', 'utf8') + '\n;({deskLive,linkDeskRecording})', {
    DB, State, Settings: { load: () => ({}) }, ICON: {}, liveUI: { attach: noop, status: noop },
    window: { addEventListener: noop }, document: { addEventListener: noop, hidden: true },
    clearInterval: noop, toast: noop, renderSide: noop, interpretationBar: () => '', esc: String, fmtTime: String, saidCount: s => s.segments.length,
    $(key) {
      if (!nodes.has(key)) nodes.set(key, { isConnected: true, style: { setProperty: noop } });
      return nodes.get(key);
    },
  });
async function stop(note, ownerId) {
  const el = { isConnected: true };
  State.live = { noteId: ownerId, stop: async () => ({ id: 'r', duration: 5, segments: [] }) };
  deskLive(note, null, el);
  await nodes.get('#dk-stop').onclick();
  assert.equal(State.live, null);
  assert.match(el.innerHTML, /href="#session-r"/);
  return el.innerHTML;
}
(async () => {
  const note = { id: 'n', board: { world: { strokes: [] } }, markdown: '旧正文', sessionIds: ['old'] };
  store.set('n', structuredClone(note));
  const world = note.board.world;
  note.markdown = '待存正文';
  world.strokes.push('录音前');
  await linkDeskRecording(note, 'r');
  world.strokes.push('录音中');
  assert.match(await stop(note, 'n'), /dk-recap/);
  world.strokes.push('录音后');
  assert.equal(note.board.world, world);
  assert.equal(note.board.world.strokes.length, 3);
  assert.equal(note.markdown, '待存正文');
  assert.deepEqual([...note.sessionIds], ['old', 'r']);
  assert.equal(note.sessionId, 'r');
  console.log('OK 工作台开始和停止录音保留画板引用、待存正文和已有录音');
  const next = { id: 'next', sessionIds: ['other'] };
  store.set('next', structuredClone(next));
  store.set('origin', { id: 'origin', title: '原笔记' });
  const page = await stop(next, 'origin');
  assert.match(page, /href="#desk-origin"/);
  assert.doesNotMatch(page, /dk-recap/);
  assert.equal(store.get('origin').sessionId, 'r');
  store.delete('origin');
  assert.match(await stop(next, 'origin'), /关联失败/);
  failSave = true;
  assert.match(await stop(next, 'next'), /关联失败/);
  assert.deepEqual(next.sessionIds, ['other']);
  assert.deepEqual(store.get('next').sessionIds, ['other']);
  console.log('OK 切换笔记后只关联原笔记，原笔记删除或写入失败仍能打开回放');
})().catch(e => { console.error(e); process.exitCode = 1; });
