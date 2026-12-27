import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  hasFollowRepeatDirective,
  hasNoReplyDirective,
  imageOrientations,
  maxDrawingPrompt,
  outsideCode,
  parseFileDirective,
  parseImageDirective,
  parseImageSearchDirective,
  parseLearningDirectives,
  parseOriginalImageDirective,
  parseQqActionDirectives,
  parseReactDirective,
  parseReminderDirectives,
  parseResendDirective,
  parseSearchArtistDirective,
  parseSearchPageDirective,
  parseTextFileDirective,
  reminderText,
  reminderTime,
  safeFileName,
  stripReplyDirectives,
  validLessonText,
  validWords,
} from '../src/directives.js';

test('outsideCode 屏蔽行内代码、多行行内代码、反引号和波浪线围栏及未闭合代码', () => {
  assert.equal(outsideCode('前置 `[[NO_REPLY]]` 后置'), '前置 \uFFFC 后置');
  assert.equal(outsideCode('``跨行\n[[NO_REPLY]]\n代码`` 正文'), '\uFFFC 正文');
  assert.equal(outsideCode('正文\n```txt\n[[REACT: 赞]]\n```\n结束'), '正文\n\uFFFC\n结束');
  assert.equal(outsideCode('正文\n  ~~~md\n[[FOLLOW_REPEAT]]\n  ~~~\n结束'), '正文\n  \uFFFC\n结束');
  // Inline ~~~ is not a code fence
  assert.equal(outsideCode('开心~~~[[NO_REPLY]]~~~'), '开心~~~[[NO_REPLY]]~~~');
  // Unclosed fence masks through end of text
  assert.equal(outsideCode('前面\n```\n[[NO_REPLY]]'), '前面\n\uFFFC');
  // Fence closing requires same or greater delimiter length and trailing whitespace only
  assert.equal(outsideCode('````\n```\n[[NO_REPLY]]\n````\n外部'), '\uFFFC\n外部');
});

