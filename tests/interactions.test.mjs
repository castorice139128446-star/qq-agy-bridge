import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeConfig } from '../src/config.js';
import { parseStickerReply } from '../src/stickers.js';
import { parseFileDirective, parseImageDirective, parseQqActionDirectives, parseReminderDirectives, hasNoReplyDirective,
  hasFollowRepeatDirective, parseReactDirective, parseReplyToDirective, stripReplyDirectives } from '../src/directives.js';
import { polishCasualReply, recentStyleHint, sanitizeUpstreamRefusal } from '../src/reply-style.js';
import { RepeatTracker } from '../src/repeat-chain.js';
import { TriggerGate } from '../src/trigger.js';

test('互动默认值与配置边界', () => {
  const config = makeConfig();
  assert.deepEqual(config.trigger.softAliases, ['猫猫', '小猫', '小紫']);
  assert.deepEqual(config.longForward, { enabled: true, groupMinChars: 280, privateMinChars: 420, minLines: 8 });
  for (const override of [{ trigger: { softAliases: [1] } }, { repeatChain: { minCount: 1 } },
    { groupWelcome: { batchWindowMs: -1 } }, { emojiReact: { enabled: 1 } }, { webui: { enabled: 'true' } },
    { replyStyle: { casualMaxChars: 2.5 } }, { longForward: { minLines: 0 } }]) assert.throws(() => makeConfig(override));
});

test('只处理英文拒答，保留引用、代码、正常解说与主人私聊原文', () => {
  for (const text of ["I'm sorry, but I can't help you with that.", 'As an AI language model, I cannot assist.',
    'I cannot fulfill this request.', 'This request violates our safety policy.', 'PROHIBITED_CONTENT', 'Against my safety guidelines']) {
    assert.equal(sanitizeUpstreamRefusal(text), '这个我接不住 换个话题吧');
    assert.equal(sanitizeUpstreamRefusal(text, { allowSilent: true }), '');
    assert.equal(sanitizeUpstreamRefusal(text, { isOwnerPrivate: true, allowSilent: true }), text);
  }
  for (const text of ['遇到 PROHIBITED_CONTENT 时可以检查日志', 'The error is "cannot fulfill this request"',
    '\x60\x60\x60\nPROHIBITED_CONTENT\n\x60\x60\x60', '猫猫在睡觉']) assert.equal(sanitizeUpstreamRefusal(text), text);
});

test('短句风格仅调整中文逗号与句号，按码点计长，提示只统计最近六条', () => {
  const style = makeConfig().replyStyle;
  assert.equal(style.commaToSpace, false);
  assert.equal(polishCasualReply('好呀，  马上来。', style), '好呀，  马上来');
  const spaced = { ...style, commaToSpace: true };
  assert.equal(polishCasualReply('好呀，  马上来。', spaced), '好呀 马上来');
  assert.equal(polishCasualReply('😀，好。', { ...spaced, casualMaxChars: 4 }), '😀 好');
  for (const text of ['太长'.repeat(16) + '。', '好，\n行。', 'https://example.org。', '\x60curl\x60。', 'D:\\x。', 'a/b。',
    '1,000。', '2.5。', '“嗯”。', '【吉米奈状态】。', '真的？', '好！', '哎…', '哦...']) assert.equal(polishCasualReply(text, spaced), text);
  for (const settings of [{ enabled: false }, { stripTrailingPeriod: false, commaToSpace: false }])
    assert.equal(polishCasualReply('好，嗯。', { ...style, ...settings }), '好，嗯。');
  assert.match(recentStyleHint(['笑死', '哦', '笑死我了']), /笑死/u);
  assert.match(recentStyleHint(['嗯呐', '好', '……', '啊']), /开头/u);
  assert.equal(recentStyleHint(['笑死笑死', '好', '嗯', '哎', '嗯', '哦', '笑死']), '');
});

