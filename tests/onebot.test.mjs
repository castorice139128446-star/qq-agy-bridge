import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { makeConfig, makeLogger } from '../src/config.js';
import { messageId, normalizeEvent, normalizeHistoryEvent, OneBotClient, outgoingBubbles, parseSegments, SendQueue, splitText, validReplyMid } from '../src/onebot.js';
import { lookupQqFaceId, splitTextWithQqFaces } from '../src/qq-faces.js';

const group = { self_id: 12345, post_type: 'message', message_type: 'group', group_id: 444, user_id: 23456, message_id: -88, sender: { card: '小熊', nickname: '备用' } };
const text = (value) => ({ type: 'text', data: { text: value } });
const at = (qq) => ({ type: 'at', data: { qq } });
const quiet = { info() {}, warn() {}, error() {} };

test('OneBot 只为表情图片段加 subType，绘图图片段保持默认类型', async () => {
  const images = [];
  const path = fileURLToPath(import.meta.url);
  const sticker = { id: 's01', path, md5: 'sticker', desc: '招手', exists: () => true, release() {} };
  const queue = new SendQueue({ async action(_, { message }, options) {
    if (images.length) assert.equal(options.timeoutMs, 60000);
    images.push(message[0]); return { message_id: images.length }; } },
    makeConfig({ rateLimit: { minDelayMs: 0, maxDelayMs: 0 } }).rateLimit, {
      log: quiet, stickerStore: { acquire: () => sticker, markUsed() {} },
    });
  try {
    assert(await queue.sendSticker('private:23456', sticker.id, sticker.md5));
    assert(await queue.sendGeneratedImage('group:444', { path, md5: 'drawing', exists: () => true }, '测试画图'));
    assert(images.every((image) => image.type === 'image'));
    assert.equal(images[0].data.subType, 1);
    assert(!Object.hasOwn(images[1].data, 'subType'));
  } finally { await queue.stop(); }
});

test('OneBot 成功回执只接受数字 0 或字符串 0', async () => {
  let retcode;
  const client = new OneBotClient(makeConfig().onebot, {
    log: quiet, request: async () => Response.json({ retcode, status: 'ok', data: { message_id: 123 } }),
  });
  for (retcode of ['', false, null, '00', ' ']) await assert.rejects(client.action('send_group_msg'), /retcode/u);
  for (retcode of [0, '0']) assert.deepEqual(await client.action('send_group_msg'), { message_id: 123 });
});

test('群临时私聊与好友私聊隔离', () => {
  const event = { ...group, message_type: 'private', message: '你好' };
  assert.equal(normalizeEvent({ ...event, sub_type: 'group' }), null);
  assert.equal(normalizeEvent({ ...event, sub_type: 'friend' }).chatKey, 'private:23456');
});

test('OneBot 数组段、身份字段、引用和精确 @', () => {
  const message = normalizeEvent({ ...group, message: [at(12345), { type: 'reply', data: { id: -10 } }, text('小星你好'), { type: 'image' }, { type: 'face' }] });
  assert.deepEqual([message.chatKey, message.senderName, message.senderId, message.msgId, message.replyToMid, message.atMe], ['group:444', '小熊', '23456', '-88', '-10', true]);
  assert.equal(message.content, '@你 小星你好[图片][表情]');
  assert.equal(message.text, '小星你好');
  const pureAt = normalizeEvent({ ...group, message: [at(12345), at(23456)] });
  assert.equal(pureAt.content, '@你  @23456');
  assert.equal(pureAt.text, '');
  assert.equal(pureAt.atOther, false);
  assert.equal(normalizeEvent({ ...group, message: [at(23456)] }).atOther, true);
  assert.equal(normalizeEvent({ ...group, message: '[CQ:at,qq=23456][CQ:at,qq=all]' }).atOther, false);
  assert.equal(normalizeEvent({ ...group, message: '[CQ:at,qq=昵称12345]' }).atOther, false);
  for (const value of ['123450', '012345', '昵称12345', '12345x', 'all']) {
    assert.equal(normalizeEvent({ ...group, message: [at(value)] }).atMe, false);
  }
  assert.equal(normalizeEvent({ ...group, message: '小星 @12345' }).atMe, false);
  assert.equal(normalizeEvent({ ...group, message: '你好' }, '12346'), null);
});

