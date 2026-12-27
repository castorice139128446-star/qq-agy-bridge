import assert from 'node:assert/strict';
import { setImmediate as settled } from 'node:timers/promises';
import { test } from 'node:test';
import { makeConfig } from '../src/config.js';
import { BurstQueue, TriggerGate } from '../src/trigger.js';

function makeStore(records = {}) {
  return {
    byMid(chatKey, mid) {
      return records[`${chatKey}:${mid}`] ?? null;
    },
  };
}

function msg(overrides = {}) {
  return {
    chatKey: 'group:100',
    scope: 'group',
    senderId: '20001',
    text: '',
    content: 'hello',
    isSelf: false,
    isPoke: false,
    atMe: false,
    atOther: false,
    replyToMid: '',
    ...overrides,
  };
}

function makeVirtualClock(start = 1_000_000) {
  let current = start;
  let nextId = 0;
  const timers = new Map();
  return {
    now: () => current,
    setTimeout(fn, ms) {
      const id = ++nextId;
      timers.set(id, { fn, at: current + ms });
      return { id, unref() {} };
    },
    clearTimeout(handle) {
      if (handle) timers.delete(handle.id);
    },
    pendingCount: () => timers.size,
    async advance(ms) {
      current += ms;
      await settled();
      while (true) {
        const due = [...timers.entries()].filter(([, t]) => t.at <= current).sort((a, b) => a[1].at - b[1].at);
        if (!due.length) break;
        const [id, timer] = due[0];
        timers.delete(id);
        timer.fn();
        await settled();
      }
    },
  };
}

test('TriggerGate 白名单、主人私聊权限与无效会话键校验', () => {
  const gate = new TriggerGate(makeConfig({
    access: {
      ownerIds: ['10001'],
      groupWhitelist: ['100'],
      privateWhitelist: ['20001'],
      allowOwnerPrivate: true,
      allowAllGroups: false,
      allowAllPrivate: false,
    },
  }), makeStore());

  assert.equal(gate.allows('group:100'), true);
  assert.equal(gate.allows('group:101'), false);
  assert.equal(gate.allows('private:20001'), true);
  assert.equal(gate.allows('private:10001'), true); // owner private
  assert.equal(gate.allows('private:30001'), false);
  assert.equal(gate.isOwner('10001'), true);
  assert.equal(gate.isOwner('20001'), false);
  assert.throws(() => gate.allows('invalid:100'));

  const openGate = new TriggerGate(makeConfig({
    access: { ownerIds: ['10001'], allowOwnerPrivate: false, allowAllGroups: true, allowAllPrivate: false },
  }), makeStore());
  assert.equal(openGate.allows('group:999'), true);
  assert.equal(openGate.allows('private:10001'), false);

  const allPrivate = new TriggerGate(makeConfig({
    access: { allowAllPrivate: true },
  }), makeStore());
  assert.equal(allPrivate.allows('private:88888'), true);
});