test('REPLY_TO 引用指令只认独立行并支持正负消息号，清洗不漏出正文', () => {
  assert.equal(parseReplyToDirective('[[REPLY_TO: -35450173]]\n这波确实离谱'), '-35450173');
  assert.equal(parseReplyToDirective('  [[reply_to: #9081]]  \n接上'), '9081');
  for (const bad of ['[[REPLY_TO: 0]]', '[[REPLY_TO: -0]]', '[[REPLY_TO: abc]]', '正文 [[REPLY_TO: 123]]', '```\n[[REPLY_TO: 123]]\n```']) {
    assert.equal(parseReplyToDirective(bad), '');
  }
  assert.equal(stripReplyDirectives('[[REPLY_TO: -35450173]]\n这波确实离谱\n[[REPLY_TO: bad').trim(), '这波确实离谱');
});

test('复读和贴表情只认独立行，完整或残缺控制符不进正文', () => {
  assert(hasFollowRepeatDirective(' \n [[follow_repeat]] '));
  assert(!hasFollowRepeatDirective('别 [[FOLLOW_REPEAT]]'));
  for (const [i, name] of ['赞', 'heart', 'LoL', '狗头', 'applause', '火', 'cry', '问号', 'shock', 'ok', '1234567'].entries()) {
    assert.deepEqual(parseReactDirective('[[REACT: -44 | ' + name + ']]\n[[REACT: 赞]]'),
      { msgId: '-44', emojiId: ['76', '66', '182', '277', '144', '128293', '5', '32', '14', '124', '1234567'][i] });
  }
  for (const text of ['[[REACT: 0]]', '[[REACT: 12345678]]', '原文 [[REACT: 赞]]', '[[REACT: nope]]']) assert.equal(parseReactDirective(text), null);
  assert.equal(stripReplyDirectives('正文\n[[REACT: 赞]]\n[[FOLLOW_REPEAT]]\n[[react: 赞').trim(), '正文');
});

test('称呼与明确触发分开，提到名字但在回复其他人时忽略', () => {
  const gate = new TriggerGate(makeConfig({ bot: { name: '吉米奈' }, access: { allowAllGroups: true }, trigger: { keywords: ['查查'] } }),
    { byMid: (_, mid) => ({ is_self: mid === '10' }) });
  const row = { scope: 'group', chatKey: 'group:444', senderId: '20', text: '小紫' };
  for (const [props, reason] of [[{}, 'soft_name'], [{ text: '吉米奈' }, 'name'], [{ atMe: true }, 'at'],
    [{ replyToMid: '10' }, 'reply'], [{ text: '小紫查查' }, 'keyword']]) {
    assert.deepEqual(gate.classifyDetail({ ...row, ...props }), { tier: 'chat', reason });
  }
  for (const text of ['小紫', '吉米奈']) {
    assert.equal(gate.classify({ ...row, text, atOther: true }), null);
    assert.equal(gate.classify({ ...row, text, replyToMid: '11' }), null);
  }
});

test('连续复读分群按不同真人计数，过期、机器人、明确会话和复杂消息打断，冷却不重复', () => {
  let time = 0;
  const gate = { isIgnored: (id) => id === '7', isKnownBot: (id) => id === '8' };
  const tracker = new RepeatTracker({ enabled: true, windowMs: 30, minCount: 2, cooldownMs: 50 }, { gate, now: () => time });
  const observe = (senderId, changes) => tracker.observe({ chatKey: 'group:1', scope: 'group', senderId, text: ' 哈， 好。 ', ...changes });
  for (const other of [{ isSelf: true }, { senderId: '7' }, { senderId: '8' }, { isPoke: true }, { atMe: true },
    { replyToMid: '1' }, { text: '！' }, { text: '/go' }, { text: 'a'.repeat(81) }, { media: [{ type: 'image' }] }]) {
    assert.equal(observe('1'), null);
    assert.equal(observe('2', other), null);
  }
  observe('1');
  time = 31;
  assert.equal(observe('2'), null);
  assert.equal(observe('2'), null);
  assert.equal(observe('1', { chatKey: 'group:2' }), null);
  assert.equal(observe('3').text, '哈， 好。');
  assert.equal(tracker.last.size, 0);
  tracker.noteSent('group:1');
  assert.equal(observe('4'), null);
  observe('3', { text: '新' });
  assert.equal(observe('4', { text: '新' }), null);
  time += 51;
  const image = (id, media) => observe(id, { text: '', media: [{ type: 'image', ...media }] });
  assert.equal(image('2', { url: 'file:///tmp/1' }), null);
  assert.equal(image('3', { url: 'file:///tmp/1' }), null);
  image('1', { url: 'https://example.org/one#hi' });
  assert.equal(image('2', { url: 'https://example.org/one' }).kind, 'image');
  time += 51;
  image('1', { md5: 'abcd', file: 'one' });
  assert.equal(image('2', { md5: 'abcd', file: 'two' }).key, 'img:abcd');
});