test('CQ 实体只解码一次，图片表情与群/私聊撤回正确归一', () => {
  const raw = '[CQ:reply,id=17][CQ:at,qq=12345]好&amp;坏&#91;哈&#93;[CQ:image,file=a&#44;b][CQ:face,id=5]';
  const message = normalizeEvent({ ...group, raw_message: raw });
  assert.equal(message.content, '@你 好&坏[哈][图片][表情:流泪]');
  assert.equal(message.replyToMid, '17');
  assert.equal(message.atMe, true);
  assert.equal(parseSegments(raw)[3].data.file, 'a,b');
  assert.equal(normalizeEvent({ ...group, message: '&#91;CQ:at,qq=12345&#93;' }).atMe, false);
  assert.equal(normalizeEvent({ ...group, message: '[CQ:at,qq=123459]' }).atMe, false);
  assert.deepEqual(normalizeEvent({ ...group, post_type: 'notice', notice_type: 'group_recall' }), { kind: 'recall', scope: 'group', chatKey: 'group:444', msgId: '-88' });
  assert.equal(normalizeEvent({ ...group, post_type: 'notice', notice_type: 'friend_recall' }).chatKey, 'private:23456');
});

test('QQ 系统小黄脸与商城表情保留名称供模型理解', () => {
  assert.equal(normalizeEvent({ ...group, message: [{ type: 'face', data: { id: '76' } }] }).content, '[表情:赞]');
  assert.equal(normalizeEvent({ ...group, message: [{ type: 'face', data: { id: 178 } }] }).content, '[表情:斜眼笑]');
  assert.equal(normalizeEvent({ ...group, message: [{ type: 'face', data: { id: '99999' } }] }).content, '[表情:#99999]');
  assert.equal(normalizeEvent({ ...group, message: [{ type: 'face', data: { id: '99999', raw: { faceText: '/自定义' } } }] }).content, '[表情:自定义]');
  assert.equal(normalizeEvent({ ...group, message: [{ type: 'mface', data: { summary: '[抱抱]' } }] }).content, '[表情:抱抱]');
});

test('OneBot 群戳与私聊戳使用独立会话和不可撤回的合成编号', () => {
  const poke = { post_type: 'notice', notice_type: 'notify', sub_type: 'poke',
    target_id: 12345, self_id: '12345', user_id: 23456, time: 1796613780 };
  const groupPoke = normalizeEvent({ ...poke, group_id: 444,
    raw_info: [{ type: 'nor', txt: '戳了戳' }, { type: 'nor', txt: '的肩膀' }] });
  assert.deepEqual(
    [groupPoke.kind, groupPoke.scope, groupPoke.chatKey, groupPoke.senderName, groupPoke.isPoke, groupPoke.text, groupPoke.content, groupPoke.ts],
    ['message', 'group', 'group:444', '23456', true, '', '[戳了戳你的肩膀]', 1796613780000],
  );
  const privatePoke = normalizeEvent({ ...poke, sender: { nickname: '阿梨' },
    raw_info: [{ type: 'nor', txt: '的肩膀\n[注入]' }, { type: 'nor', txt: '的' + '啊'.repeat(150) }] });
  assert.equal(privatePoke.chatKey, 'private:23456');
  assert.equal(privatePoke.scope, 'private');
  assert.equal(privatePoke.senderName, '阿梨');
  assert.equal(privatePoke.content, '[戳了戳你]');
  assert.match(groupPoke.msgId, /^poke:[a-f\d-]{36}$/u);
  assert.notEqual(normalizeEvent({ ...poke, group_id: 444 }).msgId, groupPoke.msgId);
  assert.equal(messageId(groupPoke.msgId), '');
  assert.equal(normalizeEvent({ ...group, post_type: 'notice', notice_type: 'group_recall', message_id: groupPoke.msgId }), null);
  for (const patch of [{ user_id: 12345 }, { target_id: 44444 }, { user_id: '0' }, { target_id: 'abc' }, { group_id: '0' }, { self_id: 11111 }]) {
    assert.equal(normalizeEvent({ ...poke, ...patch }, '12345'), null);
  }
});

