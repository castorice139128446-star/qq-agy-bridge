import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, truncateSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { replyBubbles } from '../src/brain/agy.js';
import { makeConfig } from '../src/config.js';
import { maxImageBytes, mediaDirectory, MediaService } from '../src/media.js';
import { parseSegments, SendQueue } from '../src/onebot.js';
import { parseStickerReply, StickerStore, stripStickerDirectives } from '../src/stickers.js';
import { importStickerPack } from '../scripts/import-sticker-pack.mjs';

const quiet = { warn() {} };
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAACgAAAA8CAIAAACb22+3AAAAXklEQVR4nO3NMQGAMADEwBL/nmF+A+lAzsA977mDS+8p1uBVq1iDV61iDV61ijV41SrW4FWrWINXrWINXrWKNXjVKtbgVatYg1etYg1etYo1eNUq1uBVq1iDV52fxx8CngF3dwtkDQAAAABJRU5ErkJggg==', 'base64');
const gif = (id) => {
  const image = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
  image[13] = id;
  return image;
};

function temp(t) {
  const path = mkdtempSync(join(tmpdir(), 'qq-stickers-test-'));
  t.after(() => rmSync(path, { recursive: true, force: true, maxRetries: 4 }));
  return path;
}

function place(dir, extension, bytes) {
  const file = join(dir, randomUUID() + '.' + extension);
  writeFileSync(file, bytes);
  return file;
}

const byHandle = (file) => new Map([['img1', file]]);
const chat = 'group:444';

test('本轮图片用 img1 收藏，验证魔数、扩展名与来源，按 MD5 去重并持久化', (t) => {
  const root = temp(t);
  const media = mediaDirectory(root);
  const stickers = new StickerStore(root, { now: () => 123, log: quiet });
  const file = place(media, 'png', png);
  const originals = byHandle(file);
  const valid = { desc: '猫猫笑出声', tags: ['开心', '笑', '猫', '开心'] };
  assert.equal(stickers.collect('img2', originals, valid), null);
  assert.equal(stickers.collect('../img1', originals, valid), null);
  assert.equal(stickers.collect('img1', byHandle(place(root, 'png', png)), valid), null);
  assert.equal(stickers.collect('img1', byHandle(place(media, 'png', Buffer.from('not an image'))), valid), null);
  assert.equal(stickers.collect('img1', byHandle(place(media, 'gif', png)), valid), null);
  const saved = stickers.collect('img1', originals, valid);
  const md5 = createHash('md5').update(png).digest('hex');
  assert.deepEqual(saved, {
    id: md5.slice(0, 8), md5, file: md5 + '.png', desc: valid.desc,
    tags: ['开心', '笑', '猫'], useCount: 0, lastUsedAt: null, createdAt: 123,
  });
  assert.equal(stickers.collect('img1', byHandle(place(media, 'png', png)), { desc: '重复内容' }).id, saved.id);
  assert.equal(stickers.count(), 1);
  const dir = join(root, 'stickers');
  const images = join(dir, 'images');
  assert.deepEqual(readdirSync(images), [saved.file]);
  assert.deepEqual(readdirSync(dir).sort(), ['images', 'index.json']);
  assert(readFileSync(join(images, saved.file)).equals(png));
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8')).stickers, [saved]);
  const restarted = new StickerStore(root, { log: quiet });
  assert.deepEqual(restarted.selectCandidates('', 20, chat), [saved]);
  unlinkSync(join(images, saved.file));
  assert.equal(restarted.count(), 0);
  assert.deepEqual(restarted.selectCandidates('', 20, chat), []);
  assert.equal(restarted.acquire(saved.id, chat), null);
});

