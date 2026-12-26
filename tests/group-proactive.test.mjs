import assert from 'node:assert/strict';
import { setImmediate as settled } from 'node:timers/promises';
import { test } from 'node:test';
import { makeConfig } from '../src/config.js';
import { GroupProactive } from '../src/group-proactive.js';
import { MemoryStore } from '../src/memory/store.js';
import { BurstQueue, TriggerGate } from '../src/trigger.js';

const start = Date.parse('2026-12-09T10:00:00+08:00');
const minute = 60000;
const quiet = { info() {}, warn() {} };

function fakeClock() {
  let now = start;
  let next = 0;
  const timers = new Map();
  return {
    now: () => now,
    setTimeout(fn, ms) { timers.set(++next, { fn, due: now + ms }); return next; },
    clearTimeout(id) { timers.delete(id); },
    async advance(ms) {
      now += ms;
      for (const [id, { fn, due }] of [...timers]) if (due <= now && timers.delete(id)) fn();
      await settled();
    },
    pending: () => timers.size,
  };
}

function fixture(t, config, reply, onBatch = () => {}) {
  const clock = fakeClock();
  const store = new MemoryStore(':memory:');
  const gate = new TriggerGate(config, store, clock);
  const bursts = new BurstQueue(config.trigger, onBatch, { ...clock, log: quiet });
  const monitor = new GroupProactive(config, { store, gate, bursts, clock, log: quiet, reply });
  t.after(async () => {
    await Promise.all([monitor.stop(), bursts.stop()]);
    store.close();
  });
  let mid = 0;
  const add = (chatKey, ageMs, { sender = '20011', isSelf = false } = {}) => store.insert({
    chatKey, scope: chatKey.split(':')[0], msgId: String(++mid), senderId: sender, senderName: sender,
    content: '消息 ' + mid, ts: clock.now() - ageMs, isSelf,
  });
  return { clock, store, gate, bursts, monitor, add };
}

test('群聊巡视配置校验与默认值', () => {
  assert.deepEqual(makeConfig().groupProactive, {
    enabled: true, intervalMs: 120000, startupDelayMs: 120000, minHumanMessages: 2,
    maxMessageAgeMs: 180000, minGapAfterBotMs: 1500000, maxGroupsPerScan: 5,
  });
  for (const [key, value] of Object.entries({ enabled: 'yes', intervalMs: 59999, startupDelayMs: 3600001,
    minHumanMessages: 0, maxMessageAgeMs: 86400001, minGapAfterBotMs: -1, maxGroupsPerScan: 21 })) {
    assert.throws(() => makeConfig({ groupProactive: { [key]: value } }), new RegExp('groupProactive\\.' + key, 'u'));
  }
});

test('账号核验后每 2 分钟扫描授权活跃群，冷群无需模型且静默不重复扫描', async (t) => {
  const calls = [];
  const config = makeConfig({
    access: { allowAllPrivate: true, groupWhitelist: ['410', '411', '412', '413', '414', '415', '416'] },
    trigger: { knownBotIds: ['40001'], ignoreBotIds: ['40002'] },
    groupProactive: { maxGroupsPerScan: 1 },
  });
  const { monitor, clock, add, store } = fixture(t, config, async (key, rows) => {
    calls.push([key, rows.map(({ msg_id }) => msg_id)]);
    return 'skipped';
  });
  const newest = 'group:410';
  const older = 'group:411';
  add(newest, 0);
  add(newest, 0);
  add('group:412', 0);
  add('group:413', 45 * minute);
  add('group:413', 45 * minute);
  add('group:414', 0, { isSelf: true });
  add('group:414', 0);
  add('group:414', 0);
  add('group:415', 0, { sender: '40001' });
  add('group:415', 0, { sender: '40002' });
  add('group:416', 25 * minute);
  add('group:416', 23 * minute);
  add('group:416', 22 * minute, { isSelf: true });
  add('group:416', 0);
  add('group:999', 0);
  add('group:999', 0);
  add('private:20011', 0);
  add('private:20011', 0);
  add(newest, 0, { sender: '40002' });
  const recalled = add(newest, 0);
  store.recall(newest, String(recalled.id));

  await clock.advance(minute);
  assert.equal(clock.pending(), 0);
  monitor.setAccount('10000');
  await clock.advance(2 * minute - 1);
  assert.deepEqual(calls, []);
  await clock.advance(1);
  assert.deepEqual(calls, [[newest, ['1', '2']]]);
  assert.equal(monitor.lastScannedMsgId.get(newest), 2);
  assert.deepEqual(monitor.health(), { enabled: true, lastScanAt: new Date(clock.now()).toISOString(), checked: 1, sent: 0, skipped: 1 });

  add('group:414', 0, { isSelf: true });
  const first = add(older, minute);
  const second = add(older, 0);
  await clock.advance(2 * minute - 1);
  assert.equal(calls.length, 1);
  await clock.advance(1);
  assert.deepEqual(calls[1], [older, [String(first.id), String(second.id)]]);
  await clock.advance(2 * minute);
  assert.equal(calls.length, 2);
});

