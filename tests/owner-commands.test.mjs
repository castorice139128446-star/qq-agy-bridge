import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { makeConfig, makeLogger, makeRedactor } from '../src/config.js';
import { MemoryStore } from '../src/memory/store.js';
import { MemoryManager } from '../src/memory/manager.js';
import { agyOpsCommand, isAgyOpsReport, isOwnerReport, ownerCommand, ownerReply } from '../src/owner-commands.js';
import { normalizeEvent } from '../src/onebot.js';
import { TriggerGate } from '../src/trigger.js';

function setup(t) {
  const dataDir = mkdtempSync(join(tmpdir(), 'owner-mock-'));
  const store = new MemoryStore(':memory:');
  const config = makeConfig({ access: { ownerIds: ['12345'] } });
  const memory = new MemoryManager(store, { run: () => assert.fail('无模型调用') }, config, dataDir);
  const now = Date.parse('2026-12-18T00:01:00+08:00');
  const health = () => ({
    onebot: { state: 'connected', online: false, offlineSince: '2026-12-17T16:00:00Z' },
    qzoneDaily: { status: 'posted' },
    qzoneComments: { replied: 2, liked: 4, skipped: 6, failed: 3, lastSuccessAt: '2026-12-17T15:00:00Z' },
    groupProactive: { checked: 9, sent: 3, skipped: 6 },
    reminders: { pending: 2, nextDueAt: '2026-12-18T00:00:00Z' }, stickers: 13,
  });
  const ask = (name, query = '') => ownerReply({ name, query }, { config, dataDir, store, memory, health, now });
  const write = (path, value) => writeFileSync(join(dataDir, path), value, 'utf8');
  mkdirSync(join(dataDir, 'memory/users'), { recursive: true });
  mkdirSync(join(dataDir, 'memory/private/23456'), { recursive: true });
  const insert = (id, user, nick, content, ts = now, isSelf = false) => store.insert({ chatKey: 'group:444',
    scope: 'group', msgId: String(id), senderId: user, senderName: nick, content, ts, isSelf });
  t.after(async () => { await memory.stop(); store.close(); rmSync(dataDir, { recursive: true, force: true }); });
  return { write, insert, ask, now, gate: new TriggerGate(config, store), store };
}

test('运维配置默认关闭，限制回环 HTTP、可打印令牌和请求时限，日志与 WebUI 共用脱敏', () => {
  assert.deepEqual(makeConfig().agyOps, { enabled: false, url: 'http://127.0.0.1:3212', token: '', timeoutMs: 15000 });
  for (const url of ['http://example.org', 'http://127.0.0.1@evil.example', 'https://localhost', 'http://localhost:3212/#bad']) {
    assert.throws(() => makeConfig({ agyOps: { url } }), /agyOps\.url/u);
  }
  for (const token of ['', 'with space', '换行', 'end\n', 'x\t', '\x7f', '\x00', 123]) {
    assert.throws(() => makeConfig({ agyOps: { enabled: true, token } }), /agyOps\.token/u);
  }
  assert.throws(() => makeConfig({ agyOps: { enabled: true } }), /agyOps\.token/u);
  assert.throws(() => makeConfig({ agyOps: { enabled: 'true' } }), /agyOps\.enabled/u);
  for (const timeoutMs of [999, 60001, 1000.5]) {
    assert.throws(() => makeConfig({ agyOps: { timeoutMs } }), /agyOps\.timeoutMs/u);
  }
  const token = 'ops.mock+abc/123=!';
  const config = makeConfig({ agyOps: { enabled: true, url: 'http://[::1]:3212', timeoutMs: 60000, token } });
  const logs = [];
  makeLogger(config, { warn: (line) => logs.push(line) }).warn(new Error(token), encodeURIComponent(token));
  assert.deepEqual(logs, ['[REDACTED] [REDACTED]']);
  assert.equal(makeRedactor(config)(token), '[REDACTED]');
});

test('/agy 单独解析原始多行文本，仅允许主人纯文本或群内开头 @ 本人', (t) => {
  const { gate } = setup(t);
  const parse = (message, changes = {}, override = {}) => {
    const raw = { post_type: 'message', message_type: 'group', group_id: 444, message_id: 7, user_id: 12345, message, ...changes };
    return agyOpsCommand({ ...normalizeEvent(raw, '99999'), ...override }, raw, gate);
  };
  for (const [prompt, action] of [['', 'help'], ['状态', 'status'], ['新会话', 'reset'], ['取消', 'cancel'],
    ['状态 详情', 'run'], ['取消\n后续任务', 'run'], ['constructor', 'run']]) {
    assert.deepEqual(parse(' /AgY   ' + prompt + '  '), { name: 'agy', action, prompt });
  }
  const full = '检查\n' + '🐱'.repeat(4000);
  assert.equal(parse('[CQ:at,qq=99999] /agy ' + full).prompt, '检查\n' + '🐱'.repeat(3997));
  assert.equal(parse([{ type: 'text', data: { text: '/agy 行1\n' } }, { type: 'text', data: { text: '行2' } }]).prompt, '行1\n行2');
  for (const input of ['/agyx 状态', '请 /agy 状态', '[CQ:at,qq=88888]/agy 取消', '[CQ:at,qq=all]/agy',
    '/agy 附件[CQ:image,file=x]', '[CQ:reply,id=1]/agy 任务', '/agy 任务[CQ:face,id=76]',
    '[CQ:at,qq=99999][CQ:at,qq=99999]/agy']) assert.equal(parse(input), null);
  assert.equal(parse('[CQ:at,qq=99999]/agy', { message_type: 'private' }), null);
  assert.equal(parse('/agy', { user_id: 12346, sender: { nickname: '主人', user_id: 12345 } }), null);
  assert.equal(parse('/agy', { post_type: 'message_sent' }), null);
  assert.equal(parse('/agy', {}, { isPoke: true }), null);
  gate.ignoredBots.add('12345');
  assert.equal(parse('/agy'), null);
  assert(isAgyOpsReport('【AGY运维】\n任务结束'));
  assert(isOwnerReport('【AGY运维】状态'));
  assert(!isAgyOpsReport('转述【AGY运维】'));
});