test('stripReplyDirectives 剥离合法/畸形/全角/未闭合指令并完整保留代码块与文本文件示例', () => {
  assert.equal(stripReplyDirectives(null), '');
  assert.equal(stripReplyDirectives(123), '');

  const reply = [
    '你好 [[SEND_STICKER: s01]] 世界',
    '全角 ［［COLLECT_STICKER: img1］］ 还在',
    '单括号 [NO_REPLY] 与双空格 [ [ REACT: 赞 ] ] 结束',
    '未闭合 [[SEARCH_IMAGE: 猫咪',
    '下一行完好无损',
    '同行两个 [[GENERATE_IMAGE: 未闭合 [[SEND_STICKER: 01]] 后文',
    '示例 `[[SEND_STICKER: s01]]` 保留',
    '```md',
    '[[SEND_TEXT_FILE: demo.md]]',
    '示例内容',
    '[[/SEND_TEXT_FILE]]',
    '[[LIST_QQ]]',
    '```',
    '[[SEND_TEXT_FILE: real.txt]]',
    '真实文件正文',
    '[[/SEND_TEXT_FILE]]',
    '[[LIST_QQ]] 整行移除',
    '[[SET_REMINDER: +10m | 整行移除',
    '尾句',
  ].join('\n');

  const stripped = stripReplyDirectives(reply);
  assert.match(stripped, /你好  世界/u);
  assert.match(stripped, /全角  还在/u);
  assert.match(stripped, /单括号  与双空格  结束/u);
  assert.match(stripped, /未闭合 \n下一行完好无损/u);
  assert.match(stripped, /同行两个  后文/u);
  assert.match(stripped, /示例 `\[\[SEND_STICKER: s01\]\]` 保留/u);
  assert.match(stripped, /\[\[SEND_TEXT_FILE: demo\.md\]\]\n示例内容\n\[\[\/SEND_TEXT_FILE\]\]/u);
  assert.match(stripped, /\[\[LIST_QQ\]\]\n```/u);
  assert.doesNotMatch(stripped, /真实文件正文/u);
  assert.doesNotMatch(stripped, /整行移除/u);
  assert.match(stripped, /尾句$/u);

  // Text already containing \uFFFC still preserves inline code examples via marker doubling
  const withObjChar = '前\uFFFC `[[NO_REPLY]]` 后 [[NO_REPLY]]';
  assert.equal(stripReplyDirectives(withObjChar), '前\uFFFC `[[NO_REPLY]]` 后 ');

  // Unclosed SEND_TEXT_FILE strips through end
  assert.equal(stripReplyDirectives('开头\n[[SEND_TEXT_FILE: a.txt]]\n未闭合内容').trim(), '开头');

  // stripQqLines: false only strips the directive bracket rather than the full line tail
  assert.equal(stripReplyDirectives('[[SEND_QQ: private:123 | hi]] 尾字', { stripQqLines: false }).trim(), '尾字');
  assert.equal(stripReplyDirectives('[[SEND_QQ: private:123 | hi]] 尾字', { stripQqLines: true }).trim(), '');
});

test('hasNoReplyDirective 与 hasFollowRepeatDirective 仅识别代码块外的独立行', () => {
  assert.equal(hasNoReplyDirective('  [[no_reply]]  '), true);
  assert.equal(hasNoReplyDirective('文字\n[[NO_REPLY]]\n'), true);
  assert.equal(hasNoReplyDirective('正文 [[NO_REPLY]]'), false);
  assert.equal(hasNoReplyDirective('```\n[[NO_REPLY]]\n```'), false);
  assert.equal(hasNoReplyDirective('`[[NO_REPLY]]`'), false);
  assert.equal(hasNoReplyDirective(null), false);

  assert.equal(hasFollowRepeatDirective('\t[[follow_repeat]] '), true);
  assert.equal(hasFollowRepeatDirective('好的\n[[FOLLOW_REPEAT]]'), true);
  assert.equal(hasFollowRepeatDirective('复读 [[FOLLOW_REPEAT]]'), false);
  assert.equal(hasFollowRepeatDirective('~~~\n[[FOLLOW_REPEAT]]\n~~~'), false);
  assert.equal(hasFollowRepeatDirective(undefined), false);
});

test('parseReactDirective 解析别名、数字表情、指定消息 ID 与忽略代码块', () => {
  assert.equal(parseReactDirective(null), null);
  assert.equal(parseReactDirective('普通回复，不含任何反应指令'), null);
  assert.deepEqual(parseReactDirective('好耶\n[[REACT: 赞]]'), { msgId: '', emojiId: '76' });
  assert.deepEqual(parseReactDirective('[[react: -12345 | ThumbsUp]]'), { msgId: '-12345', emojiId: '76' });
  assert.deepEqual(parseReactDirective('[[REACT: 987 | 比心]]'), { msgId: '987', emojiId: '66' });
  assert.deepEqual(parseReactDirective('[[REACT: 128293]]'), { msgId: '', emojiId: '128293' });
  assert.deepEqual(parseReactDirective('[[REACT: OK]]'), { msgId: '', emojiId: '124' });
  assert.deepEqual(parseReactDirective('[[REACT: fire]]'), { msgId: '', emojiId: '128293' });
  assert.deepEqual(parseReactDirective('[[REACT: 问号]]'), { msgId: '', emojiId: '32' });

  // Skips code block and invalid lines, returns first valid line
  assert.deepEqual(parseReactDirective([
    '```',
    '[[REACT: 赞]]',
    '```',
    '[[REACT: 0]]',
    '[[REACT: 012]]',
    '[[REACT: 12345678]]',
    '[[REACT: unknown_emoji]]',
    '[[REACT: 55 | doge]]',
    '[[REACT: 99 | heart]]',
  ].join('\n')), { msgId: '55', emojiId: '277' });
});

