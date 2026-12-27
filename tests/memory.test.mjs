import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { makeConfig } from '../src/config.js';
import { atomicWrite, MemoryManager } from '../src/memory/manager.js';
import { MemoryStore, tokenize } from '../src/memory/store.js';

const CHAT = 'group:1234';
const TS = Date.parse('2026-12-07T03:23:00Z');

function message(id, content, { chatKey = CHAT, senderId = '10001', replyToMid = '', isSelf = false } = {}) {
  return { chatKey, scope: chatKey.split(':')[0], msgId: String(id), senderId, senderName: `阿梨${senderId}`, content, text: content, ts: TS, replyToMid, isSelf };
}

function setup(t, overrides = {}, mock = async () => { throw new Error('意外的模型请求'); }, now) {
  const root = mkdtempSync(join(tmpdir(), 'qq-bridge-test-'));
  const store = new MemoryStore(join(root, 'memory.db'), { now });
  const config = makeConfig({ memory: { crossChatMemory: false, ...overrides } });
  const manager = new MemoryManager(store, { run: mock }, config, root, { log: { warn() {} } });
  t.after(async () => { await manager.stop(); store.close(); rmSync(root, { force: true, recursive: true, maxRetries: 3 }); });
  return { root, manager, store };
}

test('WAL 持久化、中文 2-gram 与英文词索引，所有消息检索绑定会话', (t) => {
  const { root, store } = setup(t);
  assert.equal(store.db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
  assert.deepEqual(tokenize('Tea桂花乌龙42'), ['tea', '桂花', '花乌', '乌龙', '42']);
  store.insert(message(100, '周三喝桂花乌龙，代号 Tea42'));
  store.insert(message(100, '另一群桂花乌龙', { chatKey: 'group:1235' }));
  store.insert(message(100, '私聊中的桂花乌龙', { chatKey: 'private:1234' }));
  store.insert(message(101, '机器人猜了桂花乌龙', { isSelf: true }));
  assert.equal(store.insert(message(100, '重复事件')), null);
  assert.deepEqual(store.search(CHAT, tokenize('桂花乌龙'), [], 5).map((row) => row.content), ['周三喝桂花乌龙，代号 Tea42']);
  assert.equal(store.search(CHAT, tokenize('Tea42'), [], 1)[0].msg_id, '100');
  assert.equal(store.search('private:1234', tokenize('桂花乌龙'), [], 1)[0].content, '私聊中的桂花乌龙');
  assert.equal(store.byMid('group:1235', '101'), undefined);
  assert.equal(store.byMid('private:1234', '101'), undefined);
  const second = new MemoryStore(join(root, 'memory.db'));
  assert.equal(second.fresh(CHAT, 10).length, 2);
  second.close();
});

test('聊天上下文在完整和增量提示中标识场景及自己的历史发言', (t) => {
  const { manager, store } = setup(t);
  const self = (chatKey, id) => ({ ...message(id, '我刚回过这句', { chatKey, senderId: '10000', isSelf: true }), senderName: '小星' });
  const privateKey = 'private:10001';
  const peer = { ...message(20, '你好', { chatKey: privateKey }), senderName: '旧昵称' };
  const focus = message(21, '再聊两句', { chatKey: privateKey });
  const groupFocus = { ...message(22, '@你'), text: '', selfId: '10000' };
  const blankSession = { last_seen_msg_id: 0, prompt_memory: '{}' };
  for (const row of [self(CHAT, 10), self(privateKey, 11), peer, focus, groupFocus]) store.insert(row);
  const group = manager.turnContext(CHAT, [groupFocus], blankSession);
  const privateChat = manager.turnContext(privateKey, [focus], blankSession, '10000');
  assert.deepEqual(group.full.chat, { scope: 'group', groupId: '1234', selfId: '10000', selfName: '小星' });
  assert.deepEqual(group.delta.chat, group.full.chat);
  assert.deepEqual(privateChat.full.chat, { scope: 'private', peerId: '10001', peerName: '阿梨10001', selfId: '10000', selfName: '小星' });
  assert.deepEqual(privateChat.delta.chat, privateChat.full.chat);
  assert.match(group.delta.fresh[0], /^\[12-07 11:23\] \[我\]小星\(10000\)\[#10\]: 我刚回过这句/u);
  assert.match(group.full.focus[0], /\[#22\]: @你$/u);
  const noNickname = { ...message(23, '只带号码', { chatKey: privateKey }), senderName: '10001' };
  store.insert(noNickname);
  assert.equal(manager.context(privateKey, [noNickname]).chat.peerName, '阿梨10001');
  assert.equal(store.latestSenderName('group:4321', '10001'), '');
});

test('唤醒前文只取同一人、最近两分钟和上次回复之后，纯回忆词也能借用', (t) => {
  const { manager, store } = setup(t, { crossChatMemory: true });
  const poke = { ...message('poke:test', '[戳了戳你]'), isPoke: true, text: '' };
  const sent = { ...message(20, '上一轮已答复', { isSelf: true, senderId: '10000' }), replyTarget: '10001' };
  const answeredWake = { ...poke, msgId: 'poke:answered' };
  const candidates = [
    message(19, '已回答的旧问题'),
    sent,
    answeredWake,
    { ...message(21, '两分钟之前'), ts: TS - 120001 },
    message(22, '同一人的第三近消息'),
    message(23, '以前聊过'),
    message(24, '别人说的话', { senderId: '10002' }),
    { ...message(40, '回复另一位群友', { isSelf: true, senderId: '10000' }), replyTarget: '10002' },
    message(25, '刚才呢'),
    poke,
    message(26, '戳之后才发的消息'),
    message(50, '发言人之前私聊说过的小话题', { chatKey: 'private:10001' }),
  ];
  for (const row of candidates) store.insert(row);
  assert.deepEqual(manager.wakeContext(CHAT, [answeredWake]), []);
  const preceding = manager.wakeContext(CHAT, [poke]);
  assert.deepEqual(preceding.map(({ msg_id }) => msg_id), ['23', '25']);
  const context = manager.turnContext(CHAT, [poke], { last_seen_msg_id: preceding[1].id, prompt_memory: '{}' });
  assert.equal(context.keywordText, '以前聊过 刚才呢');
  assert(context.full.recall.some((line) => line.includes('[私聊]') && line.includes('[#50]')));
  assert.deepEqual(context.delta.preceding, context.full.preceding);
  assert(context.deltaMemory.evidenceIds.includes(preceding[0].id));
  assert.deepEqual(manager.wakeContext(CHAT, [poke, message(26, '同批正文')]).map(({ msg_id }) => msg_id), ['23', '25']);
  assert.deepEqual(manager.wakeContext(CHAT, [poke, message(25, '已进入 focus')]).map(({ msg_id }) => msg_id), ['22', '23']);
  assert.equal(store.recall(CHAT, '25'), true);
  assert(!manager.wakeContext(CHAT, [poke]).some(({ msg_id }) => msg_id === '25'));
});

test('续聊只取有界新消息尾窗，日记变化后才同步', (t) => {
  const { root, store, manager } = setup(t, { freshTailCount: 100 });
  const first = message(1, '旧焦点');
  store.insert(first);
  const old = manager.turnContext(CHAT, [first]);
  const diary = join(root, 'memory', 'groups', '1234', '2026-12-07.md');
  atomicWrite(diary, '- 今天新日记');
  for (let mid = 2; mid <= 150; mid++) store.insert(message(mid, '“'.repeat(650)));
  const last = message(151, '新焦点');
  store.insert(last);
  const context = manager.turnContext(CHAT, [last], { last_seen_msg_id: old.lastSeenMsgId, prompt_memory: JSON.stringify(old.fullMemory) });
  assert(context.delta.fresh.length <= 100);
  assert(context.delta.fresh.join('\n').length <= 12000);
  assert.match(context.delta.fresh.at(-1), /\[#150\]/u);
  assert.deepEqual(context.delta.diary, ['2026-12-07 - 今天新日记']);
  const again = manager.turnContext(CHAT, [last], { last_seen_msg_id: context.lastSeenMsgId, prompt_memory: JSON.stringify(context.deltaMemory) });
  assert.equal(again.delta.diary, undefined);
  assert.deepEqual(again.delta.fresh, []);
});

test('撤回早于消息入库可回填，5 分钟后失效，只取消同会话的会话 ID', (t) => {
  let now = TS;
  const { store } = setup(t, {}, undefined, () => now);
  assert.equal(store.recall(CHAT, '101'), false);
  assert.equal(store.insert(message(101, '紫色热气球')).recalled, true);
  assert.equal(store.insert(message(101, '紫色热气球', { chatKey: 'private:1234' })).recalled, false);
  assert.equal(store.fresh(CHAT, 10).length, 0);
  assert.equal(store.search(CHAT, tokenize('热气球'), [], 5).length, 0);
  assert.equal(store.search('private:1234', tokenize('热气球'), [], 5).length, 1);
  store.recall(CHAT, '102');
  now += 300001;
  assert.equal(store.insert(message(102, '正常到达')).recalled, false);
  const promptState = { lastSeenMsgId: store.byMid(CHAT, '102').id, personaHash: 'group-persona', memory: { evidenceIds: [1] } };
  store.saveTurn(CHAT, 'group-conversation', 0, promptState);
  store.saveTurn('private:1234', 'private-conversation', 0);
  assert.equal(store.recall(CHAT, '102'), true);
  assert.equal(store.session(CHAT).conversation_id, '');
  assert.equal(store.session(CHAT).last_seen_msg_id, 0);
  assert.equal(store.session(CHAT).persona_hash, '');
  assert.equal(store.session(CHAT).prompt_memory, '{}');
  assert.equal(store.session('private:1234').conversation_id, 'private-conversation');
  assert.equal(store.saveTurn(CHAT, 'stale-conversation', 0), false);
  assert.equal(store.recall(CHAT, '102'), false);
  assert(store.saveTurn(CHAT, '', store.session(CHAT).recall_epoch, { lastSeenMsgId: promptState.lastSeenMsgId }));
  assert.equal(store.session(CHAT).last_seen_msg_id, promptState.lastSeenMsgId);
});

test('已有 SQLite 会话就地添加提示状态，重开后可读取且轮换清空', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'qq-bridge-upgrade-'));
  const path = join(root, 'memory.db');
  t.after(() => rmSync(root, { force: true, recursive: true, maxRetries: 3 }));
  const legacy = new DatabaseSync(path);
  legacy.exec(`CREATE TABLE chat_sessions (chat_key TEXT PRIMARY KEY, conversation_id TEXT NOT NULL DEFAULT '',
    turn_count INTEGER NOT NULL DEFAULT 0, rotations INTEGER NOT NULL DEFAULT 0, summary_cursor INTEGER NOT NULL DEFAULT 0,
    recall_epoch INTEGER NOT NULL DEFAULT 0)`);
  legacy.prepare('INSERT INTO chat_sessions VALUES (?, ?, 3, 4, 5, 6)').run(CHAT, 'legacy-session');
  legacy.close();

  let store = new MemoryStore(path);
  try {
    const upgraded = store.session(CHAT);
    assert.deepEqual([upgraded.conversation_id, upgraded.summary_cursor, upgraded.recall_epoch], ['legacy-session', 5, 6]);
    assert.equal(upgraded.persona_hash, '');
    assert(store.saveTurn(CHAT, 'new-session', 6, { lastSeenMsgId: 7, personaHash: 'persona-key', memory: { evidenceIds: [2] } }));
    store.close();
    store = new MemoryStore(path);
    const resumed = store.session(CHAT);
    assert.deepEqual([resumed.turn_count, resumed.last_seen_msg_id, resumed.persona_hash], [1, 7, 'persona-key']);
    assert.deepEqual(JSON.parse(resumed.prompt_memory), { evidenceIds: [2] });
    assert(store.rotate(CHAT, 6, 1));
    const rotated = store.session(CHAT);
    assert.deepEqual([rotated.conversation_id, rotated.last_seen_msg_id, rotated.persona_hash, rotated.prompt_memory], ['', 0, '', '{}']);
  } finally { store.close(); }
});

test('Zero-Token Recall 召回 L1 之外的历史原话及证据并为引用加摘录', (t) => {
  const { store, manager } = setup(t, { freshTailCount: 2 });
  store.insert(message(100, '我更爱桂花乌龙。'));
  store.insert(message(101, '别的群的桂花乌龙', { chatKey: 'group:1235' }));
  store.insert(message(102, '桂花乌龙挺香'));
  const trigger = message(103, '小星还记得之前谁说过桂花乌龙吗？', { senderId: '10002', replyToMid: '100' });
  store.insert(trigger);
  const { fresh, recall, focus } = manager.context(CHAT, [trigger]);
  assert.equal(fresh.length, 2);
  assert.match(fresh[1], /引用 .*\[#100\]/u);
  assert.deepEqual(recall, ['[12-07 11:23] 阿梨10001(10001)[#100]: 我更爱桂花乌龙。']);
  assert.match(focus[0], /\[#103\]/u);
});

test('跨会话召回按关键词找私聊原话，泛回忆优先找同一 QQ 的私聊', (t) => {
  const { store, manager } = setup(t, { crossChatMemory: true, freshTailCount: 2, recallTopK: 3 });
  store.insert(message(10, '我常喝桂花乌龙', { chatKey: 'private:10001' }));
  store.insert({ ...message(11, '我在二群聊过铅笔', { chatKey: 'group:555' }), ts: TS + 1000 });
  store.insert(message(12, '其他人发的内容', { chatKey: 'private:10002', senderId: '10002' }));
  store.insert(message(13, '同一个人已撤回的内容', { chatKey: 'private:10001' }));
  store.recall('private:10001', '13');
  const keyword = message(14, '小星 桂花乌龙');
  store.insert(keyword);
  assert.deepEqual(manager.context(CHAT, [keyword]).recall, ['[私聊] [12-07 11:23] 阿梨10001(10001)[#10]: 我常喝桂花乌龙']);

  const intent = message(15, '小星 我刚才私聊跟你说过啥');
  store.insert(intent);
  const recall = manager.context(CHAT, [intent]).recall;
  assert.deepEqual(recall.map((line) => line.split(' [12-07')[0]), ['[私聊]', '[群 555]']);
  assert.match(recall[0], /\[#10\]/u);
  assert.match(recall[1], /\[#11\]/u);
});

test('带 # 和负号的摘要证据写入私聊日记与全局画像，撤回按来源校验', async (t) => {
  let calls = 0;
  const { root, store, manager } = setup(t, { crossChatMemory: true, summaryEveryMessages: 1, privateSummaryEveryMessages: 1 }, async (_tier, prompt) => {
    const fromPrivate = ++calls === 1;
    assert.match(prompt, /方括号里 # 后面的编号（不含 #，保留负号）/u);
    if (fromPrivate) assert.match(prompt, /\[#-1151875694\]/u);
    const evidence = [fromPrivate ? '  #-1151875694  ' : '701'];
    return { text: JSON.stringify({
      journal: [{ text: fromPrivate ? '私聊日记条目' : '群日记条目', evidence }],
      group: fromPrivate ? [{ key: '提醒', value: '只存在私聊的提醒', evidence }] : [],
      users: { '10001': [{ key: fromPrivate ? '饮品' : '运动', value: fromPrivate ? '桂花乌龙' : '羽毛球', evidence }] },
    }) };
  });
  const direct = 'private:10001';
  const source = store.insert(message(-1151875694, '我爱喝桂花乌龙', { chatKey: direct }));
  assert(await manager.compressBatch(direct, store.latestId(direct), false));
  const profileFile = join(root, 'memory', 'users', '10001.md');
  assert.match(readFileSync(profileFile, 'utf8'), new RegExp(`<!-- qq-memory:private:10001:${source.id}:[a-f0-9]+ -->`, 'u'));
  assert.equal(readdirSync(manager.folder(direct)).includes('users'), false);
  const group = message(701, '小星 我打羽毛球');
  store.insert(group);
  const context = manager.context(CHAT, [group]);
  assert.match(context.users['10001'], /桂花乌龙/u);
  assert.equal(context.groupProfile, '');
  assert.deepEqual(context.diary, []);
  assert(await manager.compressBatch(CHAT, store.latestId(CHAT), false));
  assert.match(manager.context(direct, []).users['10001'], /羽毛球/u);
  assert.match(manager.context(direct, []).diary[0], /私聊日记条目 \[证据 #-1151875694\]/u);
  assert.match(manager.context(CHAT, [group]).diary[0], /群日记条目/u);

  store.insert(message(-1151875694, '同编号群消息'));
  assert(store.recall(CHAT, '-1151875694'));
  assert.match(manager.context(CHAT, [group]).users['10001'], /桂花乌龙/u);
  assert(store.recall(direct, '-1151875694'));
  const remaining = manager.context(CHAT, [group]).users['10001'];
  assert.doesNotMatch(remaining, /桂花乌龙/u);
  assert.match(remaining, /羽毛球/u);
});

test('摘要证据全部无效时告警并去重写入真人摘录', async (t) => {
  const rejected = { journal: [{ text: '不可信摘要', evidence: ['#9999', '#102', '#103'] }], group: [], users: {} };
  const { manager, store } = setup(t, { summaryEveryMessages: 3 }, async () => ({ text: JSON.stringify(rejected) }));
  const warnings = [];
  manager.log.warn = (message) => warnings.push(message);
  manager.knownBots.add('10002');
  store.insert(message(101, '明晚七点集合'));
  store.insert(message(102, '同伴的回复不可作证据', { senderId: '10002' }));
  store.insert(message(103, '自己的回复不可作证据', { senderId: '10003', isSelf: true }));
  const rows = store.unsummarized(CHAT, 0, store.latestId(CHAT), 3);
  assert(await manager.compressBatch(CHAT, rows.at(-1).id, false));
  assert.deepEqual(warnings, [`记忆摘要证据未匹配，改写本地摘录 ${CHAT}`]);
  assert.equal(store.session(CHAT).summary_cursor, rows.at(-1).id);
  const file = join(manager.folder(CHAT), '2026-12-07.md');
  const diary = readFileSync(file, 'utf8');
  assert.match(diary, /阿梨10001说：明晚七点集合 \[证据 #101\]/u);
  assert.doesNotMatch(diary, /不可信摘要|不可作证据/u);
  manager.writeMemory(CHAT, rejected, rows, ['10001']);
  assert.equal(readFileSync(file, 'utf8'), diary);

  const privateKey = 'private:10001';
  const onlyUser = { journal: [], group: [], users: { '10001': [{ key: '地点', value: '不可信画像', evidence: ['#104'] }] } };
  store.insert(message(105, '高中在成都读书', { chatKey: privateKey }));
  store.insert(message(104, '另一位的证据', { chatKey: privateKey, senderId: '10004' }));
  const privateRows = store.unsummarized(privateKey, 0, store.latestId(privateKey), 2);
  manager.writeMemory(privateKey, onlyUser, privateRows, ['10001', '10004']);
  assert.equal(warnings.at(-1), `记忆摘要证据未匹配，改写本地摘录 ${privateKey}`);
  assert.match(readFileSync(join(manager.folder(privateKey), '2026-12-07.md'), 'utf8'), /高中在成都读书 \[证据 #105\]/u);
  assert.deepEqual(readdirSync(manager.folder(privateKey)), ['2026-12-07.md']);
});

test('私聊默认每 12 条、群聊每 50 条摘要，启动恢复按各自阈值并尊重权限', async (t) => {
  const seen = [];
  const { manager, store } = setup(t, { groupSummaryMinIntervalMs: 0 }, async (_tier, prompt) => {
    seen.push(JSON.parse(prompt.split('\n').at(-1)).messages.length);
    return { text: '{"journal":[],"group":[],"users":{}}' };
  });
  const direct = 'private:10001';
  const denied = 'private:10002';
  const groupLimit = 50;
  const privateLimit = 12;
  assert.equal(manager.summaryBatchSize(CHAT), groupLimit);
  assert.equal(manager.summaryBatchSize(direct), privateLimit);
  const add = (chatKey, start, count) => {
    for (let i = start; i < start + count; i++) store.insert(message(i, '本地测试内容', { chatKey }));
  };
  add(direct, 1, 11);
  add(CHAT, 1, 49);
  manager.newMessage(direct);
  manager.newMessage(CHAT);
  assert.equal(manager.scheduled.size, 0);
  assert.deepEqual(store.summaryChats(groupLimit, privateLimit), []);
  add(direct, 12, 1);
  manager.newMessage(direct);
  await manager.work;
  add(CHAT, 50, 1);
  manager.newMessage(CHAT);
  await manager.work;
  await wait(0);
  assert.deepEqual(seen, [12, 50]);

  add(direct, 13, 12);
  add(CHAT, 51, 50);
  add(denied, 1, 12);
  assert.deepEqual(store.summaryChats(groupLimit), [CHAT]);
  assert.deepEqual(store.summaryChats(groupLimit, privateLimit).sort(), [CHAT, direct, denied].sort());
  manager.resumeSummaries((chatKey) => chatKey !== denied);
  await manager.work;
  assert.deepEqual(seen.slice(2).sort((a, b) => a - b), [12, 50]);
  assert.equal(store.session(denied).summary_cursor, 0);
  assert.deepEqual(store.summaryChats(groupLimit, privateLimit), [denied]);
});

test('私聊摘要条数配置只接受 1 到 200 的整数', () => {
  assert.equal(makeConfig().memory.privateSummaryEveryMessages, 12);
  for (const count of [1, 200]) assert.equal(makeConfig({ memory: { privateSummaryEveryMessages: count } }).memory.privateSummaryEveryMessages, count);
  for (const count of [0, 201, 1.5, '12']) {
    assert.throws(() => makeConfig({ memory: { privateSummaryEveryMessages: count } }), /memory\.privateSummaryEveryMessages/u);
  }
});

test('旧会话画像可导入全局目录，旧标记仍有效，关闭跨会话后严格隔离', (t) => {
  assert.equal(makeConfig().memory.crossChatMemory, true);
  assert.throws(() => makeConfig({ memory: { crossChatMemory: 'true' } }), /布尔值/u);
  const { root, store, manager: isolated } = setup(t, { freshTailCount: 2 });
  const shared = new MemoryManager(store, {}, makeConfig({ memory: { freshTailCount: 2 } }), root);
  const direct = 'private:10001';
  const source = store.insert(message(700, '我爱喝桂花乌龙', { chatKey: direct }));
  const legacy = store.insert(message(700, '另一人的旧条目', { chatKey: 'private:10002', senderId: '10002' }));
  atomicWrite(join(isolated.folder(direct), 'users', '10001.md'), `- 茶：桂花乌龙 <!-- qq-memory:${source.id}:aabbcc -->\n`);
  atomicWrite(join(root, 'memory', 'users', '10002.md'), `- 旧式：已有全局条目 <!-- qq-memory:${legacy.id}:aabbcc -->\n`);
  const first = message(701, '小星 刚才聊过桂花乌龙吗');
  const second = message(702, '小星 你好', { senderId: '10002' });
  store.insert(first);
  store.insert(second);
  assert.deepEqual(isolated.context(CHAT, [first, second]).recall, []);
  assert.deepEqual(isolated.context(CHAT, [first, second]).users, {});
  const imported = shared.turnContext(CHAT, [first, second]);
  assert.equal(imported.full.users['10001'], '- 茶：桂花乌龙');
  assert.match(readFileSync(join(root, 'memory', 'users', '10001.md'), 'utf8'), /qq-memory:private:10001:\d+:aabbcc/u);
  assert.equal(imported.full.users['10002'], '- 旧式：已有全局条目');
  store.saveTurn(CHAT, 'shared-session', 0, { memory: imported.fullMemory });
  assert(shared.canResume(store.session(CHAT)));
  assert(!isolated.canResume(store.session(CHAT)));
  store.recall(direct, '700');
  assert(!shared.canResume(store.session(CHAT)));
  assert.deepEqual(shared.context(CHAT, [first, second]).users, { '10002': '- 旧式：已有全局条目' });
  store.recall('private:10002', '700');
  assert.deepEqual(shared.context(CHAT, [first, second]).users, {});
});

test('L2/L3 异步原子落盘、同名事实覆盖、画像字节和五位活跃发言人裁剪', async (t) => {
  let calls = 0;
  const { manager, store } = setup(t, { summaryEveryMessages: 2, groupSummaryMinIntervalMs: 0, maxGroupProfileBytes: 145, maxUserProfileBytes: 95 }, async (tier, prompt) => {
    assert.equal(tier, 'summarizer');
    assert.match(prompt, /稳定长期事实写进其 QQ 对应的 users.*自称的真名.*常玩的游戏.*长期偏好.*固定关系梗/u);
    assert.match(prompt, /长期氛围或反复出现的固定梗写进 group/u);
    assert.match(prompt, /严禁记录密码、手机号、密钥、联系方式或身份凭据/u);
    const first = ++calls === 1;
    const ids = first ? ['100', '101'] : ['102', '103'];
    const value = first ? '周三' : '周四';
    return { text: JSON.stringify({
      journal: [{ text: `群里确认了${value}的约定`, evidence: ids }],
      group: [{ key: '活动时间', value, evidence: ids }],
      users: { '10001': [{ key: '饮品', value: '喜欢乌龙', evidence: [ids[0]] }], '10002': [{ key: '错误归属', value, evidence: [ids[0]] }] },
    }) };
  });
  const put = (id, senderId) => { store.insert(message(id, `第 ${id} 条证据`, { senderId })); manager.newMessage(CHAT); };
  put(100, '10001');
  assert.equal(calls, 0);
  put(101, '10002');
  assert.equal(calls, 0);
  await manager.work;
  await wait(0);
  put(102, '10001');
  put(103, '10002');
  await manager.work;
  assert.equal(calls, 2);
  const dir = manager.folder(CHAT);
  const diary = readFileSync(join(dir, '2026-12-07.md'), 'utf8');
  assert.match(diary, /周三.*\[证据 #100\.\.#101\]/u);
  assert.match(diary, /周四.*\[证据 #102\.\.#103\]/u);
  const profile = readFileSync(join(dir, 'GROUP.md'), 'utf8');
  assert.match(profile, /活动时间：周四/u);
  assert.doesNotMatch(profile, /周三/u);
  assert(Buffer.byteLength(profile) <= 145);
  assert.deepEqual(readdirSync(join(dir, 'users')), ['10001.md']);
  for (let index = 0; index < 6; index++) {
    const id = String(10002 + index);
    atomicWrite(join(dir, 'users', `${id}.md`), `用户${id}`);
    store.insert(message(104 + index, '随便聊聊', { senderId: id }));
  }
  const context = manager.context(CHAT, [message(109, '随便聊聊', { senderId: '10007' })]);
  assert.deepEqual(Object.keys(context.users), ['10003', '10004', '10005', '10006', '10007']);
  assert(!readdirSync(dir).some((name) => name.endsWith('.tmp')));
  store.recall(CHAT, '102');
  const afterRecall = manager.context(CHAT, []);
  assert.doesNotMatch(afterRecall.groupProfile, /周四/u);
  assert(afterRecall.diary.every((line) => !line.includes('周四')));
});

test('轮换在 N 轮执行增量 Flush 并持久化，下轮使用新会话 ID', async (t) => {
  const seen = [];
  const { manager, store } = setup(t, { summaryEveryMessages: 50, rotateAfterTurns: 2 }, async (tier, prompt) => {
    seen.push({ tier, data: JSON.parse(prompt.split('\n').at(-1)) });
    return { text: JSON.stringify({ journal: [{ text: '记住了活动', evidence: ['100'] }], group: [], users: {} }) };
  });
  store.insert(message(100, '有持久价值的活动'));
  store.saveTurn(CHAT, 'old-session', 0);
  assert.equal(await manager.rotateIfReady(CHAT), false);
  store.saveTurn(CHAT, 'old-session', 0);
  assert.equal(await manager.rotateIfReady(CHAT), true);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].data.flush, true);
  assert.equal(store.session(CHAT).turn_count, 0);
  assert.equal(store.session(CHAT).conversation_id, '');
  assert.equal(store.session(CHAT).rotations, 1);
  assert.equal(store.session(CHAT).summary_cursor, 1);
  assert.match(readFileSync(join(manager.folder(CHAT), '2026-12-07.md'), 'utf8'), /证据 #100/u);
  store.saveTurn(CHAT, 'new-session', 0);
  assert.equal(store.session(CHAT).conversation_id, 'new-session');
});

test('轮换模型失败时保留本地证据并结束旧会话', async (t) => {
  const { manager, store } = setup(t, { rotateAfterTurns: 1 });
  store.insert(message(900, '明天到实验楼集合'));
  store.saveTurn(CHAT, 'expired', 0);
  assert.equal(await manager.rotateIfReady(CHAT), true);
  assert.match(readFileSync(join(manager.folder(CHAT), '2026-12-07.md'), 'utf8'), /实验楼集合.*#900/u);
});

test('真人消息达到群聊门槛才摘要，纯机器人批次跳过模型，游标越过尾部噪音', async (t) => {
  const logs = [];
  const prompts = [];
  const { manager, store } = setup(t, { summaryEveryMessages: 2 }, async (tier, prompt) => {
    prompts.push(prompt);
    return { text: JSON.stringify({
      journal: [{ text: '日记正文', evidence: ['151'] }, { text: '无效建议', evidence: ['154'] }],
      group: [], users: { '10001': [{ key: '称呼', value: '画像正文', evidence: ['153'] }] },
    }) };
  });
  manager.log.info = (line) => logs.push(line);
  const bot = '30001';
  manager.ignoredBots.add(bot);
  for (let i = 1; i <= 150; i++) store.insert(message(i, '游戏噪音', { senderId: bot }));
  store.insert(message(151, '真人正文'));
  store.insert(message(152, '自己发言', { isSelf: true, senderId: '10000' }));
  assert.equal(store.hasSummaryBatch(CHAT, 0, 2), true);
  assert.equal(store.hasSummaryBatch(CHAT, 0, 2, [bot]), false);
  assert.deepEqual(store.summaryChats(2, 12, [bot]), []);
  manager.newMessage(CHAT);
  assert.equal(manager.scheduled.size, 0);
  store.insert(message(153, '真人正文'));
  const last = store.insert(message(154, '游戏噪音', { senderId: bot }));
  assert.deepEqual(store.summaryChats(2, 12, [bot]), [CHAT]);
  assert(await manager.compressBatch(CHAT, last.id, false));
  assert.equal(store.session(CHAT).summary_cursor, 150);
  assert.equal(prompts.length, 0);
  manager.resumeSummaries(() => true);
  await manager.work;
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /小游戏的多轮刷屏合并成 1 条/u);
  assert.doesNotMatch(prompts[0], /游戏噪音/u);
  assert.equal(store.session(CHAT).summary_cursor, last.id);
  assert.equal(store.stats()[0].messages, 154);
  assert.equal(store.byMid(CHAT, '154').content, '游戏噪音');
  assert.equal(logs.at(-1), '记忆压缩完成 group:1234 日记=1 画像提议=1 画像写入=1 证据未匹配=1');
  assert.doesNotMatch(logs.join(' '), /正文|噪音|无效建议|30001/u);
});

test('摘要限时按群独立，到期自动处理积压，私聊及轮换立即执行，停机清理', async (t) => {
  assert.equal(makeConfig().memory.groupSummaryMinIntervalMs, 600000);
  for (const groupSummaryMinIntervalMs of [-1, 3600001, 0.5]) {
    assert.throws(() => makeConfig({ memory: { groupSummaryMinIntervalMs } }), /groupSummaryMinIntervalMs/u);
  }
  const calls = [];
  const { manager, store } = setup(t, { summaryEveryMessages: 1, privateSummaryEveryMessages: 1, rotateAfterTurns: 1 },
    async (_tier, prompt) => {
      calls.push(JSON.parse(prompt.split('\n').at(-1)).flush);
      return { text: '{"journal":[],"group":[],"users":{}}' };
    });
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: TS });
  manager.now = () => Date.now();
  const settle = async () => { await manager.work; await Promise.resolve(); };
  const add = async (mid, chatKey = CHAT) => {
    store.insert(message(mid, '增量', { chatKey }));
    manager.newMessage(chatKey);
    await settle();
  };
  await add(1);
  await add(2);
  await add(3);
  assert.equal(manager.summaryTimers.size, 1);
  await add(4, 'group:1235');
  await add(5, 'private:1234');
  await add(6, 'private:1234');
  assert.deepEqual(calls, [false, false, false, false]);
  t.mock.timers.tick(599999);
  await settle();
  assert.equal(calls.length, 4);
  t.mock.timers.tick(1);
  await settle();
  assert.equal(calls.length, 5);
  assert.equal(store.session(CHAT).summary_cursor, 3);
  await add(7);
  store.saveTurn(CHAT, 'rotating', 0);
  assert.equal(await manager.rotateIfReady(CHAT), true);
  assert.deepEqual(calls.slice(4), [false, true]);
  assert.equal(store.session(CHAT).summary_cursor, 7);
  await add(8);
  assert.equal(manager.summaryTimers.size, 1);
  await manager.stop();
  assert.equal(manager.summaryTimers.size, 0);
  t.mock.timers.tick(600000);
  await settle();
  assert.equal(calls.length, 6);
});

test('摘要失败后静默会话到期自动重试，仅推进一次游标', async (t) => {
  const { manager, store } = setup(t, { summaryEveryMessages: 1 });
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: TS });
  manager.now = () => Date.now();
  let calls = 0;
  manager.compressBatch = async (key, through) => {
    if (++calls === 1) throw new Error('暂时失败');
    store.advanceSummary(key, through);
  };
  store.insert(message(1, '积压消息'));
  manager.newMessage(CHAT);
  await manager.work;
  await Promise.resolve();
  assert.equal(manager.summaryTimers.size, 1);
  t.mock.timers.tick(59999);
  assert.equal(calls, 1);
  t.mock.timers.tick(1);
  await manager.work;
  await Promise.resolve();
  assert.equal(calls, 2);
  assert.equal(store.session(CHAT).summary_cursor, 1);
  assert.equal(manager.summaryTimers.size, 0);
});

test('跨会话近期对话与日记自动同步（含机器人自己答应的话及续聊增量），巡视不泄露私聊且画像不早截断', async (t) => {
  const { root, store, manager } = setup(t, { crossChatMemory: true, freshTailCount: 4, maxUserProfileBytes: 1200 });
  const priv = 'private:10001';
  const otherGroup = 'group:9999';
  const t0 = TS;

  // 1) 在群里聊了 67，紧接着切私聊问“为什么不和我玩梗”（不含回忆关键词）-> crossChatRecent 带入群里问答
  store.insert({ ...message(10, '@你 676767', { chatKey: CHAT, senderId: '10001' }), ts: t0 });
  store.insert({ ...message(11, '大半夜又刷67', { chatKey: CHAT, senderId: '10000', isSelf: true }), replyTarget: '10001', ts: t0 + 2000 });
  store.insert({ ...message(12, '为什么不和我玩梗', { chatKey: priv, senderId: '10001' }), ts: t0 + 15000 });
  const privTurn = manager.turnContext(priv, [{ ...message(12, '为什么不和我玩梗', { chatKey: priv, senderId: '10001' }), ts: t0 + 15000 }]);
  assert(privTurn.full.crossChatRecent.some((line) => line.includes('[群 1234]') && line.includes('676767')));
  assert(privTurn.full.crossChatRecent.some((line) => line.includes('[群 1234]') && line.includes('[我]') && line.includes('大半夜又刷67')));

  // 2) 私聊里机器人答应“下次在群里陪你67”，1 秒后切回群里续聊（delta 模式）-> delta.crossChatRecent 带入私聊约定且不重复
  const baseGroupSession = manager.turnContext(CHAT, [{ ...message(10, '@你 676767', { chatKey: CHAT, senderId: '10001' }), ts: t0 }]);
  store.saveTurn(CHAT, 'group-conv', 0, { lastSeenMsgId: baseGroupSession.lastSeenMsgId, personaHash: 'p', memory: baseGroupSession.fullMemory });
  const promiseRow = store.insert({ ...message(13, '我的锅 下次你在群里刷我就陪你一起67', { chatKey: priv, senderId: '10000', isSelf: true }), ts: t0 + 30000 });
  store.insert({ ...message(14, '67', { chatKey: CHAT, senderId: '10001' }), ts: t0 + 31000 });
  const groupDelta = manager.turnContext(CHAT, [{ ...message(14, '67', { chatKey: CHAT, senderId: '10001' }), ts: t0 + 31000 }], store.session(CHAT));
  assert(groupDelta.delta.crossChatRecent.some((line) => line.includes('[私聊]') && line.includes('[我]') && line.includes('陪你一起67')));
  store.saveTurn(CHAT, 'group-conv', 0, { lastSeenMsgId: groupDelta.lastSeenMsgId, personaHash: 'p', memory: groupDelta.deltaMemory });
  const groupDeltaAgain = manager.turnContext(CHAT, [{ ...message(14, '67', { chatKey: CHAT, senderId: '10001' }), ts: t0 + 32000 }], store.session(CHAT));
  assert.equal(groupDeltaAgain.delta.crossChatRecent, undefined);

  // 3) 巡视模式 includePrivateCrossChat=false 不带入私聊记录和私聊日记
  const privDiaryRow = store.insert({ ...message(15, '私聊小秘密', { chatKey: priv, senderId: '10001' }), ts: t0 + 35000 });
  atomicWrite(join(root, 'memory', 'private', '10001', '2026-12-07.md'), `# 2026-12-07\n- 私聊备忘内容 <!-- qq-memory:${privDiaryRow.id}:a1b2c3 -->\n`);
  atomicWrite(join(root, 'memory', 'groups', '1234', '2026-12-07.md'), `# 2026-12-07\n- 群1234今日备忘\n`);
  atomicWrite(join(root, 'memory', 'groups', '9999', '2026-12-07.md'), `# 2026-12-07\n- 未加入群9999秘密\n`);
  const proactive = manager.turnContext(CHAT, [{ ...message(14, '67', { chatKey: CHAT, senderId: '10001' }), ts: t0 + 36000 }], undefined, '10000', [], { includePrivateCrossChat: false });
  assert.equal(proactive.full.crossChatRecent, undefined);
  assert.equal(proactive.full.crossChatDiary, undefined);

  // 4) 私聊只看自己发言过的群日记，不看无关群 9999；群里显式对话能看到该发言人的私聊日记，撤回跨聊证据使续聊失效
  const privWithDiary = manager.turnContext(priv, [{ ...message(15, '私聊小秘密', { chatKey: priv, senderId: '10001' }), ts: t0 + 36000 }]);
  assert(privWithDiary.full.crossChatDiary.some((line) => line.includes('[群 1234 记忆]') && line.includes('群1234今日备忘')));
  assert(!privWithDiary.full.crossChatDiary.some((line) => line.includes('9999')));
  const groupWithPrivDiary = manager.turnContext(CHAT, [{ ...message(14, '67', { chatKey: CHAT, senderId: '10001' }), ts: t0 + 36000 }]);
  assert(groupWithPrivDiary.full.crossChatDiary.some((line) => line.includes('[私聊记忆]') && line.includes('私聊备忘内容')));
  assert.equal(store.recall(priv, '13'), true);
  assert.equal(manager.canResume(store.session(CHAT)), false);
  assert(promiseRow.id > 0 && otherGroup === 'group:9999');

  // 5) 单条用户画像超 260 字节（~110 汉字，~330 字节）不再在 260 字节处腰斩
  const longPref = '表达行时说彳亍，表达对时说又寸，想说这人魔了时直接说魔，当别人说了显而易见的事情时回复我去不早说，遇到67时用英文接梗回Six seven，以上全部完整保留不被截断。';
  const ev = store.insert({ ...message(16, longPref, { chatKey: priv, senderId: '10001' }), ts: t0 + 40000 });
  manager.writeMemory(priv, { journal: [], group: [], users: { '10001': [{ key: '聊天偏好', value: longPref, evidence: ['16'] }] } }, [store.byMid(priv, '16')], ['10001']);
  const savedProfile = readFileSync(join(root, 'memory', 'users', '10001.md'), 'utf8');
  assert(savedProfile.includes('以上全部完整保留不被截断。'));
  assert(ev.id > 0);
});

test('其他群友从群聊切到私聊时带入完整群上下文（含他人前文与机器人回复），潜水群友切私聊也能无缝衔接且不跨群泄露', (t) => {
  const { store, manager } = setup(t, { crossChatMemory: true, freshTailCount: 4 });
  const friendPriv = 'private:20002';
  const lurkerPriv = 'private:20003';
  const strangerPriv = 'private:20099';
  const t0 = TS;

  // 群 1234 中：20001 问 20002 买不买木筏求生 -> 20002 回退款了 -> 机器人吐槽 -> 20002 切私聊无缝接话（无回忆关键词也完整带入）
  store.insert({ ...message(201, '@20002 买不买木筏求生', { chatKey: CHAT, senderId: '20001' }), ts: t0 });
  store.insert({ ...message(202, '玩不明白光速退款了', { chatKey: CHAT, senderId: '20002' }), ts: t0 + 5000 });
  store.insert({ ...message(203, '你叫溺水的鱼玩不明白木筏求生？', { chatKey: CHAT, senderId: '10000', isSelf: true }), replyTarget: '20002', ts: t0 + 10000 });
  store.insert({ ...message(204, '你也太损了吧', { chatKey: friendPriv, senderId: '20002' }), ts: t0 + 30000 });
  const friendCtx = manager.turnContext(friendPriv, [{ ...message(204, '你也太损了吧', { chatKey: friendPriv, senderId: '20002' }), ts: t0 + 30000 }]);
  assert(friendCtx.full.crossChatRecent.some((line) => line.includes('[群 1234]') && line.includes('买不买木筏求生')));
  assert(friendCtx.full.crossChatRecent.some((line) => line.includes('[群 1234]') && line.includes('光速退款了')));
  assert(friendCtx.full.crossChatRecent.some((line) => line.includes('[群 1234]') && line.includes('[我]') && line.includes('木筏求生')));

  // 即使 45 分钟后带“刚才”触发 recall，也不会漏掉他人前文和机器人自己的回复
  store.insert({ ...message(207, '刚才那个太损了', { chatKey: friendPriv, senderId: '20002' }), ts: t0 + 45 * 60000 });
  const laterCtx = manager.turnContext(friendPriv, [{ ...message(207, '刚才那个太损了', { chatKey: friendPriv, senderId: '20002' }), ts: t0 + 45 * 60000 }]);
  const combined = [...laterCtx.full.recall, ...(laterCtx.full.crossChatRecent ?? [])];
  assert(combined.some((line) => line.includes('买不买木筏求生')));
  assert(combined.some((line) => line.includes('光速退款了')));
  assert(combined.some((line) => line.includes('[我]') && line.includes('木筏求生')));

  // 20003 是同群成员（早先发过言），刚才 30 分钟内没说话只是潜水围观，切私聊问“笑死”也能接上群 1234 刚发生的事
  store.insert({ ...message(190, '以前在群里冒泡过', { chatKey: CHAT, senderId: '20003' }), ts: t0 - 5 * 3600000 });
  store.insert({ ...message(205, '笑死 刚才群里太乐了', { chatKey: lurkerPriv, senderId: '20003' }), ts: t0 + 60000 });
  const lurkerCtx = manager.turnContext(lurkerPriv, [{ ...message(205, '笑死 刚才群里太乐了', { chatKey: lurkerPriv, senderId: '20003' }), ts: t0 + 60000 }]);
  assert(lurkerCtx.full.crossChatRecent.some((line) => line.includes('[群 1234]') && line.includes('木筏求生')));

  // 20099 从未在群 1234 发过言，私聊绝不能看到群 1234 的内容
  store.insert({ ...message(206, '你好', { chatKey: strangerPriv, senderId: '20099' }), ts: t0 + 70000 });
  const strangerCtx = manager.turnContext(strangerPriv, [{ ...message(206, '你好', { chatKey: strangerPriv, senderId: '20099' }), ts: t0 + 70000 }]);
  assert.equal(strangerCtx.full.crossChatRecent, undefined);
});

test('跨会话 FTS 召回严禁泄露第三方私聊、尊重巡视隔离与忽略机器人，且画像优先保留手动备注不算隐藏注释字节', (t) => {
  const { root, store, manager } = setup(t, { crossChatMemory: true, freshTailCount: 2, maxUserProfileBytes: 220 });
  manager.ignoredBots.add('99999');
  const ownerPriv = 'private:10001';
  const strangerPriv = 'private:20099';
  const t0 = TS;

  store.insert({ ...message(301, '私密暗号蓝莓派只在咱俩私聊说', { chatKey: ownerPriv, senderId: '10001' }), ts: t0 });
  store.insert({ ...message(302, '忽略机器人蓝莓派刷屏', { chatKey: CHAT, senderId: '99999' }), ts: t0 + 1000 });
  store.insert({ ...message(303, '群友甲也在群里聊过香蕉牛奶', { chatKey: CHAT, senderId: '20001' }), ts: t0 + 2000 });

  // 1) 群里别人提相同关键词“蓝莓派”，不能召回主人私聊，也不召回被忽略机器人的发言
  const otherAsk = { ...message(304, '小星 蓝莓派好吃吗', { chatKey: CHAT, senderId: '20002' }), ts: t0 + 5000 };
  store.insert(otherAsk);
  const otherGroupCtx = manager.turnContext(CHAT, [otherAsk]);
  assert.equal(otherGroupCtx.full.recall.some((line) => line.includes('私密暗号蓝莓派')), false);
  assert.equal(otherGroupCtx.full.recall.some((line) => line.includes('99999')), false);

  // 2) 陌生人私聊提“蓝莓派”或“香蕉牛奶”，既不能召回主人私聊，也不能召回从未参与过的群 1234
  const strangerAsk = { ...message(305, '蓝莓派 香蕉牛奶', { chatKey: strangerPriv, senderId: '20099' }), ts: t0 + 6000 };
  store.insert(strangerAsk);
  const strangerCtx = manager.turnContext(strangerPriv, [strangerAsk]);
  assert.deepEqual(strangerCtx.full.recall, []);

  // 3) 主人本人在群里主动问“蓝莓派”可召回自己私聊，但被动群巡视 includePrivateCrossChat=false 绝不召回私聊
  const ownerAsk = { ...message(306, '小星 我上次私聊说蓝莓派', { chatKey: CHAT, senderId: '10001' }), ts: t0 + 7000 };
  store.insert(ownerAsk);
  const ownerGroupCtx = manager.turnContext(CHAT, [ownerAsk]);
  assert(ownerGroupCtx.full.recall.some((line) => line.includes('私密暗号蓝莓派')));
  const proactiveCtx = manager.turnContext(CHAT, [ownerAsk], undefined, '10000', [], { includePrivateCrossChat: false });
  assert.equal(proactiveCtx.full.recall.some((line) => line.includes('[私聊]')), false);

  // 4) 画像预算按可见正文计算（排除 <!-- qq-memory:... -->），且手写备注优先保留不被自动 facts 挤掉
  const profilePath = join(root, 'memory', 'users', '10001.md');
  atomicWrite(profilePath, '主人手动置顶备注不可覆盖\n');
  store.insert({ ...message(310, '喜欢玩很多游戏', { chatKey: ownerPriv, senderId: '10001' }), ts: t0 + 8000 });
  store.insert({ ...message(311, '平时爱喝冰美式', { chatKey: ownerPriv, senderId: '10001' }), ts: t0 + 9000 });
  store.insert({ ...message(312, '周末常常熬夜打游戏看番剧写代码聊技术', { chatKey: ownerPriv, senderId: '10001' }), ts: t0 + 10000 });
  manager.writeMemory(ownerPriv, {
    journal: [], group: [],
    users: {
      '10001': [
        { key: '习惯一', value: '喜欢玩很多热门游戏和看前瞻直播', evidence: ['310'] },
        { key: '习惯二', value: '平时最爱喝无糖冰美式咖啡提神', evidence: ['311'] },
        { key: '习惯三', value: '周末常常熬夜打游戏看番剧写代码聊技术', evidence: ['312'] },
      ],
    },
  }, ['310', '311', '312'].map((mid) => store.byMid(ownerPriv, mid)), ['10001']);
  const saved = readFileSync(profilePath, 'utf8');
  assert(saved.startsWith('主人手动置顶备注不可覆盖\n'), '手写备注应优先完整保留');
  assert(saved.includes('习惯三'), '可见正文预算排除隐藏注释后应能保留最新事实');
});