test('容量满时淘汰最久未用项，发送期间固定文件，按匹配选择且每个会话避开连发', (t) => {
  const root = temp(t);
  const media = mediaDirectory(root);
  let time = 1;
  const stickers = new StickerStore(root, { maxCount: 3, now: () => time++, log: quiet });
  const add = (id, desc, tags = []) => stickers.collect('img1', byHandle(place(media, 'gif', gif(id))), { desc, tags });
  const cat = add(20, '猫猫拍桌子', ['猫猫']);
  const dog = add(21, '小狗挥手');
  const toy = add(22, '兔子蹦蹦跳');
  stickers.markUsed(cat.id, chat);
  const party = add(23, '庆祝撒花', ['开心']);
  assert.equal(stickers.count(), 3);
  assert(!readdirSync(join(root, 'stickers', 'images')).includes(dog.file));
  assert.equal(stickers.selectCandidates('猫猫今天真逗', 1, 'private:444')[0].id, cat.id);
  assert.deepEqual(stickers.selectCandidates('猫猫今天真逗', 20, chat).map((entry) => entry.id), [toy.id, party.id]);
  const reopened = new StickerStore(root, { log: quiet });
  const repeat = reopened.acquire(cat.id, chat);
  assert.equal(repeat.md5, cat.md5);
  repeat.release();
  assert(!reopened.selectCandidates('猫猫', 20, chat).some(({ id }) => id === cat.id));
  stickers.markUsed(cat.id, 'private:999');
  const lease = stickers.acquire(toy.id, chat);
  assert(lease);
  try {
    const fresh = add(24, '摇尾巴');
    assert(fresh);
    assert(lease.exists());
    assert(!stickers.selectCandidates('').some((item) => item.id === party.id));
  } finally { lease.release(); }
  const one = new StickerStore(root, { maxCount: 1, now: () => time++, log: quiet });
  const original = one.collect('img1', byHandle(place(media, 'gif', gif(20))), { desc: '猫猫拍桌子' });
  assert.equal(original.md5, cat.md5);
  assert.deepEqual(one.selectCandidates('', 20, chat), []);
  assert.equal(one.selectCandidates('', 20, 'group:555')[0].md5, cat.md5);
});

test('跨会话降低最近三张表情的排名，保留情绪匹配与会话内连发排除', (t) => {
  const root = temp(t);
  const store = new StickerStore(root, { log: quiet });
  const add = (id, desc, tags) => store.importFile(place(root, 'gif', gif(id)), { desc, tags });
  const first = add(80, '拍桌大笑', ['哈哈']);
  const second = add(81, '捂脸大笑', ['哈哈']);
  const third = add(82, '趴桌大笑', ['哈哈']);
  const fourth = add(83, '歪头大笑', ['哈哈']);
  const sleepy = add(84, '困到闭眼', ['晚安']);
  const pick = (library, key, limit = 1) => library.selectCandidates('哈哈 拍桌 笑死', limit, key)[0];
  assert.equal(pick(store, chat).id, first.id);
  store.markUsed(first.id, chat, 100);
  assert.equal(pick(store, 'private:10001').id, second.id);
  store.markUsed(second.id, 'private:10001', 101);
  assert.equal(pick(store, 'private:10002').id, third.id);
  store.markUsed(third.id, 'private:10002', 102);
  const reopened = new StickerStore(root, { log: quiet });
  assert.equal(pick(reopened, 'private:10003', 24).id, fourth.id);
  assert(!reopened.selectCandidates('哈哈笑死', 24, chat).some(({ id }) => id === first.id));
  assert.equal(reopened.selectCandidates('晚安好困', 24, 'private:10003')[0].id, sleepy.id);
});