test('reminderTime、reminderText 与 parseReminderDirectives 覆盖边界时间、闰年、过滤与上限', () => {
  const now = Date.parse('2028-02-28T18:00:00+08:00');
  assert.equal(reminderTime('+1d2h3m', now), now + (1440 + 120 + 3) * 60000);
  assert.equal(reminderTime('+0m', now), now);
  assert.equal(reminderTime('+', now), now);
  assert.equal(reminderTime('2028-02-29 08:30', now), Date.parse('2028-02-29T08:30:00+08:00'));
  assert.ok(Number.isNaN(reminderTime('2027-02-29 08:30', now))); // non-leap year
  assert.ok(Number.isNaN(reminderTime('2028-04-31 10:00', now)));
  assert.ok(Number.isNaN(reminderTime('2028-03-01 24:00', now)));
  assert.ok(Number.isNaN(reminderTime('not-a-time', now)));

  assert.equal(reminderText('  喝\u200b水 [[SEND_STICKER: s1]]  '), '喝水');
  assert.equal(reminderText('[CQ:face,id=1] 喝水'), '');
  assert.equal(reminderText('含 [[ 残留'), '');
  assert.equal(reminderText('含 ］］ 残留'), '');
  assert.equal(reminderText('a\u2028b'), '');
  assert.equal(reminderText(123), '');

  // Respects custom maxLeadDays and \u2028 line separator, ignores code blocks
  const parsed = parseReminderDirectives(
    '```\n[[SET_REMINDER: +10m | 忽略]]\n```\n[[SET_REMINDER: +3d | 超期]]\u2028[[SET_REMINDER: +2d | 有效]]\u2029[[CANCEL_REMINDER: 吃药]]',
    { now, maxLeadDays: 2 },
  );
  assert.deepEqual(parsed, {
    creates: [{ dueAt: now + 2 * 86400000, text: '有效' }],
    cancels: ['吃药'],
  });
  assert.deepEqual(parseReminderDirectives(null), { creates: [], cancels: [] });
});

test('parseQqActionDirectives 解析 LIST/READ/SEND/POKE、优先顺序、上限与清洗', () => {
  assert.deepEqual(parseQqActionDirectives(null), { query: null, sends: [], poke: null });
  const text = [
    '```',
    '[[LIST_QQ]]',
    '[[POKE_QQ: private:11111]]',
    '```',
    '[[READ_QQ: GROUP:44444]]',
    '[[LIST_QQ]]', // second query ignored
    '[[SEND_QQ: PRIVATE:12345 | 你好\u0000 [[NO_REPLY]]]]',
    '[[SEND_QQ: group:44444 | 含]]非法]]',
    '[[SEND_QQ: group:44444 | ' + '字'.repeat(501) + ']]',
    '[[SEND_QQ: group:0123 | 首位零无效]]',
    '[[SEND_QQ: group:55555 | 第二条有效]]',
    '[[SEND_QQ: group:66666 | 超出上限]]',
    '[[POKE_QQ: group:44444:23456]]',
    '[[POKE_QQ: private:99999]]', // second poke ignored
  ].join('\n');

  assert.deepEqual(parseQqActionDirectives(text, { maxSendsPerTurn: 2 }), {
    query: { type: 'read', chatKey: 'group:44444' },
    sends: [
      { chatKey: 'private:12345', text: '你好' },
      { chatKey: 'group:55555', text: '第二条有效' },
    ],
    poke: { chatKey: 'group:44444', userId: '23456' },
  });

  assert.deepEqual(parseQqActionDirectives('[[LIST_QQ]]\n[[POKE_QQ: private:77777]]'), {
    query: { type: 'list' },
    sends: [],
    poke: { chatKey: 'private:77777', userId: '77777' },
  });
});

