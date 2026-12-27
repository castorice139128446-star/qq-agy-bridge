import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChatLessons } from '../src/chat-lessons.js';
import { RecentImages } from '../src/recent-images.js';
import { parseLearningDirectives as parse, parseResendDirective, parseSearchArtistDirective, parseSearchPageDirective,
  stripReplyDirectives } from '../src/directives.js';

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'qq-lessons-'));
  t.after(() => rmSync(dir, { force: true, recursive: true, maxRetries: 3 }));
  return dir;
}
const combo = '[[SAVE_COMBO: 开大,开斩 | sticker=img1 | order=text_first | text=斩]]';
const meme = '[[LEARN_MEME: ＡＢＣ | 那就开大 | scope=chat]]';
const event = '[[NOTE_EVENT: 维护 | 开服,版本 | 24h]]';
const user = { chatKey: 'group:123', userId: '34', owner: false, resolveSticker: (id) => id === 'img1' ? 'abcd1234' : null };
const owner = { ...user, userId: '99', owner: true };
const other = { ...user, userId: '88' };
const context = (lessons, key = user.chatKey, text = '') => lessons.context(key, text, () => true);

test('教学和图片控制行只在代码外执行，示例和畸形输入不触发', () => {
  const all = [combo, meme, event, '[[DELETE_COMBO: 开大]]', '[[FORGET_MEME: abc]]',
    '[[SEARCH_PAGE: -22 | next]]', '[[SEARCH_ARTIST: 23 | count=3]]', '[[RESEND_LAST_IMAGE]]'];
  for (const line of all) {
    assert.equal(stripReplyDirectives('正文\n' + line).trim(), '正文');
    assert.equal(stripReplyDirectives('前' + line + '后'), '前后');
    for (const code of ['~~~js\n' + line + '\n~~~', '\x60\n' + line + '\n\x60', '\x60\x60\x60\n' + line]) {
      assert.equal(stripReplyDirectives(code), code);
      assert.deepEqual(parse(code), {});
      for (const parser of [parseSearchPageDirective, parseSearchArtistDirective, parseResendDirective]) assert.equal(parser(code), null);
    }
    assert.deepEqual(parse('前文' + line), {});
  }
  assert.deepEqual(parseSearchPageDirective(all[5]), { msgId: '-22', targetPage: 'next' });
  assert.deepEqual(parseSearchPageDirective('[[SEARCH_PAGE: 1 | 3]]'), { msgId: '1', targetPage: 3 });
  assert.deepEqual(parseSearchArtistDirective(all[6]), { msgId: '23', count: 3 });
  assert.equal(parseResendDirective(all[7]), 1);
  assert.equal(parseResendDirective('[[RESEND_LAST_IMAGE: 5]]'), 5);
  for (const bad of ['[[RESEND_LAST_IMAGE: 6]]', '[[SEARCH_PAGE: 0 | prev]]', '[[SEARCH_PAGE: 1 | 0]]',
    '[[SEARCH_ARTIST: 42 | count=10]]', '[[SEARCH_ARTIST: 99999999999999999 | count=2]]']) {
    for (const parser of [parseSearchPageDirective, parseSearchArtistDirective, parseResendDirective]) assert.equal(parser(bad), null);
  }
  for (const bad of [combo.replace('斩]]', '斩'.repeat(81) + ']]'), combo.replace('开大', '1,2,3,4,5'),
    combo.replace('img1', '../bad'), meme.replace('chat', 'group:666'), meme.replace('那就开大', '[[REACT: 赞]]'),
    event.replace('24h', '-1h'), event.replace('维护', '秘密\u0000')]) assert.deepEqual(parse(bad), {});
  assert.equal(parse(event.replace('24h', '1h')).event.hours, 6);
  assert.equal(parse(event.replace('24h', '999h')).event.hours, 72);
  assert.equal(parse(event.replace(' | 24h', '')).event.hours, 48);
});