test('TriggerGate 群聊/私聊分类优先级、/pro 深度模式、@他人与引用指向判断', () => {
  const store = makeStore({
    'group:100:m_self': { is_self: 1, sender_id: '99999' },
    'group:100:m_user': { is_self: 0, sender_id: '20001' },
    'group:100:m_other': { is_self: 0, sender_id: '30002' },
  });
  const config = makeConfig({
    bot: { name: '小星', aliases: ['星宝', 'StarBot'] },
    access: { ownerIds: ['10001'], groupWhitelist: ['100'], privateWhitelist: ['20001'] },
    trigger: { keywords: ['救命'], softAliases: ['猫猫'] },
    brain: { deep: { triggerPrefix: '/pro' } },
    imageGen: { enabled: true },
  });
  const gate = new TriggerGate(config, store);

  // Self & disallowed ignored
  assert.deepEqual(gate.classifyDetail(msg({ isSelf: true, atMe: true })), { tier: null, reason: null });
  assert.deepEqual(gate.classifyDetail(msg({ chatKey: 'group:999', atMe: true })), { tier: null, reason: null });

  // Private: requires non-empty content; owner /pro -> deep
  assert.deepEqual(gate.classifyDetail(msg({ chatKey: 'private:20001', scope: 'private', content: 'hi' })), { tier: 'chat', reason: 'private' });
  assert.deepEqual(gate.classifyDetail(msg({ chatKey: 'private:20001', scope: 'private', content: '' })), { tier: null, reason: null });
  assert.deepEqual(gate.classifyDetail(msg({ chatKey: 'private:10001', scope: 'private', senderId: '10001', text: '/pro 分析', content: '/pro 分析' })), { tier: 'deep', reason: 'deep' });

  // isDeep boundary checks
  assert.equal(gate.isDeep(msg({ senderId: '10001', text: '/pro' })), true);
  assert.equal(gate.isDeep(msg({ senderId: '10001', text: '/pro\n下一行' })), true);
  assert.equal(gate.isDeep(msg({ senderId: '10001', text: '/pro2' })), false);
  assert.equal(gate.isDeep(msg({ senderId: '20001', text: '/pro 你好' })), false); // non-owner
  assert.equal(gate.isDeep(msg({ senderId: '10001', text: '/pro', isPoke: true })), false);

  // Group priority: deep > draw > at > reply > keyword > name > soft_name
  assert.deepEqual(gate.classifyDetail(msg({ senderId: '10001', text: '/pro /画 猫', atMe: true })), { tier: 'deep', reason: 'deep' });
  assert.deepEqual(gate.classifyDetail(msg({ text: '/画 一只猫', atMe: true })), { tier: 'chat', reason: 'draw' });
  assert.deepEqual(gate.classifyDetail(msg({ text: '/draw a cat' })), { tier: 'chat', reason: 'draw' });
  assert.deepEqual(gate.classifyDetail(msg({ text: '/drawing club' })), { tier: null, reason: null });
  assert.deepEqual(gate.classifyDetail(msg({ text: '能不能帮我改一下这张图' })), { tier: 'chat', reason: 'draw' });
  assert.deepEqual(gate.classifyDetail(msg({ text: '普通', atMe: true, replyToMid: 'm_self' })), { tier: 'chat', reason: 'at' });
  assert.deepEqual(gate.classifyDetail(msg({ text: '普通', replyToMid: 'm_self' })), { tier: 'chat', reason: 'reply' });
  assert.deepEqual(gate.classifyDetail(msg({ text: '这里救命啊 小星' })), { tier: 'chat', reason: 'keyword' });
  assert.deepEqual(gate.classifyDetail(msg({ text: 'hey starbot 猫猫' })), { tier: 'chat', reason: 'name' });
  assert.deepEqual(gate.classifyDetail(msg({ text: '小猫猫过来' })), { tier: 'chat', reason: 'soft_name' });
  assert.equal(gate.classify(msg({ text: '普通闲聊' })), null);

  // directedElsewhere blocks name & soft_name, but NOT keyword or at
  assert.deepEqual(gate.classifyDetail(msg({ text: '小星你看', atOther: true })), { tier: null, reason: null });
  assert.deepEqual(gate.classifyDetail(msg({ text: '猫猫救命', atOther: true })), { tier: 'chat', reason: 'keyword' });
  assert.deepEqual(gate.classifyDetail(msg({ text: '小星', replyToMid: 'm_other' })), { tier: null, reason: null });
  assert.deepEqual(gate.classifyDetail(msg({ text: '小星', replyToMid: 'm_missing' })), { tier: null, reason: null });
  // Replying to own message is NOT directed elsewhere
  assert.deepEqual(gate.classifyDetail(msg({ text: '小星', replyToMid: 'm_user' })), { tier: 'chat', reason: 'name' });

  // Feature toggles disabled
  const disabledGate = new TriggerGate(makeConfig({
    access: { groupWhitelist: ['100'] },
    trigger: { replyOnAt: false, replyOnReplyToBot: false, replyOnName: false },
    imageGen: { enabled: false },
  }), store);
  assert.equal(disabledGate.classify(msg({ text: '/画 猫', atMe: true, replyToMid: 'm_self' })), null);
  assert.equal(disabledGate.classify(msg({ text: '小星' })), null);
});