test('围栏、行内及跨行代码保留原样，任何动作示例均不执行', () => {
  const example = ['[[SET_REMINDER: +1h | 停]]', '[[REACT: 赞]]', '[[SEND_STICKER: s12]]',
    '[[LIST_QQ]]', '[[NO_REPLY]]', '[[FOLLOW_REPEAT]]', '[[GENERATE_IMAGE: 示例]]',
    '[[DOWNLOAD_FILE: https://example.org/file]]'].join('\n');
  for (const quote of ['\x60\x60\x60js\n' + example + '\n\x60\x60\x60', '\x60\n' + example + '\n\x60',
    '示例 \x60[[REACT: 赞]]\x60', '~~~\n' + example + '\n~~~', '\x60\x60\x60\n' + example]) {
    assert.equal(parseReactDirective(quote), null);
    assert.equal(parseImageDirective(quote), null);
    assert.equal(parseFileDirective(quote), null);
    assert.equal(parseReminderDirectives(quote).creates.length, 0);
    assert(!parseQqActionDirectives(quote).query);
    assert(!hasNoReplyDirective(quote) && !hasFollowRepeatDirective(quote));
    assert.equal(parseStickerReply(quote).sendId, '');
    assert.equal(stripReplyDirectives(quote), quote);
  }
  assert.equal(parseReactDirective('\x60\x60\x60\n' + example + '\n\x60\x60\x60\n[[REACT: -7 | 赞]]').msgId, '-7');
});

test('单个句号保留，拒绝复读不占冷却，过期会话和冷却记录清理', () => {
  for (const text of ['。', '.']) assert.equal(polishCasualReply(text, makeConfig().replyStyle), text);
  let now = 1;
  const tracker = new RepeatTracker({ enabled: true, windowMs: 10, minCount: 2, cooldownMs: 50 }, { now: () => now });
  const offer = (chatKey, senderId, text) => tracker.observe({ scope: 'group', chatKey, senderId, text });
  for (const text of ['第一轮', '第二轮']) {
    offer('group:1', '1', text);
    assert(offer('group:1', '2', text));
  }
  tracker.noteSent('group:1');
  now += 60;
  offer('group:2', '3', '新的');
  assert(!tracker.streaks.has('group:1'));
  assert.equal(tracker.last.size, 0);
});

test('近期口吻跳过媒体占位，提醒少催睡和少自嘲，保留老大', () => {
  const labels = ['[表情: 破防晚安]', '[画图: 卸载睡觉]', '[搜图: 笑死]'];
  assert.equal(recentStyleHint([...labels, '老大', '老大', '笑死']), '');
  const hint = recentStyleHint([...labels, '老大快睡', '破防了', ...labels, '闭眼吧', '我把自己卸载了']);
  assert.match(hint, /别再反复催睡/u);
  assert.match(hint, /别反复说破防/u);
  assert.doesNotMatch(hint, /老大/u);
  assert.equal(recentStyleHint(['快睡', '好', '来了', '老大', '晚安']), '');
});