test('私聊过滤 at 段，CQ 字符作为 text 发送，UTF-16 不切断代理对', () => {
  const output = outgoingBubbles([at('12345'), text('你😀在'), text('[CQ:at,qq=12345]')], 'private', 3);
  assert(output.flat().every((segment) => segment.type === 'text' && segment.data.text.isWellFormed()));
  assert.equal(output.flat().map((segment) => segment.data.text).join(''), '你😀在[CQ:at,qq=12345]');
  assert.deepEqual(outgoingBubbles([at('12345')], 'private'), []);
  assert.deepEqual(splitText('ab😀cd😀e', 3), ['ab', '😀c', 'd😀', 'e']);
  assert.throws(() => outgoingBubbles('[object Object]', 'group'), /无效/);
  assert.throws(() => outgoingBubbles({ text: 'bad' }, 'private'), /出站/);
});

test('发送失败后可再次发送，成功后才去重，按会话限频并串行', async () => {
  let calls = 0;
  let clock = 100000;
  const sent = [];
  const waits = [];
  const config = makeConfig({ rateLimit: { minDelayMs: 10, maxDelayMs: 20, maxPerMinutePerChat: 2, maxPerHourPerChat: 3 } });
  const client = { async action(action, data) {
    if (++calls === 1) throw new Error('模拟失败');
    sent.push({ action, data });
    return { message_id: calls };
  } };
  const queue = new SendQueue(client, config.rateLimit, {
    now: () => clock, wait: async (ms) => { waits.push(ms); clock += ms; }, random: () => 0.5, log: quiet,
  });
  await assert.rejects(queue.send('group:999', '重试'), /模拟失败/);
  await Promise.all(['重试', '重试', '第二条', '分钟超限'].map((message) => queue.send('group:999', message)));
  await queue.send('private:999', [at('12345'), text('重试')]);
  clock += 60001;
  await queue.send('group:999', '第三条');
  await queue.send('group:999', '小时超限');
  assert.deepEqual(queue.stats, { failed: 1, sent: 4, deduplicated: 1, rateLimited: 2 });
  assert.deepEqual(waits, [15, 15, 15, 15, 15]);
  assert.deepEqual(sent.map(({ action, data }) => [action, data.message.map((segment) => segment.data.text)]), [
    ['send_group_msg', ['重试']], ['send_group_msg', ['第二条']], ['send_private_msg', ['重试']], ['send_group_msg', ['第三条']],
  ]);
  await queue.stop();
});

test('重连世代使旧连接的回调失效，鉴权只用正确编码的 query', async () => {
  const sockets = [];
  class FakeSocket extends EventTarget {
    constructor(url) { super(); this.url = url; sockets.push(this); }
    close() { this.dispatchEvent(new Event('close')); }
    message(data) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(data) })); }
  }
  const received = [];
  const config = makeConfig({ onebot: { accessToken: 'A +汉&' } });
  const client = new OneBotClient(config.onebot, { websocket: FakeSocket, onEvent: (event) => received.push(event), reconnectMin: 4, reconnectMax: 12 });
  try {
    client.start();
    assert.equal(new URL(sockets[0].url).searchParams.get('access_token'), 'A +汉&');
    sockets[0].dispatchEvent(new Event('error'));
    sockets[0].close();
    await new Promise((done) => setTimeout(done, 20));
    assert.equal(sockets.length, 2);
    sockets[0].message('过期');
    sockets[0].dispatchEvent(new Event('open'));
    assert.equal(client.state, 'connecting');
    sockets[1].dispatchEvent(new Event('open'));
    sockets[1].message('新一代');
    assert.deepEqual(received, ['新一代']);
    assert.equal(client.state, 'connected');
  } finally { client.stop(); }
});

