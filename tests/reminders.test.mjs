import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { makeConfig } from '../src/config.js';
import { parseReminderDirectives, stripReplyDirectives } from '../src/directives.js';
import { ReminderManager } from '../src/reminders.js';

const now = Date.parse('2028-02-28T18:00:00+08:00');
const day = 86400000;
const direct = { chatKey: 'private:12345', scope: 'private', userId: '12345', userName: '小明' };
const group = { ...direct, chatKey: 'group:444', scope: 'group' };

function setup(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'qq-reminders-'));
  const file = join(dir, 'reminders.json');
  let time = now;
  const timers = new Map();
  let id = 0;
  const clock = {
    now: () => time,
    setTimeout(fn, ms) { timers.set(++id, { fn, at: time + ms }); return id; },
    clearTimeout(handle) { timers.delete(handle); },
    async advance(ms) {
      time += ms;
      for (const [key, timer] of [...timers]) if (timer.at <= time && timers.delete(key)) await timer.fn();
    },
  };
  const sent = [];
  const warnings = [];
  const sender = { async send(key, payload, guard) {
    if (!guard()) return false;
    sent.push([key, payload]);
    return true;
  } };
  const managers = [];
  const open = () => {
    const manager = new ReminderManager(makeConfig({ reminders: options }).reminders, file, {
      clock, sender, log: { warn: (line) => warnings.push(line) },
    });
    managers.push(manager);
    return manager;
  };
  t.after(async () => {
    await Promise.all(managers.map((m) => m.stop()));
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  return { open, timers, file, sent, warnings, clock, sender };
}

test('提醒配置及好友申请默认值和边界', () => {
  assert.deepEqual(makeConfig().reminders, { enabled: true, maxPerChat: 10, maxTotal: 100, maxLeadDays: 30 });
  assert.deepEqual(makeConfig().friendRequest, { enabled: true, requireSharedGroup: true, greetOnApprove: true, greetDelayMs: 3000 });
  for (const [key, values] of Object.entries({ enabled: ['true'], maxPerChat: [0,51], maxTotal: [0,501], maxLeadDays: [0,366,2.5] })) {
    for (const value of values) assert.throws(() => makeConfig({ reminders: { [key]: value } }));
  }
  for (const bad of [{ enabled: 1 }, { requireSharedGroup: 0 }, { greetOnApprove: 'true' }, { greetDelayMs: -1 }, { greetDelayMs: 60001 }]) {
    assert.throws(() => makeConfig({ friendRequest: bad }));
  }
});

test('提醒只解析独立行、严格公历上海时间和正时长，每种每轮最多两条', () => {
  const parse = (text) => parseReminderDirectives(text, { now });
  const result = parse(['正文 [[SET_REMINDER: +5m | 忽略]]',
    '[[SET_REMINDER: 2028-02-29 00:01 | 起床]]', '[[SET_REMINDER: +1H30m | 记得\u0000 喝水 [[SEND_STICKER: 01]]]]',
    '[[SET_REMINDER: +30m | 超额]]', '[[CANCEL_REMINDER: ABCD1234]]', '[[CANCEL_REMINDER: 早饭]]',
    '[[CANCEL_REMINDER: 第三条]]'].join('\n'));
  assert.deepEqual(result, { creates: [{ dueAt: Date.parse('2028-02-28T16:01Z'), text: '起床' },
    { dueAt: now + 5400000, text: '记得 喝水' }], cancels: ['ABCD1234', '早饭'] });
  assert.deepEqual(parse('[[SET_REMINDER: +30m | 约会]]\n[[SET_REMINDER: +30d | 考试]]').creates.map((r) => r.dueAt),
    [now + 1800000, now + 30 * day]);
  for (const bad of ['2028-02-28 17:59','2028-02-30 12:00','2028-03-01 24:00','2028-03-01 12:60','+0m','+31d','-2h','+1.2h']) {
    assert.deepEqual(parse('[[SET_REMINDER: ' + bad + ' | 无效]]').creates, []);
  }
  assert.deepEqual(parse('[[SET_REMINDER: +1d | ' + '字'.repeat(121) + ']]\n[[CANCEL_REMINDER: ' + '字'.repeat(61) + ']]'),
    { creates: [], cancels: [] });
  assert.equal(stripReplyDirectives('好的\n[[SET_REMINDER: +30m | 未闭合\n还在\n[[CANCEL_REMINDER: abc]]').trim(), '好的\n\n还在');
  assert.equal(stripReplyDirectives('好的 [[CANCEL_REMINDER: 取消').trim(), '好的');
});

test('原子持久化，ID 与关键词仅取消本会话第一条，上限及分段唤醒', async (t) => {
  const { open, timers, clock, file } = setup(t, { maxPerChat: 2, maxTotal: 3 });
  const m = open();
  const add = (source, days) => m.add({ ...source, text: 'Test事项', dueAt: now + days * day });
  const first = add(direct, 30);
  assert.match(first.reminder.id, /^[a-f0-9]{8}$/u);
  assert(add(direct, 27).ok);
  assert.deepEqual(add(direct, 28), { ok: false, reason: 'limit' });
  assert(add(group, 26).ok);
  assert.deepEqual(add(group, 28), { ok: false, reason: 'limit' });
  assert.equal(m.cancel(group.chatKey, first.reminder.id), 0);
  assert.equal(m.cancel(direct.chatKey, 'test'), 1);
  assert.equal(m.cancel(direct.chatKey, first.reminder.id.toUpperCase()), 1);
  assert.equal(m.all().length, 1);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), m.all());
  assert.equal(timers.size, 0);
  m.setAccount('99999');
  assert.equal(timers.size, 1);
  assert.equal([...timers.values()][0].at, now + 2147483647);
  await clock.advance(2147483647);
  assert.equal([...timers.values()][0].at, now + 26 * day);
  await m.stop();
  assert.equal(timers.size, 0);
});