test('主人指令只接单条纯文本，过滤图片、引用、混合消息、自发及冒名请求', (t) => {
  const { gate } = setup(t);
  const parse = (message, changes) => {
    const raw = { post_type: 'message', message_type: 'private', message_id: 1, user_id: 12345, message, ...changes };
    return ownerCommand(normalizeEvent(raw, '99999'), raw, gate);
  };
  assert.deepEqual(parse('/记忆 阿花'), { name: '记忆', query: '阿花' });
  assert.deepEqual(parse([{ type: 'text', data: { text: '/状态' } }]), { name: '状态', query: '' });
  for (const msg of ['/记忆[CQ:image,file=mock]', '[CQ:reply,id=1]/状态', '/状态\n/记忆',
    [{ type: 'text', data: { text: '/状态' } }, { type: 'text', data: { text: '附言' } }]]) assert.equal(parse(msg), null);
  assert.equal(parse('/状态', { user_id: 23456, sender: { nickname: '主人' } }), null);
  assert.equal(parse('/状态', { message_type: 'group', group_id: 444 }), null);
  assert.equal(parse('/记忆', { post_type: 'message_sent', target_id: 12345 }), null);
});

test('本地状态按上海日期计算收发、绘图和文件，空间只显示当天前40字', (t) => {
  const { ask, write, insert, now } = setup(t);
  insert(1, '23456', '好友', '昨天', now - 120000);
  insert(2, '23456', '好友', '今天');
  insert(3, '99999', '自己', '[画图: 测试]', now, true);
  insert(4, '99999', '自己', '[文件: mock.txt]', now, true);
  write('qzone-daily.json', JSON.stringify({ '2026-12-18': { status: 'posted', content: '星'.repeat(40) + '尾巴' } }));
  write('memory/users/23456.md', '- 喜好：茶');
  const out = ask('状态');
  assert.match(out, /QQ 已连接，离线，掉线于 2026-12-18 00:00/u);
  assert.match(out, /已发 星{40}/u);
  assert.doesNotMatch(out, /尾巴/u);
  assert.match(out, /已回复 2，已点赞 4，跳过 6，失败 3/u);
  assert.match(out, /上次巡检成功 2026-12-17 23:00/u);
  assert.match(out, /检查 9，已发 3，静默 6/u);
  assert.match(out, /待触发 2，最近 2026-12-18 08:00/u);
  assert.match(out, /画像 1 人，表情 13 个/u);
  assert.match(out, /今日收到 1，发出 2，绘图 1，传文件 1/u);
});

test('画像列表按条数及QQ号排序，最新昵称模糊匹配两人，日记只显示最近三条并过滤标记与已撤回证据', (t) => {
  const { ask, write, insert, store } = setup(t);
  assert.match(ask('记忆'), /暂无画像/u);
  insert(1, '23456', '旧名', '测试');
  insert(2, '23456', 'Alice', '证据');
  insert(3, '23456', '不再使用', '撤回');
  store.recall('group:444', '3');
  insert(4, '34567', 'ALICE二', '测试');
  insert(5, '45678', 'alice三', '测试');
  write('memory/users/23456.md', '# 画像\n- 爱好：天文 <!-- qq-memory:group:444:2:abcdef -->\n- 有猫\n- 已撤回 <!-- qq-memory:group:444:3:abc -->');
  write('memory/users/34567.md', '- 喜好：听歌');
  write('memory/users/45678.md', '- 喜好：看书');
  write('memory/private/23456/2026-12-16.md', '# 日记\n- 太久\n- 一起吃饭 [证据 #4]');
  write('memory/private/23456/2026-12-18.md', '- 学习 [证据 #5..#6]\n- 看星星 <!-- qq-memory:测试 -->');
  const list = ask('记忆');
  assert.match(list, /Alice（23456） 2 条\nALICE二（34567） 1 条\nalice三（45678） 1 条/u);
  const info = ask('记忆', '23456');
  assert.match(info, /爱好：天文[\s\S]*一起吃饭\n学习\n看星星/u);
  assert.doesNotMatch(info, /证据|qq-memory|太久|已撤回|旧名|不再使用/u);
  const pair = ask('记忆', 'aLiCe');
  assert.match(pair, /天文[\s\S]*听歌/u);
  assert.doesNotMatch(pair, /看书/u);
  write('memory/users/23456.md', '- 密码：不可显示\n- ' + '长'.repeat(2000));
  const bounded = ask('记忆', '23456');
  assert.doesNotMatch(bounded, /不可显示/u);
  assert.match(bounded, /看星星/u);
  assert(Array.from(bounded).length <= 900);
});