test('HTTP 禁止重定向和远程 OneBot，响应及配置中的 token 会脱敏', async () => {
  const config = makeConfig({ onebot: { accessToken: 'ws+t', httpToken: 'http/t', wsUrl: 'ws://127.0.0.1:3101/?access_token=url%20token' } });
  assert.throws(() => makeConfig({ onebot: { wsUrl: 'ws://203.0.113.10:3101' } }), /不允许/);
  const lines = [];
  const log = makeLogger(config, { warn: (line) => lines.push(line) });
  log.warn('http/t', 'ws%2Bt', 'url%20token', 'url+token');
  assert.equal(lines[0], '[REDACTED] [REDACTED] [REDACTED] [REDACTED]');
  const client = new OneBotClient(config.onebot, { request: async (url, options) => {
    assert.equal(url.pathname, '/send_poke');
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.Authorization, 'Bearer http/t');
    return { ok: true, json: async () => ({ retcode: 102, wording: 'ws+t secret' }) };
  } });
  await assert.rejects(client.action('send_poke'), /retcode 102/);
});

const sendTime = 1800000000000;
function echoQueue(t, action, selfId = () => '12345') {
  const sent = [];
  const logs = [];
  const queue = new SendQueue({ action }, makeConfig({ rateLimit: { minDelayMs: 0, maxDelayMs: 0 } }).rateLimit, {
    selfId, log: { ...quiet, info: (line) => logs.push(line) }, now: () => sendTime, onSent: (row) => sent.push(row),
  });
  t.after(() => queue.stop());
  return { queue, sent, logs };
}

test('群聊超时和私聊返回 200 时，近期本人回显可确认送达、入账、去重', async (t) => {
  for (const scope of ['group', 'private']) {
    const calls = [];
    const isGroup = scope === 'group';
    const chatKey = scope + ':444';
    const { queue, sent, logs } = echoQueue(t, async (name, params, options) => {
      calls.push([name, params, options?.timeoutMs]);
      if (name.startsWith('send_')) throw new Error(isGroup ? 'OneBot 失败（超时）' : 'OneBot 失败（retcode 200）');
      return { messages: [{ time: sendTime / 1000 - 10, message_id: -123, message_type: scope,
        message: [text('  已'), text('送达  ')], ...(isGroup ? { post_type: 'message', user_id: 12345, group_id: 444 }
          : { post_type: 'message_sent', user_id: 444, target_id: 444 }) }] };
    });
    assert.equal(await queue.send(chatKey, '已送达'), true);
    assert.equal(await queue.send(chatKey, '已送达'), false);
    assert.equal(calls.length, 2);
    assert.equal(calls[0][0], isGroup ? 'send_group_msg' : 'send_private_msg');
    assert.deepEqual(calls[1], isGroup ? ['get_group_msg_history', { group_id: '444', count: 5 }, 6000]
      : ['get_friend_msg_history', { user_id: '444', count: 5 }, 6000]);
    assert.deepEqual(sent, [{ chatKey, scope, msgId: '-123', ts: sendTime, content: '已送达' }]);
    assert.deepEqual(logs, ['发送超时但已确认送达 ' + chatKey]);
    assert.deepEqual(queue.stats, { sent: 1, deduplicated: 1, rateLimited: 0, failed: 0 });
  }
});