test('TriggerGate 忽略机器人、已知机器人轮次上限及重置后的陈旧 turn 保护', () => {
  const gate = new TriggerGate(makeConfig({
    access: { groupWhitelist: ['100'] },
    trigger: { ignoreBotIds: ['80001'], knownBotIds: ['80002'], maxBotTurns: 2 },
  }), makeStore());

  assert.equal(gate.isIgnored('80001'), true);
  assert.equal(gate.isKnownBot('80002'), true);
  assert.equal(gate.classify(msg({ senderId: '80001', atMe: true })), null);

  // Known bot allowed until maxBotTurns reached
  assert.equal(gate.classify(msg({ senderId: '80002', atMe: true })), 'chat');
  const turn1 = gate.botTurn('group:100');
  gate.noteBotReply('group:100', turn1);
  assert.equal(gate.canRespondToBot('group:100'), true);
  gate.noteBotReply('group:100', turn1);
  assert.equal(gate.canRespondToBot('group:100'), false);
  assert.equal(gate.classify(msg({ senderId: '80002', atMe: true })), null);

  // Resetting streak clears counter and invalidates stale turn object
  gate.resetBotStreak('group:100');
  assert.equal(gate.canRespondToBot('group:100'), true);
  gate.noteBotReply('group:100', turn1); // stale reference must not increment
  const turn2 = gate.botTurn('group:100');
  assert.equal(turn2.count, 0);
  gate.noteBotReply('group:100', turn1); // still stale compared to turn2
  assert.equal(turn2.count, 0);
});

test('TriggerGate 戳一戳冷却、过期清理与跟进窗口生命周期', () => {
  let now = 10_000;
  const gate = new TriggerGate(makeConfig({
    access: { groupWhitelist: ['100', '200'] },
    trigger: { replyOnPoke: true, pokeCooldownMs: 5000, followUpWindowMs: 10000, followUpDebounceMs: 2000, followUpMaxChecks: 2 },
  }), makeStore(), { now: () => now });

  // Poke cooldown per chat & sweep
  assert.deepEqual(gate.classifyDetail(msg({ chatKey: 'group:100', isPoke: true })), { tier: 'chat', reason: 'poke' });
  assert.deepEqual(gate.classifyDetail(msg({ chatKey: 'group:100', isPoke: true })), { tier: null, reason: null });
  assert.deepEqual(gate.classifyDetail(msg({ chatKey: 'group:200', isPoke: true })), { tier: 'chat', reason: 'poke' });
  now += 5000;
  assert.deepEqual(gate.classifyDetail(msg({ chatKey: 'group:100', isPoke: true })), { tier: 'chat', reason: 'poke' });

  // Poke disabled and zero cooldown
  const noPoke = new TriggerGate(makeConfig({ access: { groupWhitelist: ['100'] }, trigger: { replyOnPoke: false } }), makeStore());
  assert.equal(noPoke.classifyPoke('group:100'), null);
  const zeroCd = new TriggerGate(makeConfig({ access: { groupWhitelist: ['100'] }, trigger: { replyOnPoke: true, pokeCooldownMs: 0 } }), makeStore());
  assert.equal(zeroCd.classifyPoke('group:100'), 'chat');
  assert.equal(zeroCd.classifyPoke('group:100'), 'chat');

  // Follow-up window creation, check limits, queued grace period, and expiry
  gate.noteGroupReply('group:100');
  const win = gate.followUpWindow('group:100');
  assert.ok(win && win.id === 1 && win.until === now + 10000);
  assert.equal(gate.startFollowUp('group:100'), true);
  assert.equal(win.checks, 1);

  // Move just past expiry: new arrivals see null, but queuedWindow within debounce+5000 grace still works
  now += 11000;
  assert.equal(gate.followUpWindow('group:100'), null);
  assert.equal(gate.startFollowUp('group:100'), false);
  assert.equal(gate.startFollowUp('group:100', win), true); // checks becomes 2
  assert.equal(gate.startFollowUp('group:100', win), false); // maxChecks=2 reached

  // Grace period timeout
  gate.noteGroupReply('group:200');
  const win2 = gate.followUpWindow('group:200');
  now += 10000 + 2000 + 5001;
  assert.equal(gate.availableFollowUp('group:200', win2), null);

  // followUpWindowMs === 0 disables tracking
  const noFollow = new TriggerGate(makeConfig({ trigger: { followUpWindowMs: 0 } }), makeStore());
  noFollow.noteGroupReply('group:100');
  assert.equal(noFollow.followUpWindow('group:100'), null);
});

