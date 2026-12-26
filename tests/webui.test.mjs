import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { makeConfig } from '../src/config.js';
import { createBridge } from '../src/index.js';
import { shanghaiMinute } from '../src/reminders.js';

async function ui(t, enabled = true) {
  const root = mkdtempSync(join(tmpdir(), 'qq-local-ui-'));
  const dataDir = join(root, 'data');
  const now = Date.parse('2026-12-01T12:00:00+08:00');
  const logs = [];
  const record = (line) => logs.push(line);
  const config = makeConfig({ healthPort: 0, webui: { enabled }, bot: { selfId: '10000' },
    access: { allowAllGroups: true, allowAllPrivate: true }, qzoneDaily: { enabled: false },
    qzoneComments: { enabled: false }, privateCatchup: { enabled: false }, presence: { enabled: false } });
  mkdirSync(dataDir);
  const bridge = createBridge(config, { root, brain: {}, reminderClock: { now: () => now, setTimeout, clearTimeout },
    log: { info: record, warn: record, error: record } });
  bridge.client.start = () => {};
  bridge.client.action = () => assert.fail('WebUI must stay local');
  t.after(async () => {
    await bridge.stop();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const port = await bridge.start();
  const base = 'http://127.0.0.1:' + port;
  const token = enabled ? readFileSync(bridge.webuiTokenPath, 'utf8').trim() : '';
  const request = (path, options) => fetch(base + path, { redirect: 'manual', ...options });
  const api = (path, method = 'GET', body, headers = {}) => request('/api/' + path, {
    method, headers: { 'X-WebUI-Token': token, ...headers }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = async (...args) => {
    const response = await api(...args);
    assert(response.ok, 'HTTP ' + response.status);
    return response.json();
  };
  return { dataDir, root, bridge, base, port, request, api, json, logs, token, now };
}

test('本地 UI 只允许固定资源，三种认证、跳转、响应头与原健康检查互不影响', async (t) => {
  const { bridge, root, request, token, logs } = await ui(t);
  assert(/^[a-f0-9]{64}$/u.test(token));
  if (process.platform !== 'win32') assert.equal(statSync(bridge.webuiTokenPath).mode & 0o777, 0o600);
  const health = await request('/health');
  assert.equal(health.status, 200);
  assert(!(await health.text()).includes(token));
  assert.equal((await request('/health', { method: 'POST' })).status, 405);
  const page = await request('/');
  assert.match(await page.text(), /WebUI assets pending/u);
  assert.equal(page.headers.get('x-frame-options'), 'DENY');
  assert.equal(page.headers.get('cache-control'), 'no-store');
  const assets = join(root, 'src', 'webui');
  mkdirSync(assets, { recursive: true });
  for (const [name, type] of [['index.html', 'text/html'], ['styles.css', 'text/css'], ['app.js', 'application/javascript']]) {
    writeFileSync(join(assets, name), 'fixture');
    const res = await request(name === 'index.html' ? '/' : '/' + name);
    assert.equal(res.headers.get('content-type'), type + '; charset=utf-8');
    assert.equal(await res.text(), 'fixture');
  }
  assert.equal((await request('/index.html')).status, 404);
  assert.equal((await request('/%2e%2e%2fconfig.json')).status, 404);
  assert.equal((await request('/?token=invalid')).status, 401);
  for (const path of ['overview', 'persona', 'logs', 'stickers/123/image', 'unknown']) {
    const res = await request('/api/' + path);
    assert.equal(res.status, 401);
    assert.deepEqual(await res.json(), { error: 'unauthorized' });
  }
  const login = await request('/?token=' + token);
  assert.equal(login.status, 302);
  assert.equal(login.headers.get('location'), '/');
  const cookie = login.headers.get('set-cookie');
  assert(cookie === 'webui_token=' + token + '; HttpOnly; SameSite=Strict; Path=/');
  for (const headers of [{ cookie: cookie.split(';')[0] }, { Authorization: 'Bearer ' + token }, { 'X-WebUI-Token': token }]) {
    const res = await request('/api/overview', { headers });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert(!(await res.text()).includes(token));
  }
  assert(!logs.join('').includes(token));
});

test('关闭 WebUI 时没有凭据文件和路由，健康检查可用', async (t) => {
  const { request, dataDir } = await ui(t, false);
  assert(!existsSync(join(dataDir, 'webui.token')));
  assert.equal((await request('/health')).status, 200);
  assert.equal((await request('/api/overview')).status, 404);
  assert.equal((await request('/')).status, 404);
});

test('修改操作校验两个来源头、端口、大小和结构，人设原子更新保留 8000 字编辑空间', async (t) => {
  const { request, api, token, json, base, port, dataDir } = await ui(t);
  const original = await json('persona');
  assert.equal(original.maxChars, 4000);
  for (const headers of [{ Origin: 'https://example.org:' + port }, { Origin: 'null' }, { Referer: 'http://localhost:1' },
    { Origin: base, Referer: 'https://example.org:' + port }]) {
    assert.equal((await api('persona', 'PUT', { text: '不可写' }, headers)).status, 403);
  }
  assert.equal((await api('persona', 'PUT', { text: 'a'.repeat(262145) })).status, 413);
  assert.equal((await request('/api/persona', { method: 'PUT', headers: { Authorization: 'Bearer ' + token }, body: '{' })).status, 400);
  for (const text of [null, 1, ' \u0000 ', '字'.repeat(8001)]) assert.equal((await api('persona', 'PUT', { text })).status, 400);
  assert(!existsSync(join(dataDir, 'persona.md')));
  const updated = await json('persona', 'PUT', { text: '\ufeff苹果\u0000' + '字'.repeat(7998) },
    { Origin: 'http://localhost:' + port, Referer: 'http://[::1]:' + port + '/page' });
  assert(updated.ok && updated.updatedAt && updated.hash !== original.hash);
  const after = await json('persona');
  assert.equal(after.hash, updated.hash);
  assert.equal(after.text, '苹果' + '字'.repeat(7998));
});

test('画像、昵称、群统计、私聊和群日记按最新日期读取，写入验证字节数与 QQ 号', async (t) => {
  const { bridge, dataDir, api, json } = await ui(t);
  const store = bridge.store;
  for (const mid of ['1', '2']) store.insert({ chatKey: 'group:555', scope: 'group', senderId: '111',
    senderName: '名字' + mid, content: '消息', msgId: mid, ts: Date.now(), isSelf: false });
  for (const [folder, id] of [['groups', '555'], ['private', '111']]) {
    const dir = join(dataDir, 'memory', folder, id);
    mkdirSync(dir, { recursive: true });
    if (folder === 'groups') writeFileSync(join(dir, 'GROUP.md'), '- 大家爱喝茶');
    for (let i = 10; i <= 21; i++) writeFileSync(join(dir, '2026-12-' + i + '.md'), '# 标题\n- 内容' + i);
  }
  for (const id of ['0', '1.md', 'xx', '%2e%2e%2ffile']) assert.equal((await api('memory/users/' + id, 'PUT', { content: 'x' })).status, 400);
  assert.equal((await api('memory/users/111', 'PUT', { content: '我'.repeat(5334) })).status, 400);
  const savedEdit = await json('memory/users/111', 'PUT', { content: '\ufeff# 档案\n- 喝茶\u0000' });
  assert(savedEdit.ok && savedEdit.hash && savedEdit.updatedAt);
  const { users } = await json('memory/users');
  assert.equal(users[0].lineCount, 1);
  assert(users[0].hasPrivateDiary && users[0].updatedAt);
  const user = await json('memory/users/111');
  assert.equal(user.nick, '名字2');
  assert.equal(user.rawProfile, '# 档案\n- 喝茶');
  assert.deepEqual(user.profileLines, ['喝茶']);
  assert.equal(user.privateDiaries.length, 10);
  assert.deepEqual(user.privateDiaries[0], { date: '2026-12-21', lines: ['内容21'] });
  const { groups } = await json('memory/groups');
  assert.equal(groups[0].messages, 2);
  assert.equal(groups[0].chatKey, 'group:555');
  assert.deepEqual(groups[0].profileLines, ['大家爱喝茶']);
  assert.equal(groups[0].recentDiaries.length, 5);
  const overview = await json('overview');
  assert.equal(overview.bot.selfId, '10000');
  assert.equal(overview.today.received, 2);
  assert.equal(overview.health.groups['555'].messages, 2);
});

test('提醒支持相对、上海时间、毫秒值和精确删除，表情图片 MIME 与使用中保护', async (t) => {
  const { bridge, now, api, json, dataDir } = await ui(t);
  const row = { chatKey: 'private:123', userId: '123', text: '喝水' };
  for (const due of ['+1h30m', '2026-12-01 13:00', now + 10000]) {
    const res = await api('reminders', 'POST', { ...row, due });
    assert.equal(res.status, 201);
    assert((await res.json()).ok);
  }
  for (const due of ['+0m', 'bad', now - 1, '+31d']) assert.equal((await api('reminders', 'POST', { ...row, due })).status, 400);
  const { pending } = await json('reminders');
  assert.deepEqual(pending.map((r) => r.dueAt), [now + 10000, now + 3600000, now + 5400000]);
  assert.equal(pending[2].dueDisplay, '2026-12-01 13:30');
  assert.equal((await api('reminders/invalid', 'DELETE')).status, 400);
  assert((await json('reminders/' + pending[0].id, 'DELETE')).ok);
  assert(!(await json('reminders/' + pending[0].id, 'DELETE')).ok);
  assert.equal(JSON.parse(readFileSync(join(dataDir, 'reminders.json'))).length, 2);
  const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
  const path = join(dataDir, 'test.gif');
  writeFileSync(path, gif);
  const entry = bridge.stickers.importFile(path, { desc: '挥手', tags: ['你好'] });
  const { stickers, count } = await json('stickers');
  assert.equal(count, 1);
  assert.equal(stickers[0].desc, '挥手');
  assert(!('path' in stickers[0]));
  const imagePath = stickers[0].imageUrl.slice(5);
  const response = await api(imagePath);
  assert.equal(response.headers.get('content-type'), 'image/gif');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), gif);
  const pin = bridge.stickers.acquire(entry.id, 'group:123');
  try { assert(!(await json('stickers/' + entry.id, 'DELETE')).ok); } finally { pin.release(); }
  assert((await json('stickers/' + entry.id, 'DELETE')).ok);
  assert(!existsSync(pin.path));
  assert.equal((await api(imagePath)).status, 404);
  assert.equal((await json('stickers')).count, 0);
});

test('最新日志分级限行，空间最近十四天、概览、日志脱敏，人设可编辑内容仅隐藏控制台令牌', async (t) => {
  const { dataDir, token, json } = await ui(t);
  const dir = join(dataDir, 'logs');
  mkdirSync(dir, { recursive: true });
  const today = shanghaiMinute(Date.now()).slice(0, 10);
  const unsafe = '口令=hidden-value';
  const rows = Array.from({ length: 510 }, (_, i) => '[INFO] 样本' + i);
  rows.push('[2026-01-01 12:01:01] [WARN] ' + unsafe, '[ERROR] ' + token);
  writeFileSync(join(dir, 'bridge-2026-01-01.log'), rows.join('\n'));
  writeFileSync(join(dir, 'bridge-2025-12-31.log'), 'older');
  const logs = await json('logs?lines=999');
  assert.equal(logs.date, '2026-01-01');
  assert.equal(logs.lines.length, 500);
  assert.deepEqual((await json('logs?level=info&lines=0')).lines, ['[INFO] 样本509']);
  assert.equal((await json('logs?level=warn')).lines.length, 1);
  assert.deepEqual((await json('logs?level=info&q=样本12&lines=2')).lines, ['[INFO] 样本128', '[INFO] 样本129']);
  assert.deepEqual((await json('logs?level=warn&q=样本&lines=1')).lines, []);
  assert.deepEqual((await json('logs?q=hidden-value')).lines, []);
  const ledger = { [today]: { status: 'posted', content: unsafe } };
  for (let i = 10; i <= 24; i++) ledger['2001-10-' + i] = { status: 'posted', content: '旧的' };
  writeFileSync(join(dataDir, 'qzone-daily.json'), JSON.stringify(ledger));
  const qzone = await json('qzone');
  assert.equal(qzone.recentPosts.length, 14);
  assert.equal(qzone.recentPosts[0].date, today);
  const overview = await json('overview');
  assert.equal(overview.qzoneToday.status, 'posted');
  await json('persona', 'PUT', { text: '普通行\n' + unsafe + '\n' + token });
  assert.equal((await json('persona')).text, '普通行\n' + unsafe + '\n[hidden]');
  for (const obj of [logs, qzone, overview]) {
    const content = JSON.stringify(obj);
    assert(!content.includes(token) && !content.includes('hidden-value'));
  }
});

test('人设与用户档案保留可编辑行、隐藏令牌，哈希冲突不覆盖磁盘', async (t) => {
  const { token, json, api } = await ui(t);
  for (const [path, field, edit] of [['persona', 'text', 'text'], ['memory/users/123', 'rawProfile', 'content']]) {
    const before = await json(path);
    const content = '口令=仅供测试\n原文保留\n' + token;
    const saved = await json(path, 'PUT', { [edit]: content, expectedHash: before.hash });
    const after = await json(path);
    assert.equal(after[field], content.replace(token, '[hidden]'));
    assert.deepEqual(saved, { ok: true, hash: after.hash, updatedAt: after.updatedAt });
    assert(after.updatedAt && before.hash && before.hash !== after.hash);
    const conflict = await api(path, 'PUT', { [edit]: '过期版本', expectedHash: before.hash });
    assert.equal(conflict.status, 409);
    assert.deepEqual(await conflict.json(), { ok: false, reason: 'conflict', hash: after.hash, updatedAt: after.updatedAt });
    assert.deepEqual(await json(path), after);
  }
});

test('用户档案首次创建可传空哈希，已存在的空文件也必须带准确哈希', async (t) => {
  const { api, json } = await ui(t);
  const path = 'memory/users/888';
  const created = await json(path, 'PUT', { content: '', expectedHash: '' });
  for (const expectedHash of [undefined, '', null, 'stale']) {
    assert.equal((await api(path, 'PUT', { content: '误覆盖', expectedHash })).status, 409);
  }
  await json(path, 'PUT', { content: '新内容', expectedHash: created.hash });
  assert.equal((await api(path, 'PUT', { content: '旧客户端' })).status, 409);
  assert.equal((await json(path)).rawProfile, '新内容');
});
