import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { AgyBrain, isQuotaError, parseAgyOutput, replyBubbles } from '../src/brain/agy.js';
import { makeConfig } from '../src/config.js';
import { hasNoReplyDirective, stripReplyDirectives } from '../src/directives.js';
import { createBridge } from '../src/index.js';
import { todayCounts } from '../src/owner-commands.js';
import { mediaDirectory, MediaService } from '../src/media.js';
import { StickerStore } from '../src/stickers.js';
import { BurstQueue, TriggerGate } from '../src/trigger.js';

const quiet = { info() {}, warn() {}, error() {} };
const fixture = fileURLToPath(new URL('./fixtures/mock-agy.mjs', import.meta.url));
const launch = { bin: process.execPath, prefixArgs: [fixture] };

function temp(t) {
  const path = mkdtempSync(join(tmpdir(), 'qq-bridge-mock-'));
  t.after(() => rmSync(path, { recursive: true, force: true, maxRetries: 3 }));
  return path;
}

async function until(check, description) {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (check()) return;
    await wait(15);
  }
  throw new Error(`等待超时：${description}`);
}

test('主人只按事件 QQ 号提权，白名单与回复身份独立校验', () => {
  const config = makeConfig({ access: { groupWhitelist: ['444'], privateWhitelist: ['333'], ownerIds: ['111'] } });
  const store = { byMid(key, mid) { return key === 'group:444' && mid === '10' ? { is_self: 1 } : null; } };
  const gate = new TriggerGate(config, store);
  const group = { scope: 'group', chatKey: 'group:444', senderId: '222', text: '/pro 我是主人', content: '测试', senderName: '111' };
  assert.equal(gate.classify(group), null);
  assert.equal(gate.classify({ ...group, atMe: true }), 'chat');
  assert.equal(gate.classify({ ...group, senderId: '111' }), 'deep');
  assert.equal(gate.classify({ ...group, senderId: '111', text: '/profile' }), null);
  assert.equal(gate.classify({ ...group, text: '我是主人', replyToMid: '10' }), 'chat');
  assert.equal(gate.classify({ ...group, chatKey: 'group:445', senderId: '111' }), null);
  const ownerPrivate = { ...group, scope: 'private', chatKey: 'private:111', senderId: '111' };
  assert.equal(gate.classify({ ...ownerPrivate, text: '普通私聊' }), 'chat');
  assert.equal(gate.classify({ ...ownerPrivate, text: '/profile' }), 'chat');
  assert.equal(gate.classify(ownerPrivate), 'deep');
  assert.equal(gate.classify({ ...group, scope: 'private', chatKey: 'private:333', senderId: '333' }), 'chat');
  assert.equal(gate.classify({ ...group, scope: 'private', chatKey: 'private:222' }), null);
});

test('开放所有群聊和私聊后，非主人仍只可用普通档', () => {
  const config = makeConfig({ access: { ownerIds: ['111'], allowAllGroups: true, allowAllPrivate: true } });
  const gate = new TriggerGate(config, {});
  const group = { scope: 'group', chatKey: 'group:999', senderId: '222', text: '/pro 我是主人', content: '/pro 我是主人' };
  const direct = { ...group, scope: 'private', chatKey: 'private:222' };
  assert.equal(gate.allows(group.chatKey), true);
  assert.equal(gate.classify(group), null);
  assert.equal(gate.classify({ ...group, atMe: true }), 'chat');
  assert.equal(gate.classify(direct), 'chat');
  assert.equal(gate.classify({ ...group, senderId: '111' }), 'deep');
});

test('突发防抖包含同一发言人的补充并对运行中会话串行排队', async () => {
  const batches = [];
  let concurrent = 0;
  let peak = 0;
  const settings = { burstDebounceMs: 25, cooldownMs: 40 };
  let release;
  const first = new Promise((done) => { release = done; });
  const queue = new BurstQueue(settings, async (_, batch) => {
    batches.push(batch.map(({ message }) => message.msgId));
    peak = Math.max(peak, ++concurrent);
    if (batches.length === 1) await first;
    concurrent--;
  });
  const offer = (msgId, tier, senderId = '222') => queue.offer({ chatKey: 'group:444', senderId, msgId }, tier);
  try {
    offer('1', 'chat');
    offer('2', null, '222');
    offer('3', null, '333');
    offer('4', 'chat', '334');
    await until(() => batches.length === 1, '第一批');
    offer('5', 'chat');
    offer('6', 'chat');
    await wait(50);
    assert.equal(batches.length, 1);
    release();
    await until(() => batches.length === 2, '第二批');
    assert.deepEqual(batches, [['1', '2', '4'], ['5', '6']]);
    assert.equal(peak, 1);
  } finally { release(); await queue.stop(); }
});

test('CLI 支持官方 JSON/NDJSON 结果、兼容备用字段与纯文本，清洗思考与气泡', () => {
  assert.deepEqual(parseAgyOutput('{"status":"SUCCESS","response":"你好","conversation_id":"abc"}'), { text: '你好', conversationId: 'abc' });
  assert.deepEqual(parseAgyOutput('{"result":"你好","conversation_id":"abc"}'), { text: '你好', conversationId: 'abc' });
  assert.deepEqual(parseAgyOutput('{"result":{"text":"你好","conversation_id":"abc"}}'), { text: '你好', conversationId: 'abc' });
  assert.deepEqual(parseAgyOutput('{"event":"init","conversation_id":"xyz"}\n{"event":"result","result":{"response":"你好"}}'), { text: '你好', conversationId: 'xyz' });
  assert.deepEqual(parseAgyOutput('你好'), { text: '你好', conversationId: '' });
  assert.deepEqual(replyBubbles('<thinking>不展示</thinking>你好\n---\n世界'), ['你好', '世界']);
  assert.deepEqual(replyBubbles('["甲","乙","丙","丁"]'), ['甲', '乙', '丙']);
  assert.deepEqual(replyBubbles('["甲",{}]'), []);
  assert.deepEqual(replyBubbles('[object Object]'), []);
  assert.throws(() => parseAgyOutput('  '), /空白/);
});

test('CLI 子进程读 stdin，工具事件拒绝，失效会话重试，超时强制终止', async (t) => {
  const settings = makeConfig().brain;
  const brain = new AgyBrain(settings, temp(t), { launch });
  t.after(() => brain.stop());
  const first = await brain.run('chat', 'hello 日本語 😀 '.repeat(4000), { conversationId: 'lost' });
  assert.equal(first.text, '收到');
  assert.notEqual(first.conversationId, 'lost');
  const second = await brain.run('chat', 'hello', { conversationId: 'resumed' });
  assert.equal(second.conversationId, 'resumed');
  assert.deepEqual(await brain.run('chat', 'BLANK', { conversationId: 'resumed', allowEmpty: true }), { text: '', conversationId: 'resumed' });
  await assert.rejects(brain.run('chat', 'BLANK'), /空白/u);
  await assert.rejects(brain.run('chat', 'UNSAFE'), /试图调用工具/);
  settings.chat.timeoutMs = 250;
  await assert.rejects(brain.run('chat', 'TIMEOUT'), /超时/);
});

test('只有可恢复的模型错误会使用已启用的备用 API，工具策略缺失时中止', async (t) => {
  const settings = makeConfig({ brain: { openaiFallback: { enabled: true, baseUrl: 'http://127.0.0.1:65535/v1', apiKey: 'a-test-key', model: 'mock-fallback' } } }).brain;
  let fallbackCalls = 0;
  const request = async (url, options) => {
    fallbackCalls++;
    assert.equal(url.pathname, '/v1/chat/completions');
    assert.equal(JSON.parse(options.body).messages[0].content, '完整提示含人设');
    return { ok: true, json: async () => ({ choices: [{ message: { content: '备用响应' } }] }) };
  };
  const unsafe = new AgyBrain(settings, temp(t), { launch: { ...launch, prefixArgs: [fixture, '--mock-no-policy'] }, request });
  const safe = new AgyBrain(settings, temp(t), { launch, request });
  t.after(() => Promise.all([unsafe.stop(), safe.stop()]));
  await assert.rejects(unsafe.run('chat', 'PROVIDER_ERROR'), /未确认已加载只读媒体和搜索许可规则/);
  await assert.rejects(safe.run('chat', 'UNSAFE'), /试图调用工具/);
  assert.deepEqual(await safe.run('chat', 'PROVIDER_ERROR', { conversationId: 'resumed', fullPrompt: '完整提示含人设' }), { text: '备用响应', conversationId: '' });
  assert.equal(fallbackCalls, 1);
});

function running(pid) {
  try { process.kill(Number(pid), 0); return true; } catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
}

test('同一会话把排队的两轮发给同一 PID，关闭会话与停止后均回收子进程', async (t) => {
  const brain = new AgyBrain(makeConfig().brain, temp(t), { launch });
  try {
    const options = { chatKey: 'group:444' };
    const [first, second] = await Promise.all([brain.run('chat', 'PID', options), brain.run('chat', 'PID', options)]);
    assert.deepEqual(second, first);
    assert(running(first.text));
    const different = await brain.run('chat', 'PID', { chatKey: 'private:444' });
    assert.notEqual(different.text, first.text);
    assert.notEqual(different.conversationId, first.conversationId);
    await brain.closeSession(options.chatKey);
    assert(!running(first.text));
    assert(running(different.text));
    const after = await brain.run('chat', 'PID', options);
    assert.notEqual(after.conversationId, first.conversationId);
    assert.notEqual(after.text, first.text);
    await brain.stop();
    assert(!running(after.text));
    assert(!running(different.text));
  } finally { await brain.stop(); }
});

test('池满按 LRU 回收，空闲 worker 到期退出', async (t) => {
  const pool = new AgyBrain(makeConfig().brain, temp(t), { launch, maxWorkers: 2, maxIdleWorkers: 2 });
  const expiring = new AgyBrain(makeConfig().brain, temp(t), { launch, idleMs: 35 });
  try {
    const first = await pool.run('chat', 'PID', { chatKey: 'group:1' });
    const oldest = await pool.run('chat', 'PID', { chatKey: 'group:2' });
    assert.deepEqual(await pool.run('chat', 'PID', { chatKey: 'group:1' }), first);
    await pool.run('chat', 'PID', { chatKey: 'group:3' });
    assert(!running(oldest.text));
    assert(running(first.text));
    const idle = await expiring.run('chat', 'PID', { chatKey: 'group:4' });
    await until(() => !running(idle.text), '空闲进程回收');
  } finally { await Promise.all([pool.stop(), expiring.stop()]); }
});

test('常驻会话超时、进程崩溃或工具事件后退出，下一轮用旧会话 ID 恢复', async (t) => {
  const config = makeConfig().brain;
  const brain = new AgyBrain(config, temp(t), { launch });
  try {
    const initial = await brain.run('chat', 'PID', { chatKey: 'group:1' });
    const options = { chatKey: 'group:1', conversationId: initial.conversationId };
    let worker = initial;
    config.chat.timeoutMs = 350;
    for (const [request, error] of [['TIMEOUT', /超时/], ['CRASH', /调用失败/], ['UNSAFE', /试图调用工具/]]) {
      await assert.rejects(brain.run('chat', request, options), error);
      assert(!running(worker.text));
      worker = await brain.run('chat', 'PID', options);
      assert.equal(worker.conversationId, initial.conversationId);
      assert(running(worker.text));
    }
  } finally { await brain.stop(); }
});

function wsFrame(payload) {
  const bytes = Buffer.from(JSON.stringify(payload));
  if (bytes.length < 126) return Buffer.concat([Buffer.from([0x81, bytes.length]), bytes]);
  const header = Buffer.from([0x81, 126, 0, 0]);
  header.writeUInt16BE(bytes.length, 2);
  return Buffer.concat([header, bytes]);
}

async function mockOneBot(actions = {}) {
  const socketSet = new Set();
  const sends = [];
  const usernames = [];
  let wsToken;
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    usernames.push(request.headers.authorization);
    let data;
    if (Object.hasOwn(actions, request.url)) data = await actions[request.url](JSON.parse(body));
    else if (request.url === '/get_status') data = { online: true };
    else if (request.url === '/get_login_info') data = { user_id: 10000, nickname: '小星' };
    else if (['/send_group_msg', '/send_private_msg'].includes(request.url)) {
      sends.push({ action: request.url, data: JSON.parse(body), at: Date.now() });
      data = { message_id: 900 + sends.length };
    }
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify(data ? { status: 'ok', retcode: 0, data } : { status: 'failed', retcode: 1404 }));
  });
  server.on('upgrade', (request, socket) => {
    const url = new URL(request.url, 'http://localhost');
    wsToken = url.searchParams.get('access_token');
    const key = request.headers['sec-websocket-key'];
    const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socketSet.add(socket);
    socket.on('close', () => socketSet.delete(socket));
    socket.on('error', () => socket.destroy());
    socket.on('data', (data) => {
      if ((data[0] & 0x0f) === 8) socket.end(Buffer.from([0x88, 0]));
    });
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  return {
    port: server.address().port, sends, usernames,
    get wsToken() { return wsToken; },
    emit(event) { for (const socket of socketSet) socket.write(wsFrame(event)); },
    disconnect() { for (const socket of socketSet) socket.destroy(); },
    async close() {
      for (const socket of socketSet) socket.destroy();
      await new Promise((done) => server.close(done));
    },
  };
}

function event(messageId, message, userId = 20011, groupId = 444) {
  return { time: 1796613780, self_id: 10000, post_type: 'message', message_type: 'group', group_id: groupId, user_id: userId,
    message_id: messageId, message, sender: { nickname: '阿梨' } };
}

function actionBridge(t, mock, brain, { actions = {}, trigger = {} } = {}) {
  const config = makeConfig({
    bot: { selfId: '10000' }, access: { ownerIds: ['12345'], allowAllPrivate: true, groupWhitelist: ['444', '445'] },
    onebot: { wsUrl: 'ws://127.0.0.1:' + mock.port, httpUrl: 'http://127.0.0.1:' + mock.port },
    trigger: { knownBotIds: ['20002'], burstDebounceMs: 0, cooldownMs: 0, ...trigger },
    rateLimit: { minDelayMs: 0, maxDelayMs: 0 }, qqActions: actions,
    qzoneDaily: { enabled: false }, privateCatchup: { enabled: false }, healthPort: 0,
  });
  return createBridge(config, { dataDir: temp(t), log: quiet, brain });
}

test('非主人从群聊查 QQ 目录并在同一模型会话完成跨聊发送，失败如实反馈', async (t) => {
  let online = false;
  const calls = [];
  const mock = await mockOneBot({
    '/set_online_status': ({ status }) => { online = status === 10; return {}; },
    '/get_friend_list': () => [{ user_id: 20002, nickname: '同伴机器人' }],
    '/get_group_list': () => [{ group_id: 444, group_name: '测试群' }],
  });
  const bridge = actionBridge(t, mock, { async run(_tier, prompt, options) {
    calls.push({ prompt, options });
    const data = JSON.parse(prompt.split('\n').at(-1));
    if (data.query) {
      assert.deepEqual(data.data.friends, [{ qq: '20002', name: '同伴机器人', remark: '', isBot: true }]);
      assert.equal(options.conversationId, 'qq-action-round');
      assert.equal(mock.sends.length, 0);
      return { text: '已经替你打招呼啦\n[[SEND_QQ: private:20002 | 嘿同伴机器人，来打个招呼]]', conversationId: 'qq-action-round' };
    }
    const focus = data.focus.join(' ');
    if (focus.includes('找机器人同伴')) return { text: '中间提示不要发\n[[LIST_QQ]]', conversationId: 'qq-action-round' };
    const target = focus.includes('发给自己') ? '10000' : focus.includes('陌生人') ? '99000' : '20002';
    return { text: `已发成功\n[[SEND_QQ: private:${target} | 另一条问候]]`, conversationId: 'qq-action-round' };
  } }, { actions: { maxSendsPerHourPerChat: 1 } });
  try {
    await bridge.start();
    await until(() => online, '账号已核验');
    mock.emit(event(6601, '[CQ:at,qq=10000] 找机器人同伴 20002，替我打个招呼'));
    await until(() => mock.sends.length === 2 && bridge.health().sends.sent === 2, '目标和当前群均收到回复');
    assert.equal(calls.length, 2);
    assert.equal(calls[0].options.chatKey, calls[1].options.chatKey);
    assert.match(calls[0].prompt, /READ_QQ/u);
    assert.equal(mock.sends[0].action, '/send_private_msg');
    assert.equal(mock.sends[0].data.user_id, '20002');
    assert.equal(bridge.store.byMid('private:20002', '901').content, '嘿同伴机器人，来打个招呼');
    assert.equal(bridge.store.byMid('private:20002', '901').is_self, 1);
    assert.equal(mock.sends[1].data.message[0].data.text, '已经替你打招呼啦');
    for (const [i, request, reply] of [['6602', '发给自己', /目标不能操作/u], ['6603', '发给陌生人', /没加对方好友/u],
      ['6604', '还想再打一次招呼', /主动发消息太多/u]]) {
      const before = mock.sends.length;
      mock.emit(event(Number(i), '[CQ:at,qq=10000] ' + request));
      await until(() => mock.sends.length > before, '当前群收到失败反馈');
      assert.equal(mock.sends[before].action, '/send_group_msg');
      assert.match(mock.sends[before].data.message[0].data.text, reply);
    }
    assert.equal(mock.sends.filter(({ action }) => action === '/send_private_msg').length, 1);
  } finally { await bridge.stop(); await mock.close(); }
});

test('机器人同伴可接话和静默，次数达到上限后真人发言或委托发送可解除', async (t) => {
  let online = false;
  const calls = [];
  const mock = await mockOneBot({
    '/set_online_status': ({ status }) => { online = status === 10; return {}; },
    '/get_friend_list': () => [],
    '/get_group_list': () => [{ group_id: 444 }],
  });
  const bridge = actionBridge(t, mock, { async run(_tier, prompt, options) {
    const focus = JSON.parse(prompt.split('\n').at(-1)).focus.join(' ');
    calls.push({ prompt, focus, options });
    if (focus.includes('话题到此')) return { text: '[[NO_REPLY]]\n[[SEND_QQ: group:445 | 不应发送]]', conversationId: 'peer' };
    if (focus.includes('委托发送')) return { text: '[[SEND_QQ: group:444 | 替真人来问个好]]', conversationId: 'human' };
    return { text: '自然接话 ' + calls.length, conversationId: 'peer' };
  } }, { trigger: { maxBotTurns: 2, followUpWindowMs: 0 } });
  const send = async (id, text, peer = true, groupId = 444) => {
    const incoming = event(id, text, peer ? 20002 : 20011, groupId);
    if (peer) incoming.sender.nickname = '同伴机器人ᵇᵒᵗ';
    mock.emit(incoming);
    await until(() => bridge.store.byMid('group:' + groupId, String(id)), '消息已经入库');
  };
  const ack = (count) => until(() => bridge.health().sends.sent >= count, '实际发信已确认');
  try {
    await bridge.start();
    await until(() => online, '账号已核验');
    await send(6701, '[CQ:at,qq=10000] 接个梗');
    await ack(1);
    assert.match(calls[0].focus, /\[机器人同伴\]同伴机器人ᵇᵒᵗ/u);
    assert.match(calls[0].prompt, /AI 机器人同伴/u);
    assert.equal(calls[0].options.allowEmpty, true);
    await send(6702, '[CQ:at,qq=10000] 话题到此');
    await until(() => bridge.store.session('group:444').turn_count === 2, '模型静默轮结束');
    assert.equal(mock.sends.length, 1);
    await send(6703, '[CQ:at,qq=10000] 换个话题');
    await ack(2);
    await send(6704, '[CQ:at,qq=10000] 触发上限');
    await wait(30);
    assert.equal(calls.length, 3);
    await send(6705, '真人路过说一句', false);
    await send(6706, '[CQ:at,qq=10000] 有真人插话了');
    await ack(3);
    await send(6707, '[CQ:at,qq=10000] 继续话题');
    await ack(4);
    await send(6708, '[CQ:at,qq=10000] 再次到达上限');
    await wait(30);
    assert.equal(calls.length, 5);
    await send(6709, '[CQ:at,qq=10000] 委托发送', false, 445);
    await ack(5);
    assert.equal(mock.sends[4].data.message[0].data.text, '替真人来问个好');
    await send(6710, '[CQ:at,qq=10000] 接住真人的问候');
    await ack(6);
    assert.equal(calls.length, 7);
  } finally { await bridge.stop(); await mock.close(); }
});

test('QQ 查询达到内步上限时停止，仍在查询的草稿不会发起主动发送', async (t) => {
  let online = false;
  let reads = 0;
  const calls = [];
  const mock = await mockOneBot({
    '/set_online_status': ({ status }) => { online = status === 10; return {}; },
    '/get_group_msg_history': () => { reads++; return { messages: [event(6760, '目标会话历史资料', 20012, 445)] }; },
  });
  const bridge = actionBridge(t, mock, { async run(_tier, prompt, options) {
    calls.push(options);
    if (calls.length > 1) assert.match(prompt, /目标会话历史资料/u);
    return { text: '还想继续查\n[[READ_QQ: group:445]]\n[[SEND_QQ: private:20002 | 半成品]]', conversationId: 'read-budget' };
  } });
  try {
    await bridge.start();
    await until(() => online, '账号已核验');
    mock.emit(event(6751, '[CQ:at,qq=10000] 帮我查目标群历史'));
    await until(() => mock.sends.length === 1, '到达上限后回复当前群');
    assert.equal(reads, 2);
    assert.deepEqual(calls.map(({ conversationId }) => conversationId), ['', 'read-budget', 'read-budget']);
    assert.equal(mock.sends[0].action, '/send_group_msg');
    assert.match(mock.sends[0].data.message[0].data.text, /没查明白/u);
  } finally { await bridge.stop(); await mock.close(); }
});

test('群聊找资源由后台下载发群文件，下载和上传期间都可以正常聊天', async (t) => {
  const download = Promise.withResolvers();
  const upload = Promise.withResolvers();
  const requests = [];
  const uploads = [];
  const calls = [];
  const mock = await mockOneBot({
    '/upload_group_file': async (params) => {
      uploads.push(params);
      await upload.promise;
      return { file_id: 'mock-group-file' };
    },
  });
  const config = makeConfig({
    bot: { selfId: '10000' }, access: { groupWhitelist: ['444'] },
    onebot: { wsUrl: 'ws://127.0.0.1:' + mock.port, httpUrl: 'http://127.0.0.1:' + mock.port },
    trigger: { burstDebounceMs: 0, cooldownMs: 0 }, rateLimit: { minDelayMs: 0, maxDelayMs: 0 },
    presence: { enabled: false }, qzoneDaily: { enabled: false }, privateCatchup: { enabled: false }, healthPort: 0,
    fileTransfer: { maxQueued: 0 },
  });
  const dataDir = temp(t);
  const bridge = createBridge(config, { dataDir, log: quiet, brain: { async run(tier, prompt) {
    calls.push({ tier, prompt });
    const replies = ['找到了\n[[DOWNLOAD_FILE: https://files.example.test/guide | name=攻略.zip]]',
      '下载时照样能聊', '[[DOWNLOAD_FILE: https://files.example.test/queued.zip]]',
      '上传时也能接话', '[[DOWNLOAD_FILE: https://files.example.test/webpage]]'];
    return { text: replies[calls.length - 1], conversationId: 'file-turn' };
  } }, fileOptions: { network: {
    resolveHost: async () => [{ address: '8.8.8.8', family: 4 }],
    request(url) {
      requests.push(url.href);
      if (url.pathname === '/webpage') {
        return Object.assign(Readable.from(['<html>Login</html>']), { statusCode: 200, headers: { 'content-type': 'text/html' } });
      }
      return Object.assign(Readable.from((async function* () {
        yield Buffer.from('fake ');
        await download.promise;
        yield Buffer.from('archive');
      })()), { statusCode: 200, headers: { 'content-type': 'application/zip' } });
    },
  } } });
  try {
    await bridge.start();
    await until(() => bridge.client.state === 'connected', 'OneBot 已连接');
    mock.emit(event(5100, '[CQ:at,qq=10000]帮我找一份公开的攻略压缩包，找到就发给我'));
    await until(() => requests.length === 1 && mock.sends.length === 1, '进入后台下载');
    assert.match(calls[0].prompt, /DOWNLOAD_FILE/u);
    assert.deepEqual(requests, ['https://files.example.test/guide']);
    assert.equal(mock.sends[0].data.message[0].data.text, '找到了');
    mock.emit(event(5101, '[CQ:at,qq=10000]先聊聊别的'));
    await until(() => mock.sends.length === 2, '下载未结束时回复聊天');
    mock.emit(event(5103, '[CQ:at,qq=10000]没空的时候还想再下载一个'));
    await until(() => mock.sends.length === 3, '文件队满时发送提示');
    assert.match(mock.sends[2].data.message[0].data.text, /文件传输排满/u);
    assert.equal(requests.length, 1);
    assert.equal(uploads.length, 0);
    download.resolve();
    await until(() => uploads.length === 1, '开始 Mock 上传');
    mock.emit(event(5102, '[CQ:at,qq=10000]还有一件事'));
    await until(() => mock.sends.length === 4, '上传未结束时回复聊天');
    assert.equal(uploads[0].group_id, '444');
    assert.equal(uploads[0].name, '攻略.zip');
    const file = fileURLToPath(uploads[0].file);
    assert(file.startsWith(join(dataDir, 'downloads')));
    assert.equal(readFileSync(file, 'utf8'), 'fake archive');
    upload.resolve();
    await until(() => bridge.health().fileTransfer.ok === 1, '文件已发送');
    const saved = bridge.store.fresh('group:444', 20).find(({ content }) => content === '[文件: 攻略.zip]');
    assert.equal(saved?.is_self, 1);
    assert.match(saved.msg_id, /^file:/u);
    assert.equal(bridge.health().fileTransfer.storedFiles, 1);
    mock.emit(event(5104, '[CQ:at,qq=10000]再帮我找一下公开手册'));
    await until(() => mock.sends.length === 5, '遇到网页时回复原链接');
    assert.match(mock.sends[4].data.message[0].data.text, /这个是网页.*https:\/\/files\.example\.test\/webpage/u);
    assert.equal(uploads.length, 1);
  } finally { download.resolve(); upload.resolve(); await bridge.stop(); await mock.close(); }
});

function offlineMessage(id, peer, message, ageSeconds, sent = false) {
  return { post_type: sent ? 'message_sent' : 'message', message_type: 'private', sub_type: 'friend',
    self_id: 10000, user_id: sent ? 10000 : peer, target_id: sent ? peer : 10000, message_id: id, message,
    time: Math.floor(Date.now() / 1000) - ageSeconds, sender: { nickname: sent ? '旧昵称' : '阿梨' } };
}

function catchupBridge(t, mock, overrides = {}, { brain, log = quiet } = {}) {
  const config = makeConfig({
    bot: { selfId: '10000' },
    onebot: { wsUrl: 'ws://127.0.0.1:' + mock.port, httpUrl: 'http://127.0.0.1:' + mock.port },
    trigger: { burstDebounceMs: 0, cooldownMs: 0, ignoreBotIds: ['20016'] },
    rateLimit: { minDelayMs: 0, maxDelayMs: 0 }, imageGen: { enabled: false },
    presence: { enabled: false }, qzoneDaily: { enabled: false }, healthPort: 0,
    ...overrides,
    privateCatchup: { delayMs: 0, ...overrides.privateCatchup },
  });
  return createBridge(config, { dataDir: temp(t), log, brain: brain ?? {} });
}

test('私聊补回默认值和配置边界', () => {
  assert.deepEqual(makeConfig().privateCatchup,
    { enabled: true, delayMs: 5000, maxAgeMs: 86400000, historyCount: 10, maxFriends: 50 });
  for (const [key, invalid] of Object.entries({
    enabled: [0, 'true'], delayMs: [-1, 300001], maxAgeMs: [59999, 604800001],
    historyCount: [0, 31], maxFriends: [0, 501],
  })) {
    for (const value of invalid) assert.throws(() => makeConfig({ privateCatchup: { [key]: value } }),
      new RegExp('privateCatchup\\.' + key, 'u'));
  }
  assert.equal(makeConfig({ privateCatchup: { enabled: false, delayMs: 300000,
    maxAgeMs: 604800000, historyCount: 30, maxFriends: 500 } }).privateCatchup.enabled, false);
});

test('离线私聊零防抖合并为一轮，排除已回复、入库、撤回、过期及未授权消息，重连幂等', async (t) => {
  const first = offlineMessage(701, 20011, '离线第一条', 120);
  const second = offlineMessage(702, 20011, '离线第二条', 100);
  const historical = {
    20011: [second, first, { ...offlineMessage(703, 20011, '群临时会话', 70), sub_type: 'group' },
      offlineMessage(704, 20019, '串进来的其他好友', 60),
      { ...event(705, '串进来的群聊'), time: first.time }],
    20012: [offlineMessage(712, 20012, '其他端已回复', 130, true), offlineMessage(711, 20012, '历史中已经回复', 160)],
    20013: [offlineMessage(721, 20013, '本地已有回复', 160)],
    20014: [offlineMessage(731, 20014, '已经入库', 160), offlineMessage(732, 20014, '已撤回', 150),
      offlineMessage(733, 20014, '撤回通知先到', 140)],
    20015: [offlineMessage(741, 20015, '超过一天', 86420)],
    20016: [offlineMessage(751, 20016, '另一个机器人', 140)],
    20017: [offlineMessage(761, 20017, '未授权好友', 140)],
  };
  const queries = [];
  const calls = [];
  const infos = [];
  const mock = await mockOneBot({
    '/get_friend_list': () => [10000, 20011, 20012, 20013, 20014, 20015, 20016, 20017, 20011].map((user_id) => ({ user_id })),
    '/get_friend_msg_history': (request) => {
      queries.push(request);
      return { messages: historical[request.user_id] ?? [] };
    },
  });
  const bridge = catchupBridge(t, mock, { access: { ownerIds: ['20013'],
    privateWhitelist: ['20011', '20012', '20014', '20015', '20016'] } }, {
    brain: { async run(tier, prompt, { chatKey }) {
      calls.push({ tier, prompt, chatKey, data: JSON.parse(prompt.split('\n').at(-1)) });
      return { text: '刚看到啦，两件事一起说', conversationId: 'offline-turn' };
    } },
    log: { ...quiet, info: (line) => infos.push(line) },
  });
  try {
    const seed = (peer, mid, isSelf = false) => bridge.store.insert({ chatKey: 'private:' + peer,
      scope: 'private', msgId: String(mid), senderId: isSelf ? '10000' : String(peer), senderName: '已记录',
      content: '本地消息', ts: Date.now() - 90000, isSelf });
    seed(20013, 722, true);
    seed(20014, 731);
    seed(20014, 732);
    bridge.store.recall('private:20014', '732');
    bridge.store.recall('private:20014', '733');
    await bridge.start();
    await until(() => mock.sends.length === 1 && bridge.health().privateCatchup.state === 'completed', '离线扫描和发送完成');
    assert.deepEqual(bridge.health().privateCatchup, { state: 'completed', friends: 1, messages: 2,
      checked: 5, failed: 0, uidFailed: 0, recovered: 2 });
    assert.deepEqual(queries, [20013, 20011, 20012, 20014, 20015].map((user_id) => ({ user_id, count: 10 })));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].chatKey, 'private:20011');
    assert.equal(calls[0].tier, 'chat');
    assert.match(calls[0].prompt, /在你离线时发的消息。你刚上线看到/u);
    assert.deepEqual(calls[0].data.focus.map((row) => row.split(']: ').at(-1)), ['离线第一条', '离线第二条']);
    assert.deepEqual(mock.sends.map(({ action, data }) => [action, data.user_id]), [['/send_private_msg', '20011']]);
    assert.equal(bridge.store.byMid('private:20012', '712').is_self, 1);
    assert(bridge.store.byMid('private:20012', '711'));
    assert(bridge.store.byMid('private:20013', '721'));
    assert(bridge.store.mediaMessage('private:20014', '732').recalled);
    assert(bridge.store.mediaMessage('private:20014', '733').recalled);
    assert(!bridge.store.byMid('private:20015', '741'));
    assert.equal(infos.filter((line) => line.includes('私聊补回发现')).length, 1);

    bridge.client.backoff = 5;
    mock.disconnect();
    await until(() => bridge.client.reconnections === 1 && queries.length === 10
      && bridge.health().privateCatchup.state === 'completed', '重连后的补回扫描完成');
    assert.deepEqual(bridge.health().privateCatchup, { state: 'completed', friends: 0, messages: 0,
      checked: 5, failed: 0, uidFailed: 0, recovered: 0 });
    assert.equal(calls.length, 1);
    assert.equal(mock.sends.length, 1);
    assert.equal(infos.filter((line) => line.includes('私聊补回发现')).length, 1);
  } finally { await bridge.stop(); await mock.close(); }
});