test('教学原子保存，重启后按会话、创建者和主人权限修改，梗规范化更新和事件到期', (t) => {
  const root = temp(t);
  let now = 10;
  const open = () => new ChatLessons(root, { now: () => now });
  const lessons = open();
  const batch = parse([combo, meme, event].join('\n'));
  assert(!lessons.apply(batch, { ...user, resolveSticker: () => null }));
  assert(lessons.apply(batch, user));
  for (const path of ['stickers/combos.json', 'memes.json', 'group-events.json']) {
    const file = join(root, path);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).length, 1);
    if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
  }
  const restored = open();
  assert.deepEqual(context(restored), { combos: ['开大,开斩 -> [先字后图] abcd1234 + 斩'],
    memes: [{ trigger: 'ＡＢＣ', reply: '那就开大' }], events: [{ title: '维护', keywords: ['开服', '版本'] }] });
  assert.deepEqual(context(restored, 'group:456'), { combos: [], memes: [], events: [] });
  const replacement = parse('[[LEARN_MEME: abc | 新梗 | scope=chat]]');
  assert(!restored.apply(replacement, other));
  assert(restored.apply(replacement, user));
  assert.deepEqual(context(restored).memes, [{ trigger: 'abc', reply: '新梗' }]);
  const forget = parse('[[FORGET_MEME: ABC]]');
  assert(!restored.apply(forget, other));
  assert(restored.apply(forget, user));
  const global = parse(meme.replace('chat', 'global'));
  assert(restored.apply(global, user));
  assert.equal(context(restored, 'private:123').memes.length, 1);
  assert(!restored.apply(parse('[[LEARN_MEME: abc | 篡改 | scope=global]]'), other));
  assert(!restored.apply(forget, other));
  assert(restored.apply(forget, owner));
  assert(restored.apply(parse('[[LEARN_MEME: 真的假的,zdjd | 回懂你意思]]'), other));
  assert.equal(context(restored, 'group:456', 'zdjd').memes[0].trigger, '真的假的,zdjd');
  assert(!restored.apply(parse('[[FORGET_MEME: zdjd]]'), user));
  assert(restored.apply(parse('[[FORGET_MEME: zdjd]]'), other));
  assert.deepEqual(context(restored, 'group:456').memes, []);
  assert(!restored.apply(parse(event), { ...owner, chatKey: 'private:34' }));
  const remove = parse('[[DELETE_COMBO: ' + restored.combos.rows[0].id + ']]');
  assert(!restored.apply(remove, other));
  assert(!restored.apply(remove, { ...owner, chatKey: 'group:456' }));
  assert(restored.apply(remove, owner));
  assert(restored.apply(parse(combo), user));
  assert(restored.apply(parse('[[DELETE_COMBO: 开斩]]'), user));
  now += 24 * 3600000;
  assert.deepEqual(context(open()), { combos: [], memes: [], events: [] });
  assert.deepEqual(JSON.parse(readFileSync(join(root, 'group-events.json'))), []);
  assert(!readdirSync(root).some((file) => file.endsWith('.tmp')));
});

test('词典和连招优先匹配 focus，限制条数，群事件各群最多十项且总计五十项', (t) => {
  const dir = temp(t);
  let now = 0;
  const lessons = new ChatLessons(dir, { now: () => now });
  for (let i = 0; i < 121; i++) {
    now++;
    assert.equal(lessons.apply(parse(meme.replace('ＡＢＣ', '梗' + i)), user), i < 120);
    if (i <= 60) assert.equal(lessons.apply(parse(combo.replace('开大,开斩', '招' + i)), user), i < 60);
  }
  const data = context(lessons, user.chatKey, '梗0 招0');
  assert.equal(data.memes.length, 12);
  assert.equal(data.memes[0].trigger, '梗0');
  assert.equal(data.combos.length, 12);
  assert.match(data.combos[0], /^招0/u);
  for (let i = 0; i < 55; i++) {
    const chatKey = 'group:' + (1 + Math.floor(i / 11));
    assert(lessons.apply(parse(event.replace('维护', '活动' + i)), { ...user, chatKey }));
  }
  assert.equal(context(lessons, 'group:1').events.length, 10);
  assert.equal(lessons.events.rows.length, 50);
  assert(!lessons.apply(parse(event), user));
});

test('损坏文件和外部目录链接不可写入，非法记录不能进入提示', (t) => {
  const root = temp(t), outside = temp(t);
  symlinkSync(outside, join(root, 'stickers'), process.platform === 'win32' ? 'junction' : 'dir');
  writeFileSync(join(root, 'memes.json'), '{broken');
  writeFileSync(join(root, 'group-events.json'), JSON.stringify([null, {}, { ...parse(event).event, chatKey: user.chatKey }]));
  const lessons = new ChatLessons(root, { log: { warn() {} } });
  assert(!lessons.apply(parse(combo), user));
  assert(!lessons.apply(parse(meme), user));
  assert.deepEqual(context(lessons).events, []);
  assert.deepEqual(readdirSync(outside), []);
  assert.equal(readFileSync(join(root, 'memes.json'), 'utf8'), '{broken');
});