test('BurstQueue 合并连发消息、同人追发、防抖上限、图片/指示语延长与冷却', async () => {
  const clock = makeVirtualClock(10_000);
  const batches = [];
  const queue = new BurstQueue(
    { burstDebounceMs: 1000, followUpDebounceMs: 500, cooldownMs: 3000 },
    async (key, batch) => { batches.push({ key, at: clock.now(), texts: batch.map((b) => b.message.text) }); },
    { now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, log: { warn() {} } },
  );

  // Untiered message without pending tiered message from same sender is dropped
  queue.offer(msg({ senderId: '20001', text: '孤立消息' }), null);
  assert.equal(queue.isBusy('group:100'), false);

  // Tiered message + untiered continuation from SAME sender merged; different sender untiered dropped
  queue.offer(msg({ senderId: '20001', text: '小星' }), 'chat', null, 'name');
  await clock.advance(600);
  queue.offer(msg({ senderId: '30002', text: '路人插话' }), null);
  queue.offer(msg({ senderId: '20001', text: '帮我查一下' }), null);
  assert.equal(batches.length, 0);
  await clock.advance(999);
  assert.equal(batches.length, 0);
  await clock.advance(1);
  assert.deepEqual(batches, [{ key: 'group:100', at: 11600, texts: ['小星', '帮我查一下'] }]);

  // Cooldown delays next batch until lastStarted + cooldownMs (11600 + 3000 = 14600)
  await clock.advance(200); // 11800
  queue.offer(msg({ senderId: '20001', text: '第二波' }), 'chat');
  await clock.advance(2799); // 14599
  assert.equal(batches.length, 1);
  await clock.advance(1); // 14600
  assert.equal(batches.length, 2);
  assert.equal(batches[1].at, 14600);

  // Image-only and short deictic phrase extend debounce to min(5000, max(1000, 2400)) = 2400
  await clock.advance(5000); // 19600
  queue.offer(msg({ senderId: '20001', text: '你看这个' }), 'chat');
  await clock.advance(2399);
  assert.equal(batches.length, 2);
  await clock.advance(1);
  assert.equal(batches.length, 3);
  assert.equal(batches[2].at, 22000);

  await clock.advance(5000); // 27000
  queue.offer(msg({ senderId: '20001', text: '', media: [{ type: 'image' }] }), 'chat');
  await clock.advance(2399);
  assert.equal(batches.length, 3);
  await clock.advance(1);
  assert.equal(batches.length, 4);
  assert.equal(batches[3].at, 29400);

  // Follow-up only batch uses followUpDebounceMs (500)
  await clock.advance(5000); // 34400
  queue.offer(msg({ senderId: '20001', text: '续聊' }), null, { id: 1, until: 999999, checks: 0 }, 'followup');
  await clock.advance(499);
  assert.equal(batches.length, 4);
  await clock.advance(1);
  assert.equal(batches.length, 5);
  assert.equal(batches[4].at, 34900);

  // Continuous rapid messages cap at firstAt + 2 * debounce
  await clock.advance(5000); // 39900
  queue.offer(msg({ senderId: '20001', text: '1' }), 'chat');
  await clock.advance(700); // 40600
  queue.offer(msg({ senderId: '20001', text: '2' }), null);
  await clock.advance(700); // 41300
  queue.offer(msg({ senderId: '20001', text: '3' }), null);
  await clock.advance(600); // 41900 = 39900 + 2*1000
  assert.equal(batches.length, 6);
  assert.deepEqual(batches[5].texts, ['1', '2', '3']);

  await queue.stop();
});

