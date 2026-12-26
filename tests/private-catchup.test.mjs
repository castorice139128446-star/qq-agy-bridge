import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeConfig } from '../src/config.js';
import { PrivateCatchup } from '../src/private-catchup.js';
import { TriggerGate } from '../src/trigger.js';

function setup(action) {
  const config = makeConfig({
    access: { allowAllPrivate: true, ownerIds: ['10000'], privateWhitelist: ['10001', '77777'] },
    trigger: { knownBotIds: ['77777'], ignoreBotIds: ['88888'] },
  });
  const inserted = [];
  const offered = [];
  const warnings = [];
  const store = { privatePeerIds: () => ['66600000', '77777'], latestSelfTimestamp: () => 0,
    insert(message) { inserted.push(message); return { id: inserted.length }; } };
  const catchup = new PrivateCatchup(config, { client: { action }, gate: new TriggerGate(config, store), store,
    memory: { newMessage() {} }, log: { warn: (line) => warnings.push(line) }, offerBatch: (batch) => offered.push(batch) });
  return { catchup, inserted, offered, warnings };
}

test('系统号、已知机器人和忽略账号在所有来源均跳过，单人历史超时重试成功只补回一次', async () => {
  const calls = [];
  const controller = new AbortController();
  const { catchup, inserted, offered, warnings } = setup(async (name, params, options) => {
    if (name === 'get_friend_list') return [10000, 10001, 66600000, 77777, 88888, 90000, 22222].map((user_id) => ({ user_id }));
    calls.push([name, params, options.timeoutMs, options.signal === controller.signal]);
    if (calls.length === 1) throw new DOMException('超时', 'TimeoutError');
    return { messages: [{ post_type: 'message', message_type: 'private', user_id: 22222, self_id: 90000,
      message_id: 10, message: '你好', time: Math.floor(Date.now() / 1000) - 10 }] };
  });
  const counts = await catchup.scan('90000', controller.signal, () => true);
  assert.deepEqual(calls, Array(2).fill(['get_friend_msg_history', { user_id: 22222, count: 10 }, 12000, true]));
  assert.deepEqual(counts, { friends: 1, messages: 1, checked: 1, failed: 0, uidFailed: 0, recovered: 1 });
  assert.equal(inserted.length, 1);
  assert.equal(offered.length, 1);
  assert.equal(offered[0][0].message.offlineCatchup, true);
  assert.deepEqual(warnings, []);
});

test('历史失败后的等待可取消，不发第二次请求或误记失败', async () => {
  const controller = new AbortController();
  let calls = 0;
  const { catchup, warnings } = setup(async (name) => {
    if (name === 'get_friend_list') return [{ user_id: 22222 }];
    calls++;
    setImmediate(() => controller.abort());
    return {};
  });
  const task = catchup.scan('90000', controller.signal, () => !controller.signal.aborted);
  await assert.rejects(task, { name: 'AbortError' });
  assert.equal(calls, 1);
  assert.deepEqual(warnings, []);
});

test('SnowLuma 同秒保留本人之后的消息，永久 UID 错误不重试并限制扫描时长', async (t) => {
  let elapsed = 0;
  t.mock.method(performance, 'now', () => elapsed);
  const calls = [];
  const time = Math.floor(Date.now() / 1000) - 1;
  const { offered, catchup } = setup(async (name, { user_id }) => {
    if (name === 'get_friend_list') return [22222, 33333, 44444].map((user_id) => ({ user_id }));
    calls.push(user_id);
    if (user_id === 22222) throw new Error('failed to resolve UID');
    elapsed += 60000;
    return { messages: [1, 2, 3].map((message_id) => ({ message_id, time, message: '内容',
      user_id: message_id === 2 ? 90000 : user_id, target_id: message_id === 2 ? user_id : 90000 })) };
  });
  const stats = await catchup.scan('90000', new AbortController().signal, () => true);
  assert.deepEqual(calls, [22222, 33333]);
  assert.deepEqual(stats, { friends: 1, messages: 1, checked: 2, failed: 1, uidFailed: 1, recovered: 1 });
  assert.deepEqual(offered[0].map((row) => row.message.msgId), ['3']);
});

test('补回历史丢弃主人运维指令及机器人回报，不把回报当作普通私聊回复', () => {
  const { catchup, inserted } = setup(() => assert.fail('补回不执行指令'));
  const time = Math.floor(Date.now() / 1000) - 10;
  const history = ['正常提问', '/agy 状态', '/agy x\ny', '【AGY运维】\n处理完毕', '[CQ:reply,id=1]/agy 无效引用'].map((message, index) => ({
    message, message_id: index + 1, user_id: index === 3 ? 90000 : 10000, target_id: index === 3 ? 10000 : 90000,
    time: time + index,
  }));
  const batch = catchup.ingest('10000', '90000', history);
  assert.deepEqual(inserted.map((row) => row.content), ['正常提问']);
  assert.deepEqual(batch.map((row) => row.message.msgId), ['1']);
});

test('同秒历史逆序时优先使用可靠的消息序号', () => {
  const { catchup } = setup(() => {});
  const time = Math.floor(Date.now() / 1000) - 5;
  const batch = catchup.ingest('22222', '90000', [3, 2, 1].map((message_seq) => ({
    time, message_id: -message_seq, message_seq, message: '同秒历史', user_id: message_seq === 2 ? 90000 : 22222,
    target_id: message_seq === 2 ? 22222 : 90000,
  })));
  assert.deepEqual(batch.map((entry) => entry.message.msgId), ['-3']);
});