test('safeFileName、parseFileDirective 与 parseTextFileDirective 安全命名与正文提取', () => {
  assert.equal(safeFileName('  ../foo:bar*?.txt  '), 'foobar.txt');
  assert.equal(safeFileName('CON.txt'), '_CON.txt');
  assert.equal(safeFileName('nul'), '_nul');
  assert.equal(safeFileName('LPT9 .log'), '_LPT9 .log');
  assert.equal(safeFileName('...  ...'), '');
  // Byte cap (<= 190 bytes) for multi-byte UTF-8 characters
  const cjk = safeFileName('星'.repeat(100));
  assert.ok(Buffer.byteLength(cjk, 'utf8') <= 190);
  assert.equal(Array.from(cjk).length, 63); // 63 * 3 = 189 bytes

  // parseFileDirective
  assert.equal(parseFileDirective(null), null);
  assert.deepEqual(
    parseFileDirective('[[DOWNLOAD_FILE: https://example.com/a.pdf#sec1 | name = 报告:1.pdf ]]'),
    { url: 'https://example.com/a.pdf', name: '报告1.pdf' },
  );
  assert.deepEqual(
    parseFileDirective('[[DOWNLOAD_FILE: http://example.com/raw]]'),
    { url: 'http://example.com/raw', name: '' },
  );
  assert.equal(parseFileDirective('[[DOWNLOAD_FILE: ftp://example.com/a.pdf]]'), null);
  assert.equal(parseFileDirective('[[DOWNLOAD_FILE: https://u:p@example.com/a.pdf]]'), null);
  assert.equal(parseFileDirective('`[[DOWNLOAD_FILE: https://example.com/a.pdf]]`'), null);

  // parseTextFileDirective: skips unsafe ext / empty / unclosed / oversized / inside code fence
  assert.equal(parseTextFileDirective(null), null);
  assert.equal(parseTextFileDirective('```\n[[SEND_TEXT_FILE: a.txt]]\nhi\n[[/SEND_TEXT_FILE]]\n```'), null);
  assert.equal(parseTextFileDirective('[[SEND_TEXT_FILE: a.txt]]\n未闭合'), null);
  assert.equal(parseTextFileDirective('[[SEND_TEXT_FILE: run.exe]]\necho hi\n[[/SEND_TEXT_FILE]]'), null);
  assert.equal(parseTextFileDirective('[[SEND_TEXT_FILE: empty.md]]\n   \n[[/SEND_TEXT_FILE]]'), null);
  assert.equal(
    parseTextFileDirective('[[SEND_TEXT_FILE: big.txt]]\n' + 'a'.repeat(512 * 1024 + 1) + '\n[[/SEND_TEXT_FILE]]'),
    null,
  );

  // Appends .txt when extension missing & unwraps single inner markdown fence
  assert.deepEqual(
    parseTextFileDirective([
      '[[SEND_TEXT_FILE: bad.sh]]',
      'skip',
      '[[/SEND_TEXT_FILE]]',
      '[[SEND_TEXT_FILE: 笔记]]',
      '```md',
      '# 标题',
      '内容',
      '```',
      '[[/SEND_TEXT_FILE]]',
    ].join('\n')),
    { name: '笔记.txt', content: '# 标题\n内容' },
  );

  // Long CJK stem without extension stays <= 190 bytes after appending .txt
  const longStem = parseTextFileDirective(`[[SEND_TEXT_FILE: ${'测'.repeat(80)}]]\nok\n[[/SEND_TEXT_FILE]]`);
  assert.ok(longStem && longStem.name.endsWith('.txt'));
  assert.ok(Buffer.byteLength(longStem.name, 'utf8') <= 190);
});