test('历史中的他人、其他会话、过早或过晚、非完全匹配消息不作回执，历史为空也不重复发送', async (t) => {
  for (const empty of [false, true]) {
    const calls = [];
    const echo = { ...group, user_id: 12345, time: sendTime / 1000, message: '你好' };
    const { queue, sent } = echoQueue(t, async (name, params) => {
      calls.push([name, params]);
      if (name === 'get_group_msg_history') return { messages: empty ? [] : [
        { ...echo, user_id: 444 }, { ...echo, time: echo.time - 11 }, { ...echo, time: echo.time + 61 },
        { ...echo, message: '你好呀' }, { ...echo, group_id: 445 },
      ] };
      throw Object.assign(new Error('发送失败'), { retcode: 200 });
    });
    await assert.rejects(queue.send('group:444', '你好'), /发送失败/u);
    assert.equal(calls.length, 2);
    assert.equal(sent.length, 0);
    assert.equal(queue.stats.failed, 1);
    assert.equal(queue.stats.sent, 0);
  }
});

test('私聊历史失败、格式错误、账号改变、守卫失效或中止时均不盲目重发', async (t) => {
  for (const mode of ['throw', 'invalid', 'malformed', 'missingId', 'guard', 'abort', 'changed']) {
    const original = new Error('发送超时');
    let allowed = true;
    let self = '12345';
    const controller = new AbortController();
    const calls = [];
    const { queue, sent } = echoQueue(t, async (name) => {
      calls.push(name);
      if (name === 'send_private_msg') throw original;
      if (mode === 'throw') throw new Error('历史不可用');
      if (mode === 'invalid') return { messages: {} };
      if (mode === 'malformed') return { messages: [null, {}] };
      if (mode === 'missingId') return { messages: [{ user_id: 12345, time: sendTime / 1000, message: '你好' }] };
      if (mode === 'guard') allowed = false;
      if (mode === 'abort') controller.abort();
      if (mode === 'changed') self = '56789';
      return { messages: [] };
    }, () => self);
    const task = queue.send('private:444', '你好', () => allowed, '', { signal: controller.signal });
    if (mode === 'abort') assert.equal(await task, false);
    else await assert.rejects(task, (error) => error === original);
    assert.deepEqual(calls, ['send_private_msg', 'get_friend_msg_history']);
    assert.equal(queue.stats.failed, mode === 'abort' ? 0 : 1);
    assert.deepEqual(sent, []);
  }
});

test('图片、未核实账号及其他错误不触发历史确认', async (t) => {
  for (const mode of ['image', 'unknown', 'other']) {
    let calls = 0;
    const { queue } = echoQueue(t, async () => {
      calls++;
      throw new Error(mode === 'other' ? 'retcode 2000' : '超时');
    }, () => mode === 'unknown' ? '' : '12345');
    const task = mode === 'image' ? queue.sendGeneratedImage('group:444',
      { path: fileURLToPath(import.meta.url), md5: 'image', exists: () => true }, '图') : queue.send('group:444', '你好');
    await assert.rejects(task);
    assert.equal(calls, 1);
    assert.equal(queue.stats.failed, 1);
  }
});

test('好友申请只接受有效申请人和有限长度的非空标识', () => {
  const request = { post_type: 'request', request_type: 'friend', user_id: 23456, self_id: 12345,
    flag: ' mock-flag ', comment: '测试\n申请', via: '群聊', time: 1796613780 };
  assert.deepEqual(normalizeEvent(request, '12345'), { kind: 'friend_request', userId: '23456', selfId: '12345',
    flag: 'mock-flag', comment: '测试 申请', via: '群聊', ts: 1796613780000 });
  for (const bad of [{ user_id: 0 }, { user_id: 12345 }, { flag: 123 }, { flag: ' ' }, { flag: 'a'.repeat(257) },
    { self_id: 22222 }, { request_type: 'group' }]) assert.equal(normalizeEvent({ ...request, ...bad }, '12345'), null);
  const limited = normalizeEvent({ ...request, comment: '字'.repeat(210), via: '字'.repeat(90) });
  assert.deepEqual([limited.comment.length, limited.via.length], [200, 80]);
});