test('BurstQueue 待处理队列上限淘汰非触发项、offerBatch、runExclusive 抢占、异常容错与 stop', async () => {
  const clock = makeVirtualClock(10_000);
  const batches = [];
  const warnings = [];
  const queue = new BurstQueue(
    { burstDebounceMs: 100, followUpDebounceMs: 100, cooldownMs: 0 },
    async (key, batch) => {
      if (batch[0].message.text === 'boom') throw new Error('模拟失败');
      batches.push({ key, items: batch });
    },
    { now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, log: { warn: (m) => warnings.push(m) } },
  );

  // Capacity cap (12): evicts first untiered item before tiered items
  queue.offer(msg({ senderId: '20001', text: 't0' }), 'chat');
  for (let i = 1; i <= 12; i++) queue.offer(msg({ senderId: '20001', text: `u${i}` }), null);
  await clock.advance(500);
  assert.equal(batches[0].items.length, 12);
  assert.equal(batches[0].items[0].message.text, 't0');
  assert.equal(batches[0].items[1].message.text, 'u2'); // u1 was evicted

  // offerBatch flattens and attaches signal
  const ac = new AbortController();
  queue.offerBatch([
    { message: msg({ text: 'b1' }), tier: 'chat', followUp: null, reason: 'catchup' },
    { message: msg({ text: 'b2' }), tier: 'chat', followUp: null, reason: 'catchup' },
  ], ac.signal);
  await clock.advance(500);
  assert.deepEqual(batches[1].items.map((x) => [x.message.text, x.signal === ac.signal]), [['b1', true], ['b2', true]]);

  // runExclusive aborted when real message enqueued; pending batch runs right after exclusive finishes
  let exclusiveAborted = false;
  const started = Promise.withResolvers();
  const gateRelease = Promise.withResolvers();
  const running = queue.runExclusive('group:100', async (signal) => {
    signal.addEventListener('abort', () => { exclusiveAborted = true; });
    started.resolve();
    await gateRelease.promise;
  });
  assert.ok(running);
  assert.equal(queue.isBusy('group:100'), true);
  assert.equal(queue.runExclusive('group:100', async () => {}), null); // already busy

  await started.promise;
  queue.offer(msg({ text: '抢占' }), 'chat');
  assert.equal(exclusiveAborted, true);
  gateRelease.resolve();
  await running;
  await clock.advance(200);
  assert.equal(batches.at(-1).items[0].message.text, '抢占');

  // Preempting before runExclusive microtask starts skips task execution entirely
  let skippedTaskRan = false;
  const skippedRun = queue.runExclusive('group:100', async () => { skippedTaskRan = true; });
  assert.ok(skippedRun);
  queue.offer(msg({ text: '立刻抢占' }), 'chat');
  await skippedRun;
  assert.equal(skippedTaskRan, false);
  await clock.advance(200);
  assert.equal(batches.at(-1).items[0].message.text, '立刻抢占');

  // Error inside onBatch is caught and logged without wedging the queue
  queue.offer(msg({ text: 'boom' }), 'chat');
  await clock.advance(200);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /group:100/u);

  // Already-aborted signal refused by runExclusive
  const aborted = new AbortController();
  aborted.abort();
  assert.equal(queue.runExclusive('group:100', async () => {}, aborted.signal), null);

  await queue.stop();
  assert.equal(queue.isBusy('group:100'), true);
  queue.offer(msg({ text: '停止后忽略' }), 'chat');
  await clock.advance(500);
  assert.equal(batches.at(-1).items[0].message.text, '立刻抢占');
});