test('parseImageSearchDirective、parseOriginalImageDirective、parseSearchPage/Artist、parseResendDirective', () => {
  assert.equal(parseImageSearchDirective(null), null);
  assert.deepEqual(parseImageSearchDirective('[[SEARCH_IMAGE: 昔涟]]'), {
    query: '昔涟', source: 'auto', count: 2, quality: 'hd',
  });
  assert.deepEqual(
    parseImageSearchDirective('[[SEARCH_IMAGE: 星穹\u0000铁道 | source=Pixiv | count=9 | quality=original]]', 3),
    { query: '星穹铁道', source: 'pixiv', count: 3, quality: 'original' },
  );
  assert.deepEqual(
    parseImageSearchDirective('[[SEARCH_IMAGE: 猫 | source=unknown | count=-5 | quality=raw]]'),
    { query: '猫', source: 'auto', count: 1, quality: 'hd' },
  );
  assert.equal(parseImageSearchDirective('[[SEARCH_IMAGE: ' + '图'.repeat(150) + ']]').query.length, 120);
  assert.equal(parseImageSearchDirective('`[[SEARCH_IMAGE: 猫]]`'), null);

  assert.deepEqual(parseOriginalImageDirective('[[SEND_ORIGINAL]]'), { msgId: '' });
  assert.deepEqual(parseOriginalImageDirective('[[SEND_ORIGINAL: -42]]'), { msgId: '-42' });
  assert.equal(parseOriginalImageDirective('[[SEND_ORIGINAL: 0]]'), null);
  assert.equal(parseOriginalImageDirective('[[SEND_ORIGINAL: 99999999999999999999]]'), null);
  assert.equal(parseOriginalImageDirective(null), null);

  assert.deepEqual(parseSearchPageDirective('[[SEARCH_PAGE: 100 | NEXT]]'), { msgId: '100', targetPage: 'next' });
  assert.deepEqual(parseSearchPageDirective('[[SEARCH_PAGE: -5 | prev]]'), { msgId: '-5', targetPage: 'prev' });
  assert.deepEqual(parseSearchPageDirective('[[SEARCH_PAGE: 100 | 12]]'), { msgId: '100', targetPage: 12 });
  assert.equal(parseSearchPageDirective('[[SEARCH_PAGE: 0 | next]]'), null);
  assert.equal(parseSearchPageDirective('[[SEARCH_PAGE: 100 | 0]]'), null);
  assert.equal(parseSearchPageDirective('[[SEARCH_PAGE: 100 | 1000000]]'), null);

  assert.deepEqual(parseSearchArtistDirective('[[SEARCH_ARTIST: 88 | count = 4]]'), { msgId: '88', count: 4 });
  assert.equal(parseSearchArtistDirective('[[SEARCH_ARTIST: 88 | count = 5]]'), null);
  assert.equal(parseSearchArtistDirective('[[SEARCH_ARTIST: 0 | count = 2]]'), null);

  assert.equal(parseResendDirective('[[RESEND_LAST_IMAGE]]'), 1);
  assert.equal(parseResendDirective('[[RESEND_LAST_IMAGE: 5]]'), 5);
  assert.equal(parseResendDirective('[[RESEND_LAST_IMAGE: 0]]'), null);
  assert.equal(parseResendDirective('[[RESEND_LAST_IMAGE: 6]]'), null);
});

test('parseImageDirective 严格区分 GENERATE_IMAGE 与 QZONE_IMAGE 及参数校验', () => {
  assert.deepEqual(imageOrientations, ['square', 'landscape', 'portrait']);
  assert.equal(maxDrawingPrompt, 3000);
  assert.equal(parseImageDirective(null), null);

  // Chat GENERATE_IMAGE ignores QZONE_IMAGE and vice versa
  assert.equal(parseImageDirective('[[QZONE_IMAGE: 日落]]'), null);
  assert.equal(parseImageDirective('[[GENERATE_IMAGE: 日落]]', { qzone: true }), null);

  assert.deepEqual(
    parseImageDirective('[[GENERATE_IMAGE: 星空下的猫 | orientation=landscape | ref=self, img1, self, img2]]'),
    { prompt: '星空下的猫', orientation: 'landscape', refs: ['self', 'img1', 'img2'] },
  );
  assert.deepEqual(
    parseImageDirective('[[QZONE_IMAGE: 午后咖啡 | orientation=portrait | ref=self]]', { qzone: true }),
    { prompt: '午后咖啡', orientation: 'portrait', refs: ['self'] },
  );

  // QZONE_IMAGE rejects img1..img4 refs; malformed options skip entire line and fall through
  assert.equal(parseImageDirective('[[QZONE_IMAGE: 猫 | ref=img1]]', { qzone: true }), null);
  assert.deepEqual(parseImageDirective([
    '[[GENERATE_IMAGE:   ]]',
    '[[GENERATE_IMAGE: ' + '画'.repeat(3001) + ']]',
    '[[GENERATE_IMAGE: 含\x07控制符]]',
    '[[GENERATE_IMAGE: 重复方向 | orientation=square | orientation=portrait]]',
    '[[GENERATE_IMAGE: 多等号 | orientation=square=1]]',
    '[[GENERATE_IMAGE: 未知参数 | style=anime]]',
    '[[GENERATE_IMAGE: 超额引用 | ref=self,img1,img2,img3,img4]]',
    '[[GENERATE_IMAGE: 合法回落]]',
  ].join('\n')), { prompt: '合法回落', orientation: 'square', refs: [] });
});