test('群成员增加通知校验群号、本人和默认子类型', () => {
  const notice = { post_type: 'notice', notice_type: 'group_increase', user_id: 22, operator_id: 33, group_id: 44, time: 100 };
  assert.deepEqual(normalizeEvent(notice, '11'), { kind: 'group_increase', userId: '22', operatorId: '33',
    groupId: '44', chatKey: 'group:44', selfId: '11', subType: 'approve', ts: 100000 });
  assert.equal(normalizeEvent(notice, '22'), null);
  assert.equal(normalizeEvent({ ...notice, group_id: 0 }), null);
  assert.equal(normalizeEvent({ ...notice, sub_type: 'invite' }).subType, 'invite');
});

test('合并转发按 Unicode 边界拆分节点，去重限流，保留摘要，明确失败改发文本', async (t) => {
  const calls = [], sent = [];
  const queue = new SendQueue({ async action(name, params) {
    calls.push([name, params]);
    if (name === 'send_private_forward_msg') throw new Error('unsupported');
    return { message_id: calls.length };
  } }, { minDelayMs: 0, maxDelayMs: 0, dedupeWindowMs: 60000, maxPerMinutePerChat: 1, maxPerHourPerChat: 10 },
  { log: quiet, selfId: () => '10000', onSent: (row) => sent.push(row) });
  t.after(() => queue.stop());
  const chunk = 'a'.repeat(999) + '🌈' + '文'.repeat(1100);
  assert(await queue.sendForward('group:123', [chunk], undefined, { botName: '名字', replyTarget: '234' }));
  const [action, data] = calls[0];
  assert.equal(action, 'send_group_forward_msg');
  assert.equal(data.group_id, '123');
  assert.equal(data.messages.length, 3);
  assert.deepEqual(data.messages[0], { type: 'node', data: { uin: '10000', name: '名字', content: [text('a'.repeat(999))] } });
  assert.equal(data.messages.map((node) => node.data.content[0].data.text).join(''), chunk);
  assert.equal(sent[0].content, Array.from(chunk).slice(0, 2000).join(''));
  assert.equal(sent[0].replyTarget, '234');
  assert.equal(await queue.sendForward('group:123', [chunk], undefined, { botName: '名字' }), false);
  assert.equal(await queue.sendForward('group:123', ['新内容']), false);
  assert.equal(queue.stats.deduplicated, 1);
  assert.equal(queue.stats.rateLimited, 1);
  assert.equal(await queue.sendForward('private:234', ['不发'], () => false), false);
  assert.equal(await queue.sendForward('private:234', ['不发'], undefined, { signal: AbortSignal.abort() }), false);
  assert(await queue.sendForward('private:234', ['原文']));
  assert.deepEqual(calls.slice(1).map(([name]) => name), ['send_private_forward_msg', 'send_private_msg']);
  assert.equal(calls[1][1].user_id, '234');
  assert.equal(calls[1][1].messages[0].data.name, '吉米奈');
  assert.deepEqual(calls[2][1].message, [text('原文')]);
  assert.equal(sent.length, 2);
});

test('合并转发途中取消、命中远端限流或守卫失效都不能再次发送普通气泡', async (t) => {
  for (const reason of ['cancel', 'guard', 'rate']) {
    let permitted = true;
    const calls = [];
    const abort = new AbortController();
    const queue = new SendQueue({ async action(name) {
      calls.push(name);
      if (reason === 'cancel') abort.abort();
      if (reason === 'guard') permitted = false;
      throw new Error(reason === 'rate' ? 'HTTP 429' : 'failed');
    } }, makeConfig({ rateLimit: { minDelayMs: 0, maxDelayMs: 0 } }).rateLimit,
    { log: quiet, selfId: () => '10000' });
    t.after(() => queue.stop());
    assert.equal(await queue.sendForward('group:123', ['内容'], () => permitted, { signal: abort.signal }), false);
    assert.deepEqual(calls, ['send_group_forward_msg']);
    assert.equal(queue.stats.sent, 0);
  }
});