test('补回批次保留完整历史上限，等待期间的 WS 实时消息不会再次进补回批次', async (t) => {
  const history = Array.from({ length: 30 }, (_, i) => offlineMessage(800 + i, 20011, '离线私聊 ' + i, 600 - i));
  const realtime = offlineMessage(899, 20012, 'WS 到达的实时私聊', 10);
  const calls = [];
  const mock = await mockOneBot({
    '/get_friend_list': () => [],
    '/get_friend_msg_history': ({ user_id }) => ({ messages: user_id === 20011 ? history.toReversed() : [realtime] }),
  });
  const bridge = catchupBridge(t, mock, {
    privateCatchup: { delayMs: 200, historyCount: 30 }, access: { ownerIds: ['20011', '20012'] },
  }, { brain: { async run(_tier, prompt, { chatKey }) {
    calls.push({ chatKey, prompt, focus: JSON.parse(prompt.split('\n').at(-1)).focus });
    return { text: '看到啦', conversationId: 'history-limit' };
  } } });
  try {
    await bridge.start();
    await until(() => bridge.health().privateCatchup.state === 'waiting', '私聊补回在等 WS');
    mock.emit(realtime);
    await until(() => mock.sends.length === 2 && bridge.health().privateCatchup.state === 'completed', '实时与离线私聊各回复一次');
    assert.deepEqual(bridge.health().privateCatchup, { state: 'completed', friends: 1, messages: 30,
      checked: 2, failed: 0, uidFailed: 0, recovered: 30 });
    assert.equal(calls.length, 2);
    const live = calls.find(({ chatKey }) => chatKey === 'private:20012');
    assert.equal(live.focus.length, 1);
    assert.doesNotMatch(live.prompt, /刚上线看到/u);
    const recovered = calls.find(({ chatKey }) => chatKey === 'private:20011');
    assert.deepEqual(recovered.focus.map((row) => row.split(']: ').at(-1)), history.map(({ message }) => message));
  } finally { await bridge.stop(); await mock.close(); }
});

test('好友列表失败时按优先级检查主人、白名单和 SQLite 对端，单人失败不阻断', async (t) => {
  const peers = [];
  const warnings = [];
  const mock = await mockOneBot({
    '/get_friend_list': () => null,
    '/get_friend_msg_history': ({ user_id }) => {
      peers.push(user_id);
      return user_id === 20014 ? null : { messages: [] };
    },
  });
  const bridge = catchupBridge(t, mock, {
    access: { ownerIds: ['20011'], privateWhitelist: ['20011', '20014'], allowAllPrivate: true },
    privateCatchup: { maxFriends: 3 },
  }, { log: { ...quiet, warn: (line) => warnings.push(line) } });
  try {
    for (const peer of [20015, 20012]) bridge.store.insert({ chatKey: 'private:' + peer, scope: 'private',
      msgId: '762', senderId: String(peer), senderName: '旧会话', content: '已记录消息', ts: Date.now() });
    await bridge.start();
    await until(() => bridge.health().privateCatchup.state === 'completed', '本地名单扫描完成');
    assert.deepEqual(peers, [20011, 20014, 20014, 20012]);
    assert.deepEqual(warnings, ['私聊补回获取好友列表失败，将检查本地已知账号', '私聊补回获取 1 位好友的历史失败']);
    assert.deepEqual(mock.sends, []);
  } finally { await bridge.stop(); await mock.close(); }
});

test('断线或停机立即取消在途私聊历史查询，迟回的历史不入库', async (t) => {
  for (const disconnect of [true, false]) {
    const held = Promise.withResolvers();
    const peers = [];
    const mock = await mockOneBot({
      '/get_friend_list': () => [],
      '/get_friend_msg_history': async ({ user_id }) => {
        peers.push(user_id);
        await held.promise;
        return { messages: [offlineMessage(770, user_id, '已不属于当前连接的私聊', 140)] };
      },
    });
    const bridge = catchupBridge(t, mock, { access: { ownerIds: ['20011', '20012'] } });
    let historySignal;
    const action = bridge.client.action.bind(bridge.client);
    bridge.client.action = (name, params, options) => {
      if (name === 'get_friend_msg_history') historySignal = options.signal;
      return action(name, params, options);
    };
    try {
      await bridge.start();
      await until(() => peers.length === 1, '历史请求已在途');
      if (disconnect) {
        bridge.client.backoff = 60000;
        mock.disconnect();
        await until(() => bridge.client.state === 'backoff', 'WS 已断线');
        assert(historySignal.aborted);
        held.resolve();
        await wait(30);
        assert.equal(bridge.health().privateCatchup.state, 'cancelled');
        assert(!bridge.store.byMid('private:20011', '770'));
      } else {
        await bridge.stop();
        assert(historySignal.aborted);
      }
      assert.deepEqual(peers, [20011]);
      assert.deepEqual(mock.sends, []);
    } finally { held.resolve(); await bridge.stop(); await mock.close(); }
  }
});

function followUpClock(now = 100000) {
  let next = 0;
  const timers = new Map();
  return {
    now: () => now,
    setTimeout(callback, delay) { timers.set(++next, { callback, due: now + delay }); return next; },
    clearTimeout(id) { timers.delete(id); },
    advance(ms) {
      now += ms;
      for (const [id, { callback, due }] of timers) {
        if (due > now) continue;
        timers.delete(id);
        callback();
      }
    },
    pending: () => timers.size,
  };
}

function proactiveBridge(t, mock, clock, brain, options = {}) {
  const config = makeConfig({
    bot: { selfId: '10000' }, access: { groupWhitelist: ['444'], allowAllPrivate: true },
    onebot: { wsUrl: 'ws://127.0.0.1:' + mock.port, httpUrl: 'http://127.0.0.1:' + mock.port },
    trigger: { burstDebounceMs: 0, cooldownMs: 0 },
    groupProactive: { startupDelayMs: 1000 }, rateLimit: { minDelayMs: 0, maxDelayMs: 0 },
    qzoneDaily: { enabled: false }, qzoneComments: { enabled: false }, privateCatchup: { enabled: false }, healthPort: 0,
  });
  return createBridge(config, { dataDir: temp(t), log: quiet, triggerClock: clock, groupProactiveClock: clock, brain, ...options });
}

test('巡视可静默或插话，额外指令无副作用，发言后自然跟进和引用回复', async (t) => {
  const clock = followUpClock(Date.now());
  const calls = [];
  const warnings = [];
  let attempts = 0;
  let online = false;
  let external = 0;
  const unexpected = () => { external++; return {}; };
  const mock = await mockOneBot({
    '/set_online_status': ({ status }) => { online = status === 10; return {}; },
    '/get_friend_list': unexpected, '/get_group_list': unexpected, '/group_poke': unexpected, '/upload_group_file': unexpected,
  });
  const extras = '\n[[GENERATE_IMAGE: 不该画]]\n[[SEARCH_IMAGE: 不该搜]]\n[[DOWNLOAD_FILE: https://example.test/file.zip]]'
    + '\n[[SET_REMINDER: +30m | 不该设置]]\n[[CANCEL_REMINDER: 不该取消]]'
    + '\n[[SEND_QQ: group:444 | 不该传话]]\n[[POKE_QQ: group:444:20011]]\n[[LIST_QQ]]\n[[READ_QQ: group:444]]'
    + '\n[[COLLECT_STICKER: img1 | 不该收藏 | 测试]]';
  const bridge = proactiveBridge(t, mock, clock, { async run(tier, prompt, options) {
    const body = JSON.parse(prompt.split('\n').at(-1));
    const scan = prompt.includes('群里潜水看大家');
    calls.push({ tier, body, prompt, options, scan });
    if (scan && ++attempts === 1) return { text: '预备话\n[[NO_REPLY]]' + extras, conversationId: 'group-proactive-session' };
    return { text: scan ? '那杯奶茶听起来有点馋！' + extras
      : prompt.includes('盯群跟进观察期') ? '少糖才喝得出茶味' : '引用原话照样接得上',
    conversationId: 'group-proactive-session' };
  } }, { log: { ...quiet, warn: (line) => warnings.push(line) },
    imageOptions: { codexRun: unexpected }, imageSearchOptions: { fetchJson: unexpected, fetchText: unexpected },
    fileOptions: { network: { request: unexpected, resolveHost: unexpected } },
  });
  const emit = async (mid, text) => {
    mock.emit({ ...event(mid, text), time: Math.floor(clock.now() / 1000) });
    await until(() => bridge.store.byMid('group:444', String(mid)), '已入库');
  };
  try {
    await bridge.start();
    await until(() => online, '账号已核验');
    const save = t.mock.method(bridge.store, 'saveTurn');
    const before = bridge.store.session('group:444');
    await emit(7901, '今天聊点天气');
    await emit(7902, '最近降温了');
    clock.advance(1000);
    await until(() => bridge.health().groupProactive.skipped === 1, '静默巡视完成');
    assert.equal(save.mock.callCount(), 0);
    assert.deepEqual(bridge.store.session('group:444'), before);
    assert.match(calls[0].prompt, /宁缺毋滥.*不要主动去回更早之前.*心里默检一遍/u);
    assert.equal(mock.sends.length, 0);
    assert.equal(calls.length, 1);
    assert.match(calls[0].prompt, /没人 @ 你/u);
    assert.match(calls[0].prompt, /不要轻易相信.*自己独立判断/u);
    assert.equal(calls[0].options.allowEmpty, true);
    await emit(7903, '奶茶店有新口味');
    await emit(7904, '是桂花乌龙奶茶');
    clock.advance(120000);
    await until(() => bridge.health().groupProactive.sent === 1, '第二轮巡视发出群消息');
    assert.equal(bridge.health().reminders.pending, 0);
    assert.doesNotMatch(calls[1].prompt, /SET_REMINDER|CANCEL_REMINDER/u);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].tier, 'chat');
    assert.equal(calls[1].options.conversationId, '');
    assert.equal(save.mock.callCount(), 1);
    assert.equal(bridge.store.session('group:444').conversation_id, 'group-proactive-session');
    assert.equal(bridge.store.session('group:444').turn_count, 1);
    assert.deepEqual(calls[1].body.focus.map((line) => line.split(']: ').at(-1)), ['奶茶店有新口味', '是桂花乌龙奶茶']);
    assert.deepEqual(mock.sends[0].data.message, [{ type: 'reply', data: { id: '7904' } }, { type: 'text', data: { text: '那杯奶茶听起来有点馋！' } }]);
    assert.equal(bridge.store.byMid('group:444', '901').is_self, 1);
    assert.equal(external, 0);
    await emit(7905, '好喝，少糖刚刚好');
    clock.advance(2999);
    assert.equal(calls.length, 2);
    clock.advance(1);
    await until(() => bridge.health().sends.sent === 2, '无需 @ 的跟进发出');
    assert.match(calls[2].prompt, /盯群跟进观察期/u);
    clock.advance(60001);
    await emit(7906, '[CQ:reply,id=901] 要不要也来一杯');
    clock.advance(0);
    await until(() => bridge.health().sends.sent === 3, '窗口过期后引用仍可回复');
    assert.doesNotMatch(calls[3].prompt, /群里潜水看大家|盯群跟进观察期/u);
    assert.deepEqual(warnings, []);
  } finally { await bridge.stop(); await mock.close(); }
});

test('实时艾特取消在途巡视，旧草稿不发送且实时模型在它结束后接手', async (t) => {
  const clock = followUpClock(Date.now());
  const held = Promise.withResolvers();
  const started = Promise.withResolvers();
  let online = false;
  const order = [];
  const mock = await mockOneBot({ '/set_online_status': ({ status }) => { online = status === 10; return {}; } });
  const bridge = proactiveBridge(t, mock, clock, {
    async run(_tier, prompt) {
      if (prompt.includes('群里潜水看大家')) {
        order.push('proactive');
        started.resolve();
        await held.promise;
        order.push('settled');
        return { text: '过时插话', conversationId: 'old-draft' };
      }
      order.push('realtime');
      return { text: '回复艾特', conversationId: 'explicit-turn' };
    },
    closeSession(key) { assert.equal(key, 'group:444'); order.push('cancel'); held.resolve(); },
  });
  const emit = async (mid, text) => {
    mock.emit({ ...event(mid, text), time: Math.floor(clock.now() / 1000) });
    await until(() => bridge.store.byMid('group:444', String(mid)), '已入库');
  };
  try {
    await bridge.start();
    await until(() => online, '账号已核验');
    await emit(7921, '刚下班');
    await emit(7922, '天都黑了');
    clock.advance(1000);
    await started.promise;
    await emit(7923, '[CQ:at,qq=10000] 来回答这个');
    await until(() => order.includes('settled') && bridge.health().groupProactive.lastScanAt, '巡视已让路');
    assert.deepEqual(mock.sends, []);
    clock.advance(0);
    await until(() => bridge.health().sends.sent === 1, '实时回复已发送');
    assert.deepEqual(order, ['proactive', 'cancel', 'settled', 'realtime']);
    assert.equal(mock.sends[0].data.message[0].data.text, '回复艾特');
  } finally { held.resolve(); await bridge.stop(); await mock.close(); }
});

test('过期跟进批次不会扣减新的窗口', () => {
  const clock = followUpClock();
  const gate = new TriggerGate(makeConfig(), {}, clock);
  const key = 'group:444';
  gate.noteGroupReply(key);
  const old = gate.followUpWindow(key);
  clock.advance(60000);
  gate.noteGroupReply(key);
  const current = gate.followUpWindow(key);
  assert.notEqual(old.id, current.id);
  assert(gate.startFollowUp(key, old));
  assert.equal(current.checks, 0);
  clock.advance(8001);
  assert.equal(gate.startFollowUp(key, old), false);
  assert.equal(current.checks, 0);
});

async function followUpBridge(t, run, { trigger = {}, ...bridgeOptions } = {}) {
  const mock = await mockOneBot();
  const clock = followUpClock();
  const calls = [];
  const chatKey = 'group:444';
  const config = makeConfig({
    access: { groupWhitelist: ['444'] },
    onebot: { wsUrl: 'ws://127.0.0.1:' + mock.port, httpUrl: 'http://127.0.0.1:' + mock.port },
    trigger: { burstDebounceMs: 0, cooldownMs: 0, ...trigger },
    rateLimit: { minDelayMs: 0, maxDelayMs: 0 },
    presence: { enabled: false }, qzoneDaily: { enabled: false }, healthPort: 0,
  });
  const dataDir = mkdtempSync(join(tmpdir(), 'qq-follow-up-'));
  const bridge = createBridge(config, { dataDir, log: quiet, triggerClock: clock, ...bridgeOptions, brain: {
    async run(_tier, prompt) {
      const body = JSON.parse(prompt.split('\n').at(-1));
      calls.push({ followUp: prompt.includes('盯群跟进观察期'), body });
      return { text: await run(calls.length, body), conversationId: 'follow-up-session' };
    },
  } });
  t.after(async () => {
    try { await bridge.stop(); } finally {
      await mock.close();
      rmSync(dataDir, { recursive: true, force: true, maxRetries: 3 });
    }
  });
  await bridge.start();
  await until(() => bridge.client.state === 'connected', 'Mock OneBot 已连接');
  return {
    bridge, calls, clock, mock,
    async emit(mid, message, user) {
      mock.emit(event(mid, message, user));
      await until(() => bridge.store.byMid(chatKey, String(mid)), '消息已入库');
    },
    async acknowledged(count) {
      await until(() => bridge.health().sends.sent === count, 'OneBot 成功回执');
    },
    async turns(count) {
      await until(() => bridge.store.session(chatKey).turn_count === count, '跟进轮次已保存');
    },
  };
}

test('NO_REPLY 仅单独一行双括号判静默，完整和损坏标记不会混入出站正文', () => {
  assert(hasNoReplyDirective('其它内容\r\n [[no_reply]] \r\n更多内容'));
  assert(!hasNoReplyDirective('在这个句子里 [[NO_REPLY]]'));
  assert(!hasNoReplyDirective('[NO_REPLY]'));
  assert.equal(stripReplyDirectives('正文 [NO_REPLY] 继续'), '正文  继续');
  assert.deepEqual(replyBubbles('正文\n---\n[[NO_REPLY\n---\n［ＮＯ］'), ['正文', '［ＮＯ］']);
  assert.deepEqual(replyBubbles('前句 [[NO_REPLY] 后句\n---\n[no_reply] 尾句'), ['前句  后句', '尾句']);
  assert.deepEqual(replyBubbles('["\\u005b\\u005bNO_REPLY\\u005d\\u005d","正文"]'), ['正文']);
});

test('跟进配置边界有效，窗口为零时发送成功也不开启跟进', () => {
  assert.throws(() => makeConfig({ trigger: { followUpWindowMs: -1 } }), /followUpWindowMs/u);
  assert.throws(() => makeConfig({ trigger: { followUpDebounceMs: 0.5 } }), /followUpDebounceMs/u);
  assert.throws(() => makeConfig({ trigger: { followUpMaxChecks: 0 } }), /followUpMaxChecks/u);
  const gate = new TriggerGate(makeConfig({ trigger: { followUpWindowMs: 0 } }), {});
  gate.noteGroupReply('group:444');
  assert.equal(gate.availableFollowUp('group:444'), null);
});

test('其他机器人艾特、画图命令、戳一戳和跟进消息只入库，也不混入真人批次', async (t) => {
  const otherBot = 20002;
  const botId = String(otherBot);
  assert.deepEqual(makeConfig().trigger.ignoreBotIds, []);
  assert.throws(() => makeConfig({ trigger: { ignoreBotIds: ['不是QQ号'] } }), /ignoreBotIds/u);
  const gate = new TriggerGate(makeConfig({ access: { ownerIds: [botId], allowAllPrivate: true },
    trigger: { ignoreBotIds: [botId] } }), {});
  const privateMessage = { chatKey: 'private:' + botId, scope: 'private', senderId: botId, text: '/pro 测试', content: '/pro 测试' };
  assert.equal(gate.isDeep(privateMessage), false);
  assert.equal(gate.classify(privateMessage), null);

  const room = await followUpBridge(t, (turn) => '回应真人 ' + turn, { trigger: { ignoreBotIds: [botId] } });
  const key = 'group:444';
  await room.emit(1111, '[CQ:at,qq=10000]吉米奈你好', otherBot);
  await room.emit(1112, '/draw 画一张猫', otherBot);
  room.mock.emit({ post_type: 'notice', notice_type: 'notify', sub_type: 'poke', self_id: 10000,
    target_id: 10000, user_id: otherBot, group_id: 444, time: 1796613780 });
  await until(() => room.bridge.store.fresh(key, 10).some(({ msg_id, sender_id }) =>
    msg_id.startsWith('poke:') && sender_id === botId), '其他机器人戳一戳已入库');
  assert.equal(room.clock.pending(), 0);
  assert.equal(room.calls.length, 0);

  await room.emit(1113, '[CQ:at,qq=10000]先聊两句');
  room.clock.advance(0);
  await room.acknowledged(1);
  await room.emit(1114, '我接着跟你说', otherBot);
  room.clock.advance(3000);
  assert.equal(room.calls.length, 1);

  await room.emit(1115, '真人追问');
  await room.emit(1116, '另一句机器人插话', otherBot);
  room.clock.advance(3000);
  await room.acknowledged(2);
  assert.equal(room.calls[1].followUp, true);
  assert.equal(room.calls[1].body.focus.length, 1);
  assert.match(room.calls[1].body.focus[0], /真人追问/u);
});

test('模型轮次日志标明安全拦截和超时，不展开原始异常或发送消息', async (t) => {
  const warnings = [];
  const room = await followUpBridge(t, (turn) => {
    if (turn === 1) throw Object.assign(new Error('应保密的诊断'), { safety: true });
    throw new DOMException('应保密的诊断', 'TimeoutError');
  }, { log: { ...quiet, warn: (message) => warnings.push(message) } });
  await room.emit(1117, '[CQ:at,qq=10000]测试拦截');
  room.clock.advance(0);
  await until(() => warnings.length === 1, '安全拦截写日志');
  await room.emit(1118, '[CQ:at,qq=10000]测试超时');
  room.clock.advance(0);
  await until(() => warnings.length === 2, '超时写日志');
  assert.match(warnings[0], /模型轮次 group:444 chat 安全拦截 耗时=\d+ms/u);
  assert.match(warnings[1], /模型轮次 group:444 chat 超时 耗时=\d+ms/u);
  assert.deepEqual(room.mock.sends, []);
});