test('补发缓存仅保留最近五十个会话各五张，按序号校验文件类型、摘要、撤回和期限', async (t) => {
  const dir = temp(t);
  let now = 100;
  const open = () => new RecentImages(dir, { now: () => now });
  const ring = open();
  mkdirSync(join(dir, 'generated-images'));
  const path = 'generated-images/abc.png';
  const bytes = Buffer.from('89504e470d0a1a0a0102', 'hex');
  writeFileSync(join(dir, path), bytes);
  const md5 = createHash('md5').update(bytes).digest('hex');
  const add = (n, id) => ring.add('group:' + n, { id: String(id), kind: 'generated', path, md5, description: '画' });
  for (let i = 1; i <= 51; i++) assert(add(i, 1));
  for (let i = 2; i <= 6; i++) assert(add(51, i));
  const restored = open();
  const get = (n, index) => restored.get('group:' + n, index, () => true);
  assert.equal(await get(1, 1), null);
  assert.equal((await get(51, 5)).id, '2');
  assert.equal(await get(51, 6), null);
  assert.equal(await restored.get('group:51', 1, () => false), null);
  writeFileSync(join(dir, path), Buffer.concat([bytes, bytes]));
  assert.equal(await get(51, 1), null);
  writeFileSync(join(dir, path), bytes);
  const image = await get(51, 1);
  assert(image.exists());
  now += 30 * 60000;
  assert(!image.exists());
  assert.equal(await get(51, 1), null);
});

test('主人教的全局梗永久置顶不被 12 条上限挤出或群友局部梗覆盖，主人常驻备忘全会话必带且仅主人可改', (t) => {
  const dir = temp(t);
  let now = 100;
  const lessons = new ChatLessons(dir, { now: () => now });
  const ownerCtx = { chatKey: 'private:99', userId: '99', owner: true };
  const friendCtx = { chatKey: 'group:123', userId: '34', owner: false };

  // 1) 主人私聊教 3 条全局梗
  for (const [trig, rep] of [['67,6767', '回 Six seven!!'], ['魔', '直接回魔'], ['彳亍', '回彳亍']]) {
    now += 10;
    assert(lessons.apply(parse(`[[LEARN_MEME: ${trig} | ${rep} | scope=global]]`), ownerCtx));
  }
  // 2) 群友后来又教了 15 条新梗，甚至在群 123 用同触发词“魔”教了 scope=chat 局部梗
  for (let i = 0; i < 15; i++) {
    now += 10;
    assert(lessons.apply(parse(`[[LEARN_MEME: 群梗${i} | 回群梗${i} | scope=global]]`), friendCtx));
  }
  now += 10;
  assert(lessons.apply(parse('[[LEARN_MEME: 魔 | 群友瞎改版本 | scope=chat]]'), friendCtx));

  // 在群 123 拉上下文（传入 ownerIds: ['99']）：主人 3 条全局梗全部置顶保留，不会被 12 条挤出，也不会被群友局部梗遮蔽
  const ctx = lessons.context('group:123', '随便水群', () => true, { ownerIds: ['99'] });
  assert.equal(ctx.memes.length, 15);
  assert.deepEqual(ctx.memes.slice(0, 3).map((m) => m.trigger), ['彳亍', '魔', '67,6767']);
  assert(ctx.memes.some((m) => m.trigger === '魔' && m.reply === '直接回魔'));
  assert.equal(ctx.ownerNotes, undefined);

  // 3) 主人常驻备忘 NOTE_OWNER / FORGET_OWNER_NOTE：非主人拒写，主人写入后跨所有群和私聊常驻，支持去重与精确删除
  const addNote = parse('[[NOTE_OWNER: 群里玩梗要干脆利落别说教]]');
  assert.deepEqual(addNote.ownerNote, { op: 'NOTE_OWNER', text: '群里玩梗要干脆利落别说教' });
  assert.equal(stripReplyDirectives('收到啦\n[[NOTE_OWNER: 群里玩梗要干脆利落别说教]]').trim(), '收到啦');
  assert.equal(lessons.apply(addNote, friendCtx), false);
  assert.equal(lessons.apply(addNote, ownerCtx), true);
  assert.equal(lessons.apply(addNote, ownerCtx), true);
  assert.equal(lessons.ownerNotes.rows.length, 1);
  assert.equal(lessons.apply(parse('[[NOTE_OWNER: 别人问起游戏动态时优先提鸣潮和星铁]]'), ownerCtx), true);

  const reopened = new ChatLessons(dir, { now: () => now });
  assert.deepEqual(reopened.context('group:999', '', () => true, { ownerIds: ['99'] }).ownerNotes, [
    '别人问起游戏动态时优先提鸣潮和星铁',
    '群里玩梗要干脆利落别说教',
  ]);
  assert.equal(reopened.apply(parse('[[FORGET_OWNER_NOTE: 玩梗]]'), friendCtx), false);
  assert.equal(reopened.apply(parse('[[FORGET_OWNER_NOTE: 玩梗]]'), ownerCtx), true);
  assert.deepEqual(reopened.context('private:88', '', () => true, { ownerIds: ['99'] }).ownerNotes, [
    '别人问起游戏动态时优先提鸣潮和星铁',
  ]);
});