test('仅 HTTP 历史补全字段并严格绑定会话，允许负 ID，拒绝零和错配', () => {
  const raw = { user_id: 23456, real_id: -8, message: '历史' };
  const direct = (row) => normalizeHistoryEvent(row, '12345', { scope: 'private', peerId: '23456' });
  const grouped = (row) => normalizeHistoryEvent(row, '12345', { scope: 'group', groupId: '444' });
  assert.equal(normalizeEvent(raw, '12345'), null);
  assert.equal(direct(raw).msgId, '-8');
  assert.equal(direct({ ...raw, user_id: 12345, target_id: 23456 }).isSelf, true);
  assert.equal(grouped({ ...raw, group_id: 444 }).chatKey, 'group:444');
  for (const patch of [{ user_id: 12345 }, { user_id: 12345, target_id: 999 }, { target_id: 999 },
    { user_id: 999 }, { group_id: 444 }, { post_type: 'notice' }, { self_id: 555 }, { message_type: 'group' }]) {
    assert.equal(direct({ ...raw, ...patch }), null);
  }
  for (const group_id of [445, undefined]) assert.equal(grouped({ ...raw, group_id }), null);
  for (const message_id of [0, '0', '-0', '000']) {
    assert.equal(messageId(message_id), '');
    assert.equal(normalizeEvent({ ...group, message_id }), null);
    assert.equal(direct({ ...raw, message_id }), null);
  }
});

test('HTTP 取消错误响应和过大流，仅暴露受控错误分类', async () => {
  let response, cancelled = 0;
  const client = new OneBotClient(makeConfig().onebot, { request: async () => response });
  for (const status of [503, 200]) {
    response = new Response(new ReadableStream({
      pull(controller) { controller.enqueue(new Uint8Array(1024 * 1024)); },
      cancel() { cancelled++; },
    }), { status });
    await assert.rejects(client.action('get_status'), status === 503 ? /HTTP 503/u : /响应过大/u);
  }
  assert.equal(cancelled, 2);
  response = Response.json({ retcode: 1200, wording: 'failed to resolve UID secret-value' });
  await assert.rejects(client.action('get_friend_msg_history'), (error) =>
    error.retcode === 1200 && error.wording === 'failed to resolve UID' && !error.message.includes('secret-value'));
});

test('发送记录按时淘汰，合并转发超时不退回普通气泡', async (t) => {
  let now = sendTime;
  const calls = [];
  const { queue } = echoQueue(t, async (name) => {
    calls.push(name);
    if (name.includes('forward')) throw new DOMException('timeout', 'TimeoutError');
    return { message_id: -1 };
  });
  queue.now = () => now;
  await queue.send('group:1', '1');
  now += 3600001;
  await queue.send('group:2', '2');
  assert.deepEqual([...queue.history.keys()], ['group:2']);
  await assert.rejects(queue.sendForward('group:3', ['3']));
  assert.deepEqual(calls, ['send_group_msg', 'send_group_msg', 'send_group_forward_msg']);
});