test('本地包预先校验路径和图片，MD5 合并旧索引时保留使用统计', (t) => {
  const root = temp(t);
  const pack = join(root, 'pack');
  mkdirSync(pack);
  const catalogPath = join(root, 'catalog.json');
  writeFileSync(join(pack, 'manifest.json'), '{"id":"test-pack"}');
  writeFileSync(join(pack, 'old.png'), png);
  writeFileSync(join(pack, 'duplicate.png'), png);
  writeFileSync(join(pack, 'new.gif'), gif(12));
  writeFileSync(join(pack, 'broken.png'), 'wrong signature');
  const valid = { desc: '晚安啦', tags: ['晚安', '困'] };
  const catalog = { 'new.gif': { desc: '大笑', tags: ['笑死'] }, 'old.png': valid, 'duplicate.png': valid };
  let time = 100;
  const store = new StickerStore(root, { maxCount: 2, now: () => time++, log: quiet });
  const media = mediaDirectory(root);
  const old = store.collect('img1', byHandle(place(media, 'png', png)), { desc: '旧描述' });
  store.markUsed(old.id, chat, 105);
  const spare = store.collect('img1', byHandle(place(media, 'gif', gif(13))), { desc: '普通收藏' });
  store.markUsed(spare.id, 'private:12345', 110);
  const indexPath = join(root, 'stickers', 'index.json');
  const before = readFileSync(indexPath, 'utf8');
  writeFileSync(catalogPath, JSON.stringify({ ...catalog, 'broken.png': valid }));
  assert.throws(() => importStickerPack(store, pack, catalogPath), /图片格式或大小/u);
  writeFileSync(catalogPath, JSON.stringify({ ...catalog, '../outside.png': valid }));
  assert.throws(() => importStickerPack(store, pack, catalogPath), /相对路径/u);
  const big = place(pack, 'png', png);
  truncateSync(big, maxImageBytes + 1);
  assert.equal(store.importFile(big, valid), null);
  assert.equal(store.importFile(join(pack, 'old.png'), { ...valid, source: 'a'.repeat(41) }), null);
  assert.equal(readFileSync(indexPath, 'utf8'), before);

  writeFileSync(catalogPath, '\uFEFF' + JSON.stringify(catalog));
  const imported = importStickerPack(store, pack, catalogPath, { source: 'ignored-fallback' });
  assert.equal(imported.length, 2);
  assert.equal(store.count(), 2);
  const entry = imported.find(({ md5 }) => md5 === old.md5);
  assert.equal(entry.id, old.id);
  assert.equal(entry.createdAt, old.createdAt);
  assert.equal(entry.useCount, 1);
  assert.equal(entry.lastUsedAt, 105);
  assert.equal(entry.protected, true);
  assert.equal(entry.source, 'test-pack');
  assert.deepEqual({ desc: entry.desc, tags: entry.tags }, valid);
  assert(!readdirSync(join(root, 'stickers', 'images')).includes(spare.file));
  const after = readFileSync(indexPath, 'utf8');
  assert.deepEqual(importStickerPack(store, pack, catalogPath), imported);
  assert.equal(readFileSync(indexPath, 'utf8'), after);
  const reopened = new StickerStore(root, { maxCount: 2, log: quiet });
  const repeat = reopened.acquire(old.id, chat);
  assert.equal(repeat.md5, old.md5);
  repeat.release();
  assert(reopened.selectCandidates('', 24, 'private:54321').every(({ protected: keep }) => keep));
});

