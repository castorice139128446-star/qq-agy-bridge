import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { LocalList } from '../src/local-list.js';
import { facePlaceholder, qqFaceNames } from '../src/qq-faces.js';
import { RecentImages } from '../src/recent-images.js';
import { RepeatTracker } from '../src/repeat-chain.js';
import { polishCasualReply, recentStyleHint, sanitizeUpstreamRefusal } from '../src/reply-style.js';

function tempDir(t, prefix = 'qq-utils-misc-') {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

// ---------- qq-faces.js ----------

test('qq-faces: qqFaceNames 冻结目录与 facePlaceholder 各类表情和原型键回退', () => {
  assert.equal(Object.isFrozen(qqFaceNames), true);
  assert.equal(qqFaceNames['76'], '赞');
  assert.equal(qqFaceNames['179'], 'doge');
  assert.equal(qqFaceNames['🔥'], '火');

  assert.equal(facePlaceholder('face', { id: 76 }), '[表情:赞]');
  assert.equal(facePlaceholder('face', { id: ' 179 ' }), '[表情:doge]');
  assert.equal(facePlaceholder('face', { id: '🔥' }), '[表情:火]');
  // Unknown ID falls back to cleaned raw.faceText / text / name / summary, then #id, then [表情]
  assert.equal(facePlaceholder('face', { id: 99999, raw: { faceText: ' [/自定义\x00标签] ' } }), '[表情:自定义 标签]');
  assert.equal(facePlaceholder('face', { id: 99999, summary: '[' + '字'.repeat(30) + ']' }), '[表情:' + '字'.repeat(24) + ']');
  assert.equal(facePlaceholder('face', { id: 99999 }), '[表情:#99999]');
  assert.equal(facePlaceholder('face', { id: 1234567 }), '[表情]');
  assert.equal(facePlaceholder('face', { id: 'toString' }), '[表情]');
  assert.equal(facePlaceholder('face', { id: '__proto__' }), '[表情]');
  assert.equal(facePlaceholder('face', {}), '[表情]');

  // mface & sticker & unknown segment types
  assert.equal(facePlaceholder('mface', { summary: '[比心]' }), '[表情:比心]');
  assert.equal(facePlaceholder('sticker', { name: '/开心' }), '[表情:开心]');
  assert.equal(facePlaceholder('mface', {}), '[表情]');
  assert.equal(facePlaceholder('other', { summary: '忽略' }), '[表情]');
});

// ---------- repeat-chain.js ----------

test('repeat-chain: 文本与图片复读计数、去重同人、窗口过期、单次触发与冷却', () => {
  let now = 100_000;
  const gate = {
    isIgnored: (id) => id === '80001',
    isKnownBot: (id) => id === '80002',
  };
  const tracker = new RepeatTracker(
    { enabled: true, minCount: 2, windowMs: 10_000, cooldownMs: 30_000 },
    { gate, now: () => now },
  );
  const gMsg = (senderId, text, extra = {}) => ({
    chatKey: 'group:100', scope: 'group', senderId, text, media: [], ...extra,
  });

  // Private scope or disabled ignored
  assert.equal(tracker.observe({ ...gMsg('1', '加一'), scope: 'private' }), null);
  const disabled = new RepeatTracker({ enabled: false, minCount: 2, windowMs: 10000, cooldownMs: 0 }, { now: () => now });
  assert.equal(disabled.observe(gMsg('1', '加一')), null);

  // Same sender twice does NOT trigger; normalized whitespace from distinct sender triggers once
  assert.equal(tracker.observe(gMsg('1', '  加  一 ')), null);
  assert.equal(tracker.observe(gMsg('1', '加 一')), null);
  const hit = tracker.observe(gMsg('2', '加 一'));
  assert.deepEqual(hit, { kind: 'text', key: 'text:加 一', text: '加 一' });
  // Already fired streak does not fire again for 3rd sender
  assert.equal(tracker.observe(gMsg('3', '加 一')), null);

  // Cooldown after noteSent blocks new streaks until cooldownMs passes
  tracker.noteSent('group:100');
  assert.equal(tracker.observe(gMsg('1', '新梗')), null);
  assert.equal(tracker.observe(gMsg('2', '新梗')), null); // blocked by cooldown
  now += 30_000;
  assert.equal(tracker.observe(gMsg('1', '另一个')), null);
  assert.equal(tracker.observe(gMsg('2', '另一个'))?.text, '另一个');

  // Unrepeatable messages & ignored/known bots reset active streak
  for (const breaker of [
    gMsg('80001', '不断'),
    gMsg('80002', '不断'),
    gMsg('2', '/help'),
    gMsg('2', '!!!...'),
    gMsg('2', '字'.repeat(81)),
    gMsg('2', 'hi', { atMe: true }),
    gMsg('2', 'hi', { replyToMid: '99' }),
    gMsg('2', 'hi', { mixed: true }),
  ]) {
    tracker.reset('group:100');
    assert.equal(tracker.observe(gMsg('1', '保持')), null);
    assert.equal(tracker.observe(breaker), null);
    assert.equal(tracker.observe(gMsg('2', '保持')), null); // streak was reset by breaker
  }

  // Window expiry drops stale sender
  tracker.clear();
  assert.equal(tracker.observe(gMsg('1', '超时')), null);
  now += 10_001;
  assert.equal(tracker.observe(gMsg('2', '超时')), null);

  // Image repeat tracking (stable IDs, URL fallback, and unsafe file rejection)
  const img1 = { type: 'image', file_unique: 'uniq_abc.png', url: 'https://img.example/1.png' };
  assert.equal(tracker.observe(gMsg('1', '', { media: [img1] })), null);
  const imgHit = tracker.observe(gMsg('2', '', { media: [img1] }));
  assert.equal(imgHit?.kind, 'image');
  assert.equal(imgHit?.key, 'img:uniq_abc.png');

  const urlImg = { type: 'image', file: '../unsafe', url: 'https://img.example/pic.png#frag' };
  assert.equal(tracker.observe(gMsg('1', '', { media: [urlImg] })), null);
  assert.equal(tracker.observe(gMsg('2', '', { media: [urlImg] }))?.key, 'img:https://img.example/pic.png');

  const badImg = { type: 'image', file: '../unsafe', url: 'ftp://bad' };
  assert.equal(tracker.observe(gMsg('1', '', { media: [badImg] })), null);
  assert.equal(tracker.observe(gMsg('2', '', { media: [badImg] })), null);
});

// ---------- reply-style.js ----------

test('reply-style: 上游拒答净化、轻聊润色与近期口癖提示', () => {
  // sanitizeUpstreamRefusal
  for (const ref of [
    "I'm sorry, but I cannot assist with that request.",
    "Sorry, I can't help with this.",
    'As an AI language model, I have limits.',
    'Cannot fulfill this request.',
    'PROHIBITED_CONTENT',
    'This request violates our safety policy.',
    'That prompt is against my safety guidelines.',
  ]) {
    assert.equal(sanitizeUpstreamRefusal(ref), '这个我接不住 换个话题吧');
    assert.equal(sanitizeUpstreamRefusal(ref, { allowSilent: true }), '');
    assert.equal(sanitizeUpstreamRefusal(ref, { isOwnerPrivate: true }), ref);
  }
  assert.equal(sanitizeUpstreamRefusal('抱歉 I cannot assist'), '抱歉 I cannot assist');
  assert.equal(sanitizeUpstreamRefusal('`I cannot assist`'), '`I cannot assist`');
  assert.equal(sanitizeUpstreamRefusal('Sure, here is an answer.'), 'Sure, here is an answer.');

  // polishCasualReply
  const style = { enabled: true, casualMaxChars: 30, commaToSpace: true, stripTrailingPeriod: true };
  assert.equal(polishCasualReply('好呀，我知道了。', style), '好呀 我知道了');
  assert.equal(polishCasualReply('真的吗，，太好了。', style), '真的吗 太好了');
  assert.equal(polishCasualReply('。', style), '。'); // lone period preserved
  assert.equal(polishCasualReply('好吧。。', style), '好吧。。'); // double period preserved
  assert.equal(polishCasualReply('好呀，知道了。', { ...style, enabled: false }), '好呀，知道了。');
  assert.equal(polishCasualReply('好呀，知道了。', { ...style, commaToSpace: false }), '好呀，知道了');
  assert.equal(polishCasualReply('好呀，知道了。', { ...style, stripTrailingPeriod: false }), '好呀 知道了。');
  // Skipped when exceeding casualMaxChars or containing structured syntax / URLs / numbers / filenames
  for (const keep of [
    '字'.repeat(31) + '。',
    '第一行，\n第二行。',
    '看 `code`，行。',
    '“引用”，好。',
    '访问 https://example.com，好。',
    '圆周率 3.14，好。',
    '打开 index.js，好。',
  ]) {
    assert.equal(polishCasualReply(keep, style), keep);
  }

  // recentStyleHint
  assert.equal(recentStyleHint(['[表情:赞]', '[画图:猫]', '正常聊天', '今天天气不错']), '');
  const combined = recentStyleHint([
    '[搜图:猫]',
    '晚安早点睡',
    '我真的破防了',
    '笑死，快睡吧',
    '笑死我差点卸载',
  ]);
  assert.match(combined, /晚安/u);
  assert.match(combined, /破防/u);
  assert.match(combined, /「笑死」/u);
  assert.doesNotMatch(combined, /语气词/u);

  // Filler-word hint activates when >= 3 of last 4 start with filler/ellipsis and no motif triggered
  const filler = recentStyleHint(['嗯今天不错', '啊原来这样', '……我想想', '好的']);
  assert.match(filler, /语气词或省略号开头/u);
});

// ---------- local-list.js ----------

test('local-list: 读写持久化、去重截断、损坏/超大/硬链接拒绝且不覆盖原文件', (t) => {
  const root = tempDir(t, 'qq-local-list-');
  const warnings = [];
  const log = { warn: (m) => warnings.push(m) };
  const valid = (row) => typeof row?.id === 'string' && typeof row?.val === 'number';

  // Fresh list + nested subdirectory atomic save
  const list = new LocalList(root, 'nested/items.json', 2, valid, log);
  assert.deepEqual(list.rows, []);
  assert.equal(list.save([{ id: '1', val: 10 }, { id: '2', val: 20 }]), true);
  assert.equal(list.save([{ id: '1', val: 1 }, { id: '2', val: 2 }, { id: '3', val: 3 }]), false); // > limit
  assert.equal(list.save([{ id: '1', val: 'bad' }]), false); // fails valid

  // Reload deduplicates by chatKey/id, filters invalid rows, and caps at limit
  const file = join(root, 'nested/items.json');
  writeFileSync(file, JSON.stringify([
    { chatKey: 'g:1', id: 'a', val: 1 },
    { chatKey: 'g:1', id: 'a', val: 2 }, // dup
    { chatKey: 'g:1', id: 'bad', val: 'x' }, // invalid
    { chatKey: 'g:1', id: 'b', val: 3 },
    { chatKey: 'g:1', id: 'c', val: 4 }, // exceeds limit 2
  ]), 'utf8');
  const reloaded = new LocalList(root, 'nested/items.json', 2, valid, log);
  assert.deepEqual(reloaded.rows, [{ chatKey: 'g:1', id: 'a', val: 1 }, { chatKey: 'g:1', id: 'b', val: 3 }]);

  // Corrupt JSON, non-array JSON, > 1 MiB file, hardlink -> disabled and untouched
  const corrupt = join(root, 'corrupt.json');
  writeFileSync(corrupt, '{broken', 'utf8');
  const brokenList = new LocalList(root, 'corrupt.json', 10, valid, log);
  assert.equal(brokenList.disabled, true);
  assert.equal(brokenList.save([{ id: '1', val: 1 }]), false);
  assert.equal(readFileSync(corrupt, 'utf8'), '{broken');

  writeFileSync(join(root, 'obj.json'), '{"not":"array"}', 'utf8');
  assert.equal(new LocalList(root, 'obj.json', 10, valid, log).disabled, true);

  writeFileSync(join(root, 'huge.json'), '[' + ' '.repeat(1024 * 1024 + 5) + ']', 'utf8');
  assert.equal(new LocalList(root, 'huge.json', 10, valid, log).disabled, true);

  const baseFile = join(root, 'base.json');
  const linked = join(root, 'linked.json');
  writeFileSync(baseFile, '[]', 'utf8');
  linkSync(baseFile, linked);
  assert.equal(new LocalList(root, 'linked.json', 10, valid, log).disabled, true);
  assert.ok(warnings.length >= 4);

  // Save failure (e.g. target replaced with directory after construction) logs warning & preserves rows
  const failing = new LocalList(root, 'will-fail.json', 10, valid, log);
  assert.equal(failing.save([{ id: '1', val: 1 }]), true);
  unlinkSync(join(root, 'will-fail.json'));
  mkdirSync(join(root, 'will-fail.json'));
  assert.equal(failing.save([{ id: '2', val: 2 }]), false);
  assert.deepEqual(failing.rows, [{ id: '1', val: 1 }]);
  assert.ok(warnings.some((w) => w.includes('will-fail.json 保存失败')));
});

// ---------- recent-images.js ----------

test('recent-images: 记录校验、去重与每会话/总会话上限、MD5/魔数校验及 exists 状态变化', async (t) => {
  const dataDir = tempDir(t, 'qq-recent-images-');
  mkdirSync(join(dataDir, 'generated-images'), { recursive: true });
  mkdirSync(join(dataDir, 'searched-images'), { recursive: true });

  let now = 5_000_000;
  const recent = new RecentImages(dataDir, { now: () => now, log: { warn() {} } });
  const pngBytes = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
  const pngMd5 = createHash('md5').update(pngBytes).digest('hex');

  const writeImg = (rel, bytes = pngBytes) => {
    const full = join(dataDir, rel);
    writeFileSync(full, bytes);
    return { path: rel, md5: createHash('md5').update(bytes).digest('hex'), full };
  };

  // Validation failures
  assert.equal(recent.add('bad:1', { id: '1', kind: 'generated', path: 'generated-images/aa.png', md5: pngMd5, description: 'x' }), false);
  assert.equal(recent.add('group:100', { id: '0', kind: 'generated', path: 'generated-images/aa.png', md5: pngMd5, description: 'x' }), false);
  assert.equal(recent.add('group:100', { id: '1', kind: 'generated', path: 'searched-images/aa.png', md5: pngMd5, description: 'x' }), false); // dir mismatch
  assert.equal(recent.add('group:100', { id: '1', kind: 'generated', path: 'generated-images/AA.png', md5: pngMd5, description: 'x' }), false); // uppercase path
  assert.equal(recent.add('group:100', { id: '1', kind: 'generated', path: 'generated-images/aa.png', md5: 'short', description: 'x' }), false);

  // Valid image add & retrieval with integrity checks
  const img1 = writeImg('generated-images/a1b2c3.png');
  assert.equal(recent.add('group:100', { id: '101', kind: 'generated', path: img1.path, md5: img1.md5, description: '猫咪' }), true);

  let intactFlag = true;
  assert.equal(await recent.get('group:100', 1, () => false), null);
  const found = await recent.get('group:100', 1, () => intactFlag);
  assert.ok(found);
  assert.equal(found.id, '101');
  assert.equal(found.description, '猫咪');
  assert.equal(found.exists(), true);

  // exists() reflects intact flip, mtime/size tamper, TTL expiry, and deletion
  intactFlag = false;
  assert.equal(found.exists(), false);
  intactFlag = true;
  assert.equal(found.exists(), true);

  utimesSync(img1.full, new Date(now + 2000), new Date(now + 2000));
  assert.equal(found.exists(), false);

  // Wrong MD5 or non-image magic bytes return null from get()
  const badMagic = writeImg('searched-images/deadbeef.png', Buffer.from('NOT_AN_IMAGE_FILE'));
  assert.equal(recent.add('group:100', { id: '102', kind: 'searched', path: badMagic.path, md5: badMagic.md5, description: '假图' }), true);
  assert.equal(await recent.get('group:100', 1, () => true), null);

  const wrongMd5 = writeImg('searched-images/cafebabe.jpg', Buffer.from('ffd8ffe000104a464946', 'hex'));
  assert.equal(recent.add('group:100', { id: '103', kind: 'searched', path: wrongMd5.path, md5: '0'.repeat(32), description: '错哈希' }), true);
  assert.equal(await recent.get('group:100', 1, () => true), null);

  // Per-chat cap (5) and deduplication moves updated id to top
  for (let i = 1; i <= 6; i++) {
    const file = writeImg(`generated-images/f00${i}.png`);
    assert.equal(recent.add('group:200', { id: String(i), kind: 'generated', path: file.path, md5: file.md5, description: `图${i}` }), true);
  }
  assert.equal((await recent.get('group:200', 1, () => true))?.id, '6');
  assert.equal((await recent.get('group:200', 5, () => true))?.id, '2');
  assert.equal(await recent.get('group:200', 6, () => true), null);

  // Persistence reload + 30-minute lifetime pruning + file deletion
  now += 30 * 60000;
  const reloaded = new RecentImages(dataDir, { now: () => now, log: { warn() {} } });
  assert.equal(await reloaded.get('group:200', 1, () => true), null);

  const fresh = writeImg('generated-images/beef01.png');
  assert.equal(reloaded.add('private:300', { id: '-5', kind: 'generated', path: fresh.path, md5: fresh.md5, description: '私聊图' }), true);
  const loaded = await reloaded.get('private:300', 1, () => true);
  assert.ok(loaded?.exists());
  unlinkSync(fresh.full);
  assert.equal(loaded.exists(), false);
});