test('出站 [表情:名称] 自动转为 QQ 原生 face 消息段，保留代码块与未知标签，并支持入库与超时回显匹配', async (t) => {
  assert.equal(lookupQqFaceId('赞'), '76');
  assert.equal(lookupQqFaceId('踩'), '77');
  assert.equal(lookupQqFaceId('狗头'), '179');
  assert.equal(lookupQqFaceId('DOGE'), '179');
  assert.equal(lookupQqFaceId('#76'), '76');
  assert.equal(lookupQqFaceId(' 笑哭 '), '182');
  assert.equal(lookupQqFaceId('不存在的自定义表情'), '');

  assert.deepEqual(splitTextWithQqFaces('厉害[表情:赞][表情:赞][表情:狗头]'), [
    text('厉害'),
    { type: 'face', data: { id: '76' } },
    { type: 'face', data: { id: '76' } },
    { type: 'face', data: { id: '179' } },
  ]);
  assert.deepEqual(splitTextWithQqFaces('未知[表情:自定义]\n```\n[表情:赞]\n```\n再来[表情:踩]'), [
    text('未知[表情:自定义]\n```\n[表情:赞]\n```\n再来'),
    { type: 'face', data: { id: '77' } },
  ]);

  assert.deepEqual(outgoingBubbles([{ type: 'face', data: { id: '76' } }, text('棒[表情:#77]')], 'group'), [[
    { type: 'face', data: { id: '76' } },
    text('棒'),
    { type: 'face', data: { id: '77' } },
  ]]);
  assert.throws(() => outgoingBubbles([{ type: 'face', data: { id: 'abc' } }], 'group'), /无效出站表情/u);

  const calls = [];
  const { queue, sent, logs } = echoQueue(t, async (name, params) => {
    calls.push([name, params]);
    if (name === 'send_group_msg' && calls.length === 2) throw new Error('OneBot 失败（超时）');
    if (name === 'get_group_msg_history') {
      return {
        messages: [{
          post_type: 'message', message_type: 'group', group_id: 444, user_id: 12345,
          message_id: -55, time: sendTime / 1000,
          message: [text('收到了'), { type: 'face', data: { id: '76' } }],
        }],
      };
    }
    return { message_id: calls.length };
  });

  assert.equal(await queue.send('group:444', '点赞[表情:赞][表情:踩]'), true);
  assert.deepEqual(calls[0], ['send_group_msg', {
    group_id: '444',
    message: [text('点赞'), { type: 'face', data: { id: '76' } }, { type: 'face', data: { id: '77' } }],
  }]);
  assert.equal(sent[0].content, '点赞[表情:赞][表情:踩]');

  assert.equal(await queue.send('group:444', '收到了[表情:赞]'), true);
  assert.equal(sent[1].msgId, '-55');
  assert.equal(sent[1].content, '收到了[表情:赞]');
  assert.deepEqual(logs, ['发送超时但已确认送达 group:444']);
});

test('OneBot 出站 reply 引用段仅附在首气泡、不污染正文，且支持超时回查送达', async (t) => {
  assert.equal(validReplyMid('-35450173'), '-35450173');
  assert.equal(validReplyMid('9001'), '9001');
  for (const bad of ['', '0', '-0', 'poke:abc', '123abc', null]) assert.equal(validReplyMid(bad), '');

  assert.deepEqual(outgoingBubbles([{ type: 'reply', data: { id: '-88' } }, text('第一段第二段')], 'group', 3), [
    [{ type: 'reply', data: { id: '-88' } }, text('第一段')],
    [text('第二段')],
  ]);
  assert.deepEqual(outgoingBubbles([{ type: 'reply', data: { id: '88' } }], 'group'), []);
  assert.throws(() => outgoingBubbles([{ type: 'reply', data: { id: '0' } }, text('hi')], 'group'), /无效出站引用/u);

  const calls = [];
  const { queue, sent, logs } = echoQueue(t, async (name, params) => {
    calls.push([name, params]);
    if (name === 'send_group_msg' && calls.length === 2) throw new Error('OneBot 失败（超时）');
    if (name === 'get_group_msg_history') {
      return {
        messages: [{
          post_type: 'message', message_type: 'group', group_id: 444, user_id: 12345,
          message_id: -66, time: sendTime / 1000,
          message: [{ type: 'reply', data: { id: '-12' } }, text('接上那句')],
        }],
      };
    }
    return { message_id: calls.length };
  });

  assert.equal(await queue.send('group:444', '引用回复', () => true, '20011', { replyToMid: '-12' }), true);
  assert.deepEqual(calls[0], ['send_group_msg', {
    group_id: '444',
    message: [{ type: 'reply', data: { id: '-12' } }, text('引用回复')],
  }]);
  assert.equal(sent[0].content, '引用回复');
  assert.equal(sent[0].replyToMid, '-12');

  assert.equal(await queue.send('group:444', '接上那句', () => true, '20011', { replyToMid: '-12' }), true);
  assert.equal(sent[1].msgId, '-66');
  assert.equal(sent[1].content, '接上那句');
  assert.equal(sent[1].replyToMid, '-12');
  assert.deepEqual(logs, ['发送超时但已确认送达 group:444']);
});