test('三分钟窗口同时限制计数和 focus，边界保留，旧话题仍在 fresh', async (t) => {
  const key = 'group:410';
  const focus = [];
  const { monitor, store, add } = fixture(t, makeConfig({ access: { allowAllGroups: true } }), async (_, rows) => {
    focus.push(rows.map((row) => row.msg_id));
    return 'skipped';
  });
  add(key, 30 * minute);
  add(key, 3 * minute + 1);
  add(key, 3 * minute);
  assert.equal(monitor.eligible(key), null);
  add(key, 0);
  await monitor.scan(new AbortController().signal);
  assert.deepEqual(focus, [['3', '4']]);
  assert.equal(store.fresh(key, 8).length, 4);
  assert.equal(store.groupHumanActivity(key, 0, []).count, 4);
  assert.equal(store.groupHumanTail(key, 0, [], 8).length, 4);
  assert.equal(monitor.eligible(key), null);
});

test('同伴机器人可以接真人的话，纯机器人、过期真人和忽略名单不能触发', async (t) => {
  const config = makeConfig({ access: { allowAllGroups: true },
    trigger: { knownBotIds: ['40001'], ignoreBotIds: ['40002'] } });
  const calls = [];
  const { monitor, add, clock } = fixture(t, config, async (key, rows) => {
    calls.push([key, rows.map((row) => row.sender_id)]);
    return 'skipped';
  });
  const peer = { sender: '40001' }, spam = { sender: '40002' };
  add('group:410', 0);
  add('group:410', 0, spam);
  add('group:410', 0, peer);
  add('group:411', 2 * minute);
  add('group:411', 0, peer);
  add('group:411', 0, peer);
  add('group:412', 0);
  add('group:412', 0, spam);
  monitor.setAccount('10000');
  await clock.advance(2 * minute);
  add('group:410', 0, peer);
  add('group:410', 0, peer);
  await clock.advance(2 * minute);
  assert.deepEqual(calls, [['group:410', ['20011', '40001']]]);
});

test('持续活跃时每两分钟巡视，自己发言后 25 分钟内不再插话', async (t) => {
  const key = 'group:410';
  const calls = [];
  const { monitor, add, clock } = fixture(t, makeConfig({ access: { allowAllGroups: true } }), async () => {
    calls.push(clock.now());
    add(key, 0, { isSelf: true });
    return 'sent';
  });
  monitor.setAccount('10000');
  for (let i = 0; i < 14; i++) {
    add(key, 0);
    add(key, 0);
    await clock.advance(2 * minute);
  }
  assert.deepEqual(calls, [start + 2 * minute, start + 28 * minute]);
});

test('正在实时处理的群跳过巡视，实时触发会中断锁内巡视后串行接手', async (t) => {
  const config = makeConfig({ access: { allowAllGroups: true }, groupProactive: { startupDelayMs: 0 },
    trigger: { burstDebounceMs: 0, cooldownMs: 0 } });
  const hold = Promise.withResolvers();
  const calls = [];
  const key = 'group:410';
  const { clock, bursts, monitor, add } = fixture(t, config, async () => {
    calls.push('scan');
    return 'skipped';
  }, async () => { calls.push('realtime'); await hold.promise; });

  add(key, 0);
  add(key, 0);
  const incoming = { chatKey: key, senderId: '12345' };
  bursts.offer(incoming, 'chat');
  monitor.setAccount('10000');
  await clock.advance(0);
  const busy = bursts.runExclusive(key, () => assert.fail('不应占用忙碌会话'));
  hold.resolve();
  assert.deepEqual(calls, ['realtime']);
  assert.equal(busy, null);
  await settled();
  const began = Promise.withResolvers();
  const active = bursts.runExclusive(key, async (signal) => {
    calls.push('exclusive');
    await new Promise((resolve) => {
      signal.addEventListener('abort', () => { calls.push('cancelled'); resolve(); }, { once: true });
      began.resolve();
    });
  });
  await began.promise;
  bursts.offer(incoming, 'chat');
  await active;
  await clock.advance(0);
  assert.deepEqual(calls, ['realtime', 'exclusive', 'cancelled', 'realtime']);
});