test('重启后清理超过一天的提醒，补发一天内错过的群聊并按时发送私聊', async (t) => {
  const { clock, open, sent, file, timers } = setup(t);
  const before = open();
  before.setAccount('99999');
  before.add({ ...direct, dueAt: now + 1, text: '陈旧' });
  before.add({ ...group, dueAt: now + 100, text: '开会' });
  before.add({ ...direct, dueAt: now + day + 200, text: '交作业' });
  await before.setAccount('');
  assert.equal(timers.size, 0);
  await before.stop();
  await clock.advance(day + 100);
  const after = open();
  assert.equal(after.health().pending, 3);
  after.setAccount('99999');
  await clock.advance(0);
  await clock.advance(0);
  assert.equal(after.health().nextDueAt, new Date(now + day + 200).toISOString());
  await clock.advance(100);
  assert.deepEqual(sent, [[group.chatKey, [{ type: 'at', data: { qq: direct.userId } },
    { type: 'text', data: { text: ' 提醒时间到啦：开会（刚上线补提醒一下）' } }]], [direct.chatKey, '提醒时间到啦：交作业']]);
  assert.deepEqual(after.health(), { enabled: true, pending: 0, fired: 2, failed: 0, paused: false, persistenceFailed: false, nextDueAt: null });
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), []);
});

test('投递中离线保留记录，失败延时重试，停机等待在途确认', async (t) => {
  const { clock, open, sender, timers } = setup(t);
  const m = open();
  const hold = Promise.withResolvers();
  const started = Promise.withResolvers();
  sender.send = async (_key, _payload, guard) => { started.resolve(); await hold.promise; return guard(); };
  m.add({ ...direct, dueAt: now + 100, text: '不要重复' });
  m.setAccount('99999');
  const fire = clock.advance(100);
  await started.promise;
  const idle = m.setAccount('');
  hold.resolve();
  await Promise.all([idle, fire]);
  assert.equal(m.health().pending, 1);
  assert.equal(timers.size, 0);
  sender.send = async () => false;
  m.setAccount('99999');
  await clock.advance(1);
  assert.equal(m.health().failed, 1);
  assert.equal(timers.size, 1);
  const confirmed = Promise.withResolvers();
  sender.send = () => confirmed.promise;
  const later = clock.advance(60000);
  await Promise.resolve();
  let stopped = false;
  const stopping = m.stop().then(() => { stopped = true; });
  await Promise.resolve();
  assert.equal(stopped, false);
  confirmed.resolve(true);
  await Promise.all([stopping, later]);
  assert.equal(m.health().pending, 0);
  assert.equal(timers.size, 0);
});

test('损坏台账不覆盖、不打印正文，禁用时不调度', (t) => {
  const { open, file, warnings, timers } = setup(t);
  for (const invalid of ['{未完成', '[{"text":"原文"}]']) {
    writeFileSync(file, invalid);
    const m = open();
    m.setAccount('99999');
    assert.equal(m.add({ ...direct, text: '新提醒', dueAt: now + 1 }).ok, false);
    assert.equal(readFileSync(file, 'utf8'), invalid);
  }
  assert.deepEqual(warnings, Array(2).fill('提醒台账异常，已暂停读写'));
  assert.equal(timers.size, 0);
  const disabled = setup(t, { enabled: false }).open();
  assert.equal(disabled.add({ ...direct, text: '不可用', dueAt: now + 1 }).ok, false);
});

test('群提醒关键词和 ID 都校验创建人，主人可代取消，落盘异常暴露暂停状态', async (t) => {
  const { open, clock, file, sent } = setup(t);
  const manager = open();
  const add = (userId) => manager.add({ ...group, userId, text: '交作业', dueAt: now + 100 }).reminder;
  const first = add('111'), second = add('222');
  assert.equal(manager.cancel(group.chatKey, '交作业', { userId: '333' }), 0);
  assert.equal(manager.cancel(group.chatKey, first.id, { userId: '222' }), 0);
  assert.equal(manager.cancel(group.chatKey, '交作业', { userId: '222' }), 1);
  assert.equal(manager.all()[0].id, first.id);
  assert.notEqual(first.id, second.id);
  assert.equal(manager.cancel(group.chatKey, '交作业', { isOwner: true, userId: '333' }), 1);
  add('111');
  manager.file = join(file, 'not-a-directory');
  manager.setAccount('10000');
  await clock.advance(100);
  assert.equal(manager.health().paused, true);
  assert.equal(manager.health().persistenceFailed, true);
  await clock.advance(120000);
  assert.equal(sent.length, 1);
});