test('无 manifest 的同源替换原子提交、按描述迁移统计并只清理旧包图片', (t) => {
  const root = temp(t);
  const source = 'test-pack';
  const store = new StickerStore(root, { maxCount: 3, log: quiet });
  const options = { source, replaceSource: true };
  const old = store.importFile(place(root, 'gif', gif(44)), { desc: '旧猫', source });
  const unchanged = store.importFile(place(root, 'gif', gif(45)), { desc: '另一张', source });
  const ordinary = store.importFile(place(root, 'gif', gif(46)), { desc: '普通收藏', protected: false });
  store.markUsed(old.id, chat, 123);
  store.markUsed(ordinary.id, 'private:444', 124);
  const pack = join(root, 'hd');
  mkdirSync(pack);
  writeFileSync(join(pack, '猫.png'), png);
  writeFileSync(join(pack, 'same.gif'), gif(45));
  const catalog = join(root, 'catalog.json');
  writeFileSync(catalog, JSON.stringify({ '猫.png': { desc: old.desc, tags: ['猫'] }, 'same.gif': { desc: unchanged.desc, tags: [] } }));
  const images = join(root, 'stickers', 'images');
  const index = join(root, 'stickers', 'index.json');
  const before = readFileSync(index, 'utf8');
  const beforeFiles = readdirSync(images);
  assert.throws(() => importStickerPack(store, pack, catalog), /--source/u);
  const commit = store.commit.bind(store);
  store.commit = () => { throw new Error('模拟提交失败'); };
  assert.throws(() => importStickerPack(store, pack, catalog, options), /模拟提交失败/u);
  assert.equal(readFileSync(index, 'utf8'), before);
  assert.deepEqual(readdirSync(images), beforeFiles);
  let commits = 0;
  store.commit = (...args) => { commits++; commit(...args); };
  const [hd, same] = importStickerPack(store, pack, catalog, options);
  assert.equal(commits, 1);
  assert.equal(store.count(), 3);
  assert.equal(hd.useCount, 1);
  assert.equal(hd.lastUsedAt, 123);
  assert.equal(hd.source, source);
  assert.equal(hd.protected, true);
  assert.equal(same.id, unchanged.id);
  assert.deepEqual(readdirSync(images).sort(), [hd.file, same.file, ordinary.file].sort());
  assert.deepEqual(store.lastByChat, { [chat]: hd.md5, 'private:444': ordinary.md5 });
  assert.equal(store.available().find(({ id }) => id === ordinary.id).useCount, 1);
  assert.deepEqual(importStickerPack(store, pack, catalog, options), [hd, same]);
});

test('普通收藏和降容量只淘汰非保护表情，保护项超过容量时保留并拒绝新增', (t) => {
  const root = temp(t);
  const media = mediaDirectory(root);
  let time = 1;
  const store = new StickerStore(root, { maxCount: 3, now: () => time++, log: quiet });
  const builtin = store.importFile(place(root, 'gif', gif(21)), { desc: '内置原图', source: 'test-pack' });
  const add = (id) => store.collect('img1', byHandle(place(media, 'gif', gif(id))), { desc: '普通收藏' });
  const oldest = add(22);
  add(23);
  add(24);
  const imageDir = join(root, 'stickers', 'images');
  assert(readdirSync(imageDir).includes(builtin.file));
  assert(!readdirSync(imageDir).includes(oldest.file));
  const second = store.importFile(place(root, 'gif', gif(25)), { desc: '另一张内置图' });
  const reopened = new StickerStore(root, { maxCount: 1, log: quiet });
  assert.equal(reopened.count(), 2);
  assert.deepEqual(readdirSync(imageDir).sort(), [builtin.file, second.file].sort());
  assert.equal(reopened.collect('img1', byHandle(place(media, 'gif', gif(26))), { desc: '新增收藏' }), null);
  assert.equal(reopened.importFile(place(root, 'gif', gif(27)), { desc: '新增保护图' }), null);
  assert.equal(reopened.count(), 2);
});

test('匹配的语义标签在晚安、大笑、委屈和震惊候选中排在首位', (t) => {
  const root = temp(t);
  let time = 1;
  const store = new StickerStore(root, { now: () => time++, log: quiet });
  const moods = [
    ['晚安好困', '枕头上呼呼大睡', ['晚安', '困']],
    ['笑死我了', '笑到捂肚子', ['笑死', '爆笑']],
    ['委屈哭了', '眼眶含泪要哭', ['委屈', '哭']],
    ['震惊卧槽', '目瞪口呆', ['震惊', '卧槽']],
  ];
  const ids = moods.map(([, desc, tags], i) => store.importFile(place(root, 'gif', gif(i + 1)), { desc, tags }).id);
  for (let i = 10; i < 34; i++) {
    assert(store.importFile(place(root, 'gif', gif(i)), { desc: '普通表情', tags: ['在吗'] }));
  }
  for (const [index, [query]] of moods.entries()) {
    const selected = store.selectCandidates(query, 24);
    assert.equal(selected.length, 24);
    assert.equal(selected[0].id, ids[index]);
  }
});