test('断线取消定时器和在途巡视，重新核验后停机等待活动结束', async (t) => {
  const config = makeConfig({ access: { allowAllGroups: true }, groupProactive: { startupDelayMs: minute } });
  const signals = [];
  const { clock, bursts, monitor, add } = fixture(t, config, async (_key, _rows, signal) => {
    signals.push(signal);
    await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
  });
  add('group:410', 0);
  add('group:410', 0);
  monitor.setAccount('10000');
  monitor.setAccount('');
  assert.equal(clock.pending(), 0);
  monitor.setAccount('10000');
  await clock.advance(minute);
  assert.equal(signals.length, 1);
  monitor.setAccount('');
  await monitor.active.task;
  assert(signals[0].aborted);
  assert.equal(monitor.lastScannedMsgId.size, 0);
  monitor.setAccount('10000');
  await clock.advance(minute);
  assert.equal(signals.length, 2);
  await Promise.all([monitor.stop(), bursts.stop()]);
  assert(signals[1].aborted);
  assert.equal(clock.pending(), 0);
});

test('猜干员机器人刷屏照常入库，巡视只取两条真人发言，静默只移动巡视游标', async (t) => {
  const key = 'group:100001';
  const config = makeConfig({ access: { groupWhitelist: ['100001'] },
    trigger: { ignoreBotIds: ['30001'], knownBotIds: ['30002'] } });
  const focus = [];
  const { clock, add, store, monitor } = fixture(t, config, async (_, rows) => {
    focus.push(rows.map((row) => row.sender_id));
    return 'skipped';
  });
  store.saveTurn(key, 'existing', 0, { lastSeenMsgId: 1 });
  const session = store.session(key);
  const save = t.mock.method(store, 'saveTurn');
  monitor.setAccount('10000');
  for (let i = 0; i < 20; i++) add(key, 0, { sender: '30001' });
  add(key, 0);
  await clock.advance(minute);
  assert.equal(focus.length, 0);
  const last = add(key, 0, { sender: '20012' });
  await clock.advance(2 * minute);
  assert.deepEqual(focus, [['20011', '20012']]);
  assert.equal(store.stats()[0].messages, 22);
  assert.equal(monitor.lastScannedMsgId.get(key), last.id);
  assert.equal(save.mock.callCount(), 0);
  assert.deepEqual(store.session(key), session);
});

test('空巡视照常更新健康状态但不打日志，同伴刷屏时保留最近真人消息', async (t) => {
  const config = makeConfig({ access: { allowAllGroups: true }, trigger: { knownBotIds: ['40001'] } });
  const focus = [], logs = [];
  const { monitor, add, clock } = fixture(t, config, async (_, rows) => {
    focus.push(rows.map((row) => row.id));
    return 'skipped';
  });
  monitor.log = { info: (line) => logs.push(line), warn: quiet.warn };
  monitor.setAccount('10000');
  await clock.advance(2 * minute);
  assert.equal(monitor.health().lastScanAt, new Date(clock.now()).toISOString());
  assert.deepEqual(logs, []);
  add('group:410', 0);
  const human = add('group:410', 0, { sender: '20012' });
  const peers = Array.from({ length: 10 }, () => add('group:410', 0, { sender: '40001' }).id);
  await clock.advance(2 * minute);
  assert.deepEqual(focus, [[human.id, ...peers.slice(-8)]]);
  assert.equal(logs.length, 1);
});

test('图片和短引子延长合并等待，普通文字和零延迟不受影响', async (t) => {
  for (const [debounce, first, next] of [[1000, '', '这是我画的'], [1000, '给你看这个', ''], [1000, '晚安'], [0, '']]) {
    const clock = fakeClock();
    const batches = [];
    const bursts = new BurstQueue({ burstDebounceMs: debounce, cooldownMs: 0 },
      (_, batch) => batches.push(batch.map(({ message }) => message.text)), clock);
    t.after(() => bursts.stop());
    const offer = (text) => bursts.offer({ chatKey: 'group:410', senderId: '1', text, media: text ? [] : [{ type: 'image' }] }, 'chat');
    offer(first);
    if (next !== undefined) {
      await clock.advance(1800);
      assert.deepEqual(batches, []);
      offer(next);
      await clock.advance(2400);
      assert.deepEqual(batches, [[first, next]]);
    } else {
      await clock.advance(debounce);
      assert.deepEqual(batches, [[first]]);
    }
  }
});