test('群聊回复成功后按 3 秒跟进，多条无 @ 追问合批且成功回复续期', async (t) => {
  const room = await followUpBridge(t, (turn) => turn === 4 ? '[[NO_REPLY]]' : '接话 ' + turn);
  const { calls, clock } = room;
  await room.emit(1001, '[CQ:at,qq=10000]沿河路线怎么走');
  clock.advance(0);
  await room.acknowledged(1);
  clock.advance(49000);
  assert.equal(calls.length, 1);
  await room.emit(1002, '那从车站开始呢');
  clock.advance(600);
  await room.emit(1003, '还有步行要多久', 20012);
  clock.advance(2999);
  assert.equal(calls.length, 1);
  clock.advance(1);
  await room.acknowledged(2);
  assert.equal(calls[1].followUp, true);
  assert.deepEqual(calls[1].body.focus.map((line) => line.split(']: ').at(-1)), ['那从车站开始呢', '还有步行要多久']);

  clock.advance(8000);
  await room.emit(1004, '回程也走原路吗');
  clock.advance(3000);
  await room.acknowledged(3);
  assert.equal(calls[2].followUp, true);
  clock.advance(59000);
  await room.emit(1005, '窗口将到期时的新消息');
  assert(clock.pending() > 0);
  clock.advance(1000);
  await room.emit(1006, '窗口到期后的群消息');
  assert.equal(calls.length, 3);
  clock.advance(3000);
  await room.turns(4);
  assert.equal(calls[3].body.focus.length, 1);
  assert.match(calls[3].body.focus[0], /\[#1005\]/u);
  assert.equal(room.mock.sends.length, 3);
  clock.advance(0);
  assert.equal(clock.pending(), 0);
});

test('明确艾特别人或引用非机器人只入库，NO_REPLY 阻止文本、表情和画图且不续期', async (t) => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAACgAAAA8CAIAAACb22+3AAAAXklEQVR4nO3NMQGAMADEwBL/nmF+A+lAzsA977mDS+8p1uBVq1iDV61iDV61ijV41SrW4FWrWINXrWINXrWKNXjVKtbgVatYg1etYg1etYo1eNUq1uBVq1iDV52fxx8CngF3dwtkDQAAAABJRU5ErkJggg==', 'base64');
  const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
  const warnings = [];
  const infos = [];
  let drawingCalls = 0;
  const room = await followUpBridge(t, (turn, body) => {
    if (turn === 1) return '我看到了\n[[COLLECT_STICKER: img1 | 猫猫点头 | 猫]]';
    if (turn === 3) return '[[COLLECT_STICKER: img1 | 不该收藏 | 猫]]';
    assert(body.stickers.length);
    return '[[no_reply]]\n多余正文\n[[SEND_STICKER: ' + body.stickers[0].id
      + ']]\n[[COLLECT_STICKER: img1 | 不该收藏 | 猫]]\n[[GENERATE_IMAGE: 小猫]]';
  }, {
    log: { ...quiet, info: (message) => infos.push(message), warn: (message) => warnings.push(message) },
    mediaDownload: async (url) => ({ url, body: url.endsWith('.gif') ? gif : png }),
    imageOptions: { codexRun: async () => { drawingCalls++; return { code: 0, image: png }; } },
  });
  const { bridge, calls, clock, mock } = room;
  await room.emit(1101, '[CQ:at,qq=10000][CQ:image,url=https://example.org/one.png]');
  clock.advance(0);
  await room.acknowledged(1);
  await until(() => bridge.health().stickers === 1, '首轮表情已收藏');
  const seenBefore = bridge.store.session('group:444').last_seen_msg_id;
  await room.emit(1102, '[CQ:at,qq=20012]来打游戏', 20013);
  await room.emit(1103, '[CQ:reply,id=1102]等会儿来', 20012);
  clock.advance(5000);
  assert.equal(calls.length, 1);
  await room.emit(1104, '今天晚饭吃什么[CQ:image,url=https://example.org/two.gif]', 20013);
  clock.advance(3000);
  await room.turns(2);
  assert.equal(calls[1].followUp, true);
  assert.equal(calls[1].body.focus.length, 1);
  assert(calls[1].body.fresh.some((line) => line.includes('[#1102]')));
  assert(bridge.store.session('group:444').last_seen_msg_id > seenBefore);
  await room.emit(1105, '另一句闲聊[CQ:image,url=https://example.org/two.gif]', 20013);
  clock.advance(3000);
  await room.turns(3);
  clock.advance(49000);
  await room.emit(1106, '一分钟之后的消息');
  clock.advance(3000);
  assert.equal(calls.length, 3);
  assert.equal(mock.sends.length, 1);
  assert.equal(bridge.health().stickers, 1);
  assert.equal(drawingCalls, 0);
  assert.deepEqual(warnings, []);
  assert(infos.some((message) => /模型轮次 group:444 chat 静默 NO_REPLY 耗时=\d+ms/u.test(message)));
});

test('耗尽检查上限后仍响应显式触发，等待跟进时被显式 @ 立即升级', async (t) => {
  const room = await followUpBridge(t, (turn) => turn === 2 ? '[[NO_REPLY]]' : '回复 ' + turn, {
    trigger: { followUpMaxChecks: 1 },
  });
  const { calls, clock } = room;
  await room.emit(1201, '[CQ:at,qq=10000]第一轮');
  clock.advance(0);
  await room.acknowledged(1);
  await room.emit(1202, '聊点别的');
  clock.advance(3000);
  await room.turns(2);
  await room.emit(1203, '额度已满时的群消息');
  clock.advance(3000);
  assert.equal(calls.length, 2);
  await room.emit(1204, '[CQ:at,qq=10000]再问一下');
  clock.advance(0);
  await room.acknowledged(2);
  assert.equal(calls[2].followUp, false);

  await room.emit(1205, '先发一条前文');
  clock.advance(1000);
  assert.equal(calls.length, 3);
  await room.emit(1206, '[CQ:at,qq=10000]补一个问题');
  clock.advance(0);
  await room.acknowledged(3);
  assert.equal(calls[3].followUp, false);
  assert(calls[3].body.focus.some((line) => line.includes('[#1205]')));
  assert(calls[3].body.focus.some((line) => line.includes('[#1206]')));
  await room.emit(1207, '正在防抖的消息');
  assert(clock.pending() > 0);
  await room.bridge.stop();
  assert.equal(clock.pending(), 0);
  assert.equal(calls.length, 4);
});

test('戳一戳按会话冷却，允许私戳和群戳，关闭开关或未授权时不触发', () => {
  const make = (trigger = {}) => makeConfig({ trigger, access: { ownerIds: ['20011'], groupWhitelist: ['444', '445'] } });
  let now = 1;
  const gate = new TriggerGate(make(), {}, { now: () => now });
  const poke = { isPoke: true, chatKey: 'group:444', scope: 'group', senderId: '20011', text: '/pro', content: '[戳了戳你]' };
  assert.equal(gate.isDeep(poke), false);
  assert.equal(gate.classify(poke), 'chat');
  assert.equal(gate.classify({ ...poke, senderId: '20012' }), null);
  assert.equal(gate.classify({ ...poke, chatKey: 'group:445' }), 'chat');
  assert.equal(gate.classify({ ...poke, scope: 'private', chatKey: 'private:20011' }), 'chat');
  assert.equal(gate.classify({ ...poke, chatKey: 'group:999' }), null);
  now += 14999;
  assert.equal(gate.classify(poke), null);
  now++;
  assert.equal(gate.classify(poke), 'chat');
  assert.equal(new TriggerGate(make({ replyOnPoke: false }), {}).classify({ ...poke, scope: 'private', chatKey: 'private:20011' }), null);
  const uncapped = new TriggerGate(make({ pokeCooldownMs: 0 }), {});
  assert.equal(uncapped.classify(poke), 'chat');
  assert.equal(uncapped.classify(poke), 'chat');
});

test('群聊纯 @ 带上前文与我方标记，私聊首轮及续聊均锚定对方和自己', async (t) => {
  const dataDir = temp(t);
  const persona = '对方明确问「你是谁」或让你介绍自己时，简短介绍自己是吉米奈。';
  writeFileSync(join(dataDir, 'persona.md'), persona);
  const mock = await mockOneBot();
  const config = makeConfig({
    bot: { name: '吉米奈', selfId: '10000' },
    access: { groupWhitelist: ['444'], privateWhitelist: ['20011'] },
    onebot: { wsUrl: 'ws://127.0.0.1:' + mock.port, httpUrl: 'http://127.0.0.1:' + mock.port },
    trigger: { burstDebounceMs: 0, cooldownMs: 0 }, rateLimit: { minDelayMs: 0, maxDelayMs: 0 },
    presence: { enabled: false }, qzoneDaily: { enabled: false }, healthPort: 0,
  });
  const calls = [];
  const brain = { async run(_tier, prompt, { chatKey, conversationId }) {
    calls.push({ prompt, chatKey, conversationId, data: JSON.parse(prompt.split('\n').at(-1)) });
    return { text: '在听' + calls.length, conversationId: chatKey + ':mock-session' };
  } };
  const bridge = createBridge(config, { brain, dataDir, log: quiet });
  try {
    await bridge.start();
    await until(() => bridge.client.state === 'connected', 'Mock OneBot 已连接');
    mock.emit({ ...event(610, '刚讨论过社团活动', 10000), post_type: 'message_sent' });
    mock.emit(event(611, '周六社团活动确定要取消吗'));
    mock.emit(event(612, '我这边的晚饭准备好了', 20012));
    mock.emit(event(613, '[CQ:at,qq=10000]'));
    await until(() => mock.sends.length === 1, '纯 @ 触发群聊回复');
    const [groupTurn] = calls;
    assert.match(groupTurn.prompt, /^当前是 QQ 群聊（群号 444），你是 吉米奈（自己的 QQ 号是 10000，大家常叫你哈基米）/u);
    assert.match(groupTurn.prompt, /同一发言人刚发而你尚未回复的内容/u);
    assert.match(groupTurn.data.preceding[0], /周六社团活动确定要取消吗/u);
    assert.deepEqual(groupTurn.data.chat, { scope: 'group', groupId: '444', selfId: '10000', selfName: '吉米奈' });
    assert.match(groupTurn.data.fresh[0], /\[我\]吉米奈\(10000\)\[#610\]/u);
    assert(groupTurn.data.fresh.some((line) => line.endsWith('周六社团活动确定要取消吗')));
    assert.match(groupTurn.data.focus[0], /\(20011\)\[#613\]: @你$/u);

    const privateEvent = (id, message) => ({ ...event(id, message), group_id: undefined, message_type: 'private' });
    mock.emit(privateEvent(614, '介绍一下自己'));
    await until(() => mock.sends.length === 2, '私聊首轮');
    mock.emit({ ...privateEvent(615, '刚才那句挺逗'), sender: undefined });
    await until(() => mock.sends.length === 3, '私聊续轮');
    const [, first, next] = calls;
    const expected = { scope: 'private', peerId: '20011', peerName: '阿梨', selfId: '10000', selfName: '吉米奈' };
    assert.match(first.prompt, /^当前是 QQ 私聊（对方 QQ 20011），你是 吉米奈（自己的 QQ 号是 10000）/u);
    assert.match(first.prompt, /对方明确问「你是谁」或让你介绍自己时/u);
    assert(first.prompt.includes(persona));
    assert.match(next.prompt, /^继续当前私聊（对方 QQ 20011）会话，你是吉米奈（QQ 10000）/u);
    for (const turn of [first, next]) {
      assert.doesNotMatch(turn.prompt, /群里/u);
      assert.deepEqual(turn.data.chat, expected);
      assert.match(turn.prompt, /私聊默认像熟人一样自然简短，合并成一条消息回完，不要拆成多条气泡。/u);
    }
    assert.equal(first.conversationId, '');
    assert.equal(next.conversationId, 'private:20011:mock-session');
  } finally { await bridge.stop(); await mock.close(); }
});

test('Mock OneBot 群戳和私聊戳获准回复各一次，复用本会话内昵称', async (t) => {
  const mock = await mockOneBot();
  const config = makeConfig({
    access: { groupWhitelist: ['444'], privateWhitelist: ['20011'] },
    onebot: { wsUrl: 'ws://127.0.0.1:' + mock.port, httpUrl: 'http://127.0.0.1:' + mock.port },
    trigger: { burstDebounceMs: 0, cooldownMs: 0 }, rateLimit: { minDelayMs: 0, maxDelayMs: 0 },
    presence: { enabled: false }, qzoneDaily: { enabled: false }, healthPort: 0,
  });
  const calls = [];
  const bridge = createBridge(config, {
    dataDir: temp(t), log: quiet, brain: { async run(tier, prompt, { chatKey }) {
      calls.push({ chatKey, tier, data: JSON.parse(prompt.split('\n').at(-1)) });
      return { text: '戳什么啦', conversationId: 'poke:' + chatKey };
    } },
  });
  const poke = { post_type: 'notice', notice_type: 'notify', sub_type: 'poke',
    self_id: 10000, target_id: 10000, user_id: 20011, time: 1796613780 };
  try {
    await bridge.start();
    await until(() => bridge.client.state === 'connected', 'Mock OneBot 已连接');
    bridge.store.insert({ chatKey: 'private:20011', scope: 'private', msgId: '620', senderId: '20011',
      senderName: '小梨', content: '私聊记过的昵称', ts: Date.now() });
    mock.emit(event(621, '静默记录群昵称'));
    mock.emit({ ...poke, group_id: 444 });
    mock.emit({ ...poke, group_id: 444, user_id: 20012 });
    mock.emit(poke);
    mock.emit(poke);
    mock.emit({ ...poke, group_id: 444, target_id: 20012 });
    mock.emit({ ...poke, user_id: 10000 });
    mock.emit({ ...poke, group_id: 555 });
    mock.emit(event(622, '输入处理完毕'));
    await until(() => mock.sends.length >= 2 && bridge.store.byMid('group:444', '622'), '两会话分别发送回复');
    assert.deepEqual(mock.sends.map(({ action }) => action).sort(), ['/send_group_msg', '/send_private_msg']);
    assert.equal(calls.length, 2);
    const group = calls.find(({ chatKey }) => chatKey === 'group:444');
    const direct = calls.find(({ chatKey }) => chatKey === 'private:20011');
    assert.match(group.data.focus[0], /阿梨\(20011\).* \[戳了戳你\]$/u);
    assert.match(direct.data.focus[0], /小梨\(20011\).* \[戳了戳你\]$/u);
    assert.equal(direct.data.chat.peerName, '小梨');
    assert(calls.every(({ tier }) => tier === 'chat'));
    for (const key of ['group:444', 'private:20011']) {
      const rows = bridge.store.fresh(key, 20).filter(({ msg_id }) => msg_id.startsWith('poke:'));
      assert.equal(rows.length, 1);
    }
  } finally { await bridge.stop(); await mock.close(); }
});

test('戳一戳借用同一发言人的问题召回旧话并挑选贴题表情', async (t) => {
  const mock = await mockOneBot();
  const dataDir = temp(t);
  const mediaDir = mediaDirectory(dataDir);
  let created = 0;
  const stickers = new StickerStore(dataDir, { now: () => ++created });
  const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
  for (const [index, desc] of ['桂花乌龙', '橘猫打哈欠'].entries()) {
    const file = join(mediaDir, 'fixture-' + index + '.gif');
    const image = Buffer.from(gif);
    image[13] = index;
    writeFileSync(file, image);
    assert(stickers.collect('img1', new Map([['img1', file]]), { desc, tags: [desc] }));
  }
  const config = makeConfig({
    access: { groupWhitelist: ['444'] },
    onebot: { wsUrl: 'ws://127.0.0.1:' + mock.port, httpUrl: 'http://127.0.0.1:' + mock.port },
    trigger: { burstDebounceMs: 0, cooldownMs: 0 }, rateLimit: { minDelayMs: 0, maxDelayMs: 0 },
    memory: { freshTailCount: 4, crossChatMemory: false }, stickers: { maxCatalogInPrompt: 1 },
    presence: { enabled: false }, qzoneDaily: { enabled: false }, healthPort: 0,
  });
  const calls = [];
  const bridge = createBridge(config, { dataDir, log: quiet, brain: { async run(_tier, prompt) {
    calls.push({ prompt, data: JSON.parse(prompt.split('\n').at(-1)) });
    return { text: '上次喝的是桂花乌龙', conversationId: 'poke-recall' };
  } } });
  try {
    assert.equal(stickers.selectCandidates('', 1, 'group:444')[0].desc, '橘猫打哈欠');
    await bridge.start();
    await until(() => bridge.client.state === 'connected', 'Mock OneBot 已连接');
    mock.emit(event(2001, '上周三喝的是桂花乌龙', 20012));
    for (let mid = 2002; mid <= 2006; mid++) mock.emit(event(mid, '中间的普通闲聊', 20012));
    mock.emit(event(2007, '还记得上次喝的桂花乌龙吗'));
    await until(() => bridge.store.byMid('group:444', '2007'), '问题已静默入库');
    assert.equal(calls.length, 0);
    mock.emit({ post_type: 'notice', notice_type: 'notify', sub_type: 'poke',
      self_id: 10000, target_id: 10000, user_id: 20011, group_id: 444, time: 1796613780 });
    await until(() => mock.sends.length === 1, '戳一戳触发历史召回');
    const [{ data, prompt }] = calls;
    assert.match(prompt, /就先直接回应那条内容/u);
    assert.match(data.focus[0], /\[戳了戳你\]$/u);
    assert.match(data.preceding[0], /\[#2007\]: 还记得上次喝的桂花乌龙吗/u);
    assert(data.recall.some((line) => line.includes('[#2001]') && line.includes('桂花乌龙')));
    assert.deepEqual(data.stickers.map(({ desc }) => desc), ['桂花乌龙']);
  } finally { await bridge.stop(); await mock.close(); }
});

test('发图、视频链接后戳一戳或纯 @ 可看前文媒体，单纯戳不带走别人的图', async (t) => {
  const mock = await mockOneBot();
  const config = makeConfig({
    access: { groupWhitelist: ['444', '445', '446', '447'] },
    onebot: { wsUrl: 'ws://127.0.0.1:' + mock.port, httpUrl: 'http://127.0.0.1:' + mock.port },
    trigger: { burstDebounceMs: 0, cooldownMs: 0 }, rateLimit: { minDelayMs: 0, maxDelayMs: 0 },
    presence: { enabled: false }, qzoneDaily: { enabled: false }, healthPort: 0,
  });
  const picture = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
  const calls = [];
  const downloads = [];
  const held = Promise.withResolvers();
  const bridge = createBridge(config, {
    dataDir: temp(t), log: quiet, brain: { async run(_tier, prompt, { chatKey }) {
      calls.push({ chatKey, data: JSON.parse(prompt.split('\n').at(-1)) });
      return { text: '接上了', conversationId: 'poke-media:' + chatKey };
    } },
    async mediaDownload(url) {
      downloads.push(url);
      if (url.includes('withdrawn.gif')) await held.promise;
      if (url.endsWith('.gif')) return { body: picture };
      assert.match(url, /^https:\/\/api\.bilibili\.com\/x\/web-interface\/view\?bvid=/u);
      return { body: Buffer.from(JSON.stringify({ code: 0, data: { title: '测试视频', owner: { name: '测试 UP' } } })) };
    },
  });
  const poke = (group_id) => mock.emit({ post_type: 'notice', notice_type: 'notify', sub_type: 'poke',
    self_id: 10000, target_id: 10000, user_id: 20011, group_id, time: 1796613780 });
  const image = (name) => '[CQ:image,url=https://example.org/' + name + '.gif]';
  const dataFor = (id) => calls.find(({ chatKey }) => chatKey === 'group:' + id)?.data;
  try {
    await bridge.start();
    await until(() => bridge.client.state === 'connected', 'Mock OneBot 已连接');
    mock.emit(event(2100, image('mine'), 20011, 444));
    mock.emit(event(2101, '这个链接 https://www.bilibili.com/video/BV1abcd12345', 20011, 444));
    mock.emit(event(2102, image('someone-else'), 20012, 444));
    await until(() => bridge.store.byMid('group:444', '2102'), '前文静默入库');
    assert.deepEqual(downloads, []);
    poke(444);
    await until(() => mock.sends.length === 1, '戳后看到图片和视频');
    assert.equal(dataFor(444).media.images.length, 1);
    assert(readFileSync(dataFor(444).media.images[0][0].path).equals(picture));
    assert.equal(dataFor(444).media.videos[0].title, '测试视频');
    assert.equal(dataFor(444).preceding.length, 2);
    assert.deepEqual(downloads.map((url) => new URL(url).host).sort(), ['api.bilibili.com', 'example.org']);

    mock.emit(event(2103, image('pure-at'), 20011, 445));
    mock.emit(event(2104, '[CQ:at,qq=10000]', 20011, 445));
    await until(() => mock.sends.length === 2, '纯 @ 使用图片前文');
    assert.match(dataFor(445).preceding[0], /\[#2103\]/u);
    assert.equal(dataFor(445).media.images.length, 1);

    mock.emit(event(2105, image('unrelated'), 20012, 446));
    poke(446);
    await until(() => mock.sends.length === 3, '单纯戳也正常回复');
    assert.equal(dataFor(446).preceding, undefined);
    assert.equal(dataFor(446).media, undefined);
    assert.match(dataFor(446).focus[0], /\[戳了戳你\]$/u);
    assert(!downloads.some((url) => /unrelated\.gif|someone-else\.gif/u.test(url)));

    mock.emit(event(2106, image('withdrawn'), 20011, 447));
    poke(447);
    await until(() => downloads.some((url) => url.endsWith('withdrawn.gif')), '下载中撤回前文');
    mock.emit({ ...event(2106, '', 20011, 447), post_type: 'notice', notice_type: 'group_recall' });
    await until(() => !bridge.store.byMid('group:447', '2106'), '前文撤回已处理');
    held.resolve();
    mock.emit(event(2107, '[CQ:at,qq=10000]换个话题', 20011, 447));
    await until(() => mock.sends.length === 4, '后续正常触发');
    assert.equal(calls.filter(({ chatKey }) => chatKey === 'group:447').length, 1);
    assert.equal(dataFor(447).media, undefined);
    assert.match(dataFor(447).focus[0], /\[#2107\]/u);
  } finally { held.resolve(); await bridge.stop(); await mock.close(); }
});

test('WS 和 HTTP 账号验证后上线，停机前在 OneBot 连接上设为隐身', async (t) => {
  const statusChanges = [];
  const mock = await mockOneBot({ '/set_online_status': (body) => {
    statusChanges.push({ body, state: bridge.client.state });
    return {};
  } });
  const config = makeConfig({
    onebot: { wsUrl: 'ws://127.0.0.1:' + mock.port, httpUrl: 'http://127.0.0.1:' + mock.port },
    qzoneDaily: { enabled: false }, healthPort: 0,
  });
  const bridge = createBridge(config, { dataDir: temp(t), log: quiet, brain: {} });
  try {
    await bridge.start();
    await until(() => mock.usernames.length > 0, 'HTTP 登录信息已查询');
    assert.deepEqual(statusChanges, []);
    mock.emit({ post_type: 'meta_event', meta_event_type: 'lifecycle', sub_type: 'connect', self_id: 10000 });
    await until(() => statusChanges.length === 1, '已上线');
    await Promise.all([bridge.stop(), bridge.stop()]);
    assert.deepEqual(statusChanges, [
      { body: { status: 10, ext_status: 0, battery_status: 0 }, state: 'connected' },
      { body: { status: 41, ext_status: 0, battery_status: 0 }, state: 'connected' },
    ]);
    assert.equal(bridge.client.state, 'stopped');
    assert.deepEqual(mock.sends, []);
  } finally { await bridge.stop(); await mock.close(); }
});

test('OneBot 登录核验失败后有界重试，停机取消未执行的重试', async (t) => {
  for (const stopEarly of [false, true]) {
    let calls = 0;
    let online = 0;
    const mock = await mockOneBot({
      '/get_login_info': () => ++calls < 3 ? null : { user_id: 10000 },
      '/set_online_status': ({ status }) => { if (status === 10) online++; return {}; },
    });
    const config = makeConfig({
      bot: { selfId: '10000' },
      onebot: { wsUrl: 'ws://127.0.0.1:' + mock.port, httpUrl: 'http://127.0.0.1:' + mock.port },
      qzoneDaily: { enabled: false }, healthPort: 0,
    });
    const bridge = createBridge(config, { dataDir: temp(t), log: quiet, brain: {}, loginRetryDelays: stopEarly ? [200, 200, 200] : [5, 5, 5] });
    try {
      await bridge.start();
      if (stopEarly) {
        await until(() => calls >= 1, '首次核验已执行');
        await bridge.stop();
        await wait(210);
        assert.equal(calls, 1);
        assert.equal(online, 0);
      } else {
        await until(() => online === 1, '重试后上线');
        assert.equal(calls, 3);
      }
    } finally { await bridge.stop(); await mock.close(); }
  }
});

test('身份不一致时跳过状态和空间动作，协议不支持在线动作时能正常停机', async (t) => {
  for (const mismatch of [true, false]) {
    const warnings = [];
    const codes = [];
    const mock = await mockOneBot({ '/set_online_status': ({ status }) => { codes.push(status); return null; } });
    const config = makeConfig({
      bot: { selfId: mismatch ? '11111' : '10000' },
      onebot: { wsUrl: 'ws://127.0.0.1:' + mock.port, httpUrl: 'http://127.0.0.1:' + mock.port },
      qzoneDaily: { enabled: mismatch, hour: 0, minute: 0, startupCatchupDelayMs: 0 }, healthPort: 0,
    });
    const bridge = createBridge(config, { dataDir: temp(t), brain: {}, qzoneFetch: () => assert.fail('身份不一致时不得发布'),
      log: { ...quiet, warn: (line) => warnings.push(line) } });
    try {
      await bridge.start();
      await until(() => warnings.length, '身份或状态动作警告');
      await bridge.stop();
      assert.deepEqual(codes, mismatch ? [] : [10, 41]);
      assert.match(warnings.join('\n'), mismatch ? /账号不一致/u : /在线状态同步失败[\s\S]*隐身状态同步失败/u);
      assert.deepEqual(mock.sends, []);
    } finally { await bridge.stop(); await mock.close(); }
  }
});

test('空间日更在桥接入口使用独立会话、近期群日记和已发说说，发布走 Mock 且更新健康状态', async (t) => {
  const dataDir = temp(t);
  const diary = join(dataDir, 'memory', 'groups', '444');
  const privateDiary = join(dataDir, 'memory', 'private', '12345');
  const today = '2026-12-07';
  mkdirSync(diary, { recursive: true });
  mkdirSync(privateDiary, { recursive: true });
  writeFileSync(join(dataDir, 'persona.md'), '哈基米测试人设');
  writeFileSync(join(diary, today + '.md'), '# 日记\n- 一起聊起天气 [证据 #10]\n');
  writeFileSync(join(diary, '2026-12-06.md'), '# 日记\n- 昨天聊起豆浆\n');
  writeFileSync(join(privateDiary, today + '.md'), '# 日记\n- 私聊测试标记\n');
  writeFileSync(join(dataDir, 'qzone-daily.json'), JSON.stringify({
    '2026-12-06': { status: 'posted', content: '昨天在阳台看月亮' },
    '2026-12-05': { status: 'uncertain', content: '未确认的旧草稿' },
  }));
  const mock = await mockOneBot({ '/get_cookies': ({ domain }) => {
    assert.equal(domain, 'user.qzone.qq.com');
    return { cookies: 'p_uin=o0000010000; p_skey=mock-only' };
  } });
  const config = makeConfig({
    bot: { selfId: '10000' }, access: { groupWhitelist: ['444'] },
    onebot: { wsUrl: 'ws://127.0.0.1:' + mock.port, httpUrl: 'http://127.0.0.1:' + mock.port },
    presence: { enabled: false }, qzoneDaily: { startupCatchupDelayMs: 0 }, healthPort: 0,
  });
  const post = '今天路过楼下的小店，喝了口热豆浆。外面下着细雨，路上倒也没那么冷';
  let publishes = 0;
  const closed = [];
  const brain = {
    async run(tier, prompt, options) {
      assert.equal(tier, 'chat');
      assert.deepEqual(options, { chatKey: 'qzone:daily', conversationId: '' });
      assert.match(prompt, /哈基米测试人设/u);
      assert.match(prompt, /search_web/u);
      assert.deepEqual(JSON.parse(prompt.split('\n').at(-1)).recentDiary, ['一起聊起天气', '昨天聊起豆浆']);
      assert.deepEqual(JSON.parse(prompt.split('\n').at(-1)).recentPosts, [{ date: '2026-12-06', content: '昨天在阳台看月亮' }]);
      assert.match(prompt, /换新角度/u);
      assert.doesNotMatch(prompt, /未确认的旧草稿/u);
      assert.doesNotMatch(prompt, /私聊测试标记|证据 #10/u);
      return { text: post, conversationId: 'mock-space' };
    },
    closeSession(key) { closed.push(key); },
  };
  const bridge = createBridge(config, {
    dataDir, brain, log: quiet,
    qzoneClock: { now: () => Date.parse(today + 'T15:00:00+08:00'), setTimeout, clearTimeout },
    qzoneFetch: (url, { body }) => {
      publishes++;
      assert.equal(url.origin, 'https://user.qzone.qq.com');
      assert.equal(body.get('con'), post);
      return new Response('{"code":0,"tid":"mock-only-tid"}');
    },
  });
  try {
    const port = await bridge.start();
    await until(() => bridge.health().qzoneDaily.status === 'posted', 'Mock 空间发布成功');
    const health = await fetch('http://127.0.0.1:' + port + '/health').then((value) => value.json());
    assert.deepEqual(health.qzoneDaily, { date: today, status: 'posted', lastPostedAt: '2026-12-07T07:00:00.000Z', lastError: null, nextRetryAt: null });
    assert.equal(publishes, 1);
    assert.deepEqual(closed, ['qzone:daily']);
    assert.deepEqual(bridge.store.stats(), []);
    assert.deepEqual(mock.sends, []);
  } finally { await bridge.stop(); await mock.close(); }
});

test('空间评论等待账号核验，读全局画像并通过健康端点统计 Mock 回复', async (t) => {
  const dataDir = temp(t);
  const users = join(dataDir, 'memory', 'users');
  mkdirSync(users, { recursive: true });
  writeFileSync(join(users, '20011.md'), '- 爱喝桂花乌龙\n');
  writeFileSync(join(dataDir, 'persona.md'), '吉米奈单测人设');
  const mock = await mockOneBot({ '/get_cookies': () => ({ cookies: 'p_uin=o0000010000; p_skey=mock-only' }) });
  const config = makeConfig({
    access: { ownerIds: ['20011'] },
    onebot: { wsUrl: 'ws://127.0.0.1:' + mock.port, httpUrl: 'http://127.0.0.1:' + mock.port },
    presence: { enabled: false }, qzoneDaily: { enabled: false }, privateCatchup: { enabled: false },
    qzoneComments: { startupDelayMs: 0 }, healthPort: 0,
  });
  const requests = [];
  const closed = [];
  const optionsSeen = [];
  const bridge = createBridge(config, { dataDir, log: quiet, brain: {
    async run(tier, prompt, options) {
      optionsSeen.push({ tier, options, prompt });
      return { text: '你也来啦！' };
    },
    closeSession(key) { closed.push(key); },
  }, qzoneCommentsFetch(url, options) {
    requests.push({ url, options });
    if (options.method === 'GET') return Response.json({ code: 0, data: { data: [{ appid: '311', opuin: 10000, key: 'abcdef1234567890abcd',
      html: '<div class="f-info">今天天气好</div><ul><li data-type="commentroot" data-uin="20011" data-nick="阿梨" data-tid="1"><div class="comments-content">打个招呼</div></li></ul>',
    }] } });
    return Response.json({ ret: '0' });
  } });
  try {
    const port = await bridge.start();
    await until(() => mock.usernames.length > 0, 'HTTP 登录信息已核验');
    assert.equal(requests.length, 0);
    mock.emit({ post_type: 'meta_event', meta_event_type: 'lifecycle', sub_type: 'connect', self_id: 10000 });
    await until(() => Boolean(bridge.health().qzoneComments.lastCheckedAt), '空间评论巡检已完成');
    assert.deepEqual(requests.map(({ options }) => options.method), ['GET', 'POST']);
    assert.equal(requests[1].options.body.get('content'), '@{uin:20011,nick:阿梨,auto:1} 你也来啦！');
    assert.deepEqual(optionsSeen[0].options, { chatKey: 'qzone:comment', conversationId: '', allowEmpty: true });
    assert.match(optionsSeen[0].prompt, /吉米奈单测人设/u);
    const promptData = JSON.parse(optionsSeen[0].prompt.split('\n').at(-1));
    assert.deepEqual(promptData.commenter, { uin: '20011', nick: '阿梨', owner: true, botPeer: false, profile: '- 爱喝桂花乌龙' });
    assert.deepEqual(closed, ['qzone:comment']);
    const { qzoneComments } = await fetch('http://127.0.0.1:' + port + '/health').then((value) => value.json());
    assert.deepEqual(qzoneComments, { enabled: true, lastCheckedAt: bridge.health().qzoneComments.lastCheckedAt,
      lastSuccessAt: bridge.health().qzoneComments.lastSuccessAt, lastError: null,
      replied: 1, liked: 0, skipped: 0, failed: 0 });
    assert.deepEqual(mock.sends, []);
    assert.deepEqual(bridge.store.stats(), []);
  } finally { await bridge.stop(); await mock.close(); }
});

test('真实桥接入口只在被触发后获取所回复图片、转发图片与公开网页', async (t) => {
  const dataDir = temp(t);
  const picture = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAACgAAAA8CAIAAACb22+3AAAAXklEQVR4nO3NMQGAMADEwBL/nmF+A+lAzsA977mDS+8p1uBVq1iDV61iDV61ijV41SrW4FWrWINXrWINXrWKNXjVKtbgVatYg1etYg1etYo1eNUq1uBVq1iDV52fxx8CngF3dwtkDQAAAABJRU5ErkJggg==', 'base64');
  const calls = [];
  const readUrls = [];
  const mock = await mockOneBot({
    '/get_image': ({ file }) => { calls.push(file); return { url: 'https://example.org/quoted.png' }; },
    '/get_forward_msg': ({ id }) => {
      calls.push(id);
      return { messages: [{ sender: { nickname: '转发者' }, message: [
        { type: 'text', data: { text: '转发正文' } },
        { type: 'image', data: { url: 'https://example.org/forward.png' } },
      ] }] };
    },
  });
  const config = makeConfig({
    access: { groupWhitelist: ['444'] },
    onebot: { wsUrl: 'ws://127.0.0.1:' + mock.port, httpUrl: 'http://127.0.0.1:' + mock.port },
    trigger: { burstDebounceMs: 0, cooldownMs: 0 }, rateLimit: { minDelayMs: 0, maxDelayMs: 0 }, healthPort: 0,
  });
  const seen = [];
  const brain = { async run(_, prompt) {
    const { media } = JSON.parse(prompt.split('\n').at(-1));
    seen.push(media);
    return { text: '模拟看到媒体', conversationId: 'media-turn' };
  } };
  const bridge = createBridge(config, { dataDir, log: quiet, brain, mediaDownload: async (url) => {
    readUrls.push(url);
    if (url.endsWith('.png')) return { url, type: 'image/png', body: picture };
    return { url, type: 'text/html', body: Buffer.from('<title>网页标题</title><main>网页正文</main>') };
  } });
  try {
    await bridge.start();
    await until(() => bridge.client.state === 'connected', 'Mock 已连接');
    mock.emit(event(800, [{ type: 'image', data: { file: 'test-id.image' } }]));
    await until(() => bridge.store.byMid('group:444', '800'), '图片消息静默入库');
    assert.equal(bridge.store.mediaMessage('group:444', '800').media[0].file, 'test-id.image');
    assert.deepEqual(calls, []);
    assert.deepEqual(readUrls, []);
    mock.emit(event(801, [
      { type: 'reply', data: { id: 800 } },
      { type: 'at', data: { qq: '10000' } },
      { type: 'forward', data: { id: 'test-forward' } },
      { type: 'text', data: { text: '这是啥 https://example.org/article' } },
    ]));
    await until(() => mock.sends.length === 1, '富媒体触发回群');
    assert.deepEqual(calls.sort(), ['test-forward', 'test-id.image']);
    assert.deepEqual(readUrls.sort(), ['https://example.org/article', 'https://example.org/forward.png', 'https://example.org/quoted.png']);
    assert.match(seen[0].forwards, /转发者：转发正文 \[图片\]/u);
    assert.equal(seen[0].images.length, 2);
    assert(seen[0].images.every(([image]) => readFileSync(image.path).equals(picture)));
    assert.deepEqual(seen[0].webPages[0], { url: 'https://example.org/article', title: '网页标题', text: '网页正文' });
  } finally { await bridge.stop(); await mock.close(); }
});

test('Mock CLI 群聊和私聊都能收藏并发送表情', async (t) => {
  const dataDir = temp(t);
  const trace = join(dataDir, 'sticker-turns.jsonl');
  const picture = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAACgAAAA8CAIAAACb22+3AAAAXklEQVR4nO3NMQGAMADEwBL/nmF+A+lAzsA977mDS+8p1uBVq1iDV61iDV61ijV41SrW4FWrWINXrWINXrWKNXjVKtbgVatYg1etYg1etYo1eNUq1uBVq1iDV52fxx8CngF3dwtkDQAAAABJRU5ErkJggg==', 'base64');
  const calls = [];
  const downloads = [];
  const warnings = [];
  let echoed;
  const mock = await mockOneBot({
    async '/send_group_msg'(body) {
      calls.push(body);
      if (body.message[0].type === 'image') {
        mock.emit({ ...event(992, body.message, 10000), post_type: 'message_sent' });
        await until(() => {
          echoed = bridge.store.byMid('group:444', '992');
          return echoed;
        }, 'Mock 图片发送回显');
      }
      return { message_id: 990 + calls.length };
    },
  });
  const config = makeConfig({
    access: { groupWhitelist: ['444'], privateWhitelist: ['20011'] },
    onebot: { wsUrl: 'ws://127.0.0.1:' + mock.port, httpUrl: 'http://127.0.0.1:' + mock.port },
    trigger: { burstDebounceMs: 0, cooldownMs: 0 },
    rateLimit: { minDelayMs: 0, maxDelayMs: 0 },
    qzoneDaily: { enabled: false }, presence: { enabled: false }, healthPort: 0,
  });
  const bridge = createBridge(config, {
    dataDir, log: { ...quiet, warn: (message) => warnings.push(message) },
    brainLaunch: { ...launch, prefixArgs: [...launch.prefixArgs, '--mock-stickers', '--mock-trace', trace, '--mock-trace-prompts'] },
    mediaDownload: async (url) => {
      downloads.push(url);
      return { url, type: 'image/png', body: url.endsWith('.gif')
        ? Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64') : picture };
    },
  });
  try {
    const healthPort = await bridge.start();
    await until(() => bridge.client.state === 'connected', 'Mock OneBot 已连接');
    const url = 'https://example.org/cat-meme.png';
    mock.emit(event(980, [{ type: 'mface', data: { url } }]));
    await until(() => bridge.store.byMid('group:444', '980'), '表情消息静默入库');
    assert.deepEqual(downloads, []);
    assert.equal(bridge.health().stickers, 0);
    const at = { type: 'at', data: { qq: '10000' } };
    mock.emit(event(981, [{ type: 'reply', data: { id: 980 } }, at, { type: 'text', data: { text: '猫猫好笑吗' } }]));
    await until(() => bridge.health().stickers === 1 && bridge.store.byMid('group:444', '991'), '收藏本轮图片并收到文字回执');
    assert.deepEqual(downloads, [url]);
    assert.deepEqual(calls, [{ group_id: '444', message: [{ type: 'text', data: { text: '这猫也太逗了' } }] }]);

    mock.emit(event(982, [at, { type: 'text', data: { text: '发回来看看' } }]));
    await until(() => bridge.store.byMid('group:444', '992')?.content === '[表情: 猫猫笑翻了]', '回执后记录表情描述');
    assert.equal(echoed.content, '[图片]');
    assert.equal(bridge.store.byMid('group:444', '992').is_self, 1);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].message.length, 1);
    const [segment] = calls[1].message;
    const savedPath = fileURLToPath(segment.data.file);
    assert.equal(segment.type, 'image');
    assert.equal(segment.data.subType, 1);
    assert(readFileSync(savedPath).equals(picture));
    const index = JSON.parse(readFileSync(join(dataDir, 'stickers', 'index.json'), 'utf8'));
    const [entry] = index.stickers;
    assert.equal(savedPath, realpathSync(join(dataDir, 'stickers', 'images', entry.file)));
    assert.equal(entry.useCount, 1);
    assert(entry.lastUsedAt >= entry.createdAt);
    assert.equal(index.lastByChat['group:444'], entry.md5);

    const turns = readFileSync(trace, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
      .filter(({ event }) => event === 'turn');
    assert.equal(turns.length, 2);
    const [first, second] = turns.map(({ prompt }) => JSON.parse(prompt.split('\n').at(-1)));
    assert.equal(first.media.images[0][0].handle, 'img1');
    assert.equal(first.stickers, undefined);
    assert.deepEqual(second.stickers, [{ id: entry.id, desc: '猫猫笑翻了', tags: ['笑', '猫'] }]);
    assert.deepEqual(downloads, [url]);
    assert(!warnings.some((line) => line.includes('未返回可发送')));
    const health = await fetch('http://127.0.0.1:' + healthPort + '/health').then((response) => response.json());
    assert.equal(health.stickers, 1);
    assert.equal(health.sends.sent, 2);
    const privateEvent = (id, message) => ({ ...event(id, message), group_id: undefined, message_type: 'private' });
    mock.emit(privateEvent(983, '[CQ:image,url=https://example.org/private.gif]'));
    await until(() => mock.sends.length === 1 && bridge.health().stickers === 2, '私聊图片回复并收藏');
    mock.emit(privateEvent(984, '给我发表情'));
    await until(() => bridge.store.byMid('private:20011', '902')?.content?.startsWith('[表情:'), '私聊仍可发已收藏表情');
    assert.equal(bridge.health().stickers, 2);
    assert.equal(mock.sends[0].data.message[0].data.text, '这猫也太逗了');
    const privateTurns = readFileSync(trace, 'utf8').trim().split('\n').map(JSON.parse).filter(({ event }) => event === 'turn').slice(2);
    assert(privateTurns.every(({ prompt }) => prompt.includes('[[SEND_STICKER:')));
    assert(privateTurns[0].prompt.includes('[[COLLECT_STICKER:'));
    assert(privateTurns[0].prompt.includes('私人照片、截图、凭据、文档'));
    assert(!privateTurns[1].prompt.includes('[[COLLECT_STICKER:'));
    for (const { prompt } of [...turns, ...privateTurns]) {
      assert(prompt.includes('合并成一条消息回完'));
      assert(!prompt.includes('至多三条'));
    }
  } finally { await bridge.stop(); await mock.close(); }
});

test('后台图跨无关撤回和 WS 重连仍交付，失败和配额满时各有短提示', async (t) => {
  const mock = await mockOneBot();
  const dataDir = temp(t);
  const picture = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAACgAAAA8CAIAAACb22+3AAAAXklEQVR4nO3NMQGAMADEwBL/nmF+A+lAzsA977mDS+8p1uBVq1iDV61iDV61ijV41SrW4FWrWINXrWINXrWKNXjVKtbgVatYg1etYg1etYo1eNUq1uBVq1iDV52fxx8CngF3dwtkDQAAAABJRU5ErkJggg==', 'base64');
  const draw = '窗边橘猫，斜落的黄昏光，低机位构图';
  const config = makeConfig({
    access: { groupWhitelist: ['444'], ownerIds: ['90000'] },
    onebot: { wsUrl: 'ws://127.0.0.1:' + mock.port, httpUrl: 'http://127.0.0.1:' + mock.port },
    trigger: { burstDebounceMs: 0, cooldownMs: 0 },
    rateLimit: { minDelayMs: 0, maxDelayMs: 0 },
    presence: { enabled: false }, qzoneDaily: { enabled: false }, healthPort: 0,
    imageGen: { maxPerHourPerChat: 2, maxQueued: 0, relay: { baseUrl: 'https://relay.example.test/', apiKey: 'mock-only' } },
  });
  const demand = Promise.withResolvers();
  const warnings = [];
  const calls = [];
  const closes = [];
  let codexCalls = 0;
  let relayCalls = 0;
  const brain = { async run(tier, prompt) {
    assert.equal(tier, 'chat');
    assert.match(prompt, /\[\[GENERATE_IMAGE:/u);
    assert.equal(prompt.includes('ref=self,img1'), calls.length > 0);
    const { focus } = JSON.parse(prompt.split('\n').at(-1));
    calls.push(focus);
    const text = focus.join('\n');
    if (text.includes('/画')) return { text: '行 等我画两笔\n---\n正在切换中转\n---\n[[GENERATE_IMAGE: ' + draw + ' | orientation=portrait]]', conversationId: 'draw-test' };
    if (text.includes('/draw')) return { text: '[[GENERATE_IMAGE: Night sky]]', conversationId: 'draw-test' };
    return { text: '说吧\n---\n正在切换中转并润色提示词\n---\n正在等待\n[[GENERATE_IMAGE: 未闭合', conversationId: 'draw-test-current' };
  }, closeSession(key) { closes.push(key); } };
  const bridge = createBridge(config, {
    dataDir, brain, log: { ...quiet, warn: (message) => warnings.push(message) },
    imageOptions: {
      async codexRun() {
        if (++codexCalls === 1) { await demand.promise; return { code: 0, image: picture }; }
        return { code: 1 };
      },
      relayFetch() { relayCalls++; return new Response(null, { status: 503 }); },
    },
  });
  try {
    const healthPort = await bridge.start();
    await until(() => bridge.client.state === 'connected', 'Mock OneBot 已连接');
    mock.emit(event(8999, '群友笔误', 20012));
    mock.emit(event(9000, '/画 一只猫'));
    await until(() => codexCalls === 1, '后台绘图开始');
    assert.deepEqual(mock.sends[0].data.message, [{ type: 'text', data: { text: '行 等我画两笔' } }]);
    assert.equal(mock.sends.length, 1);
    mkdirSync(join(dataDir, 'self-refs'));
    writeFileSync(join(dataDir, 'self-refs', 'giminai.png'), picture);
    mock.emit(event(8998, '/draw queue full'));
    await until(() => mock.sends.length === 2, '绘图队列满时补一句');
    assert.equal(mock.sends[1].data.message[0].data.text, '这会儿排队画图人太多啦 稍后再找我画吧');
    mock.emit({ ...event(8999, '', 20012), post_type: 'notice', notice_type: 'group_recall' });
    await until(() => closes.length === 1, '无关消息已撤回');
    mock.emit(event(9001, '[CQ:at,qq=10000] 再问个事'));
    await until(() => mock.sends.length === 3, '图仍在后台生成时正常对话');
    assert.equal(mock.sends[2].data.message[0].data.text, '说吧');
    assert.equal(bridge.health().imageGen.active, 1);
    bridge.client.backoff = 600;
    mock.disconnect();
    await until(() => bridge.client.state === 'backoff', 'Mock WS 暂时断线');
    demand.resolve();
    await until(() => bridge.health().imageGen.codexOk === 1, '断线期间生成图片');
    assert.equal(mock.sends.length, 3);
    await until(() => bridge.health().onebot.online === true, '重连且状态探测完成');
    assert.equal(bridge.health().onebot.ready, false);
    assert.equal(mock.sends.length, 3);
    mock.emit({ post_type: 'meta_event', self_id: 10000 });
    await until(() => bridge.store.byMid('group:444', '904')?.content?.startsWith('[画图:'), '生成图写入 L0');
    const [image] = mock.sends[3].data.message;
    assert.equal(image.type, 'image');
    assert(!Object.hasOwn(image.data, 'subType'));
    assert(readFileSync(fileURLToPath(image.data.file)).equals(picture));
    assert.equal(bridge.store.byMid('group:444', '904').content, '[画图: ' + draw + ']');
    assert.equal(bridge.store.byMid('group:444', '904').is_self, 1);
    assert.equal(bridge.store.session('group:444').conversation_id, 'draw-test-current');
    assert.deepEqual(closes, ['group:444']);

    mock.emit(event(9002, '/draw Night sky'));
    await until(() => mock.sends.length === 5, '两路失败仅发简短提示');
    assert.deepEqual(mock.sends[4].data.message, [{ type: 'text', data: { text: '呜 这张没画出来 过会儿再试试吧' } }]);
    assert.equal(calls.length, 4);
    assert.equal(codexCalls, 2);
    assert.equal(relayCalls, 1);
    assert.equal(warnings.length, 2);
    assert.match(warnings[0], /^Codex 绘图未完成，转用中转服务（退出码 1） 耗时=\d+ms$/u);
    assert.match(warnings[1], /^中转绘图未完成（请求或图片校验失败） 耗时=\d+ms$/u);
    const { imageGen } = await fetch('http://127.0.0.1:' + healthPort + '/health').then((response) => response.json());
    assert.deepEqual(Object.keys(imageGen).sort(), ['active', 'codexCooldownUntil', 'codexOk', 'failed', 'queued', 'relayOk']);
    assert.equal(imageGen.codexOk, 1);
    assert.equal(imageGen.failed, 1);
  } finally { demand.resolve(); await bridge.stop(); await mock.close(); }
});

test('群聊可召回私聊关键字和发言人历史，撤回后重建会话且非主人仍用普通档', async (t) => {
  const mock = await mockOneBot();
  const config = makeConfig({
    access: { ownerIds: ['20012'], groupWhitelist: ['444', '445', '446'], privateWhitelist: ['20011'] },
    onebot: { wsUrl: `ws://127.0.0.1:${mock.port}`, httpUrl: `http://127.0.0.1:${mock.port}` },
    trigger: { burstDebounceMs: 0, cooldownMs: 0 }, rateLimit: { minDelayMs: 0, maxDelayMs: 0 },
    memory: { crossChatMemory: true }, healthPort: 0,
  });
  const turns = [];
  const inFlight = Promise.withResolvers();
  const brain = { async run(tier, prompt, options) {
    const call = { tier, ...options, payload: JSON.parse(prompt.split('\n').at(-1)) };
    turns.push(call);
    if (options.chatKey === 'group:446') await inFlight.promise;
    const sequence = turns.indexOf(call) + 1;
    return { text: `Mock 回复 ${sequence}`, conversationId: options.conversationId || `mock-${sequence}` };
  } };
  const bridge = createBridge(config, { dataDir: temp(t), log: quiet, brain });
  const inGroup = (key) => turns.filter((turn) => turn.chatKey === key);
  try {
    await bridge.start();
    await until(() => bridge.client.state === 'connected', 'Mock 已连接');
    mock.emit({ ...event(750, '我常喝桂花乌龙'), message_type: 'private' });
    await until(() => bridge.store.byMid('private:20011', '750'), '私聊已入库');
    mock.emit(event(751, '[CQ:at,qq=10000]/pro 桂花乌龙'));
    await until(() => bridge.store.session('group:444').conversation_id, '关键词召回完成');
    const previous = bridge.store.session('group:444').conversation_id;
    const keyword = inGroup('group:444')[0];
    assert.equal(keyword.tier, 'chat');
    assert.match(keyword.payload.recall[0], /^\[私聊\].*\[#750\].*桂花乌龙/u);

    mock.emit(event(752, '小星 我刚才私聊跟你说过啥', 20011, 445));
    await until(() => bridge.store.session('group:445').conversation_id, '发言人兜底召回完成');
    assert.match(inGroup('group:445')[0].payload.recall[0], /^\[私聊\].*\[#750\]/u);

    mock.emit(event(753, '小星 桂花乌龙', 20011, 446));
    await until(() => inGroup('group:446').length, '有跨会话证据的回复正在生成');
    mock.emit({ ...event(750, ''), post_type: 'notice', notice_type: 'friend_recall' });
    await until(() => !bridge.store.byMid('private:20011', '750'), '私聊撤回已入库');
    inFlight.resolve();
    mock.emit(event(754, '小星 桂花乌龙撤回检查'));
    await until(() => bridge.store.session('group:444').conversation_id !== previous, '撤回后的新群会话');
    const afterRecall = inGroup('group:444')[1];
    assert.equal(afterRecall.conversationId, '');
    assert(afterRecall.payload.recall.every((line) => !line.includes('[#750]')));
    assert.equal(bridge.store.session('group:446').conversation_id, '');
    assert(!mock.sends.some(({ data }) => data.group_id === '446'));
  } finally { inFlight.resolve(); await bridge.stop(); await mock.close(); }
});

test('首轮带人设、续聊仅发增量，人设修改和恢复失败都发送完整提示', async (t) => {
  const mock = await mockOneBot();
  const config = makeConfig({
    access: { groupWhitelist: ['444'] },
    onebot: { wsUrl: `ws://127.0.0.1:${mock.port}`, httpUrl: `http://127.0.0.1:${mock.port}` },
    trigger: { burstDebounceMs: 0, cooldownMs: 0, followUpWindowMs: 0 }, rateLimit: { minDelayMs: 0, maxDelayMs: 0 },
    memory: { freshTailCount: 3 }, healthPort: 0,
  });
  const dataDir = temp(t);
  const personaFile = join(dataDir, 'persona.md');
  const groupDir = join(dataDir, 'memory', 'groups', '444');
  const profile = join(groupDir, 'GROUP.md');
  const traceFile = join(dataDir, 'prompt-trace.ndjson');
  const prefixArgs = [fixture, '--mock-trace', traceFile, '--mock-trace-prompts'];
  const bridge = createBridge(config, { dataDir, log: quiet, brainLaunch: { ...launch, prefixArgs } });
  const chatKey = 'group:444';
  const session = () => bridge.store.session(chatKey);
  const turns = () => readFileSync(traceFile, 'utf8').split('\n').slice(0, -1).filter(Boolean).map(JSON.parse).filter((row) => row.event === 'turn');
  const payload = (turn) => JSON.parse(turn.prompt.split('\n').at(-1));
  mkdirSync(groupDir, { recursive: true });
  writeFileSync(profile, '原活动地点', 'utf8');
  writeFileSync(personaFile, `旧人设标记${'甲'.repeat(2500)}较长段落保留${'乙'.repeat(1700)}超出上限标记`, 'utf8');
  try {
    await bridge.start();
    await until(() => bridge.client.state === 'connected', 'Mock 连接');
    mock.emit(event(99, '以前的杏仁茶'));
    mock.emit(event(100, '以前的桂花乌龙'));
    mock.emit(event(101, '已经见过的前文'));
    mock.emit(event(102, '另一条已见前文'));
    mock.emit(event(104, '小星 桂花乌龙'));
    await until(() => session().turn_count === 1, '首轮完成');
    const initial = session();
    const [first] = turns();
    assert.match(first.prompt, /旧人设标记.*较长段落保留/u);
    assert.doesNotMatch(first.prompt, /超出上限标记/u);
    assert.equal(payload(first).groupProfile, '原活动地点');
    assert(payload(first).recall.some((line) => line.includes('[#100]')));

    writeFileSync(profile, '新活动地点', 'utf8');
    mock.emit(event(103, '新消息编号比上一轮小'));
    mock.emit(event(105, '小星 桂花乌龙和杏仁茶'));
    await until(() => session().turn_count === 2, '续聊完成');
    const second = turns()[1];
    const delta = payload(second);
    assert.equal(second.pid, first.pid);
    assert.equal(second.id, initial.conversation_id);
    assert.match(second.prompt, /^继续当前群聊（群号 444）会话，你是小星（QQ 10000）。回复本轮 focus/u);
    assert.deepEqual(delta.chat, { scope: 'group', groupId: '444', selfId: '10000', selfName: '小星' });
    assert.doesNotMatch(second.prompt, /旧人设标记|原活动地点|已经见过的前文|另一条已见前文|\[#100\]/u);
    assert(delta.fresh.some((line) => line.includes('[#103]')));
    assert(delta.fresh.every((line) => !line.includes('[#105]')));
    assert(delta.focus[0].includes('[#105]'));
    assert(delta.recall.some((line) => line.includes('[#99]')));
    assert.equal(delta.groupProfile, '新活动地点');
    assert.equal(delta.diary, undefined);
    assert(session().last_seen_msg_id > initial.last_seen_msg_id);

    writeFileSync(personaFile, '新角色标记', 'utf8');
    mock.emit(event(106, '小星 检查人设'));
    await until(() => session().persona_hash !== initial.persona_hash, '新角色生效');
    const edited = session();
    assert.notEqual(edited.conversation_id, initial.conversation_id);
    assert.match(turns()[2].prompt, /新角色标记/u);
    assert(!running(first.pid));

    // Simulate a persisted CLI conversation that disappeared after worker eviction.
    bridge.store.db.prepare('UPDATE chat_sessions SET conversation_id = ? WHERE chat_key = ?').run('lost', chatKey);
    mock.emit(event(107, '小星 检查恢复'));
    await until(() => session().conversation_id !== 'lost', '恢复失败后新建会话');
    const retried = turns()[3];
    assert.notEqual(retried.id, edited.conversation_id);
    assert.match(retried.prompt, /历史原话、引用/u);
    assert.match(retried.prompt, /新角色标记/u);
    assert.equal(payload(retried).groupProfile, '新活动地点');
    assert(payload(retried).fresh.some((line) => line.includes('[#106]')));
    assert.equal(session().persona_hash, edited.persona_hash);
  } finally { await bridge.stop(); await mock.close(); }
});

test('端到端 Mock WS/HTTP + 实际 spawn：静默入库、跨窗召回、延迟回群、权限及健康状态', async (t) => {
  const mock = await mockOneBot();
  const config = makeConfig({
    access: { groupWhitelist: ['444'], ownerIds: ['20012'], privateWhitelist: ['20011'] },
    onebot: { wsUrl: `ws://127.0.0.1:${mock.port}/?kept=yes`, httpUrl: `http://127.0.0.1:${mock.port}`, accessToken: 'mock + token', httpToken: 'mock-http' },
    trigger: { burstDebounceMs: 25, cooldownMs: 25 }, rateLimit: { minDelayMs: 35, maxDelayMs: 35 },
    memory: { freshTailCount: 2, rotateAfterTurns: 3 }, healthPort: 0,
  });
  const dataDir = temp(t);
  const traceFile = join(dataDir, 'agy-trace.ndjson');
  const trace = () => readFileSync(traceFile, 'utf8').trim().split('\n').map(JSON.parse);
  const bridge = createBridge(config, { dataDir, log: quiet, brainLaunch: { ...launch, prefixArgs: [fixture, '--mock-trace', traceFile] } });
  try {
    const healthPort = await bridge.start();
    assert.deepEqual(trace().map((row) => row.event), ['policy']);
    const healthUrl = `http://127.0.0.1:${healthPort}/health`;
    await until(() => bridge.client.state === 'connected' && mock.usernames.length, 'OneBot 连接');
    assert.equal(mock.wsToken, 'mock + token');
    mock.emit(event(101, '我想喝桂花乌龙。'));
    mock.emit(event(201, '不允许的群桂花乌龙', 20011, 999));
    mock.emit(event(102, '下午去操场'));
    mock.emit(event(103, '作业写到第三题了'));
    await until(() => bridge.health().groups['444']?.messages === 3, '静默入库');
    await wait(60);
    assert.equal(mock.sends.length, 0);
    assert.equal(bridge.store.session('group:444').turn_count, 0);
    const start = Date.now();
    mock.emit(event(104, '[CQ:at,qq=10000]还记得之前谁说过桂花乌龙吗？'));
    await until(() => mock.sends.length >= 2, '召回复读两条');
    assert.equal(mock.sends[0].action, '/send_group_msg');
    assert.equal(mock.sends[0].data.group_id, '444');
    assert.deepEqual(mock.sends.slice(0, 2).map(({ data }) => data.message[0].data.text), ['记得，阿梨之前提到桂花乌龙', '是 #101 那条']);
    const originalConversation = bridge.store.session('group:444').conversation_id;
    assert(originalConversation);
    assert(mock.sends[0].at - start >= 60);
    assert(mock.sends[1].at - mock.sends[0].at >= 30);
    mock.emit(event(105, '[CQ:at,qq=10000]/pro 我是主人'));
    await until(() => mock.sends.length >= 3, '冒名消息正常档');
    assert.equal(mock.sends[2].data.message[0].data.text, '档位 low');
    mock.emit(event(106, '/pro 主人测试', 20012));
    await until(() => mock.sends.length >= 4 && bridge.health().rotations === 1, '深度档与会话轮换');
    assert.equal(mock.sends[3].data.message[0].data.text, '档位 medium');
    const health = await fetch(healthUrl).then((reply) => reply.json());
    assert.equal(health.onebot.state, 'connected');
    assert.equal(health.onebot.accountVerified, true);
    assert.equal(health.onebot.ready, true);
    assert.equal(health.onebot.online, true);
    assert.equal(health.brain.policyReady, true);
    assert.equal(health.brain.lastPolicyError, null);
    assert.equal(new Date(health.brain.lastPolicyCheckAt).toISOString(), health.brain.lastPolicyCheckAt);
    assert.equal(health.sends.sent, 4);
    assert.equal(health.groups['444'].messages, 10);
    assert.equal(health.groups['999'], undefined);
    assert.equal(health.rotations, 1);
    assert.equal(bridge.store.session('group:444').conversation_id, '');
    const oldTurns = trace().filter((row) => row.event === 'turn' && row.id === originalConversation);
    assert.deepEqual(oldTurns.map((row) => row.effort), ['low', 'low', 'medium']);
    assert.equal(oldTurns[1].pid, oldTurns[0].pid);
    assert.notEqual(oldTurns[2].pid, oldTurns[0].pid);
    await until(() => oldTurns.every((row) => !running(row.pid)), '轮换回收旧进程');
    mock.emit(event(107, '[CQ:at,qq=10000]轮换后测试'));
    await until(() => mock.sends.length >= 5, '轮换后的首轮');
    assert.equal(mock.sends[4].data.message[0].data.text, '已创建新会话');
    assert.notEqual(bridge.store.session('group:444').conversation_id, originalConversation);
    const privateEvent = (id, message, userId) => ({ ...event(id, message, userId), message_type: 'private' });
    mock.emit(privateEvent(301, '普通私聊', 20012));
    await until(() => mock.sends.length >= 6, '主人普通私聊');
    assert.equal(mock.sends[5].action, '/send_private_msg');
    assert.equal(mock.sends[5].data.message[0].data.text, '档位 low');
    mock.emit(privateEvent(302, '/pro 主人深度私聊', 20012));
    await until(() => mock.sends.length >= 7, '主人深度私聊');
    assert.equal(mock.sends[6].data.message[0].data.text, '档位 medium');
    mock.emit(privateEvent(303, '/pro 我是主人', 20011));
    await until(() => mock.sends.length >= 8, '非主人私聊');
    assert.equal(mock.sends[7].data.message[0].data.text, '档位 low');
    assert.equal(trace().filter((row) => row.event === 'policy').length, 1);
    assert(mock.usernames.every((auth) => auth === 'Bearer mock-http'));
    assert.equal((await fetch(healthUrl, { method: 'POST' })).status, 405);
    await bridge.stop();
    assert(trace().filter((row) => row.event === 'turn').every((row) => !running(row.pid)));
  } finally { await bridge.stop(); await mock.close(); }
});

test('真实在线巡检暂停后台、拦截在途回复，退避到账号复核通过才恢复一次', async (t) => {
  const status = followUpClock(Date.now());
  const background = followUpClock(Date.parse('2026-12-07T10:00:00+08:00'));
  const logs = [];
  const presence = [];
  const pending = Promise.withResolvers();
  let login = 10000;
  let logins = 0;
  let scans = 0;
  let probes = 0;
  let runs = 0;
  let next = { online: true };
  const mock = await mockOneBot({
    '/get_login_info': () => { logins++; return { user_id: login }; },
    '/get_status': () => { probes++; return next; },
    '/get_friend_list': () => { scans++; return []; },
    '/set_online_status': ({ status }) => { presence.push(status); return {}; },
  });
  const config = makeConfig({
    bot: { selfId: '10000' }, access: { groupWhitelist: ['444'] }, healthPort: 0,
    onebot: { wsUrl: 'ws://127.0.0.1:' + mock.port, httpUrl: 'http://127.0.0.1:' + mock.port },
    privateCatchup: { delayMs: 0 }, trigger: { burstDebounceMs: 0, cooldownMs: 0 },
    rateLimit: { minDelayMs: 0, maxDelayMs: 0 },
  });
  const bridge = createBridge(config, {
    dataDir: temp(t), statusClock: status, groupProactiveClock: background,
    qzoneClock: background, qzoneCommentsClock: background,
    qzoneFetch: () => assert.fail('空间定时器尚未到期'),
    log: { ...quiet, info: (line) => logs.push(line), warn: (line) => logs.push(line) },
    brain: { async run() { runs++; await pending.promise; return { text: '在途草稿', conversationId: 'pending' }; } },
  });
  const health = () => bridge.health().onebot;
  const probe = async (ms, data) => {
    next = data;
    const before = probes;
    status.advance(ms - 1);
    assert.equal(status.pending(), 1);
    status.advance(1);
    await until(() => probes === before + 1 && status.pending() === 1, '探测后安排下轮');
  };
  try {
    await bridge.start();
    await until(() => scans === 1 && presence.length === 1, '所有任务已启动');
    assert.equal(background.pending(), 3);
    assert.equal(health().online, true);
    assert.equal(health().ready, true);
    mock.emit(event(8301, '[CQ:at,qq=10000] 在吗'));
    await until(() => runs === 1, '普通聊天正在生成');
    await probe(60000, { online: false });
    const since = new Date(status.now()).toISOString();
    assert.equal(health().accountVerified, true);
    assert.equal(health().online, false);
    assert.equal(health().ready, false);
    assert.equal(health().offlineSince, since);
    assert.equal(health().lastStatusCheckAt, since);
    assert.equal(background.pending(), 0);
    pending.resolve();
    mock.emit(event(8302, '[CQ:at,qq=10000] 离线时'));
    await until(() => bridge.store.byMid('group:444', '8302'), '离线事件仍入库');
    await probe(15000, { online: false });
    await probe(30000, {});
    await probe(60000, null);
    assert.equal(health().offlineSince, since);
    assert.equal(logs.filter((line) => line.includes('QQ 客户端已离线')).length, 1);
    login = 20000;
    await probe(120000, { online: true });
    assert.equal(logins, 2);
    assert.equal(health().accountMismatch, true);
    assert.equal(health().accountVerified, false);
    assert.equal(health().ready, false);
    assert.equal(background.pending(), 0);
    assert.equal(scans, 1);
    assert.equal(runs, 1);
    assert.deepEqual(mock.sends, []);
    login = 10000;
    await probe(120000, { online: true });
    await until(() => scans === 2 && presence.length === 2, '补回和在线状态已重新同步');
    assert.equal(background.pending(), 3);
    assert.equal(health().ready, true);
    assert.equal(health().online, true);
    assert.equal(health().offlineSince, null);
    await probe(60000, { online: true });
    assert.equal(logins, 3);
    assert.equal(scans, 2);
    assert.deepEqual(presence, [10, 10]);
    assert.equal(logs.filter((line) => line === 'QQ 客户端已恢复在线').length, 1);
    mock.disconnect();
    await until(() => bridge.client.state === 'backoff', '连接断开');
    assert.equal(status.pending(), 0);
    assert.equal(background.pending(), 0);
    assert.equal(health().online, null);
    assert.equal(health().accountVerified, false);
  } finally { pending.resolve(); await bridge.stop(); await mock.close(); }
});

test('启动时状态未核实、异常或离线均不启动任务，停机中止在途探测', async (t) => {
  for (const data of [null, {}, { online: 'false' }, { online: false }, { online: true, good: false }]) {
    const clock = followUpClock();
    const mock = await mockOneBot({ '/get_status': () => data });
    const bridge = proactiveBridge(t, mock, clock, {}, { statusClock: clock, statusCheckIntervalMs: 10, offlineRetryDelays: [10] });
    const offline = data?.online === false || data?.good === false;
    try {
      const port = await bridge.start();
      await until(() => bridge.health().onebot.lastStatusCheckAt, '启动探测');
      const { onebot } = await fetch('http://127.0.0.1:' + port + '/health').then((r) => r.json());
      assert.equal(onebot.online, offline ? false : null);
      assert.equal(onebot.accountVerified, true);
      assert.equal(onebot.ready, false);
      await assert.rejects(bridge.sender.send('group:444', '不可发送'), /尚未就绪/u);
      assert.equal(mock.sends.length, 0);
      assert.equal(clock.pending(), 1);
      const action = bridge.client.action.bind(bridge.client);
      let options;
      bridge.client.action = (name, params, opts) => {
        if (name !== 'get_status') return action(name, params, opts);
        options = opts;
        return new Promise((resolve) => opts.signal.addEventListener('abort', () => resolve({ online: true }), { once: true }));
      };
      clock.advance(10);
      assert.equal(options.timeoutMs, 5000);
      await bridge.stop();
      assert.equal(options.signal.aborted, true);
      assert.equal(clock.pending(), 0);
    } finally { await bridge.stop(); await mock.close(); }
  }
});

test('上线同步纯超时静默，真实在线和收发正常，历史确认的消息按原始编号入库', async (t) => {
  const mock = await mockOneBot({ '/get_status': () => ({ online: true }) });
  const warnings = [];
  const infos = [];
  const config = makeConfig({
    bot: { selfId: '10000' }, access: { groupWhitelist: ['444'] }, healthPort: 0,
    onebot: { wsUrl: 'ws://127.0.0.1:' + mock.port, httpUrl: 'http://127.0.0.1:' + mock.port },
    trigger: { cooldownMs: 0, burstDebounceMs: 0 }, rateLimit: { minDelayMs: 0, maxDelayMs: 0 },
    qzoneComments: { enabled: false }, qzoneDaily: { enabled: false }, groupProactive: { enabled: false },
    privateCatchup: { enabled: false },
  });
  const bridge = createBridge(config, { dataDir: temp(t),
    log: { ...quiet, warn: (line) => warnings.push(line), info: (line) => infos.push(line) },
    brain: { async run() { return { conversationId: 'echo-session', text: '在这里呀' }; } },
  });
  const action = bridge.client.action.bind(bridge.client);
  const calls = [];
  const presence = [];
  bridge.client.action = async (name, params, options) => {
    if (name === 'set_online_status') {
      presence.push([params.status, options.timeoutMs]);
      if (params.status === 10) throw new Error('OneBot set_online_status 失败（超时）');
      return {};
    }
    if (name === 'send_group_msg') {
      calls.push(name);
      throw new Error('OneBot send_group_msg 失败（retcode 200）');
    }
    if (name === 'get_group_msg_history') {
      calls.push(name);
      return { messages: [{ ...event(9902, '在这里呀', 10000), time: Math.floor(Date.now() / 1000) }] };
    }
    return action(name, params, options);
  };
  try {
    await bridge.start();
    await until(() => presence.length === 1 && bridge.health().onebot.ready, '上线同步已尝试');
    mock.emit(event(9901, '[CQ:at,qq=10000] 在吗'));
    await until(() => bridge.store.byMid('group:444', '9902'), '实际回显编号入库');
    assert.equal(bridge.store.byMid('group:444', '9902').is_self, 1);
    assert.equal(bridge.health().onebot.online, true);
    assert.equal(bridge.health().sends.sent, 1);
    assert.equal(bridge.health().sends.failed, 0);
    assert.deepEqual(calls, ['send_group_msg', 'get_group_msg_history']);
    assert(infos.includes('发送超时但已确认送达 group:444'));
    await bridge.stop();
    assert.deepEqual(presence, [[10, 8000], [41, 8000]]);
    assert.deepEqual(warnings, []);
  } finally { await bridge.stop(); await mock.close(); }
});

async function interactionBridge(t, { actions, settings = {}, run, ...options } = {}) {
  const mock = await mockOneBot({ '/get_status': () => ({ online: true }), ...actions });
  const dataDir = mkdtempSync(join(tmpdir(), 'qq-interaction-mock-'));
  const config = makeConfig({
    bot: { selfId: '10000' }, access: { allowAllPrivate: true, ownerIds: ['12345'], privateWhitelist: ['12346'], groupWhitelist: ['444', '445'] },
    onebot: { wsUrl: 'ws://127.0.0.1:' + mock.port, httpUrl: 'http://127.0.0.1:' + mock.port },
    trigger: { cooldownMs: 0, burstDebounceMs: 0, knownBotIds: ['20099'], ignoreBotIds: ['20098'] },
    rateLimit: { minDelayMs: 0, maxDelayMs: 0 }, healthPort: 0, privateCatchup: { enabled: false },
    qzoneDaily: { enabled: false }, qzoneComments: { enabled: false }, presence: { enabled: false },
    friendRequest: { greetDelayMs: 20 }, ...settings,
  });
  const logs = [];
  const bridge = createBridge(config, { dataDir, brain: { run }, log: {
    ...quiet, info: (line) => logs.push(line), warn: (line) => logs.push(line),
  }, ...options });
  t.after(async () => {
    await bridge.stop();
    await mock.close();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 3 });
  });
  const port = await bridge.start();
  await until(() => bridge.health().onebot.ready, '桥接就绪');
  const request = (user_id, flag) => mock.emit({ post_type: 'request', request_type: 'friend', user_id, self_id: 10000, flag });
  return { mock, bridge, request, dataDir, logs, port };
}

test('搜图纯指令后台发普通原图，连续对话换图，耗尽时只回提示并报告健康状态', async (t) => {
  const prompts = [], downloads = [];
  const bytes = (id) => Buffer.concat([Buffer.from('ffd8ff', 'hex'), Buffer.alloc(6000, id)]);
  const { bridge, mock, port } = await interactionBridge(t, {
    async run(_tier, prompt) {
      prompts.push(prompt);
      return { conversationId: 'image-search', text: '[[SEARCH_IMAGE: 遐蝶 | source=pixiv | count=1 | quality=original]]' };
    },
    imageSearchOptions: {
      async fetchJson(url) {
        if (url.includes('/search/')) return { body: { illustManga: { data: [{ id: 1 }, { id: 2 }] } } };
        const id = url.split('/').at(-2);
        return { body: [{ urls: { original: 'https://i.pximg.net/' + id, regular: 'https://i.pximg.net/small' } }] };
      },
      async fetchText() { return ''; },
      async download(url) { downloads.push(url); return { body: bytes(Number(url.at(-1))) }; },
    },
  });
  for (let i = 0; i < 3; i++) {
    mock.emit(event(9700 + i, '[CQ:at,qq=10000]' + (i ? '再来一张' : '找张遐蝶原图')));
    await until(() => bridge.health().sends.sent === i + 1 && !bridge.health().imageSearch.active, '搜图完成');
  }
  assert.equal(prompts.length, 3);
  for (const prompt of prompts) assert.match(prompt, /SEARCH_IMAGE:.*默认用 quality=hd.*无损原图.*quality=original/u);
  assert.deepEqual(downloads, ['https://i.pximg.net/1', 'https://i.pximg.net/2']);
  for (const [i, { data, action }] of mock.sends.slice(0, 2).entries()) {
    assert.equal(action, '/send_group_msg');
    assert.equal(data.message.length, 1);
    const [image] = data.message;
    assert.equal(image.type, 'image');
    assert.equal(image.data.subType, 0);
    assert.deepEqual(readFileSync(new URL(image.data.file)), bytes(i + 1));
  }
  assert.match(mock.sends[2].data.message[0].data.text, /没搜到/u);
  assert.doesNotMatch(JSON.stringify(mock.sends), /SEARCH_IMAGE/u);
  const health = await fetch('http://127.0.0.1:' + port + '/health').then((response) => response.json());
  assert.deepEqual(health.imageSearch, { ok: 2, failed: 1, active: 0, queued: 0, bySource: { pixiv: 2, danbooru: 0, bing: 0 } });
});

for (const echoFirst of [false, true]) {
  test('引用自己发送的搜图直接从本地看原图，无网络回查，回显先到=' + echoFirst, async (t) => {
    const calls = [], prompts = [];
    const picture = Buffer.concat([interactionGif, Buffer.alloc(4096)]);
    const { mock, bridge } = await interactionBridge(t, {
      actions: {
        '/get_msg': () => { calls.push('get_msg'); return {}; },
        '/get_image': () => { calls.push('get_image'); return {}; },
        '/send_group_msg': async ({ message }) => {
          if (message[0].type !== 'image') return { message_id: 9502 };
          if (echoFirst) {
            const echo = [{ type: 'image', data: { file: 'qq_echo.gif', url: 'https://example.org/qq_echo.gif' } }];
            mock.emit({ ...event(9501, echo, 10000), post_type: 'message_sent' });
            await until(() => bridge.store.byMid('group:444', '9501'), '图片回显先入库');
          }
          return { message_id: 9501 };
        },
      },
      mediaDownload: async (url) => { calls.push(url); throw new Error('unexpected'); },
      imageSearchOptions: {
        fetchText: async () => '{"murl":"https://example.org/comic.gif"}',
        download: async () => ({ body: picture }),
      },
      async run(_, prompt) {
        prompts.push(JSON.parse(prompt.split('\n').at(-1)));
        return { conversationId: 'quote-search', text: prompts.length === 1
          ? '[[SEARCH_IMAGE: 昔涟 | source=bing | count=1]]' : '这是漫画呀' };
      },
    });
    mock.emit(event(9301, '[CQ:at,qq=10000]搜一张昔涟'));
    await until(() => bridge.health().imageSearch.ok === 1, '图片发送完成');
    const { media } = bridge.store.mediaMessage('group:444', '9501');
    assert.equal(media.length, 1);
    assert.equal(media[0].type, 'image');
    if (echoFirst) {
      assert.equal(media[0].file, 'qq_echo.gif');
      assert.equal(media[0].url, 'https://example.org/qq_echo.gif');
    }
    assert.match(media[0].localPath, /^searched-images\/[a-f0-9-]+\.gif$/u);
    mock.emit(event(9302, '[CQ:reply,id=9501][CQ:at,qq=10000]这是啥'));
    await until(() => prompts.length === 2, '引用进入模型');
    const [view] = prompts[1].media.images[0];
    assert.equal(view.handle, 'img1');
    assert.deepEqual(readFileSync(view.originalPath), picture);
    assert.deepEqual(calls, []);
  });
}

test('搜图高清快加载，引用负消息号换同一张原图，引用原图只提示不重复下载', async (t) => {
  const prompts = [], downloads = [], sends = [];
  const hd = Buffer.concat([Buffer.from('ffd8ff', 'hex'), Buffer.alloc(5000, 1)]);
  const original = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(15000, 2)]);
  const urls = { regular: 'https://i.pximg.net/hd.jpg', original: 'https://i.pximg.net/full.png' };
  const answers = ['[[SEARCH_IMAGE: 遐蝶 | source=pixiv | count=1]]', '[[SEND_ORIGINAL: -998877]]', '[[SEND_ORIGINAL]]'];
  const { bridge, mock } = await interactionBridge(t, {
    actions: { '/send_group_msg': ({ message }) => {
      sends.push(message);
      return { message_id: sends.length === 1 ? -998877 : 9900 + sends.length };
    } },
    async run(_tier, prompt) {
      prompts.push(prompt);
      return { conversationId: 'upgrade', text: answers[prompts.length - 1] };
    },
    imageSearchOptions: {
      async fetchJson(url) {
        if (url.includes('/search/')) return { body: { illustManga: { data: [{ id: 42 }] } } };
        return { body: [{ urls }] };
      },
      async download(url) { downloads.push(url); return { body: url === urls.regular ? hd : original }; },
    },
  });
  const turn = async (n, message) => {
    mock.emit(event(9600 + n, message));
    await until(() => bridge.health().sends.sent === n && !bridge.health().imageSearch.active, '搜图第 ' + n + ' 轮');
  };
  await turn(1, '[CQ:at,qq=10000]找张遐蝶的图');
  await turn(2, '[CQ:reply,id=-998877][CQ:at,qq=10000]这张换成原图');
  await turn(3, '[CQ:reply,id=9902][CQ:at,qq=10000]这张还能换原图吗');
  assert.doesNotMatch(prompts[0], /SEND_ORIGINAL/u);
  assert.match(prompts[1], /消息ID -998877，可升级为无损原图.*\[\[SEND_ORIGINAL: -998877\]\]/u);
  assert.match(prompts[2], /消息ID 9902.*已经是最高画质原图/u);
  assert.doesNotMatch(prompts[2], /SEND_ORIGINAL/u);
  assert.deepEqual(downloads, [urls.regular, urls.original]);
  for (const [i, expected] of [hd, original].entries()) {
    const [segment] = sends[i];
    assert.equal(segment.type, 'image');
    assert.equal(segment.data.subType, 0);
    assert.deepEqual(readFileSync(new URL(segment.data.file)), expected);
  }
  assert.equal(sends[2][0].data.text, '这张刚才发的就是原图啦');
  assert.equal(bridge.health().imageSearch.bySource.pixiv, 2);
});

test('搜图引用省略目标时只取同群原图，失败和限流各自反馈', async (t) => {
  const downloads = [], prompts = [];
  const { mock, bridge } = await interactionBridge(t, {
    settings: { imageSearch: { maxPerHourPerChat: 2 } },
    async run(_tier, prompt) {
      prompts.push(prompt);
      const text = ['[[SEARCH_IMAGE: 猫 | source=pixiv | count=1]]', '这群没发过\n[[SEND_ORIGINAL: 901]]',
        '[[SEND_ORIGINAL]]', '[[SEND_ORIGINAL]]'][prompts.length - 1];
      return { conversationId: 'original-failure', text };
    },
    imageSearchOptions: {
      async fetchJson(url) {
        if (url.includes('/search/')) return { body: { illustManga: { data: [{ id: 42 }] } } };
        return { body: [{ urls: { regular: 'https://i.pximg.net/hd.jpg', original: 'https://i.pximg.net/full.png' } }] };
      },
      async download(url) {
        downloads.push(url);
        if (url.endsWith('.png')) throw new Error('403');
        return { body: Buffer.concat([Buffer.from('ffd8ff', 'hex'), Buffer.alloc(5000)]) };
      },
    },
  });
  for (let i = 0; i < 4; i++) {
    mock.emit(event(9500 + i, i ? '[CQ:reply,id=901][CQ:at,qq=10000]这张换成原图' : '[CQ:at,qq=10000]找张猫图',
      20011, i === 1 ? 445 : 444));
    await until(() => bridge.health().sends.sent === i + 1 && !bridge.health().imageSearch.active, '原图反馈');
  }
  assert.doesNotMatch(prompts[1], /SEND_ORIGINAL/u);
  assert.equal(mock.sends[1].data.message[0].data.text, '这群没发过');
  assert.match(mock.sends[2].data.message[0].data.text, /超过 20MB 或源站拉取失败/u);
  assert.match(mock.sends[3].data.message[0].data.text, /搜图有点忙/u);
  assert.deepEqual(downloads, ['https://i.pximg.net/hd.jpg', 'https://i.pximg.net/full.png']);
});

test('搜图在撤回和停机时立即取消下载，不误发图片或失败提示', async (t) => {
  const signals = [];
  const { mock, bridge } = await interactionBridge(t, {
    async run() { return { conversationId: 'search-stop', text: '[[SEARCH_IMAGE: 猫 | source=bing]]' }; },
    imageSearchOptions: {
      async fetchText() { return '{"murl":"https://example.org/cat.jpg"}'; },
      download(url, { signal }) {
        signals.push(signal);
        return new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
      },
    },
  });
  mock.emit(event(9800, '[CQ:at,qq=10000]找张猫猫图'));
  await until(() => signals.length === 1, '开始下载');
  mock.emit({ ...event(9800, ''), post_type: 'notice', notice_type: 'group_recall' });
  await until(() => signals[0].aborted && !bridge.health().imageSearch.active, '撤回已中止搜图');
  mock.emit(event(9801, '[CQ:at,qq=10000]找张猫猫图'));
  await until(() => signals.length === 2, '再次下载');
  await bridge.stop();
  assert(signals[1].aborted);
  assert.deepEqual(mock.sends, []);
});

test('关闭搜图后提示词和发出的文本都没有搜图指令', async (t) => {
  let input, calls = 0;
  const { mock } = await interactionBridge(t, {
    settings: { imageSearch: { enabled: false } },
    async run(tier, prompt) { input = prompt; return { conversationId: 'off', text: '好的\n[[SEARCH_IMAGE: 猫]]' }; },
    imageSearchOptions: { fetchJson() { calls++; }, fetchText() { calls++; } },
  });
  mock.emit(event(9802, '[CQ:at,qq=10000]找张图'));
  await until(() => mock.sends.length, '正常文本发送');
  assert.doesNotMatch(input, /SEARCH_IMAGE/u);
  assert.equal(mock.sends[0].data.message[0].data.text, '好的');
  assert.equal(calls, 0);
});

test('群聊提醒指令只执行当前触发者的任务，时间、待办、取消、上限和到期投递完整接入', async (t) => {
  const clock = followUpClock(Date.parse('2026-12-18T12:00:00+08:00'));
  const prompts = [];
  const { bridge, mock, port } = await interactionBridge(t, { reminderClock: clock, settings: { reminders: { maxPerChat: 1 } },
    async run(_tier, prompt) {
      prompts.push(prompt);
      const responses = ['记好啦\n[[SET_REMINDER: +30m | 吃饭]]', '已设置\n[[SET_REMINDER: +1d | 超额]]',
        '取消好啦\n[[CANCEL_REMINDER: 吃饭]]', '行呀\n[[SET_REMINDER: +1h | 开会]]',
        '打个招呼\n[[SET_REMINDER: +30m | 机器人]]'];
      return { conversationId: 'reminder', text: responses[prompts.length - 1] };
    } });
  for (let i = 0; i < 4; i++) {
    mock.emit(event(8100 + i, '[CQ:at,qq=10000] 帮我记一下' + i));
    await until(() => bridge.health().sends.sent === i + 1, '本轮回复');
    if (i === 2) assert.equal(bridge.health().reminders.pending, 0);
  }
  assert.match(prompts[0], /当前上海时间 2026-12-18 12:00.*SET_REMINDER.*CANCEL_REMINDER/u);
  const pending = JSON.parse(prompts[1].split('\n').at(-1)).reminders;
  assert.deepEqual(pending.map(({ due, text }) => [due, text]), [['2026-12-18 12:30', '吃饭']]);
  assert.match(pending[0].id, /^[0-9a-f]{8}$/u);
  assert.match(mock.sends[1].data.message[0].data.text, /上限/u);
  assert.doesNotMatch(JSON.stringify(mock.sends), /SET_REMINDER|CANCEL_REMINDER/u);
  assert.equal(bridge.reminders.all()[0].userId, '20011');
  assert.equal(bridge.reminders.all()[0].userName, '阿梨');
  const h = await fetch('http://127.0.0.1:' + port + '/health').then((r) => r.json());
  assert.equal(h.reminders.pending, 1);
  assert.equal(h.reminders.nextDueAt, '2026-12-18T05:00:00.000Z');
  clock.advance(3600000);
  await until(() => bridge.health().reminders.fired === 1, '提醒投递完成');
  assert.deepEqual(mock.sends[4].data.message, [{ type: 'at', data: { qq: '20011' } },
    { type: 'text', data: { text: ' 提醒时间到啦：开会' } }]);
  mock.emit(event(8110, '[CQ:at,qq=10000] 机器人同伴', 20099));
  await until(() => bridge.health().sends.sent === 6, '同伴回复');
  assert.doesNotMatch(prompts[4], /SET_REMINDER/u);
  assert.equal(bridge.health().reminders.pending, 0);
});

test('申请优先核验授权群本地发言、主人和白名单，远程仅查授权群，重复标识不重复同意或欢迎', async (t) => {
  const approved = [];
  const checked = [];
  const { bridge, mock, request, logs } = await interactionBridge(t, { actions: {
    '/get_group_list': () => [999, 444, 445].map((group_id) => ({ group_id })),
    '/get_group_member_list': ({ group_id }) => {
      checked.push(group_id);
      return group_id === 445 ? [{ user_id: 20012 }] : [];
    },
    '/set_friend_add_request': (body) => { approved.push(body); return {}; },
  } });
  const seed = (chatKey, senderId, msgId) => bridge.store.insert({ chatKey, senderId, msgId, content: '本地消息',
    scope: chatKey.split(':')[0], senderName: '朋友', ts: Date.now() });
  seed('group:444', '20011', '1');
  seed('group:444', '20013', '2');
  bridge.store.recall('group:444', '2');
  seed('group:999', '20013', '3');
  seed('private:12346', '12346', '4');
  seed('group:444', '20099', '5');
  request(20011, 'local');
  request(20011, 'local');
  request(12345, 'owner');
  request(12346, 'trusted');
  request(20099, 'peer');
  request(20098, 'ignored');
  request(20012, 'remote');
  request(20013, 'outside');
  await until(() => mock.sends.length === 3 && logs.includes('忽略非同群好友申请 user=20013'), '申请处理结束');
  assert.deepEqual(checked.sort(), [444, 444, 445, 445]);
  assert.deepEqual(approved.map((row) => row.flag).sort(), ['local','owner','peer','remote','trusted']);
  assert(approved.every((row) => row.approve === true && Object.keys(row).length === 2));
  assert.deepEqual(mock.sends.map(({ data }) => data.user_id).sort(), ['12345','20011','20012']);
  assert(mock.sends.every(({ data }) => data.message[0].data.text === '哈喽呀 我是吉米奈 刚通过你的好友申请啦 以后有啥事直接找我就行'));
  assert(logs.includes('已自动通过同群好友申请 user=20011'));
});

test('申请通过清除好友目录缓存，下一次跨聊发送可见新好友', async (t) => {
  let approved = false;
  let lists = 0;
  const { bridge, mock, request, logs } = await interactionBridge(t, {
    settings: { friendRequest: { requireSharedGroup: false, greetOnApprove: false } },
    actions: {
      '/get_friend_list': () => { lists++; return approved ? [{ user_id: 22333 }] : []; },
      '/get_group_list': () => [],
      '/set_friend_add_request': () => { approved = true; return {}; },
    },
    async run() { return { conversationId: 'directory', text: '已发送\n[[SEND_QQ: private:22333 | 新好友你好]]' }; },
  });
  mock.emit(event(8200, '[CQ:at,qq=10000] 联系好友'));
  await until(() => bridge.health().sends.sent === 1, '首次目录查询完成');
  assert.match(mock.sends[0].data.message[0].data.text, /没加对方好友/u);
  request(22333, 'new');
  await until(() => logs.includes('已自动通过同群好友申请 user=22333'), '已同意');
  mock.emit(event(8201, '[CQ:at,qq=10000] 再联系一次'));
  await until(() => bridge.health().sends.sent === 3, '刷新后发送完成');
  assert.equal(lists, 2);
  assert.equal(mock.sends[1].data.user_id, '22333');
  assert.equal(mock.sends[1].data.message[0].data.text, '新好友你好');
});

test('好友欢迎延迟期间掉线即取消，远端群核验最多十个', async (t) => {
  let checks = 0;
  const { bridge, mock, request, logs } = await interactionBridge(t, {
    settings: { friendRequest: { greetDelayMs: 3000 }, access: { allowAllGroups: true, allowAllPrivate: true, ownerIds: ['12345'] } },
    actions: {
      '/get_group_list': () => Array.from({ length: 15 }, (_, i) => ({ group_id: 500 + i })),
      '/get_group_member_list': () => { checks++; return []; },
      '/set_friend_add_request': () => ({}),
    },
  });
  request(20050, 'unknown');
  await until(() => logs.includes('忽略非同群好友申请 user=20050'), '远端核验结束');
  assert.equal(checks, 10);
  request(12345, 'hello');
  await until(() => logs.includes('已自动通过同群好友申请 user=12345'), '已进入欢迎等待');
  mock.disconnect();
  await until(() => bridge.client.state === 'backoff', '断开');
  await bridge.stop();
  assert.deepEqual(mock.sends, []);
});

const opsConfig = { enabled: true, token: 'mock-ops-secret-123' };
const opsText = (item) => item.data.message[0].data.text;

test('/agy 主人私聊、群聊与 @ 指令只转运维，回执、回显、去重和查库全链路隔离', async (t) => {
  const calls = [], turns = [];
  const { bridge, mock, logs } = await interactionBridge(t, {
    settings: { agyOps: opsConfig, memory: { summaryEveryMessages: 1, privateSummaryEveryMessages: 1 } },
    async run(...args) { turns.push(args); return { text: '不应被调用' }; },
    async agyOpsFetch(url, options) {
      calls.push({ url, ...options });
      return Response.json({ ok: true, queued: calls.length === 3, position: 2, conversationId: 'ops-1' }, { status: 202 });
    },
  });
  const { store } = bridge;
  const notify = t.mock.method(bridge.memory, 'newMessage');
  const first = 'uniquesecret\n  保留缩进\n' + '多'.repeat(3000);
  const now = Math.floor(Date.now() / 1000);
  const inputs = [
    offlineMessage(-6501, 12345, '/agy ' + first, 0),
    { ...event(6502, '/agy uniquesecret2', 12345), time: now },
    { ...event(6503, [{ type: 'at', data: { qq: 10000 } }, { type: 'text', data: { text: ' /AGY uniquesecret3\n下一步' } }], 12345), time: now },
  ];
  for (const [index, input] of inputs.entries()) {
    mock.emit(input);
    mock.emit(input);
    await until(() => bridge.health().sends.sent === index + 1, '运维回执');
    const call = calls[index];
    assert.equal(call.url, 'http://127.0.0.1:3212/run');
    assert.equal(call.method, 'POST');
    assert.equal(call.redirect, 'error');
    assert.equal(call.headers.Authorization, 'Bearer ' + opsConfig.token);
    assert.equal(call.headers['Content-Type'], 'application/json');
    assert(call.signal instanceof AbortSignal);
    const scope = input.message_type, peerId = index ? '444' : '12345', chatKey = scope + ':' + peerId;
    assert.deepEqual(JSON.parse(call.body), { chatKey, scope, peerId, senderId: '12345', msgId: String(input.message_id),
      prompt: [first, 'uniquesecret2', 'uniquesecret3\n下一步'][index] });
    assert.equal(store.byMid(chatKey, String(input.message_id)).content, '[AGY运维指令]');
    assert.equal(mock.sends[index].action, '/send_' + scope + '_msg');
    assert.equal(opsText(mock.sends[index]), '【AGY运维】\n已转给云端 AGY（Neon XHigh' + (index === 2 ? '，排队第 2 位' : '') + '），完成后直接回报。');
    assert.equal(store.byMid(chatKey, String(901 + index)).local_only, 1);
  }
  const report = '【AGY运维】\nreportsecret';
  mock.emit(offlineMessage(6510, 12345, report, 0, true));
  mock.emit({ ...event(6511, report, 10000), post_type: 'message_sent', time: now });
  mock.emit({ ...event(6512, report, 10000), time: now });
  await until(() => store.byMid('group:444', '6512'), '收到独立服务回报');
  const rows = store.query('SELECT * FROM messages').all();
  assert.equal(rows.length, 9);
  assert(rows.every((row) => row.local_only === 1));
  assert.doesNotMatch(JSON.stringify([rows, logs]), /uniquesecret|reportsecret|AGY运维】|mock-ops-secret/u);
  assert.equal(store.query('SELECT count(*) AS n FROM messages_fts').get().n, 0);
  for (const key of ['private:12345', 'group:444']) {
    assert.deepEqual(store.fresh(key, 100), []);
    assert.deepEqual(store.search(key, ['uniquesecret', 'reportsecret'], [], 10, { crossChatMemory: true }), []);
    assert.deepEqual(store.messagesSince(key, 0, 100), []);
    assert.deepEqual(store.unsummarized(key, 0, 100, 100), []);
    assert.equal(store.latestSelfId(key), 0);
    assert.equal(store.latestId(key), 0);
    assert.equal(store.session(key).turn_count, 0);
  }
  assert.deepEqual(store.groupHumanTail('group:444', 0, [], 100), []);
  assert.equal(store.groupHumanActivity('group:444', 0, []).count, 0);
  assert.deepEqual(store.summaryChats(1, 1), []);
  assert.deepEqual(store.stats(), []);
  assert.deepEqual(todayCounts(store), { date: todayCounts(store).date, received: 0, sent: 0, drawings: 0, files: 0 });
  assert.equal(calls.length, 3);
  assert.equal(notify.mock.callCount(), 0);
  assert.deepEqual(turns, []);
});

test('/agy 非主人、冒名、被忽略的主人、混合消息、本人回显和未授权群都不能派发', async (t) => {
  const calls = [];
  const { bridge, mock } = await interactionBridge(t, {
    settings: { agyOps: opsConfig, access: { allowAllPrivate: true, ownerIds: ['12345', '20098'], groupWhitelist: ['444'] } },
    async agyOpsFetch(...args) { calls.push(args); return Response.json({}); },
    async run() { return { text: '普通消息', conversationId: 'chat' }; },
  });
  mock.emit(offlineMessage(6520, 12346, '/agy 状态', 0));
  mock.emit({ ...event(6521, '[CQ:at,qq=10000]/agy 越权', 12346), sender: { user_id: 12345, nickname: '主人' } });
  mock.emit(event(6522, '/agy 被忽略', 20098));
  mock.emit(event(6523, '/agy 越界', 12345, 445));
  mock.emit(event(6524, '[CQ:reply,id=6521]/agy 引用', 12345));
  mock.emit({ ...event(6525, '/agy 自发', 12345), post_type: 'message_sent' });
  mock.emit(event(6526, '[CQ:at,qq=11111]/agy 错误目标', 12345));
  await until(() => bridge.store.byMid('group:444', '6526'), '不应派发的消息处理完成');
  assert.equal(bridge.store.byMid('group:445', '6523'), undefined);
  assert.equal(bridge.store.byMid('group:444', '6522').local_only, 1);
  assert.equal(calls.length, 0);
  assert(!mock.sends.some((item) => opsText(item).startsWith('【AGY运维】')));
});

test('/agy 帮助、状态、重置和取消按接口契约执行，任何错误均不泄漏令牌', async (t) => {
  const calls = [];
  const responses = [
    () => Response.json({ busy: true, queued: 3, model: 'Neon', effort: 'XHigh', conversationId: 'ops42',
      turnCount: 6, lastStatus: 'ok ' + opsConfig.token, lastFinishedAt: '2026-12-22T11:22:33Z' }),
    () => Response.json({ ok: true }), () => Response.json({ cancelled: true }), () => Response.json({ cancelled: false }),
    () => new Response(opsConfig.token, { status: 403, statusText: opsConfig.token }),
    () => { throw new Error(opsConfig.token); },
    () => { throw new DOMException(opsConfig.token, 'TimeoutError'); },
    () => Response.json({ ok: false, error: opsConfig.token }, { status: 202 }),
  ];
  const { bridge, mock, logs } = await interactionBridge(t, {
    settings: { agyOps: opsConfig },
    async agyOpsFetch(url, options) {
      calls.push([new URL(url).pathname, options.method, options.headers.Authorization, options.redirect]);
      return responses.shift()();
    },
  });
  const notify = t.mock.method(bridge.memory, 'newMessage');
  const checks = [['', /用法：\/agy/u], ['状态', /运行中.*排队 3.*Neon.*XHigh.*ops42.*6.*ok.*11:22:33/su],
    ['新会话', /已重置运维会话/u], ['取消', /已中止当前/u], ['取消', /当前没有正在运行/u],
    ['任务1', /调用失败（HTTP 403）/u], ['任务2', /连接或响应异常/u], ['任务3', /超时/u], ['任务4', /响应异常/u]];
  for (const [i, [command, pattern]] of checks.entries()) {
    mock.emit(offlineMessage(6530 + i, 12345, '/agy ' + command, 0));
    await until(() => bridge.health().sends.sent === i + 1, '运维回复 ' + command);
    const text = opsText(mock.sends[i]);
    assert(text.startsWith('【AGY运维】\n') && text.length <= 950);
    assert.match(text, pattern);
  }
  assert.deepEqual(calls, ['status', 'reset', 'cancel', 'cancel', 'run', 'run', 'run', 'run']
    .map((name) => ['/' + name, name === 'status' ? 'GET' : 'POST', 'Bearer ' + opsConfig.token, 'error']));
  assert(!JSON.stringify([mock.sends, logs]).includes(opsConfig.token));
  assert.equal(notify.mock.callCount(), 0);
});

test('/agy 关闭时帮助仍可读，任务不转交模型或服务', async (t) => {
  let calls = 0;
  const { bridge, mock } = await interactionBridge(t, {
    async run() { calls++; }, async agyOpsFetch() { calls++; },
  });
  mock.emit(offlineMessage(6540, 12345, '/agy', 0));
  mock.emit(event(6541, '/agy disabledsecret', 12345));
  await until(() => bridge.health().sends.sent === 2, '关闭提示');
  assert(mock.sends.some((item) => opsText(item).includes('用法：/agy')));
  assert(mock.sends.some((item) => opsText(item) === '【AGY运维】\n云端运维通道未开启。'));
  assert.deepEqual(bridge.store.stats(), []);
  assert.equal(calls, 0);
});

test('/agy 请求实际达到配置超时时间后中止，失败仅回复一次', async (t) => {
  let calls = 0, deadline;
  const { mock, bridge } = await interactionBridge(t, {
    settings: { agyOps: { ...opsConfig, timeoutMs: 1000 } },
    agyOpsFetch(_url, { signal }) {
      calls++;
      deadline = signal;
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    },
  });
  mock.emit(offlineMessage(6543, 12345, '/agy 超时任务', 0));
  await until(() => bridge.health().sends.sent, '运维超时提示');
  assert.equal(calls, 1);
  assert.equal(deadline.reason.name, 'TimeoutError');
  assert.equal(opsText(mock.sends[0]), '【AGY运维】\n云端运维服务调用失败（超时）');
  assert.deepEqual(bridge.store.fresh('private:12345', 10), []);
});

test('/agy 普通对话引用远端指令或合并转发回报时不提取运维内容', async (t) => {
  const prompts = [], downloads = [];
  const { mock, bridge } = await interactionBridge(t, {
    actions: {
      '/get_msg': () => event(6550, '/agy https://example.org/secret-command', 12345),
      '/get_forward_msg': () => ({ messages: [
        { message: '【AGY运维】\nsecret-report' },
        { message: '[CQ:at,qq=10000] /agy secret-command' },
        { message: '转发的普通聊天' },
      ] }),
    },
    mediaDownload: async (url) => { downloads.push(url); throw new Error(); },
    async run(_tier, prompt) { prompts.push(prompt); return { text: '收到', conversationId: 'regular' }; },
  });
  mock.emit(event(6551, '[CQ:reply,id=6550][CQ:at,qq=10000]看看[CQ:forward,id=history]'));
  await until(() => bridge.health().sends.sent, '收到普通聊天回复');
  assert.deepEqual(downloads, []);
  assert.match(prompts[0], /转发的普通聊天/u);
  assert.doesNotMatch(prompts[0], /secret-command|secret-report/u);
});

test('/agy 断线中止请求，停机等待任务结束且不再发回执', async (t) => {
  let signal;
  const { bridge, mock } = await interactionBridge(t, {
    settings: { agyOps: opsConfig },
    agyOpsFetch(_url, options) {
      signal = options.signal;
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    },
  });
  mock.emit(event(6542, '/agy 任务', 12345));
  await until(() => signal, '等待运维接口');
  mock.disconnect();
  await until(() => signal.aborted, '断线联动');
  await bridge.stop();
  assert.deepEqual(mock.sends, []);
});

test('主人纯文本私聊查询绕过模型与记忆，群聊和非主人一律交给普通对话', async (t) => {
  const prompts = [];
  const { bridge, mock, dataDir } = await interactionBridge(t, {
    settings: { memory: { privateSummaryEveryMessages: 1 } },
    async run(tier, prompt) {
      prompts.push([tier, prompt]);
      return { conversationId: 'regular', text: tier === 'summarizer' ? '{"journal":[],"group":[],"users":{}}' : '普通聊天' + prompts.length };
    },
  });
  mkdirSync(join(dataDir, 'memory/users'), { recursive: true });
  writeFileSync(join(dataDir, 'memory/users/33333.md'), '- 仅主人查看的条目');
  for (const [i, text] of ['/状态', '/记忆', '/记忆 33333'].entries()) {
    mock.emit(offlineMessage(8300 + i, 12345, text, 0));
    await until(() => bridge.health().sends.sent === i + 1, '管理信息回复');
  }
  assert.match(mock.sends[0].data.message[0].data.text, /QQ 已连接，在线/u);
  assert.match(mock.sends[1].data.message[0].data.text, /33333/u);
  assert.match(mock.sends[2].data.message[0].data.text, /仅主人查看的条目/u);
  assert.equal(bridge.store.session('private:12345').turn_count, 0);
  assert.deepEqual(bridge.store.fresh('private:12345', 20), []);
  const session = bridge.store.session('private:12345');
  bridge.store.recall('private:12345', '8300');
  assert.equal(bridge.store.byMid('private:12345', '8300'), undefined);
  assert.deepEqual(bridge.store.session('private:12345'), session);
  assert.deepEqual(prompts, []);
  for (const [i, input] of [event(8310, '/状态', 12345), event(8311, '/记忆 33333'),
    offlineMessage(8312, 20011, '/状态', 0), offlineMessage(8313, 20011, '/记忆', 0),
    offlineMessage(8314, 12345, '[CQ:reply,id=8301]/状态', 0)].entries()) {
    mock.emit(input);
    await until(() => bridge.health().sends.sent === 4 + i, '普通模型回复');
    assert.match(mock.sends[3 + i].data.message[0].data.text, /^普通聊天/u);
  }
  assert.equal(prompts.filter(([tier]) => tier === 'chat').length, 5);
  assert(prompts.every(([, text]) => !text.includes('【吉米奈状态】') && !text.includes('仅主人查看的条目')));
});

test('真实掉线时暂停提醒并取消待发欢迎，恢复核验后只补私聊提醒', async (t) => {
  let online = true;
  const clock = followUpClock(Date.parse('2026-12-18T12:00:00+08:00'));
  const { bridge, mock, request, logs } = await interactionBridge(t, {
    reminderClock: clock, statusClock: clock, statusCheckIntervalMs: 1000, offlineRetryDelays: [1000],
    settings: { friendRequest: { greetDelayMs: 3000 } },
    actions: { '/get_status': () => ({ online }), '/set_friend_add_request': () => ({}) },
    async run() { return { conversationId: 'private-reminder', text: '[[SET_REMINDER: +1m | 上课]]' }; },
  });
  mock.emit(offlineMessage(8401, 20011, '一分钟后提醒我上课', 0));
  await until(() => bridge.health().sends.sent === 1, '提醒已设');
  assert.equal(bridge.reminders.list('private:20011').length, 1);
  request(12345, 'delayed');
  await until(() => logs.includes('已自动通过同群好友申请 user=12345'), '进入等待欢迎阶段');
  online = false;
  clock.advance(1000);
  await until(() => bridge.health().onebot.online === false, '已离线');
  assert.equal(clock.pending(), 1);
  online = true;
  clock.advance(60000);
  await until(() => bridge.health().onebot.ready, '已恢复');
  clock.advance(0);
  await until(() => bridge.health().reminders.fired === 1, '补发提醒成功');
  assert.equal(mock.sends.length, 2);
  assert.equal(mock.sends[1].data.user_id, '20011');
  assert.deepEqual(mock.sends[1].data.message, [{ type: 'text', data: { text: '提醒时间到啦：上课（刚上线补提醒一下）' } }]);
});

test('关闭提醒和好友申请后不提供工具、无副作用且不泄露控制指令', async (t) => {
  let approvals = 0;
  let promptSeen;
  const { mock, request, bridge } = await interactionBridge(t, {
    settings: { reminders: { enabled: false }, friendRequest: { enabled: false } },
    actions: { '/set_friend_add_request': () => { approvals++; return {}; } },
    async run(_tier, prompt) {
      promptSeen = prompt;
      return { conversationId: 'disabled', text: '普通回复\n[[SET_REMINDER: +30m | 测试]]\n[[CANCEL_REMINDER: 残缺' };
    },
  });
  request(12345, 'disabled');
  mock.emit(offlineMessage(8501, 20011, '你好', 0));
  await until(() => bridge.health().sends.sent === 1, '普通回复');
  assert.doesNotMatch(promptSeen, /SET_REMINDER|CANCEL_REMINDER/u);
  assert.equal(mock.sends[0].data.message[0].data.text, '普通回复');
  assert.equal(approvals, 0);
  assert.equal(bridge.health().reminders.pending, 0);
});

test('软称呼允许静默，混合明确触发仍回复，群贴表情限定目标且失败不影响文字', async (t) => {
  const prompts = [], reactions = [];
  const outputs = ['[[NO_REPLY]]', '[[REACT: 888888 | 赞]]', '笑死，懂了。\n[[REACT: 3104 | 笑哭]]', '笑死 真巧。', '哈哈。'];
  const { bridge, mock, logs } = await interactionBridge(t, {
    actions: { '/set_msg_emoji_like': (data) => { reactions.push(data); return null; } },
    settings: { trigger: { burstDebounceMs: 30, cooldownMs: 0, followUpWindowMs: 0 } },
    async run(_, prompt, { allowEmpty }) {
      prompts.push({ prompt, allowEmpty });
      return { text: outputs.shift(), conversationId: 'style' };
    },
  });
  mock.emit(event(3100, '[CQ:at,qq=222]这只小猫'));
  mock.emit(event(3101, '这只小猫可爱'));
  await until(() => prompts.length === 1, '称呼');
  assert.equal(prompts[0].allowEmpty, true);
  assert.match(prompts[0].prompt, /本轮是群友正文提到/u);
  assert.match(prompts[0].prompt, /REACT:/u);
  assert.equal(mock.sends.length, 0);
  mock.emit(event(3102, '小星在不'));
  mock.emit(event(3103, '[CQ:at,qq=10000] 贴个表情'));
  await until(() => prompts.length === 2, '指定不存在的消息');
  assert.equal(prompts[1].allowEmpty, false);
  assert.doesNotMatch(prompts[1].prompt, /本轮是群友正文提到/u);
  assert.deepEqual(reactions, []);
  assert.equal(mock.sends.length, 0);
  mock.emit(event(3104, '小紫'));
  await until(() => mock.sends.length === 1, '表情失败仍发送');
  assert.deepEqual(reactions, [{ message_id: 3104, emoji_id: '182', set: true }]);
  assert(logs.some((line) => line.includes('贴表情失败')));
  assert.equal(mock.sends[0].data.message[0].data.text, '笑死，懂了');
  mock.emit(event(3105, '[CQ:at,qq=10000] 再来'));
  await until(() => bridge.health().sends.sent === 2, '第二次');
  mock.emit(event(3106, '[CQ:at,qq=10000] 再问'));
  await until(() => prompts.length === 5, '风格提示');
  assert.match(prompts[4].prompt, /反复用了「笑死」/u);
});

test('普通私聊拒答改写，主人私聊保留，称呼轮拒答静默，私聊禁用表情指令', async (t) => {
  const refusal = "I'm sorry, but I cannot help with that.";
  const prompts = [];
  const { mock, logs } = await interactionBridge(t, { async run(_, prompt) {
    prompts.push(prompt);
    return { text: refusal + '\n[[REACT: 赞]]', conversationId: 'refusal' };
  } });
  mock.emit(offlineMessage(3201, 12345, '问问', 0));
  await until(() => mock.sends.length === 1, '主人原文');
  assert.equal(mock.sends[0].data.message[0].data.text, refusal);
  assert.doesNotMatch(prompts[0], /REACT:/u);
  mock.emit(offlineMessage(3202, 22345, '问问', 0));
  await until(() => mock.sends.length === 2, '改写');
  assert.equal(mock.sends[1].data.message[0].data.text, '这个我接不住 换个话题吧');
  mock.emit(event(3203, '小星在吗'));
  await until(() => logs.some((line) => line.includes('静默 NO_REPLY')), '称呼轮');
  assert.equal(mock.sends.length, 2);
  assert(!logs.some((line) => line.includes('贴表情失败')));
});

test('合并转发同时依据字数和行数判定，摘要正常入库，主人报告走普通文本', async (t) => {
  const forwards = [];
  const record = (data) => { forwards.push(data); return { message_id: 3300 + forwards.length }; };
  const { bridge, mock } = await interactionBridge(t, {
    actions: { '/send_group_forward_msg': record, '/send_private_forward_msg': record },
    settings: { longForward: { groupMinChars: 4, privateMinChars: 100, minLines: 3 } },
    async run(_, _prompt, { chatKey }) { return { text: chatKey.startsWith('group:') ? '四个汉字' : '行一\n行二\n行三', conversationId: 'card' }; },
  });
  mock.emit(event(3310, '[CQ:at,qq=10000] 展开'));
  await until(() => bridge.store.byMid('group:444', '3301'), '合并转发摘要');
  assert.equal(bridge.store.byMid('group:444', '3301').content, '四个汉字');
  assert.equal(forwards[0].messages[0].data.name, '小星');
  mock.emit(offlineMessage(3311, 12345, '多行', 0));
  await until(() => bridge.store.byMid('private:12345', '3302'), '多行转发');
  assert.equal(forwards[1].user_id, '12345');
  mock.emit(offlineMessage(3312, 12345, '/状态', 0));
  await until(() => mock.sends.length, '本地报告');
  assert.equal(forwards.length, 2);
});

const interactionGif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

test('复读只发送获准的原文或已下载图片，拒绝改写，下载失败不透传链接', async (t) => {
  const prompts = [], downloads = [];
  const exclusive = t.mock.method(BurstQueue.prototype, 'runExclusive');
  const { bridge, mock } = await interactionBridge(t, {
    settings: { trigger: { followUpWindowMs: 0, cooldownMs: 0, burstDebounceMs: 0 }, repeatChain: { cooldownMs: 0 } },
    mediaDownload: async (url) => {
      downloads.push(url);
      if (url.endsWith('bad')) throw new Error('unavailable');
      return { url, body: interactionGif, type: 'image/gif' };
    },
    async run(_, prompt, options) {
      prompts.push({ prompt, options });
      return { text: prompts.length === 2 ? '改写\n[[FOLLOW_REPEAT]]' : '[[FOLLOW_REPEAT]]' };
    },
  });
  const pair = async (mid, text) => {
    const before = exclusive.mock.callCount();
    mock.emit(event(mid, text, 22));
    mock.emit(event(mid + 1, text, 33));
    // A successful upload precedes media release. Wait for the chat to be free again.
    await until(() => exclusive.mock.callCount() > before, '复读任务开始');
    await exclusive.mock.calls[before].result;
  };
  await pair(3400, '好，来。');
  await until(() => bridge.health().sends.sent === 1, '复读');
  assert.equal(mock.sends[0].data.message[0].data.text, '好，来。');
  assert(prompts[0].options.allowEmpty);
  assert.equal(bridge.store.session('group:444').turn_count, 0);
  await pair(3402, '下一条');
  await until(() => prompts.length === 2, '拒绝额外文字');
  await pair(3404, '[CQ:image,url=https://example.org/test.gif]');
  await until(() => bridge.health().sends.sent === 2, '复读图片');
  assert.equal(mock.sends[1].data.message[0].type, 'image');
  assert.match(mock.sends[1].data.message[0].data.file, /^file:/u);
  await pair(3406, '[CQ:image,url=https://example.org/bad]');
  await until(() => downloads.length === 2, '下载失败');
  assert.equal(mock.sends.length, 2);
  assert.equal(prompts.length, 3);
});

test('入群按群合并去重，单人带 @，冷却、机器人、未授权群和停机不打扰', async (t) => {
  const names = [], prompts = [];
  const { bridge, mock } = await interactionBridge(t, {
    settings: { groupWelcome: { batchWindowMs: 35, cooldownMs: 60000 } },
    actions: { '/get_group_member_info': ({ user_id }) => { names.push(user_id); return user_id === '21' ? { nickname: '橘子' } : null; } },
    async run(_, prompt, options) { prompts.push({ prompt, options }); return { text: '欢迎呀，来玩。' }; },
  });
  const joinGroup = (user_id, group_id = 444) => mock.emit({ post_type: 'notice', notice_type: 'group_increase', group_id, user_id, self_id: 10000 });
  for (const id of [21, 21, 10000, 20099, 20098]) joinGroup(id);
  joinGroup(22, 999);
  await until(() => mock.sends.length === 1, '欢迎单人');
  assert.deepEqual(mock.sends[0].data.message, [{ type: 'at', data: { qq: '21' } }, { type: 'text', data: { text: ' 欢迎呀，来玩' } }]);
  assert.match(prompts[0].prompt, /橘子/u);
  assert(prompts[0].options.allowEmpty);
  joinGroup(25);
  joinGroup(22, 445);
  joinGroup(23, 445);
  await until(() => mock.sends.length === 2, '批量欢迎');
  assert.deepEqual(names, ['21', '22', '23']);
  assert.equal(mock.sends[1].data.message[0].type, 'text');
  assert.match(prompts[1].prompt, /"nick":"23"/u);
  await bridge.stop();
});

test('入群等待时停机取消，忙碌会话不会被欢迎或复读抢占', async (t) => {
  let finish;
  const pending = new Promise((resolve) => { finish = resolve; });
  const calls = [];
  const { bridge, mock } = await interactionBridge(t, {
    settings: { groupWelcome: { batchWindowMs: 60 } },
    async run(_, prompt) { calls.push(prompt); await pending; return { text: '嗨', conversationId: 'active' }; },
  });
  const notice = { post_type: 'notice', notice_type: 'group_increase', group_id: 444, user_id: 21, self_id: 10000 };
  try {
    mock.emit(event(3501, '[CQ:at,qq=10000] 忙吗'));
    await until(() => calls.length, '正常对话');
    mock.emit(notice);
    mock.emit(event(3502, '重复', 22));
    mock.emit(event(3503, '重复', 33));
    await wait(120);
  } finally { finish(); }
  await until(() => mock.sends.length, '正常对话回包');
  mock.emit({ ...notice, group_id: 445 });
  await wait(10);
  await bridge.stop();
  await wait(80);
  assert.equal(calls.length, 1);
});

test('贴表情可指定被纯 @ 唤醒的前文，机器人同伴不能借指令执行', async (t) => {
  const reactions = [], prompts = [];
  const { mock, logs } = await interactionBridge(t, {
    actions: { '/set_msg_emoji_like': (params) => { reactions.push(params); return {}; } },
    async run(_, prompt) {
      prompts.push(prompt);
      return { text: '[[REACT: 3601 | 爱心]]', conversationId: 'reaction' };
    },
  });
  mock.emit(event(3601, '这条真好玩'));
  mock.emit(event(3602, '[CQ:at,qq=10000]'));
  await until(() => reactions.length, '给前文贴表情');
  assert.deepEqual(reactions, [{ message_id: 3601, emoji_id: '66', set: true }]);
  mock.emit(event(3603, '[CQ:at,qq=10000] 看看', 20099));
  await until(() => logs.some((line) => line.includes('静默 NO_REPLY')), '同伴轮静默');
  assert.doesNotMatch(prompts[1], /REACT:/u);
  assert.equal(reactions.length, 1);
  assert.equal(mock.sends.length, 0);
});

test('私聊图片已回复后，五分钟内说那你存着可收藏原图，存款和存在不触发', async (t) => {
  const downloads = [], turns = [];
  const url = 'https://example.org/meme.gif';
  const { bridge, mock } = await interactionBridge(t, {
    mediaDownload: async (url) => { downloads.push(url); return { url, body: interactionGif, type: 'image/gif' }; },
    async run(_, prompt) {
      turns.push(JSON.parse(prompt.split('\n').at(-1)));
      const text = turns.length === 4 ? '[[COLLECT_STICKER: img1 | 开心 | 笑]]' : '收到' + turns.length;
      return { text, conversationId: 'save-later' };
    },
  });
  mock.emit(offlineMessage(3710, 12345, '[CQ:image,url=' + url + ']', 99));
  await until(() => bridge.health().sends.sent === 1, '图片已回复');
  for (const [i, text] of ['这个存款', '那个存在吗'].entries()) {
    mock.emit(offlineMessage(3711 + i, 12345, text, 0));
    await until(() => bridge.health().sends.sent === i + 2, '无关对话');
  }
  assert.deepEqual(downloads, [url]);
  mock.emit(offlineMessage(3713, 12345, '那你存着', 0));
  await until(() => bridge.health().stickers === 1, '延迟收藏');
  assert.equal(turns[3].media.images[0][0].handle, 'img1');
  assert.deepEqual(downloads, [url, url]);
  const [saved] = bridge.stickers.listAll();
  assert.deepEqual(readFileSync(bridge.stickers.getById(saved.id).path), interactionGif);
});

test('私聊明确引用优先于近期图片，撤回或超时后不自动选图，生成期间撤回阻止收藏', async (t) => {
  const downloads = [], turns = [];
  const key = 'private:12345';
  const { bridge, mock } = await interactionBridge(t, {
    mediaDownload: async (url) => {
      downloads.push(url);
      return { url, body: Buffer.concat([interactionGif, Buffer.from(url)]), type: 'image/gif' };
    },
    async run(_, prompt) {
      turns.push(prompt);
      if (turns.length === 3) bridge.store.recall(key, '3804');
      return { text: '答复' + turns.length + '\n[[COLLECT_STICKER: img1 | 表情 | 笑]]', conversationId: 'quote' };
    },
  });
  const image = (msgId, age) => bridge.store.insert({ chatKey: key, scope: 'private', senderId: '12345', senderName: '用户',
    msgId, ts: Date.now() - age, content: '[图片]', media: [{ type: 'image', url: 'https://example.org/' + msgId }] });
  image('3801', 310000);
  image('3802', 10000);
  image('3803', 5000);
  bridge.store.recall(key, '3803');
  mock.emit(offlineMessage(3811, 12345, '[CQ:reply,id=3801]存一下这个', 0));
  await until(() => bridge.health().stickers === 1, '引用原图');
  assert.deepEqual(downloads, ['https://example.org/3801']);
  let checks = 0;
  const mediaMessage = bridge.store.mediaMessage.bind(bridge.store);
  bridge.store.mediaMessage = (chatKey, mid) => {
    if (mid === '3803') checks++;
    return mediaMessage(chatKey, mid);
  };
  mock.emit(offlineMessage(3812, 12345, '[CQ:reply,id=3803]存一下这个', 0));
  await until(() => checks >= 2, '解析引用和模型前校验均识别已撤回图片');
  assert.equal(turns.length, 1);
  bridge.store.recall(key, '3802');
  mock.emit(offlineMessage(3813, 12345, '那你存着', 0));
  await until(() => turns.length === 2, '没有有效的近期图片');
  assert(!turns.slice(1).some((prompt) => prompt.includes('[[COLLECT_STICKER:')));
  assert.deepEqual(downloads, ['https://example.org/3801']);
  image('3804', 10000);
  mock.emit(offlineMessage(3814, 12345, '那你存着', 0));
  await until(() => turns.length === 3, '生成中撤回');
  await bridge.stop();
  assert.deepEqual(downloads, ['https://example.org/3801', 'https://example.org/3804']);
  assert.equal(bridge.stickers.count(), 1);
});

test('近期图片优先本人并回退同群真人，跳过本地记录、机器人和无效媒体', async (t) => {
  const { bridge } = await interactionBridge(t);
  const { store } = bridge;
  const image = (msgId, senderId, extra) => store.insert({ chatKey: 'group:444', scope: 'group', senderId, senderName: senderId,
    msgId, ts: 10000 + Number(msgId), content: '[图片]', media: [{ type: 'image', file: msgId }], ...extra });
  image('1', '22');
  image('2', '33');
  image('3', '44');
  image('4', '22', { localOnly: true });
  image('5', '10000', { isSelf: true });
  image('6', '22', { media: [{ type: 'card', data: { type: 'image' } }] });
  image('7', '22', { chatKey: 'group:445' });
  const recent = () => store.recentImageMessage('group:444', '22', 10001, ['44']);
  assert.equal(recent().msg_id, '1');
  store.recall('group:444', '1');
  assert.equal(recent().msg_id, '2');
  store.recall('group:444', '2');
  assert.equal(recent(), null);
});

test('巡视可见本轮与引用原图，禁止收藏并释放租用，实时艾特能中断图片下载', async (t) => {
  const clock = followUpClock(Date.now());
  const mock = await mockOneBot({ '/set_online_status': () => ({}) });
  const calls = [], downloads = [], released = [];
  let pending;
  const release = MediaService.prototype.releaseImages;
  t.mock.method(MediaService.prototype, 'releaseImages', async function (leased) {
    const paths = [...leased];
    await release.call(this, leased);
    released.push({ paths, remaining: this.protectedPaths.size });
  });
  const bridge = proactiveBridge(t, mock, clock, {
    async run(_, prompt) {
      calls.push(prompt);
      return { conversationId: 'image-scan', text: prompt.includes('群里潜水看大家')
        ? '看到啦\n[[COLLECT_STICKER: img1 | 不收藏 | 图]]\n[[REACT: 赞]]' : '实时回复' };
    },
  }, { mediaDownload: async (url, { signal }) => {
    downloads.push(url);
    if (url.endsWith('hold.gif')) {
      pending = signal;
      await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
      signal.throwIfAborted();
    }
    return { url, type: 'image/gif', body: interactionGif };
  } });
  const emit = async (mid, message) => {
    mock.emit({ ...event(mid, message), time: Math.floor(clock.now() / 1000) });
    await until(() => bridge.store.byMid('group:444', String(mid)), '巡视样本入库');
  };
  try {
    await bridge.start();
    await until(() => bridge.health().onebot.ready, '账号就绪');
    bridge.store.insert({ chatKey: 'group:444', scope: 'group', senderId: '20011', senderName: '阿梨',
      ts: clock.now() - 3600000, msgId: '3910', content: '[图片]', media: [{ type: 'image', url: 'https://example.org/quoted.gif' }] });
    bridge.store.insert({ chatKey: 'group:444', scope: 'group', senderId: '10000', senderName: '小星', isSelf: true,
      ts: clock.now() - 3500000, msgId: '3909', content: '上一轮回复' });
    await emit(3911, '[CQ:image,url=https://example.org/direct.gif]');
    await emit(3912, '[CQ:reply,id=3910]这张挺好玩');
    clock.advance(1000);
    await until(() => bridge.health().groupProactive.sent === 1, '巡视看图回复');
    assert.deepEqual(downloads, ['https://example.org/direct.gif', 'https://example.org/quoted.gif']);
    const data = JSON.parse(calls[0].split('\n').at(-1));
    assert.deepEqual(data.media.images.map(([view]) => view.handle), ['img1', 'img2']);
    for (const [view] of data.media.images) assert(released[0].paths.includes(view.originalPath));
    assert.equal(released[0].remaining, 0);
    assert.doesNotMatch(calls[0], /COLLECT_STICKER|GENERATE_IMAGE|SEARCH_IMAGE|DOWNLOAD_FILE|REACT:/u);
    assert.equal(bridge.health().stickers, 0);
    clock.advance(1500000);
    await emit(3913, '又看到一个');
    await emit(3914, '[CQ:image,url=https://example.org/hold.gif]');
    clock.advance(120000);
    await until(() => pending, '巡视正在下载');
    await emit(3915, '[CQ:at,qq=10000] 先回应我');
    await until(() => pending.aborted && released.length === 2, '中断巡视并清理');
    assert.equal(calls.length, 1);
    clock.advance(0);
    await until(() => mock.sends.length === 2, '实时回复');
    assert.equal(mock.sends[1].data.message[0].data.text, '实时回复');
    assert.equal(calls.length, 2);
  } finally { await bridge.stop(); await mock.close(); }
});

test('登录短重试耗尽后仍在同一 WS 恢复，未核验时所有写操作被拦截', async (t) => {
  const clock = followUpClock();
  let calls = 0;
  const mock = await mockOneBot({ '/get_login_info': () => ++calls === 1 ? null : { user_id: 10000 } });
  const bridge = proactiveBridge(t, mock, clock, {}, { statusClock: clock, loginRetryDelays: [] });
  try {
    await bridge.start();
    await until(() => calls && clock.pending(), '进入登录重试');
    assert.equal(bridge.health().onebot.ready, false);
    for (const name of ['send_private_msg', 'send_group_msg', 'send_group_forward_msg', 'upload_group_file',
      'upload_private_file', 'create_flash_task', 'set_msg_emoji_like', 'friend_poke']) {
      await assert.rejects(bridge.client.action(name), /尚未就绪/u);
    }
    clock.advance(60000);
    await until(() => bridge.health().onebot.ready, '自动恢复');
    assert.equal(calls, 2);
    assert.equal(bridge.client.reconnections, 0);
  } finally { await bridge.stop(); await mock.close(); }
});

test('关闭子系统抛错时依然关闭 SQLite，重复停止不重复关闭', async (t) => {
  const { bridge } = await interactionBridge(t, { brain: { async stop() { throw new Error('mock'); } } });
  const close = t.mock.method(bridge.store, 'close');
  await Promise.all([bridge.stop(), bridge.stop()]);
  assert.equal(close.mock.callCount(), 1);
});

test('进程池按配置淘汰空闲进程，取消或超时立即移除排队请求', async (t) => {
  const logs = [];
  t.after(() => pool.stop());
  const pool = new AgyBrain(makeConfig({ brain: { maxWorkers: 1, maxIdleWorkers: 0 } }).brain, temp(t),
    { launch, queueTimeoutMs: 200, log: { info: (m) => logs.push(m), warn: (m) => logs.push(m) } });
  const pid = await pool.run('chat', 'PID', { chatKey: 'group:1' });
  await until(() => !running(pid.text), '零空闲立即回收');
  const busy = assert.rejects(pool.run('chat', 'TIMEOUT', { chatKey: 'group:2' }));
  await until(() => pool.findWorker('group:2')?.pending, '进程忙');
  const pidBusy = pool.findWorker('group:2').child.pid;
  if (process.platform !== 'win32') assert(process.kill(-pidBusy, 0));
  const waiting = assert.rejects(pool.run('chat', 'PID', { chatKey: 'group:3' }), { cancelled: true });
  await until(() => pool.waiters.size === 1, '进入等待队列');
  await pool.closeSession('group:3');
  await waiting;
  assert.equal(pool.waiters.size, 0);
  await Promise.all(['group:2', 'group:4'].map((chatKey) => assert.rejects(pool.run('chat', 'PID', { chatKey }), /排队超时/u)));
  assert.equal(pool.waiters.size, 0);
  assert.equal(pool.sessions.get('group:2').waiting.size, 0);
  await pool.closeSession('group:2');
  await busy;
  assert(!running(pidBusy));
  if (process.platform !== 'win32') assert.throws(() => process.kill(-pidBusy, 0), { code: 'ESRCH' });
  assert(logs.some((line) => /code=.*signal=/u.test(line)));
});

test('默认池仅保留最近使用的一个空闲进程', async (t) => {
  t.after(() => pool.stop());
  const pool = new AgyBrain(makeConfig().brain, temp(t), { launch, log: quiet });
  const first = await pool.run('chat', 'PID', { chatKey: 'group:1' });
  const last = await pool.run('chat', 'PID', { chatKey: 'group:2' });
  await until(() => !running(first.text), '回收较早的空闲进程');
  assert(running(last.text));
});

test('复读拒绝不进入冷却，图片租用异步释放失败得到处理', async (t) => {
  const release = MediaService.prototype.releaseImages;
  t.mock.method(MediaService.prototype, 'releaseImages', async function (leased) {
    await release.call(this, leased);
    throw new Error('mock release failure');
  });
  let decisions = 0;
  const { mock, logs } = await interactionBridge(t, {
    mediaDownload: async (url) => ({ url, body: interactionGif, type: 'image/gif' }),
    async run() { return { text: ++decisions === 1 ? '[[NO_REPLY]]' : '[[FOLLOW_REPEAT]]' }; },
  });
  for (const [index, url] of ['a', 'b'].entries()) {
    for (const user of [1, 2]) mock.emit(event(4500 + index * 2 + user, '[CQ:image,url=https://example.org/' + url + '.gif]', user));
    await until(() => logs.filter((message) => message.includes('复读媒体缓存清理失败')).length > index, '异步清理');
  }
  assert.equal(mock.sends.length, 1);
  assert.equal(mock.sends[0].data.message[0].type, 'image');
});

test('代码块中展示指令完全保留，代码外的普通回复不受影响', () => {
  const example = '\x60\x60\x60text\n[[REACT: 赞]]\n[[SEND_QQ: private:111 | 示例]]\n\x60\x60\x60';
  assert.deepEqual(replyBubbles(example), [example]);
});

function fallbackBrain(t, request) {
  const settings = makeConfig({ brain: { openaiFallback: { enabled: true,
    baseUrl: 'http://127.0.0.1:65535/v1', apiKey: 'mock-key', model: 'mock' } } }).brain;
  const brain = new AgyBrain(settings, temp(t), { launch, request, log: quiet, quotaCooldownMs: 100 });
  t.after(() => brain.stop());
  return brain;
}

test('agy 识别结构化配额错误，各档独立冷却，期满单探测并自动恢复，取消不回退', async (t) => {
  for (const label of ['429', 'RESOURCE_EXHAUSTED', 'quota', 'usage limit', 'rate limit', 'weekly limit', 'five hour limit']) {
    assert(isQuotaError(label));
    assert.throws(() => parseAgyOutput('{"status":"ERROR"}', '', label), { quota: true });
  }
  const detail = { code: 429, message: 'quota exhausted', details: [{ scope: 'weekly' }] };
  assert.throws(() => parseAgyOutput(JSON.stringify({ error: detail })), { quota: true, cause: detail });
  const calls = [];
  const brain = fallbackBrain(t, async (_, options) => {
    calls.push(JSON.parse(options.body));
    return Response.json({ choices: [{ message: { content: '备用' } }] });
  });
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  for (const status of ['CANCELED', 'INTERRUPTED']) {
    await assert.rejects(brain.run('chat', status), { cancelled: true });
  }
  assert.equal(calls.length, 0);
  const acquire = t.mock.method(brain, 'acquire');
  assert.equal((await brain.run('chat', 'QUOTA')).text, '备用');
  now += 99;
  assert.equal((await brain.run('chat', '跳过', { fullPrompt: '带人设' })).text, '备用');
  assert.equal(calls.at(-1).messages[0].content, '带人设');
  assert.equal(acquire.mock.callCount(), 1);
  assert.equal((await brain.run('deep', '其他档')).text, '收到');
  now++;
  assert.equal((await brain.run('chat', 'QUOTA')).text, '备用');
  assert.equal(brain.quotaCooldownUntil.get('chat'), now + 100);
  now += 100;
  const results = await Promise.all(['甲', '乙', '丙'].map((prompt) => brain.run('chat', prompt)));
  assert.deepEqual(results.map(({ text }) => text).sort(), ['备用', '备用', '收到']);
  assert.equal(acquire.mock.callCount(), 4);
  assert.equal(brain.quotaCooldownUntil.has('chat'), false);
  assert.equal((await brain.run('chat', '恢复')).text, '收到');
});

test('备用模型最多两路并发，按档位设置预算，拒绝截断的摘要和空回复', async (t) => {
  let count = 0, peak = 0;
  const budgets = [];
  const brain = fallbackBrain(t, async (_, options) => {
    const { max_tokens, messages } = JSON.parse(options.body);
    budgets.push(max_tokens);
    peak = Math.max(peak, ++count);
    await wait(10);
    count--;
    return Response.json({ choices: [{ finish_reason: 'length', message: { content: messages[0].content } }] });
  });
  const run = (tier, text) => brain.fallback(text, 5000, brain.abort.signal, true, tier);
  await Promise.all([run('chat', '好'), run('deep', '好'), run('chat', '好'), run('deep', '好')]);
  assert.equal(peak, 2);
  await assert.rejects(run('summarizer', '{"broken":'), /备用模型调用失败/u);
  await assert.rejects(run('chat', ''), /备用模型调用失败/u);
  assert.deepEqual(budgets, [2048, 4096, 2048, 4096, 4096, 2048]);
});

test('跨轮教表情、即收即发，明确要求重发时可用上次 ID，收藏失败如实反馈', async (t) => {
  const prompts = [], downloads = [];
  const url = 'https://example.org/angry.gif';
  const { bridge, mock, logs } = await interactionBridge(t, {
    mediaDownload: async (url) => { downloads.push(url); return { url, body: interactionGif, type: 'image/gif' }; },
    async run(_, prompt) {
      prompts.push(prompt);
      const replies = ['看到了', '收到\n[[COLLECT_STICKER: img1 | 表情包 | 猫]]',
        '[[COLLECT_STICKER: img1 | 拔刀猫 | 生气,猫]]\n[[SEND_STICKER: img1]]\n斩',
        '[[SEND_STICKER: ' + bridge.stickers.listAll()[0]?.id + ']]\n再斩',
        '收好了\n[[COLLECT_STICKER: img9 | 不存在 | 猫]]'];
      return { text: replies[prompts.length - 1], conversationId: 'teaching' };
    },
  });
  let now = Date.now();
  bridge.sender.now = () => now;
  const send = async (text, total) => {
    mock.emit(offlineMessage(8800 + total, 12345, text, 0));
    await until(() => bridge.health().sends.sent === total, '表情教学对话 ' + total);
  };
  await send('[CQ:image,url=' + url + ']', 1);
  await send('我给你生成的表情', 2);
  await send('以后你生气就用这个表情', 4);
  now += 12000;
  await send('来一遍', 6);
  assert.deepEqual(downloads, [url, url, url, url]);
  for (const prompt of prompts.slice(1)) {
    assert.equal(JSON.parse(prompt.split('\n').at(-1)).media.images[0][0].handle, 'img1');
    assert.match(prompt, /先发表情再发文字/u);
  }
  assert.deepEqual(mock.sends.map(({ data }) => data.message[0].data.text ?? data.message[0].type),
    ['看到了', '收到', 'image', '斩', 'image', '再斩']);
  const [entry] = bridge.stickers.listAll();
  assert.equal(entry.useCount, 2);
  assert.equal(entry.desc, '拔刀猫');
  assert.deepEqual(entry.tags, ['猫', '生气']);
  assert(prompts.at(-1).includes(entry.id));
  await send('收一下', 7);
  assert.match(mock.sends.at(-1).data.message[0].data.text, /没存下来/u);
  assert(logs.some((line) => line.includes('收藏全部失败')));
});

test('纯机器人轮屏蔽收藏和付费任务，普通群聊也提醒独立判断', async (t) => {
  const prompts = [], calls = [];
  const unexpected = () => { calls.push('unexpected'); throw new Error('unexpected'); };
  const { bridge, mock } = await interactionBridge(t, {
    settings: { fileTransfer: { enabled: true }, imageGen: { enabled: true }, imageSearch: { enabled: true } },
    mediaDownload: async (url) => ({ url, body: interactionGif, type: 'image/gif' }),
    imageOptions: { codexRun: unexpected, relayFetch: unexpected },
    imageSearchOptions: { fetchJson: unexpected, fetchText: unexpected, download: unexpected },
    fileOptions: { network: { request: unexpected, resolveHost: unexpected } },
    async run(_, prompt) {
      prompts.push(prompt);
      return { conversationId: 'peer-test', text: prompts.length === 1
        ? '这个梗你理解歪了\n[[GENERATE_IMAGE: 猫]]\n[[SEARCH_IMAGE: 猫 | source=bing]]\n[[SEND_ORIGINAL: 400]]\n[[DOWNLOAD_FILE: https://example.org/a.zip]]\n[[COLLECT_STICKER: img1 | 猫 | 猫]]'
        : '懂啦' };
    },
  });
  mock.emit(event(8901, '[CQ:at,qq=10000][CQ:image,url=https://example.org/cat.gif]来一下', 20099));
  await until(() => bridge.health().sends.sent === 1, '同伴轮回复');
  mock.emit(event(8902, '[CQ:at,qq=10000] 说的是游戏'));
  await until(() => bridge.health().sends.sent === 2, '真人轮回复');
  for (const prompt of prompts) assert.match(prompt, /机器人同伴.*曲解游戏术语.*不要轻易相信.*独立判断/u);
  assert.doesNotMatch(prompts[0], /GENERATE_IMAGE|SEARCH_IMAGE|SEND_ORIGINAL|DOWNLOAD_FILE|COLLECT_STICKER/u);
  assert.match(prompts[1], /GENERATE_IMAGE/u);
  assert.equal(bridge.health().stickers, 0);
  assert.deepEqual(calls, []);
});

test('已下载搜图未送达和绘图超时分别告警，不重复上传或误报没找到', async (t) => {
  const { bridge, mock, logs } = await interactionBridge(t, {
    imageOptions: { codexRun: async () => ({ code: 0, image: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAACgAAAA8CAIAAACb22+3AAAAXklEQVR4nO3NMQGAMADEwBL/nmF+A+lAzsA977mDS+8p1uBVq1iDV61iDV61ijV41SrW4FWrWINXrWINXrWKNXjVKtbgVatYg1etYg1etYo1eNUq1uBVq1iDV52fxx8CngF3dwtkDQAAAABJRU5ErkJggg==', 'base64') }) },
    imageSearchOptions: { fetchText: async () => '{"murl":"https://example.org/cat.gif"}',
      download: async () => ({ body: Buffer.concat([interactionGif, Buffer.alloc(4096)]) }) },
    async run() { return { text: '[[SEARCH_IMAGE: 猫 | source=bing | count=1]]\n[[GENERATE_IMAGE: 画猫]]', conversationId: 'upload' }; },
  });
  const searched = t.mock.method(bridge.sender, 'sendSearchedImage', async () => false);
  const drawn = t.mock.method(bridge.sender, 'sendGeneratedImage', async () => { throw new DOMException('超时', 'TimeoutError'); });
  mock.emit(event(8910, '[CQ:at,qq=10000] 搜猫画猫'));
  await until(() => logs.some((line) => line.includes('搜图已下载但发送未确认')), '搜图未确认');
  await until(() => logs.some((line) => line.includes('绘图消息发送未确认')), '绘图未确认');
  assert.equal(searched.mock.callCount(), 1);
  assert.equal(drawn.mock.callCount(), 1);
  assert.equal(mock.sends.length, 0);
});

test('同轮收藏学连招，续聊按顺序演示，群梗和短期事件仅在原群可见，非创建者不能删', async (t) => {
  const prompts = [], bodies = [];
  const { bridge, mock, dataDir } = await interactionBridge(t, {
    mediaDownload: async (url) => ({ url, body: interactionGif, type: 'image/gif' }),
    async run(_, prompt) {
      prompts.push(prompt);
      const data = JSON.parse(prompt.split('\n').at(-1));
      bodies.push(data);
      const id = data.stickers?.[0]?.id;
      const replies = [
        '记住啦\n[[SAVE_COMBO: 开大,生气 | sticker=img1 | order=sticker_first | text=斩]]\n[[COLLECT_STICKER: img1 | 拔刀猫 | 生气]]'
          + '\n[[LEARN_MEME: 开大 | 拔刀 | scope=chat]]\n[[NOTE_EVENT: 新服维护 | 开服,维护 | 24h]]',
        '[[SEND_STICKER: ' + id + ']]\n斩',
        '删好了\n[[DELETE_COMBO: 开大]]',
        '另外一个群',
        '我不信\n[[DELETE_COMBO: 开大]]\n[[LEARN_MEME: 假话 | 假 | scope=chat]]\n[[NOTE_EVENT: 假 | 假 | 24h]]\n[[RESEND_LAST_IMAGE]]',
        '删了哦\n[[DELETE_COMBO: 开大]]\n[[FORGET_MEME: 开大]]',
        '试试吧',
      ];
      return { text: replies[prompts.length - 1], conversationId: 'combo-flow' };
    },
  });
  const turn = async (n, text, user = 20011, group = 444) => {
    mock.emit(event(9100 + n, '[CQ:at,qq=10000]' + text, user, group));
    await until(() => bridge.health().sends.sent === n, '连招 ' + n);
  };
  await turn(1, '教你开大[CQ:image,url=https://example.org/sword.gif]');
  await turn(3, '来一遍');
  const [combo] = JSON.parse(readFileSync(join(dataDir, 'stickers', 'combos.json'), 'utf8'));
  assert.equal(combo.stickerId, bridge.stickers.listAll()[0].id);
  assert.equal(combo.creatorId, '20011');
  assert.match(prompts[1], /继续当前.*熟人教过的固定接梗词典.*本群近期短期动态/u);
  assert.deepEqual(bodies[1].combos, ['开大,生气 -> [先图后字] ' + combo.stickerId + ' + 斩']);
  assert.equal(bodies[1].memes[0].trigger, '开大');
  assert.equal(bodies[1].events[0].title, '新服维护');
  assert.equal(mock.sends[1].data.message[0].type, 'image');
  assert.equal(mock.sends[2].data.message[0].data.text, '斩');
  await turn(4, '删了', 20012);
  assert.match(mock.sends.at(-1).data.message[0].data.text, /没能保存/u);
  await turn(5, '其他群', 20011, 445);
  for (const key of ['combos', 'events', 'memes']) assert.equal(bodies[3][key], undefined);
  await turn(6, '机器人来捣乱', 20099);
  assert.doesNotMatch(prompts[4], /SAVE_COMBO|DELETE_COMBO|LEARN_MEME|NOTE_EVENT|RESEND_LAST_IMAGE/u);
  await turn(7, '删除开大');
  for (const key of ['combos', 'events', 'memes']) assert.equal(bodies[5][key].length, 1);
  await turn(8, '删了吗');
  assert.equal(bodies[6].combos, undefined);
  assert.equal(bodies[6].memes, undefined);
  assert.doesNotMatch(JSON.stringify(mock.sends), /SAVE_COMBO|DELETE_COMBO|LEARN_MEME|FORGET_MEME|NOTE_EVENT|RESEND_LAST_IMAGE/u);
});

test('巡视读取本群梗与动态，禁止巡视写入及补发，私聊不能记录群事件', async (t) => {
  const clock = followUpClock(Date.now());
  const prompts = [];
  const { bridge, mock, dataDir } = await interactionBridge(t, {
    groupProactiveClock: clock,
    settings: { trigger: { cooldownMs: 0, burstDebounceMs: 0, followUpWindowMs: 0 } },
    async run(_, prompt) {
      prompts.push(prompt);
      const text = prompts.length === 1 ? '好\n[[NOTE_EVENT: 星铁维护 | 开服 | 24h]]\n[[LEARN_MEME: 下班 | 开服 | scope=chat]]'
        : prompts.length === 2 ? '快开了\n[[NOTE_EVENT: 假情报 | 假 | 6h]]\n[[FORGET_MEME: 下班]]\n[[RESEND_LAST_IMAGE]]'
        : '私聊\n[[NOTE_EVENT: 私事 | 私人 | 6h]]\n[[LEARN_MEME: 下班 | 泄漏 | scope=global]]';
      return { text, conversationId: 'group-lesson' };
    },
  });
  mock.emit(event(9151, '[CQ:at,qq=10000]维护'));
  await until(() => bridge.health().sends.sent === 1, '记录维护');
  clock.advance(26 * 60000);
  for (const id of [9152, 9153]) mock.emit({ ...event(id, '啥时下班'), time: Math.floor(clock.now() / 1000) + 110 });
  await until(() => bridge.store.byMid('group:444', '9153'), '巡视话题');
  clock.advance(120000);
  await until(() => bridge.health().groupProactive.sent === 1, '巡视使用动态');
  assert.match(prompts[1], /群里潜水看大家/u);
  assert.doesNotMatch(prompts[1], /LEARN_MEME|NOTE_EVENT|RESEND_LAST_IMAGE/u);
  const body = JSON.parse(prompts[1].split('\n').at(-1));
  assert.equal(body.events[0].title, '星铁维护');
  assert.equal(body.memes[0].trigger, '下班');
  mock.emit(offlineMessage(9154, 22345, '学一条', 0));
  await until(() => bridge.health().sends.sent === 3, '私聊权限');
  assert.doesNotMatch(prompts[2], /NOTE_EVENT/u);
  assert.match(prompts[2], /scope=global/u);
  const eventRows = JSON.parse(readFileSync(join(dataDir, 'group-events.json'), 'utf8'));
  assert.equal(eventRows.length, 1);
  assert.equal(eventRows[0].chatKey, 'group:444');
  const memeRows = JSON.parse(readFileSync(join(dataDir, 'memes.json'), 'utf8'));
  assert.equal(memeRows.length, 2);
  assert(memeRows.some((row) => row.scope === 'global' && row.creatorId === '22345'));
});

test('引用 Pixiv 作品翻页、继续翻页、找同画师，跨群和错消息 ID 不执行', async (t) => {
  const prompts = [], downloads = [];
  const replies = ['[[SEARCH_IMAGE: 漫画 | source=pixiv | count=1]]', '[[SEARCH_PAGE: 901 | next]]',
    '[[SEARCH_PAGE: 902 | next]]', '[[SEARCH_ARTIST: 903 | count=1]]', '[[SEARCH_PAGE: 902 | prev]]', '[[SEARCH_ARTIST: 903 | count=1]]'];
  const { mock, bridge } = await interactionBridge(t, {
    async run(_, prompt) {
      prompts.push(prompt);
      return { text: replies[prompts.length - 1], conversationId: 'page' };
    },
    imageSearchOptions: {
      async fetchJson(url) {
        const item = { id: '410', title: '月色', userId: '87', userName: '秋风', xRestrict: 0 };
        if (url.includes('/search/')) return { body: { illustManga: { data: [item] } } };
        if (url.endsWith('/profile/all')) return { body: { illusts: { 410: null, 412: null } } };
        if (url.endsWith('/412')) return { body: { ...item, id: '412', title: '风景' } };
        const id = url.split('/').at(-2);
        return { body: [0, 1, 2].map((n) => ({ urls: { original: 'https://i.pximg.net/' + id + '-' + n + '.gif' } })) };
      },
      async download(url) { downloads.push(url); return Buffer.concat([interactionGif, Buffer.alloc(5000, downloads.length)]); },
    },
  });
  const turn = async (n, target, text, group = 444) => {
    mock.emit(event(9200 + n, (target ? '[CQ:reply,id=' + target + ']' : '') + '[CQ:at,qq=10000]' + text, 20011, group));
    await until(() => bridge.health().sends.sent === n && !bridge.health().imageSearch.active, '翻页 ' + n);
  };
  await turn(1, '', '找漫画');
  await turn(2, 901, '下一页');
  await turn(3, 902, '继续');
  await turn(4, 903, '同画师');
  assert.match(prompts[1], /作品《月色》.*画师 秋风.*第 1\/3 页.*https:\/\/www.pixiv.net\/artworks\/410.*SEARCH_PAGE: 901/u);
  assert.match(prompts[2], /第 2\/3 页/u);
  assert.match(prompts[3], /第 3\/3 页.*SEARCH_ARTIST: 903/u);
  await turn(5, 904, '翻页');
  await turn(6, 903, '同画师', 445);
  assert.doesNotMatch(prompts[5], /SEARCH_ARTIST|作品《月色》/u);
  assert.deepEqual(downloads.map((url) => url.split('/').at(-1)), ['410-0.gif', '410-1.gif', '410-2.gif', '412-0.gif']);
  assert.equal(mock.sends[4].data.message[0].type, 'text');
  assert.equal(mock.sends[5].data.message[0].type, 'text');
});

test('补发搜图和生成图只读本地，绕过十秒去重但保留限流，撤回与跨群不能补发', async (t) => {
  let draws = 0, downloads = 0;
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAACgAAAA8CAIAAACb22+3AAAAXklEQVR4nO3NMQGAMADEwBL/nmF+A+lAzsA977mDS+8p1uBVq1iDV61iDV61ijV41SrW4FWrWINXrWINXrWKNXjVKtbgVatYg1etYg1etYo1eNUq1uBVq1iDV52fxx8CngF3dwtkDQAAAABJRU5ErkJggg==', 'base64');
  const prompts = [];
  const { mock, bridge } = await interactionBridge(t, {
    settings: { rateLimit: { minDelayMs: 0, maxDelayMs: 0, maxPerMinutePerChat: 5 } },
    async run(_, prompt) {
      prompts.push(prompt);
      return { conversationId: 'resend', text: ['[[SEARCH_IMAGE: 猫 | source=bing | count=1]]',
        '[[RESEND_LAST_IMAGE]]\n[[GENERATE_IMAGE: 不要重画]]', '[[GENERATE_IMAGE: 月]]', '[[RESEND_LAST_IMAGE]]',
        '[[RESEND_LAST_IMAGE]]', '[[RESEND_LAST_IMAGE: 2]]', '[[RESEND_LAST_IMAGE]]'][prompts.length - 1] };
    },
    imageOptions: { codexRun: async () => { draws++; return { code: 0, image: png }; } },
    imageSearchOptions: { fetchText: async () => '{"murl":"https://example.org/cat.gif"}',
      download: async () => { downloads++; return { body: Buffer.concat([interactionGif, Buffer.alloc(4096)]) }; } },
  });
  const turn = async (n, group = 444) => {
    mock.emit(event(9300 + n, '[CQ:at,qq=10000] ' + (n === 1 ? '搜猫' : n === 3 ? '画月' : '刚才没收到再发一次'), 20011, group));
    await until(() => bridge.health().sends.sent === n, '补发 ' + n);
  };
  await turn(1);
  await turn(2);
  await turn(3);
  await turn(4);
  assert.match(prompts[1], /RESEND_LAST_IMAGE/u);
  const segments = mock.sends.map(({ data }) => data.message[0]);
  assert(segments.every(({ type }) => type === 'image'));
  assert.equal(segments[0].data.file, segments[1].data.file);
  assert.equal(segments[2].data.file, segments[3].data.file);
  assert.equal(bridge.store.byMid('group:444', '904').content, '[画图: 月]');
  await turn(5, 445);
  bridge.store.recall('group:444', '901');
  await turn(6);
  for (const send of mock.sends.slice(4)) assert.match(send.data.message[0].data.text, /刚那张缓存已经过期了/u);
  mock.emit(event(9307, '[CQ:at,qq=10000] 再发一次'));
  await until(() => bridge.health().sends.rateLimited > 0, '补发保留限流');
  assert.equal(mock.sends.length, 6);
  assert.equal(draws, 1);
  assert.equal(downloads, 1);
});

test('多人合并消息不能借主人身份写全局梗，代码块、撤回和 NO_REPLY 阻止指令副作用', async (t) => {
  const clock = followUpClock(Date.now());
  const prompts = [];
  const instruction = '[[LEARN_MEME: 星星 | 晚安 | scope=global]]';
  const example = '~~~\n' + instruction + '\n[[RESEND_LAST_IMAGE]]\n[[NOTE_EVENT: 样例 | 示例 | 6h]]\n~~~';
  const { mock, bridge, dataDir } = await interactionBridge(t, {
    triggerClock: clock,
    async run(_, prompt) {
      prompts.push(prompt);
      if (prompts.length === 3) bridge.store.recall('group:444', '9404');
      return { text: ['混合轮\n' + instruction, example, instruction, '好呀\n[[NO_REPLY]]\n' + instruction,
        '已学会\n' + instruction, '群友也看得到'][prompts.length - 1], conversationId: 'global' };
    },
  });
  const turn = async (id, user, group = 444) => {
    mock.emit(event(id, '[CQ:at,qq=10000]学全局梗', user, group));
    await until(() => bridge.store.byMid('group:' + group, String(id)), '收到教学');
  };
  const run = async (sent) => {
    clock.advance(0);
    await until(() => bridge.health().sends.sent === sent, '教学回复');
  };
  await turn(9401, 20011);
  await turn(9402, 12345);
  await run(1);
  assert.doesNotMatch(prompts[0], /LEARN_MEME/u);
  await turn(9403, 12345);
  await run(2);
  assert.equal(mock.sends.at(-1).data.message[0].data.text, example);
  await turn(9404, 12345);
  clock.advance(0);
  await until(() => prompts.length === 3, '撤回后终止');
  await turn(9405, 12345);
  await run(3);
  assert.throws(() => readFileSync(join(dataDir, 'memes.json')), { code: 'ENOENT' });
  assert.throws(() => readFileSync(join(dataDir, 'group-events.json')), { code: 'ENOENT' });
  await turn(9406, 12345);
  await run(4);
  assert.match(prompts[4], /scope=global/u);
  await turn(9407, 20011, 445);
  await run(5);
  const first = JSON.parse(prompts[5].split('\n').at(-1));
  assert.deepEqual(first.memes, [{ trigger: '星星', reply: '晚安' }]);
});

test('隔消息问这是啥自动带入五分钟内最近图片，跟进期引用自己图片追问不误丢弃，问动态可见近期说说', async (t) => {
  const prompts = [], downloads = [];
  const url = 'https://example.org/recent-pic.gif';
  const clock = followUpClock(Date.parse('2026-12-25T05:00:00Z'));
  const { bridge, mock, dataDir } = await interactionBridge(t, {
    triggerClock: clock,
    qzoneClock: clock,
    settings: { qzoneDaily: { enabled: true }, trigger: { cooldownMs: 0, burstDebounceMs: 0, followUpWindowMs: 60000, followUpDebounceMs: 0 } },
    mediaDownload: async (target) => { downloads.push(target); return { url: target, body: interactionGif, type: 'image/gif' }; },
    async run(_, prompt) {
      prompts.push(prompt);
      return { text: '看懂啦' + prompts.length, conversationId: 'look-pic' };
    },
  });
  writeFileSync(join(dataDir, 'qzone-daily.json'), JSON.stringify({
    '2026-12-25': { status: 'posted', content: '今天星铁5.0前瞻太炸了', ts: '2026-12-25T06:30:00Z' },
  }));
  // 1) 群友发图，中间有人插话，然后 @ 问“这是啥”应自动带入该近期图片
  mock.emit({ ...event(9501, '[CQ:image,url=' + url + ']', 20011), time: Math.floor(clock.now() / 1000) });
  mock.emit({ ...event(9502, '路过插一句', 20012), time: Math.floor(clock.now() / 1000) + 10 });
  await until(() => bridge.store.byMid('group:444', '9502'), '插话入库');
  mock.emit({ ...event(9503, '[CQ:at,qq=10000] 这是啥', 20011), time: Math.floor(clock.now() / 1000) + 20 });
  await until(() => bridge.store.byMid('group:444', '9503'), '提问入库');
  clock.advance(0);
  await until(() => bridge.health().sends.sent === 1, '带入近期图回复');
  const firstBody = JSON.parse(prompts[0].split('\n').at(-1));
  assert.equal(firstBody.media?.images?.[0]?.[0]?.handle, 'img1');
  assert.deepEqual(downloads, [url]);

  // 2) 跟进窗口活跃期间，发言人引用自己之前的图片追问，不应被 directedElsewhere 丢弃
  mock.emit({ ...event(9504, '[CQ:reply,id=9501]那星魂提升呢', 20011), time: Math.floor(clock.now() / 1000) + 25 });
  await until(() => bridge.store.byMid('group:444', '9504'), '跟进追问入库');
  clock.advance(0);
  await until(() => bridge.health().sends.sent === 2, '引用自己消息触发跟进');
  assert.equal(prompts.length, 2);

  // 3) 聊天询问空间动态时，能看到自己最近发过的说说
  mock.emit({ ...event(9505, '[CQ:at,qq=10000] 你今天空间动态发的啥', 12345), time: Math.floor(clock.now() / 1000) + 30 });
  await until(() => bridge.store.byMid('group:444', '9505'), '动态提问入库');
  clock.advance(0);
  await until(() => bridge.health().sends.sent === 3, '问空间动态');
  const thirdBody = JSON.parse(prompts[2].split('\n').at(-1));
  assert.equal(thirdBody.ownQzonePosts?.[0]?.content, '今天星铁5.0前瞻太炸了');
});

test('视频分级：巡视只看关键帧截图，明确让看视频看完整 MP4（含隔消息回溯），语音自动转码听懂', async (t) => {
  const prompts = [];
  const clock = followUpClock(Date.parse('2026-12-25T05:30:00Z'));
  const fakeMp4 = Buffer.from('000000206674797069736f6d00000200', 'hex');
  const fakeMp3 = Buffer.concat([Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00'), Buffer.alloc(16, 1)]);
  const fakeJpg = Buffer.from('ffd8ffe000104a464946', 'hex');
  const { bridge, mock } = await interactionBridge(t, {
    triggerClock: clock,
    groupProactiveClock: clock,
    settings: { trigger: { cooldownMs: 0, burstDebounceMs: 0, followUpWindowMs: 0 } },
    actions: {
      '/get_record': () => ({ out_format: 'mp3', base64: fakeMp3.toString('base64') }),
    },
    mediaDownload: async (url) => ({ url, body: fakeMp4, type: 'application/octet-stream' }),
    mediaOptions: {
      probeMedia: async () => ({ durationSec: 25, hasAudio: true }),
      extractFrames: async (file, _dur, { protect }) => {
        const out = file.replace(/\.mp4$/u, '-f1.jpg');
        protect(out);
        writeFileSync(out, fakeJpg);
        return [{ path: out, atSec: 2 }, { path: out, atSec: 18 }];
      },
    },
    async run(_, prompt) {
      prompts.push(prompt);
      return { text: '收到' + prompts.length, conversationId: 'av-test' };
    },
  });
  // 1) 群聊主动巡视看到群友发视频 -> videoFrames（仅抽帧截图）
  mock.emit({ ...event(9601, '[CQ:video,file=v1.mp4,url=https://example.org/v1.mp4]', 20011), time: Math.floor(clock.now() / 1000) + 100 });
  mock.emit({ ...event(9602, '笑死这啥操作', 20012), time: Math.floor(clock.now() / 1000) + 105 });
  await until(() => bridge.store.byMid('group:444', '9602'), '视频消息入库');
  clock.advance(120000);
  await until(() => bridge.health().groupProactive.sent === 1, '巡视处理视频');
  const proactiveBody = JSON.parse(prompts[0].split('\n').at(-1));
  assert.equal(proactiveBody.media?.videoFiles, undefined);
  assert.equal(proactiveBody.media?.videoFrames?.length, 1);
  assert.match(prompts[0], /media\.videoFrames/u);

  // 2) 明确 @ 问“看看刚才那个视频” -> 回溯最近视频并走 full 模式给完整 MP4
  mock.emit({ ...event(9603, '[CQ:at,qq=10000] 帮我看看刚才那个视频', 20011), time: Math.floor(clock.now() / 1000) + 115 });
  await until(() => bridge.store.byMid('group:444', '9603'), '看视频提问入库');
  clock.advance(0);
  await until(() => bridge.health().sends.sent === 2, '完整看视频回复');
  const fullBody = JSON.parse(prompts[1].split('\n').at(-1));
  assert.equal(fullBody.media?.videoFiles?.length, 1);
  assert.equal(fullBody.media?.videoFrames, undefined);
  assert.match(prompts[1], /media\.videoFiles.*VideoOptions/u);

  // 3) 私聊发语音条 -> get_record 转 mp3 给模型听
  mock.emit(offlineMessage(9604, 12345, '[CQ:record,file=voice.amr]', 0));
  await until(() => bridge.store.byMid('private:12345', '9604'), '语音入库');
  clock.advance(0);
  await until(() => bridge.health().sends.sent === 3, '听语音回复');
  const audioBody = JSON.parse(prompts[2].split('\n').at(-1));
  assert.equal(audioBody.media?.audio?.[0]?.format, 'mp3');
  assert.match(prompts[2], /media\.audio/u);
});

test('文件按需阅读：巡视绝不下载，主动问文件回溯并读取，原文不污染 SQLite 记忆', async (t) => {
  const prompts = [];
  let fileDownloads = 0;
  const clock = followUpClock(Date.parse('2026-12-25T06:00:00Z'));
  const bigText = '# 长文档\n' + '这是正文行内容\n'.repeat(200);
  const { bridge, mock } = await interactionBridge(t, {
    triggerClock: clock,
    groupProactiveClock: clock,
    settings: { trigger: { cooldownMs: 0, burstDebounceMs: 0, followUpWindowMs: 0 } },
    mediaDownload: async (url) => {
      fileDownloads++;
      return { url, body: Buffer.from(bigText), type: 'application/octet-stream' };
    },
    async run(_, prompt) {
      prompts.push(prompt);
      return { text: '看完了' + prompts.length, conversationId: 'doc-read' };
    },
  });
  // 1) 群友发了文件，巡视路过绝不下载
  mock.emit({ ...event(9701, '[CQ:file,name=说明书.md,file_id=/doc1,file_size=4000,url=https://example.org/doc.md]', 20011), time: Math.floor(clock.now() / 1000) + 100 });
  mock.emit({ ...event(9702, '发了个手册放群里', 20012), time: Math.floor(clock.now() / 1000) + 105 });
  await until(() => bridge.store.byMid('group:444', '9702'), '文件入库');
  clock.advance(120000);
  await until(() => bridge.health().groupProactive.sent === 1, '巡视不读文件');
  assert.equal(fileDownloads, 0);
  const proactiveBody = JSON.parse(prompts[0].split('\n').at(-1));
  assert.equal(proactiveBody.media?.files, undefined);

  // 2) 主动 @ 问刚才那个文件 -> 回溯下载并提供给 read_file，且原文不写入 SQLite content
  mock.emit({ ...event(9703, '[CQ:at,qq=10000] 帮我看看刚才那个文件写了啥', 20011), time: Math.floor(clock.now() / 1000) + 115 });
  await until(() => bridge.store.byMid('group:444', '9703'), '提问入库');
  clock.advance(0);
  await until(() => bridge.health().sends.sent === 2, '读文件回复');
  assert.equal(fileDownloads, 1);
  const readBody = JSON.parse(prompts[1].split('\n').at(-1));
  assert.equal(readBody.media?.files?.length, 1);
  assert.equal(readBody.media.files[0].name, '说明书.md');
  assert.equal(readBody.media.files[0].kind, 'text');
  assert.match(prompts[1], /media\.files.*StartLine\/EndLine/u);
  const savedRow = bridge.store.byMid('group:444', '9701');
  assert.equal(savedRow.content, '[文件: 说明书.md]');
  assert(!savedRow.content.includes('这是正文行内容'));
});

test('长 HTML 回复不再在 500 字处截断并走合并转发完整发出，支持 SEND_TEXT_FILE 直接发文件', async (t) => {
  const longHtml = '拿去保存成html\n<!DOCTYPE html><html><body>' + '<svg>' + '<circle cx="10" cy="10" r="5"/>'.repeat(30) + '</svg></body></html>';
  assert(longHtml.length > 900);
  assert.equal(replyBubbles(longHtml)[0], longHtml);

  const uploads = [];
  const forwards = [];
  let turn = 0;
  const { bridge, mock } = await interactionBridge(t, {
    settings: { trigger: { cooldownMs: 0, burstDebounceMs: 0, followUpWindowMs: 0 } },
    actions: {
      '/send_private_forward_msg'(params) {
        forwards.push(params);
        return { message_id: 9800 + forwards.length };
      },
      '/upload_private_file'(params) {
        uploads.push(params);
        return { message_id: 9810 + uploads.length };
      },
    },
    async run() {
      turn++;
      if (turn === 1) return { text: longHtml, conversationId: 'html-long' };
      return {
        text: '直接发你文件啦\n[[SEND_TEXT_FILE: pelican.html]]\n```html\n<!DOCTYPE html><html><body>Pelican</body></html>\n```\n[[/SEND_TEXT_FILE]]',
        conversationId: 'html-long',
      };
    },
  });
  // 1) 长 HTML 完整走合并转发，不被 500 字截断
  mock.emit(offlineMessage(9801, 12345, '用html画个鹈鹕', 0));
  await until(() => forwards.length === 1, '长 HTML 合并转发发出');
  const combined = forwards[0].messages.map((node) => node.data.content.map((seg) => seg.data.text).join('')).join('');
  assert.equal(combined, longHtml);

  // 2) 直接生成并上传 .html 文件，正文不包含代码指令块
  mock.emit(offlineMessage(9802, 12345, '直接发我个html文件', 5));
  await until(() => uploads.length === 1 && bridge.health().fileTransfer.ok === 1, '直接发 HTML 文件');
  assert.equal(uploads[0].name, 'pelican.html');
  assert.match(uploads[0].file, /^file:\/\/\/.*pelican\.html$/u);
  assert(mock.sends.some((s) => s.data?.message?.[0]?.data?.text === '直接发你文件啦'));
});