test('表情指令只认单独一行，损坏指令不吞下一行正文', () => {
  const text = [
    '第一句 [[SEND_STICKER: s88]] 继续',
    '[[COLLECT_STICKER: img1 | 猫笑翻了 | 开心, 笑，猫, 给力, 放松, 闹腾, 第七个 ]]',
    ' [[COLLECT_STICKER: img2 | ' + '猫'.repeat(80) + ' | 萌 ]]',
    '[[COLLECT_STICKER: img0 | 不合法 | 跳过]]',
    '[[SEND_STICKER: s01]]',
    '[[SEND_STICKER: 123abcd0]]',
    '[[SEND_STICKER : ???',
    '下一句照常保留',
    '［［COLLECT_STICKER: 忽略这个',
    '下一行有括号］］也属于正文',
  ].join('\n');
  const parsed = parseStickerReply(text);
  assert.equal(parsed.sendId, 's01');
  assert.equal(parsed.collections.length, 2);
  assert.deepEqual(parsed.collections[0], {
    handle: 'img1', desc: '猫笑翻了', tags: ['开心', '笑', '猫', '给力', '放松', '闹腾'],
  });
  assert.equal(parsed.collections[1].desc.length, 60);
  assert.match(parsed.text, /第一句 +继续[\s\S]*下一句照常保留/u);
  assert.doesNotMatch(parsed.text, /_STICKER/u);
  assert.match(parsed.text, /下一行有括号］］也属于正文/u);
  assert.deepEqual(parseStickerReply('[[SEND_STICKER: s02]]'), { text: '', collections: [], sendId: 's02', sendBeforeText: true });
  assert.equal(parsed.sendBeforeText, false);
  assert.equal(parseStickerReply('[[REACT: 赞]]\n[[SEND_STICKER: s02]]\n斩').sendBeforeText, true);
  assert.equal(parseStickerReply('斩\n[[SEND_STICKER: s02]]').sendBeforeText, false);
  assert.equal(stripStickerDirectives('之前[ [send_sticker wrong]'), '之前');
  assert.deepEqual(replyBubbles('["\\u005b\\u005bSEND_STICKER: s02\\u005d\\u005d","安全气泡"]'), ['安全气泡']);
  assert.deepEqual(replyBubbles('今晚见\n---\n[[COLLECT_STICKER: 未关闭'), ['今晚见']);
});

test('长图提示编号指向原图，已裁切分片不会作为收藏内容', async (t) => {
  const root = temp(t);
  const media = new MediaService(root, {
    client: {}, store: {}, parseSegments,
    download: async () => ({ body: png }),
    slice: async (file, { protect }) => {
      const part = file.replace(/\.png$/u, '-1.png');
      protect(part);
      writeFileSync(part, gif(50));
      return [part];
    },
  });
  try {
    const result = await media.enrich(chat, [{ content: '', media: [{ type: 'image', url: 'https://example.org/long.png' }] }]);
    try {
      const frame = result.body.images[0][0];
      assert.equal(frame.handle, 'img1');
      assert.equal(result.originals.get('img1'), frame.originalPath);
      assert.notEqual(frame.path, frame.originalPath);
      const stickers = new StickerStore(root, { log: quiet });
      const saved = stickers.collect('img1', result.originals, { desc: '原图留存' });
      assert(saved);
      assert(readFileSync(join(root, 'stickers', 'images', saved.file)).equals(png));
    } finally { await result.release(); }
  } finally { media.stop(); }
});