test('validLessonText、validWords 与 parseLearningDirectives 每类每轮仅取首条有效指令', () => {
  assert.equal(validLessonText('正常', 10), true);
  assert.equal(validLessonText('', 10), false);
  assert.equal(validLessonText('', 10, true), true);
  assert.equal(validLessonText(' 带空格', 10), false);
  assert.equal(validLessonText('a|b', 10), false);
  assert.equal(validLessonText('a`b', 10), false);
  assert.equal(validLessonText('a[b', 10), false);
  assert.equal(validLessonText('\uD800', 10), false); // lone surrogate fails isWellFormed
  assert.equal(validWords(['一', '二'], 2), true);
  assert.equal(validWords(['一', '二', '三'], 2), false);
  assert.equal(validWords([], 2), false);

  const first = parseLearningDirectives([
    '```',
    '[[DELETE_COMBO: 忽略]]',
    '```',
    '[[SAVE_COMBO: 早安，早上好 | sticker=S01 | order=sticker_first | text=早呀]]',
    '[[DELETE_COMBO: 早安]]', // combo already set
    '[[LEARN_MEME: 收到, 收到, ok | 好的收到 | scope=chat]]',
    '[[FORGET_MEME: 收到]]', // meme already set
    '[[NOTE_EVENT: 周年庆 | 周年，抽奖 | 200h]]', // clamped to 72
    '[[NOTE_EVENT: 第二个事件 | 忽略 | 10h]]', // event already set
  ].join('\n'));
  assert.deepEqual(first, {
    combo: { op: 'SAVE_COMBO', triggers: ['早安', '早上好'], stickerId: 's01', order: 'sticker_first', text: '早呀' },
    meme: { op: 'LEARN_MEME', trigger: '收到,ok', triggers: ['收到', 'ok'], reply: '好的收到', scope: 'chat' },
    event: { op: 'NOTE_EVENT', title: '周年庆', keywords: ['周年', '抽奖'], hours: 72 },
  });

  // Defaults, lower clamping, delete/forget, empty text in SAVE_COMBO
  const second = parseLearningDirectives([
    '[[SAVE_COMBO: 卖萌 | sticker=img2 | order=text_first | text=]]',
    '[[LEARN_MEME: 哈哈 | 笑死]]',
    '[[NOTE_EVENT: 维护 | 停服 | 1h]]',
  ].join('\n'));
  assert.deepEqual(second, {
    combo: { op: 'SAVE_COMBO', triggers: ['卖萌'], stickerId: 'img2', order: 'text_first', text: '' },
    meme: { op: 'LEARN_MEME', trigger: '哈哈', triggers: ['哈哈'], reply: '笑死', scope: 'global' },
    event: { op: 'NOTE_EVENT', title: '维护', keywords: ['停服'], hours: 6 },
  });

  const third = parseLearningDirectives([
    '[[DELETE_COMBO: 早安]]',
    '[[FORGET_MEME: 哈哈]]',
    '[[NOTE_EVENT: 默认时长 | 活动]]',
  ].join('\n'));
  assert.deepEqual(third, {
    combo: { op: 'DELETE_COMBO', target: '早安' },
    meme: { op: 'FORGET_MEME', trigger: '哈哈' },
    event: { op: 'NOTE_EVENT', title: '默认时长', keywords: ['活动'], hours: 48 },
  });

  // Rejects invalid sticker IDs, wrong field counts, unknown order/scope
  assert.deepEqual(parseLearningDirectives([
    '[[SAVE_COMBO: a | sticker=bad_id | order=text_first | text=hi]]',
    '[[SAVE_COMBO: a | sticker=s01 | order=invalid | text=hi]]',
    '[[LEARN_MEME: a | b | scope=invalid]]',
    '[[NOTE_EVENT: title | kw | 10d]]',
  ].join('\n')), {});
});