test('OneBot 表情独立图片气泡，共用限流，确认发送成功才记录使用与 MD5 去重', async (t) => {
  const root = temp(t);
  const media = mediaDirectory(root);
  let time = 1000;
  const stickers = new StickerStore(root, { now: () => time, log: quiet });
  const first = stickers.collect('img1', byHandle(place(media, 'png', png)), { desc: '猫猫大笑' });
  const second = stickers.collect('img1', byHandle(place(media, 'gif', gif(37))), { desc: '笑到转圈' });
  const sent = [];
  const recorded = [];
  let fail = true;
  const queue = new SendQueue({ async action(action, data) {
    const [segment] = data.message;
    if (segment.type === 'image' && fail) { fail = false; throw new Error('模拟失败'); }
    sent.push({ action, data });
    return { message_id: 200 + sent.length };
  } }, makeConfig({ rateLimit: { minDelayMs: 0, maxDelayMs: 0, maxPerMinutePerChat: 3 } }).rateLimit, {
    log: quiet, stickerStore: stickers, now: () => time, onSent: (event) => recorded.push(event),
  });
  try {
    await queue.send(chat, '看这个');
    await assert.rejects(queue.sendSticker(chat, first.id, first.md5), /模拟失败/u);
    assert.equal(stickers.selectCandidates('', 20, chat).find(({ id }) => id === first.id).useCount, 0);
    assert.equal(queue.stats.failed, 1);
    time = 2000;
    assert.equal(await queue.sendSticker(chat, first.id, first.md5), true);
    assert.equal(await queue.sendSticker(chat, first.id, first.md5), false);
    time = 3000;
    assert.equal(await queue.sendSticker(chat, second.id, second.md5), true);
    assert.equal(await queue.sendSticker(chat, first.id, first.md5), false);
    await queue.send(chat, '被限流');
    assert.deepEqual(queue.stats, { sent: 3, failed: 1, rateLimited: 1, deduplicated: 2 });
    assert.deepEqual(sent.map(({ data }) => data.message.map(({ type }) => type)), [['text'], ['image'], ['image']]);
    assert.match(sent[1].data.message[0].data.file, /^file:\/\//u);
  assert.equal(sent[1].data.message[0].data.subType, 1);
  assert.equal(sent[2].data.message[0].data.subType, 1);
    assert(readFileSync(fileURLToPath(sent[1].data.message[0].data.file)).equals(png));
    assert.equal(recorded[1].content, '[表情: 猫猫大笑]');
    assert.equal(recorded[1].stickerId, first.id);
    const stored = JSON.parse(readFileSync(join(root, 'stickers', 'index.json'), 'utf8'));
    assert.deepEqual(stored.stickers.map(({ useCount, lastUsedAt }) => [useCount, lastUsedAt]), [[1, 2000], [1, 3000]]);
    assert.equal(stored.lastByChat[chat], second.md5);
  } finally { await queue.stop(); }
});

test('同一张表情追加标签、补全通用描述，重启保留教学结果和使用历史', (t) => {
  const root = temp(t);
  const stickers = new StickerStore(root);
  const images = byHandle(place(mediaDirectory(root), 'png', png));
  const initial = stickers.collect('img1', images, { desc: '表情包', tags: ['猫'] });
  stickers.markUsed(initial.id, chat);
  stickers.collect('img1', images, { desc: '猫猫拔刀', tags: ['猫', '生气', '斩'] });
  stickers.collect('img1', images, { desc: '其他描述', tags: ['生气', '怒', '火', '气', '猫'] });
  const saved = new StickerStore(root).getById(initial.id);
  assert.equal(saved.desc, '猫猫拔刀');
  assert.deepEqual(saved.tags, ['猫', '生气', '斩', '怒', '火', '气']);
  assert.equal(saved.useCount, 1);
  const updated = stickers.collect('img1', images, { desc: '猫', tags: ['新标签'] });
  assert.equal(updated.tags.length, 6);
  assert(updated.tags.includes('新标签'));
});
