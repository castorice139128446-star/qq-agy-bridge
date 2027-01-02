import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { blockedHost, makeConfig } from '../src/config.js';
import { readablePage } from '../src/media.js';
import { withPublicResponse } from '../src/media-download.js';
import { AgyBrain, buildFallbackContent, replyBubbles } from '../src/brain/agy.js';
import { parseCodeDirective, parseLearningDirectives, parseReactDirective, stripReplyDirectives, unwrapCodeFence } from '../src/directives.js';
import { MemoryStore } from '../src/memory/store.js';
import { requestAgyOps } from '../src/owner-commands.js';
import { ChatLessons } from '../src/chat-lessons.js';
import { createWebUi } from '../src/webui-api.js';
import { createBridge } from '../src/index.js';

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'qq-agy-sec-reg-'));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test('readablePage 在恶意未闭合标签与注释下保持线性时间（防 ReDoS）', () => {
  const unclosedTitle = '<title>' + 'a'.repeat(200_000);
  const unclosedComment = '<!--' + 'b'.repeat(200_000);
  const unclosedScript = '<script type="application/ld+json">' + '{'.repeat(200_000);
  const unclosedArticle = '<article>' + 'c'.repeat(200_000);
  const start = performance.now();
  for (const payload of [unclosedTitle, unclosedComment, unclosedScript, unclosedArticle]) {
    const out = readablePage(payload, 'text/html');
    assert.equal(typeof out.title, 'string');
    assert.equal(typeof out.text, 'string');
  }
  const elapsed = performance.now() - start;
  assert.ok(elapsed < 500, `readablePage 耗时过高: ${elapsed}ms`);

  const normal = readablePage(
    '<html><head><title>正常标题</title><script type="application/ld+json">{"headline":"测试头条","description":"这是一段描述"}</script></head>'
    + '<body><!-- 注释 --><article><p>正文内容非常清晰，长度超过六十个字符用于正常提取展示验证，确保线性解析不会破坏普通 HTML 页面内容提取。</p></article></body></html>',
    'text/html',
  );
  assert.equal(normal.title, '正常标题');
  assert.match(normal.text, /正文内容非常清晰/u);
});

test('buildFallbackContent 支持 media.js 发出的 view.tiles 分片字段', (t) => {
  const { dir, cleanup } = tempDir(t);
  t.after(cleanup);
  const mediaDir = join(dir, 'media');
  mkdirSync(mediaDir, { recursive: true });
  // Minimal valid 1x1 PNG
  const png = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000000020001e221bc330000000049454e44ae426082',
    'hex',
  );
  const imgPath = join(mediaDir, 'tile1.png');
  writeFileSync(imgPath, png);
  const content = buildFallbackContent('请看长图', {
    images: [[{ handle: 'img1', path: imgPath, tile: 1, tiles: 4 }]],
  }, mediaDir, 'chat');
  assert.ok(Array.isArray(content));
  const label = content.find((p) => p.type === 'text' && p.text.includes('[附图 img1'));
  assert.ok(label, '应生成附图标签');
  assert.match(label.text, /第1\/4片/u);
});

test('blockedHost 兼容 IPv6 方括号，且 withPublicResponse 在 DNS 解析前拦截黑名单域名', async (t) => {
  assert.equal(blockedHost('::1', '[::1]'), true);
  assert.equal(blockedHost('[::1]', '::1'), true);
  assert.equal(blockedHost('::ffff:7f00:1', '127.0.0.1'), true);

  const prev = process.env.QQ_AGY_BLOCKED_HOSTS;
  process.env.QQ_AGY_BLOCKED_HOSTS = 'blocked.example.test';
  t.after(() => {
    if (prev === undefined) delete process.env.QQ_AGY_BLOCKED_HOSTS;
    else process.env.QQ_AGY_BLOCKED_HOSTS = prev;
  });
  let resolved = false;
  await assert.rejects(
    withPublicResponse('https://blocked.example.test/a.png', () => 'ok', {
      resolveHost: async () => { resolved = true; return [{ address: '93.184.216.34', family: 4 }]; },
    }),
    /拒绝访问非公网地址/u,
  );
  assert.equal(resolved, false, '黑名单域名应在 DNS 解析前直接被拒绝');
});

test('MemoryStore.evidenceIntact 对重复 ID 列表正确校验，config 允许显式 brain.summarizer.sandbox', (t) => {
  const { dir, cleanup } = tempDir(t);
  const store = new MemoryStore(join(dir, 'memory.db'));
  t.after(() => { store.close(); cleanup(); });
  const row = store.insert({
    chatKey: 'private:10001', scope: 'private', msgId: 'm1',
    senderId: '10001', senderName: 'A', content: 'hello', ts: Date.now(),
  });
  assert.equal(store.evidenceIntact('private:10001', [row.id, row.id]), true);

  const cfg = makeConfig({ brain: { summarizer: { sandbox: true } } });
  assert.equal(cfg.brain.summarizer.sandbox, true);
});

test('requestAgyOps 允许缺省 signal 且保留 URL 子路径前缀', async () => {
  let calledUrl = '';
  const config = makeConfig({ agyOps: { enabled: true, url: 'http://127.0.0.1:3212/ops', token: 'tok123456' } });
  const text = await requestAgyOps(
    { chatKey: 'private:10001', scope: 'private', senderId: '10001', msgId: 'm1' },
    { name: 'agy', action: 'reset', prompt: '' },
    {
      config,
      request: async (url) => {
        calledUrl = url;
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      },
    },
  );
  assert.equal(calledUrl, 'http://127.0.0.1:3212/ops/reset');
  assert.match(text, /已重置运维会话/u);
});

test('ChatLessons.apply 在任一目标列表 disabled 时拒绝全部变更，避免部分提交', (t) => {
  const { dir, cleanup } = tempDir(t);
  t.after(cleanup);
  writeFileSync(join(dir, 'memes.json'), '{corrupt json', 'utf8');
  const lessons = new ChatLessons(dir, { log: { warn() {} } });
  assert.equal(Boolean(lessons.memes.disabled), true);
  assert.equal(Boolean(lessons.combos.disabled), false);
  const ok = lessons.apply(
    {
      combo: { op: 'SAVE_COMBO', triggers: ['早安'], stickerId: 'stk1', order: 'sticker_first', text: '早' },
      meme: { op: 'LEARN_MEME', triggers: ['梗'], reply: '回梗', scope: 'chat' },
    },
    { chatKey: 'group:100', userId: '10001', owner: true, resolveSticker: () => 'stk1' },
  );
  assert.equal(ok, false);
  assert.equal(lessons.combos.rows.length, 0, 'combos 不应被部分提交');
});

test('WebUI 日志尾部截断读取大文件并下发 CSP 与 Referrer-Policy 头', async (t) => {
  const { dir, cleanup } = tempDir(t);
  const logDir = join(dir, 'logs');
  mkdirSync(logDir, { recursive: true });
  const logPath = join(logDir, 'bridge-2026-12-27.log');
  const filler = '[2026-12-27 10:00:00] [INFO] ' + 'x'.repeat(200) + '\n';
  writeFileSync(logPath, filler.repeat(7000) + '[2026-12-27 12:00:00] [WARN] tail-sentinel-line\n', 'utf8');

  const config = makeConfig({ webui: { enabled: true } });
  const webui = createWebUi({
    root: process.cwd(), dataDir: dir, config,
    store: { stats: () => [], query: () => ({ all: () => [], get: () => null }) },
    memory: { globalProfileCount: () => 0, fileCount: () => 0, groupDiaries: () => [], privateDiaries: () => [] },
    health: () => ({}),
    reminders: { list: () => [] },
    stickers: null, qzone: null, qzoneComments: null, selfId: () => '10000',
  });
  const server = http.createServer((req, res) => { void webui.handle(req, res); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await new Promise((resolve) => server.close(resolve)); cleanup(); });
  const { port } = server.address();
  const token = (await import('node:fs')).readFileSync(webui.tokenPath, 'utf8').trim();
  const res = await fetch(`http://127.0.0.1:${port}/api/logs?lines=5`, {
    headers: { 'X-WebUI-Token': token },
  });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-security-policy') ?? '', /default-src 'self'/u);
  assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
  const data = await res.json();
  assert.equal(data.lines.length, 5);
  assert.match(data.lines.at(-1), /tail-sentinel-line/u);
});

test('/health 拒绝非环回 Host 请求以防 DNS Rebinding', async (t) => {
  const { dir, cleanup } = tempDir(t);
  const config = makeConfig({ healthPort: 0, webui: { enabled: false }, qzoneDaily: { enabled: false }, qzoneComments: { enabled: false }, groupProactive: { enabled: false }, privateCatchup: { enabled: false }, reminders: { enabled: false } });
  const bridge = createBridge(config, {
    root: process.cwd(),
    dataDir: dir,
    brain: { policyHealth: () => ({ policyReady: true }), warmup() {}, closeSession() {}, stop: async () => {} },
    log: { info() {}, warn() {}, error() {} },
  });
  const port = await bridge.start();
  t.after(async () => { await bridge.stop(); cleanup(); });

  const okRes = await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/health', headers: { Host: `127.0.0.1:${port}` } }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.end();
  });
  assert.equal(okRes, 200);

  const badRes = await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/health', headers: { Host: `evil.attacker.test:${port}` } }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.end();
  });
  assert.equal(badRes, 403);
});

test('未闭合单个行内反引号不吞后续指令，非字符串 JSON 数组不被 replyBubbles 丢弃', () => {
  const strayBacktick = '这里不小心打了个 ` 符号\n[[REACT: 赞]]\n[[NOTE_OWNER: 牢记这条规矩]]';
  assert.deepEqual(parseReactDirective(strayBacktick), { msgId: '', emojiId: '76' });
  assert.deepEqual(parseLearningDirectives(strayBacktick), { ownerNote: { op: 'NOTE_OWNER', text: '牢记这条规矩' } });
  assert.equal(stripReplyDirectives(strayBacktick).trim(), '这里不小心打了个 ` 符号');

  // 未闭合围栏代码块仍应保护示例
  const unclosedFence = '```\n[[REACT: 赞]]\n[[NOTE_OWNER: 示例]]';
  assert.equal(parseReactDirective(unclosedFence), null);
  assert.deepEqual(parseLearningDirectives(unclosedFence), {});

  // replyBubbles 保留对象数组不吞回复，仍正常拆分纯字符串数组
  assert.deepEqual(replyBubbles('[{"id":1,"name":"demo"}]'), ['[{"id":1,"name":"demo"}]']);
  assert.deepEqual(replyBubbles('```json\n[{"id":1}]\n```'), ['```json\n[{"id":1}]\n```']);
  assert.deepEqual(replyBubbles('["第一句","第二句"]'), ['第一句', '第二句']);
  assert.deepEqual(replyBubbles('[]'), []);
});

test('写文件/写代码类请求放宽单轮超时至 5 分钟并提升备用模型 max_tokens，普通闲聊保持默认', async (t) => {
  const { dir, cleanup } = tempDir(t);
  let agyBrain;
  let bridge;
  let onebotServer;
  const sockets = new Set();
  t.after(async () => {
    await bridge?.stop();
    await agyBrain?.stop();
    for (const socket of sockets) socket.destroy();
    onebotServer?.closeAllConnections?.();
    if (onebotServer?.listening) await new Promise((done) => onebotServer.close(done));
    cleanup();
  });

  // 1) AgyBrain 透传 timeoutMs，并在长输出轮次将 openaiFallback max_tokens 提升至 8192
  const fallbackBodies = [];
  const workerTimeouts = [];
  const brainCfg = makeConfig({
    brain: {
      chat: { timeoutMs: 60000 },
      openaiFallback: { enabled: true, baseUrl: 'https://fallback.example/v1', apiKey: 'test-key', model: 'mock-model' },
    },
  }).brain;
  agyBrain = new AgyBrain(brainCfg, join(dir, 'brain-data'), {
    log: { info() {}, warn() {}, error() {} },
    request: async (_url, init) => {
      fallbackBodies.push(JSON.parse(init.body));
      return Response.json({ choices: [{ message: { content: 'fallback ok' } }] });
    },
  });
  agyBrain.policy = Promise.resolve();
  agyBrain.acquire = async () => ({
    conversationId: 'conv-1',
    failure: null,
    async run(_prompt, timeout) {
      workerTimeouts.push(timeout);
      return { text: 'worker ok', conversationId: 'conv-1' };
    },
    async close() {},
  });

  await agyBrain.run('chat', '普通消息', { fullPrompt: '普通消息' });
  await agyBrain.run('chat', '写个网页', { fullPrompt: '写个网页', timeoutMs: 300000 });
  assert.deepEqual(workerTimeouts, [60000, 300000]);

  agyBrain.quotaCooldownUntil.set('chat', Date.now() + 60000);
  await agyBrain.run('chat', '普通消息', { fullPrompt: '普通消息' });
  await agyBrain.run('chat', '写个网页', { fullPrompt: '写个网页', timeoutMs: 300000 });
  assert.deepEqual(fallbackBodies.map((b) => b.max_tokens), [2048, 8192]);

  // 2) Bridge 遇到写文件意图传 timeoutMs=300000，普通聊天不传 timeoutMs
  const brainCalls = [];
  onebotServer = http.createServer((req, res) => {
    req.resume();
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/get_login_info') res.end(JSON.stringify({ status: 'ok', retcode: 0, data: { user_id: 10000, nickname: '吉米奈' } }));
    else if (req.url === '/get_status') res.end(JSON.stringify({ status: 'ok', retcode: 0, data: { online: true, good: true } }));
    else res.end(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: Date.now() } }));
  });
  onebotServer.on('upgrade', (req, socket) => {
    const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
    socket.on('data', (data) => { if ((data[0] & 0x0f) === 8) socket.end(Buffer.from([0x88, 0])); });
  });
  await new Promise((done) => onebotServer.listen(0, '127.0.0.1', done));
  const mockPort = onebotServer.address().port;

  const config = makeConfig({
    healthPort: 0,
    bot: { selfId: '10000' },
    onebot: { wsUrl: `ws://127.0.0.1:${mockPort}`, httpUrl: `http://127.0.0.1:${mockPort}` },
    access: { ownerIds: ['20001'], privateWhitelist: ['20001'] },
    trigger: { burstDebounceMs: 10, cooldownMs: 0 },
    rateLimit: { minDelayMs: 0, maxDelayMs: 0 },
    fileTransfer: { enabled: true },
    presence: { enabled: false },
    webui: { enabled: false },
    qzoneDaily: { enabled: false },
    qzoneComments: { enabled: false },
    groupProactive: { enabled: false },
    privateCatchup: { enabled: false },
    reminders: { enabled: false },
  });
  bridge = createBridge(config, {
    root: process.cwd(),
    dataDir: join(dir, 'bridge-data'),
    brain: {
      policyHealth: () => ({ policyReady: true }),
      warmup() {},
      closeSession() {},
      stop: async () => {},
      async run(tier, prompt, options) {
        brainCalls.push({ tier, prompt, options });
        return { text: '好的', conversationId: 'conv-bridge' };
      },
    },
    log: { info() {}, warn() {}, error() {} },
  });
  await bridge.start();
  for (let i = 0; i < 80 && !bridge.health().onebot.ready; i++) await new Promise((r) => setTimeout(r, 15));
  assert.equal(bridge.health().onebot.ready, true);

  const pushPrivate = (msgId, text) => bridge.client.onEvent({
    post_type: 'message', message_type: 'private', sub_type: 'friend',
    self_id: 10000, user_id: 20001, message_id: msgId, time: Math.floor(Date.now() / 1000),
    sender: { nickname: '测试主人' }, message: [{ type: 'text', data: { text } }],
  });

  pushPrivate(101, '用html画个鹈鹕骑自行车，给我文件');
  for (let i = 0; i < 120 && brainCalls.length < 1; i++) await new Promise((r) => setTimeout(r, 15));
  assert.equal(brainCalls.length, 1);
  assert.equal(brainCalls[0].options.timeoutMs, 300000);

  pushPrivate(102, '今天中午吃什么呀');
  for (let i = 0; i < 120 && brainCalls.length < 2; i++) await new Promise((r) => setTimeout(r, 15));
  assert.equal(brainCalls.length, 2);
  assert.equal(brainCalls[1].options.timeoutMs, undefined);
});

test('启用 brain.code 时主模型通过 CODE_TASK/CODE_EDIT 委派独立 Neon 会话、续改复用同一会话，且备用 API 支持 gemini-helium', async (t) => {
  const { dir, cleanup } = tempDir(t);
  let agyBrain;
  let bridge;
  let onebotServer;
  const sockets = new Set();
  t.after(async () => {
    await bridge?.stop();
    await agyBrain?.stop();
    for (const socket of sockets) socket.destroy();
    onebotServer?.closeAllConnections?.();
    if (onebotServer?.listening) await new Promise((done) => onebotServer.close(done));
    cleanup();
  });

  // 1) 指令解析、代码块保护、解围栏与清理
  assert.deepEqual(parseCodeDirective('好嘞\n[[CODE_TASK: 写个正则匹配 a|b | file=regex.js]]'), {
    mode: 'new', prompt: '写个正则匹配 a|b', fileName: 'regex.js',
  });
  assert.deepEqual(parseCodeDirective('[[CODE_EDIT: 加上墨镜 | file=pelican.html]]'), {
    mode: 'edit', prompt: '加上墨镜', fileName: 'pelican.html',
  });
  assert.deepEqual(parseCodeDirective('[[CODE_TASK: 写个脚本 | file=bad.exe]]'), {
    mode: 'new', prompt: '写个脚本', fileName: '',
  });
  assert.equal(parseCodeDirective('```\n[[CODE_TASK: 示例不要执行]]\n```'), null);
  assert.equal(stripReplyDirectives('先回一句\n[[CODE_TASK: 需求 | file=a.html]]\n[[CODE_EDIT: 残缺').trim(), '先回一句');
  assert.equal(unwrapCodeFence('说明如下：\n```html\n<!DOCTYPE html><h1>ok</h1>\n```'), '<!DOCTYPE html><h1>ok</h1>');

  // 2) 配置校验与备用 API gemini-helium 低思考强度匹配
  assert.equal(makeConfig().brain.code.enabled, false);
  assert.throws(() => makeConfig({ brain: { code: { model: '  ' } } }), /brain\.code/u);
  assert.throws(() => makeConfig({ brain: { code: { sandbox: false } } }), /brain\.code/u);
  assert.throws(() => makeConfig({ brain: { code: { timeoutMs: 0 } } }), /brain\.code\.timeoutMs/u);

  const fallbackBodies = [];
  const acquired = [];
  const warns = [];
  const brainCfg = makeConfig({
    brain: {
      chat: { model: 'gemini-helium-medium', effort: 'medium', timeoutMs: 60000 },
      code: { enabled: true, model: 'gemini-4-neon-medium', effort: 'medium', timeoutMs: 300000 },
      openaiFallback: { enabled: true, baseUrl: 'https://fallback.example/v1', apiKey: 'test-key', model: 'gemini-helium' },
    },
  }).brain;
  agyBrain = new AgyBrain(brainCfg, join(dir, 'code-brain-data'), {
    log: { info() {}, warn: (msg) => warns.push(msg), error() {} },
    request: async (_url, init) => {
      fallbackBodies.push(JSON.parse(init.body));
      return Response.json({ choices: [{ message: { content: 'helium fallback ok' } }] });
    },
  });
  agyBrain.policy = Promise.resolve();
  agyBrain.acquire = async (tierName) => ({
    conversationId: 'conv-code',
    failure: null,
    async run(_prompt, timeout) {
      acquired.push({ tierName, timeout });
      if (tierName === 'code') throw Object.assign(new Error('429 quota exceeded'), { quota: true });
      return { text: 'chat fallback ok', conversationId: 'conv-code' };
    },
    async close() {},
  });

  // 3) code 档报额度错误 -> 冷却并降级到 chat 档，保留 5 分钟超时
  const degraded1 = await agyBrain.run('code', '写个网页', { fullPrompt: '写个网页', timeoutMs: 300000 });
  assert.equal(degraded1.text, 'chat fallback ok');
  assert.deepEqual(acquired, [
    { tierName: 'code', timeout: 300000 },
    { tierName: 'chat', timeout: 300000 },
  ]);
  assert(agyBrain.quotaCooldownUntil.has('code'));
  assert(warns.some((line) => /编程档 agy\(code\) 不可用，降级到聊天档重试/u.test(line)));

  // 冷却期内直接走 chat 档，不重复撞 code 档
  const degraded2 = await agyBrain.run('code', '再来一段代码', { fullPrompt: '再来一段代码', timeoutMs: 300000 });
  assert.equal(degraded2.text, 'chat fallback ok');
  assert.equal(acquired.filter((item) => item.tierName === 'code').length, 1);

  // 备用 API 模型为 gemini-helium 时，chat 档传 reasoning_effort: low，code 档不降思考且 max_tokens=8192
  agyBrain.quotaCooldownUntil.set('chat', Date.now() + 60000);
  await agyBrain.run('chat', '普通闲聊', { fullPrompt: '普通闲聊' });
  await agyBrain.fallback('写代码', 300000, agyBrain.abort.signal, false, 'code', undefined, 0, true);
  assert.equal(fallbackBodies[0].reasoning_effort, 'low');
  assert.equal(fallbackBodies[0].max_tokens, 2048);
  assert.equal(fallbackBodies[1].reasoning_effort, undefined);
  assert.equal(fallbackBodies[1].max_tokens, 8192);

  // 4) Bridge 端到端委派：主模型 stays chat -> CODE_TASK 走独立 Neon 会话发文件 -> CODE_EDIT 复用同一 Neon 会话续改
  const chatCalls = [];
  const codeCalls = [];
  const sentMsgs = [];
  const uploadedFiles = [];
  onebotServer = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/get_login_info') res.end(JSON.stringify({ status: 'ok', retcode: 0, data: { user_id: 10000, nickname: '吉米奈' } }));
    else if (req.url === '/get_status') res.end(JSON.stringify({ status: 'ok', retcode: 0, data: { online: true, good: true } }));
    else if (req.url === '/upload_private_file') {
      uploadedFiles.push(body);
      res.end(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: 8000 + uploadedFiles.length } }));
    } else if (req.url === '/send_private_msg') {
      sentMsgs.push(body);
      res.end(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: 7000 + sentMsgs.length } }));
    } else res.end(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: Date.now() } }));
  });
  onebotServer.on('upgrade', (req, socket) => {
    const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
    socket.on('data', (data) => { if ((data[0] & 0x0f) === 8) socket.end(Buffer.from([0x88, 0])); });
  });
  await new Promise((done) => onebotServer.listen(0, '127.0.0.1', done));
  const mockPort = onebotServer.address().port;

  const config = makeConfig({
    healthPort: 0,
    bot: { selfId: '10000' },
    onebot: { wsUrl: `ws://127.0.0.1:${mockPort}`, httpUrl: `http://127.0.0.1:${mockPort}` },
    access: { ownerIds: ['20001'], privateWhitelist: ['20001'] },
    trigger: { burstDebounceMs: 10, cooldownMs: 0 },
    rateLimit: { minDelayMs: 0, maxDelayMs: 0 },
    brain: { code: { enabled: true, model: 'gemini-4-neon-medium', effort: 'medium', timeoutMs: 300000 } },
    fileTransfer: { enabled: true },
    presence: { enabled: false },
    webui: { enabled: false },
    qzoneDaily: { enabled: false },
    qzoneComments: { enabled: false },
    groupProactive: { enabled: false },
    privateCatchup: { enabled: false },
    reminders: { enabled: false },
  });
  const chatReplies = [
    '好嘞 我写好马上发你\n[[CODE_TASK: 用单文件 HTML 画一只鹈鹕骑自行车 | file=pelican.html]]',
    '[[CODE_EDIT: 给鹈鹕加上墨镜 | file=pelican.html]]',
    '[[CODE_TASK: 用 Python 写一个两行快排]]',
  ];
  bridge = createBridge(config, {
    root: process.cwd(),
    dataDir: join(dir, 'code-bridge-data'),
    brain: {
      policyHealth: () => ({ policyReady: true }),
      warmup() {},
      closeSession() {},
      stop: async () => {},
      async run(tier, prompt, options) {
        if (tier === 'code') {
          codeCalls.push({ prompt, options });
          if (codeCalls.length === 1) {
            return { text: '```html\n<!DOCTYPE html><body>v1-pelican</body>\n```', conversationId: 'neon-conv-001' };
          }
          if (codeCalls.length === 2) {
            return { text: '```html\n<!DOCTYPE html><body>v2-pelican-sunglasses</body>\n```', conversationId: 'neon-conv-001' };
          }
          return { text: 'def qsort(a): return a if len(a) <= 1 else a', conversationId: 'neon-conv-002' };
        }
        chatCalls.push({ tier, prompt, options });
        return { text: chatReplies[chatCalls.length - 1], conversationId: 'chat-conv-001' };
      },
    },
    log: { info() {}, warn() {}, error() {} },
  });
  await bridge.start();
  for (let i = 0; i < 80 && !bridge.health().onebot.ready; i++) await new Promise((r) => setTimeout(r, 15));
  assert.equal(bridge.health().onebot.ready, true);

  const pushMsg = (msgId, text) => bridge.client.onEvent({
    post_type: 'message', message_type: 'private', sub_type: 'friend',
    self_id: 10000, user_id: 20001, message_id: msgId, time: Math.floor(Date.now() / 1000),
    sender: { nickname: '测试主人' }, message: [{ type: 'text', data: { text } }],
  });

  // 轮次 1：新代码任务 -> 主会话仍是 chat，Neon 在独立无历史会话运行并自动解围栏上传 pelican.html
  pushMsg(301, '用html画个鹈鹕骑自行车，给我文件');
  for (let i = 0; i < 160 && uploadedFiles.length < 1; i++) await new Promise((r) => setTimeout(r, 15));
  assert.equal(chatCalls.length, 1);
  assert.equal(chatCalls[0].tier, 'chat');
  assert.equal(codeCalls.length, 1);
  assert.equal(codeCalls[0].options.chatKey, undefined);
  assert.equal(codeCalls[0].options.conversationId, '');
  assert.equal(codeCalls[0].options.timeoutMs, 300000);
  assert.doesNotMatch(codeCalls[0].prompt, /测试主人/u, '不应将 QQ 聊天记录灌入 Neon');
  assert.equal(uploadedFiles[0].name, 'pelican.html');
  assert.equal((await import('node:fs')).readFileSync(new URL(uploadedFiles[0].file), 'utf8'), '<!DOCTYPE html><body>v1-pelican</body>');

  // 轮次 2：在刚才代码上修改 -> 主会话收到已有编程会话提示，CODE_EDIT 复用 neon-conv-001 且只传精简修改要求
  pushMsg(302, '给刚才那个鹈鹕加上墨镜');
  for (let i = 0; i < 160 && uploadedFiles.length < 2; i++) await new Promise((r) => setTimeout(r, 15));
  assert.equal(chatCalls.length, 2);
  assert.match(chatCalls[1].prompt, /本会话最近已有一份编程会话（文件：pelican\.html/u);
  assert.equal(codeCalls.length, 2);
  assert.equal(codeCalls[1].options.conversationId, 'neon-conv-001');
  assert.match(codeCalls[1].prompt, /给鹈鹕加上墨镜/u);
  assert.doesNotMatch(codeCalls[1].prompt, /v1-pelican/u, '续改同一 Neon 会话时 delta 提示无需重复塞旧代码');
  assert.match(codeCalls[1].options.fullPrompt, /v1-pelican/u, 'fullPrompt 保留上一版源码以备会话过期兜底');
  assert.equal(uploadedFiles[1].name, 'pelican.html');
  assert.equal((await import('node:fs')).readFileSync(new URL(uploadedFiles[1].file), 'utf8'), '<!DOCTYPE html><body>v2-pelican-sunglasses</body>');

  // 轮次 3：纯代码回复（不要文件）-> 新开 Neon 会话并直接发聊天消息
  const beforeMsgs = sentMsgs.length;
  pushMsg(303, '帮我用 Python 写个快排');
  for (let i = 0; i < 160 && sentMsgs.length <= beforeMsgs; i++) await new Promise((r) => setTimeout(r, 15));
  assert.equal(codeCalls.length, 3);
  assert.equal(codeCalls[2].options.conversationId, '');
  assert.match(sentMsgs.at(-1).message[0].data.text, /def qsort/u);
});

test('视频回溯支持 30 分钟窗口、引用其他消息追回原视频，以及只听声音提取纯音轨模式', async (t) => {
  const { dir, cleanup } = tempDir(t);
  let bridge;
  let onebotServer;
  const sockets = new Set();
  t.after(async () => {
    await bridge?.stop();
    for (const socket of sockets) socket.destroy();
    onebotServer?.closeAllConnections?.();
    if (onebotServer?.listening) await new Promise((done) => onebotServer.close(done));
    cleanup();
  });

  onebotServer = http.createServer((req, res) => {
    req.resume();
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/get_login_info') res.end(JSON.stringify({ status: 'ok', retcode: 0, data: { user_id: 10000, nickname: '吉米奈' } }));
    else if (req.url === '/get_status') res.end(JSON.stringify({ status: 'ok', retcode: 0, data: { online: true, good: true } }));
    else res.end(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: Date.now() } }));
  });
  onebotServer.on('upgrade', (req, socket) => {
    const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
    socket.on('data', (data) => { if ((data[0] & 0x0f) === 8) socket.end(Buffer.from([0x88, 0])); });
  });
  await new Promise((done) => onebotServer.listen(0, '127.0.0.1', done));
  const mockPort = onebotServer.address().port;

  let now = Date.parse('2026-12-31T15:25:00Z');
  const fakeMp4 = Buffer.concat([Buffer.from('000000186674797069736f6d', 'hex'), Buffer.alloc(64, 1)]);
  const fakePng = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000000020001e221bc330000000049454e44ae426082',
    'hex',
  );
  const prompts = [];
  const config = makeConfig({
    healthPort: 0,
    bot: { selfId: '10000' },
    onebot: { wsUrl: `ws://127.0.0.1:${mockPort}`, httpUrl: `http://127.0.0.1:${mockPort}` },
    access: { ownerIds: ['20001'], groupWhitelist: ['444'] },
    trigger: { burstDebounceMs: 0, cooldownMs: 0, followUpWindowMs: 0 },
    rateLimit: { minDelayMs: 0, maxDelayMs: 0 },
    presence: { enabled: false },
    webui: { enabled: false },
    qzoneDaily: { enabled: false },
    qzoneComments: { enabled: false },
    groupProactive: { enabled: false },
    privateCatchup: { enabled: false },
    reminders: { enabled: false },
  });
  bridge = createBridge(config, {
    root: process.cwd(),
    dataDir: join(dir, 'video-audio-data'),
    triggerClock: { now: () => now, setTimeout, clearTimeout },
    mediaDownload: async (url) => url.endsWith('.mp4')
      ? { url, body: fakeMp4, type: 'video/mp4' }
      : { url, body: fakePng, type: 'image/png' },
    mediaOptions: {
      probeMedia: async () => ({ durationSec: 42, hasAudio: true }),
      slice: async (path) => [path],
      extractFrames: async (file, _dur, { protect }) => {
        const out = file.replace(/\.mp4$/u, '-f1.jpg');
        protect(out);
        writeFileSync(out, fakePng);
        return [{ path: out, atSec: 4 }];
      },
      transcodeAudio: async (_src, out) => {
        writeFileSync(out, Buffer.from('49443303000000000000', 'hex'));
        return out;
      },
    },
    brain: {
      policyHealth: () => ({ policyReady: true }),
      warmup() {},
      closeSession() {},
      stop: async () => {},
      async run(_tier, prompt) {
        prompts.push(prompt);
        return { text: '收到' + prompts.length, conversationId: 'conv-va' };
      },
    },
    log: { info() {}, warn() {}, error() {} },
  });
  await bridge.start();
  for (let i = 0; i < 80 && !bridge.health().onebot.ready; i++) await new Promise((r) => setTimeout(r, 15));
  assert.equal(bridge.health().onebot.ready, true);

  // T=0: 群友发视频；T=+1min: 机器人文字回复；T=+10min: 另一位群友发图片
  bridge.store.insert({
    chatKey: 'group:444', scope: 'group', msgId: '9701', senderId: '20011', senderName: '群友甲',
    content: '[视频]', media: [{ type: 'video', file: 'gun.mp4', url: 'https://example.org/gun.mp4' }], ts: now,
  });
  bridge.store.insert({
    chatKey: 'group:444', scope: 'group', msgId: '9702', senderId: '10000', senderName: '吉米奈', isSelf: true,
    content: '坏了 这把枪擦完怕不是冲我来的', media: [], ts: now + 60_000,
  });
  bridge.store.insert({
    chatKey: 'group:444', scope: 'group', msgId: '9703', senderId: '20012', senderName: '群友乙',
    content: '[图片]', media: [{ type: 'image', file: 'pic.png', url: 'https://example.org/pic.png' }], ts: now + 600_000,
  });

  const ask = async (msgId, segments) => {
    const before = prompts.length;
    bridge.client.onEvent({
      post_type: 'message', message_type: 'group', group_id: 444,
      self_id: 10000, user_id: 20001, message_id: msgId, time: Math.floor(now / 1000),
      sender: { nickname: '测试主人' }, message: segments,
    });
    for (let i = 0; i < 120 && prompts.length <= before; i++) await new Promise((r) => setTimeout(r, 15));
    assert.equal(prompts.length, before + 1);
    const prompt = prompts.at(-1);
    return { prompt, body: JSON.parse(prompt.split('\n').at(-1)) };
  };

  // 1) 16 分钟后引用机器人的文字回复并要求听视频声音 -> 跨引用 + 30 分钟窗口找到视频，且走纯音轨模式
  now += 16 * 60 * 1000;
  const r1 = await ask(9710, [
    { type: 'reply', data: { id: '9702' } },
    { type: 'text', data: { text: '你听听这个视频的声音呢' } },
  ]);
  assert.equal(r1.body.media?.videoFiles, undefined);
  assert.equal(r1.body.media?.videoFrames, undefined);
  assert.equal(r1.body.media?.audio?.length, 1);
  assert.equal(r1.body.media?.audio?.[0]?.fromVideo, true);
  assert.match(r1.prompt, /从视频单独提取的纯音轨/u);

  // 2) 18 分钟后引用别人的图片消息并说“只听刚才那个视频的声音” -> 即使引用消息含图也能追回视频并纯听声
  now += 2 * 60 * 1000;
  const r2 = await ask(9711, [
    { type: 'reply', data: { id: '9703' } },
    { type: 'at', data: { qq: '10000' } },
    { type: 'text', data: { text: '只听刚才那个视频的声音' } },
  ]);
  assert.equal(r2.body.media?.audio?.[0]?.fromVideo, true);
  assert.equal(r2.body.media?.videoFiles, undefined);

  // 3) 19 分钟后说“看看刚才那个视频，顺便听听声音” -> 既有看画面又有听声音，走 full 模式传完整 MP4
  now += 60 * 1000;
  const r3 = await ask(9712, [
    { type: 'at', data: { qq: '10000' } },
    { type: 'text', data: { text: '帮我看看刚才那个视频，顺便听听声音' } },
  ]);
  assert.equal(r3.body.media?.videoFiles?.length, 1);
  assert.equal(r3.body.media?.audio, undefined);

  // 4) 普通聊天随手 @ 发视频但未明确要求看视频或听声音 -> 默认只抽几张关键帧截图（frames）
  now += 60 * 1000;
  const r4 = await ask(9713, [
    { type: 'at', data: { qq: '10000' } },
    { type: 'video', data: { file: 'casual.mp4', url: 'https://example.org/casual.mp4' } },
    { type: 'text', data: { text: '哈哈这个视频笑死我了' } },
  ]);
  assert.equal(r4.body.media?.videoFrames?.length, 1);
  assert.equal(r4.body.media?.videoFiles, undefined);
  assert.equal(r4.body.media?.audio, undefined);
});

test('引用机器人自己的图或他人历史图时，focus 与 media.images 明确标出引用来源与原作者且不误触发收藏自己表情', async (t) => {
  const { dir, cleanup } = tempDir(t);
  let bridge;
  let onebotServer;
  const sockets = new Set();
  t.after(async () => {
    await bridge?.stop();
    for (const socket of sockets) socket.destroy();
    onebotServer?.closeAllConnections?.();
    if (onebotServer?.listening) await new Promise((done) => onebotServer.close(done));
    cleanup();
  });

  onebotServer = http.createServer((req, res) => {
    req.resume();
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/get_login_info') res.end(JSON.stringify({ status: 'ok', retcode: 0, data: { user_id: 10000, nickname: '吉米奈' } }));
    else if (req.url === '/get_status') res.end(JSON.stringify({ status: 'ok', retcode: 0, data: { online: true, good: true } }));
    else res.end(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: Date.now() } }));
  });
  onebotServer.on('upgrade', (req, socket) => {
    const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
    socket.on('data', (data) => { if ((data[0] & 0x0f) === 8) socket.end(Buffer.from([0x88, 0])); });
  });
  await new Promise((done) => onebotServer.listen(0, '127.0.0.1', done));
  const mockPort = onebotServer.address().port;

  const fakePng = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000000020001e221bc330000000049454e44ae426082',
    'hex',
  );
  const prompts = [];
  const config = makeConfig({
    healthPort: 0,
    bot: { selfId: '10000' },
    onebot: { wsUrl: `ws://127.0.0.1:${mockPort}`, httpUrl: `http://127.0.0.1:${mockPort}` },
    access: { ownerIds: ['20001'], groupWhitelist: ['444'] },
    trigger: { burstDebounceMs: 0, cooldownMs: 0, followUpWindowMs: 0 },
    rateLimit: { minDelayMs: 0, maxDelayMs: 0 },
    presence: { enabled: false },
    webui: { enabled: false },
    qzoneDaily: { enabled: false },
    qzoneComments: { enabled: false },
    groupProactive: { enabled: false },
    privateCatchup: { enabled: false },
    reminders: { enabled: false },
  });
  bridge = createBridge(config, {
    root: process.cwd(),
    dataDir: join(dir, 'quote-origin-data'),
    mediaDownload: async (url) => ({ url, body: fakePng, type: 'image/png' }),
    mediaOptions: { slice: async (path) => [path] },
    brain: {
      policyHealth: () => ({ policyReady: true }),
      warmup() {},
      closeSession() {},
      stop: async () => {},
      async run(_tier, prompt) {
        prompts.push(prompt);
        return { text: '收到' + prompts.length, conversationId: 'conv-quote-origin' };
      },
    },
    log: { info() {}, warn() {}, error() {} },
  });
  await bridge.start();
  for (let i = 0; i < 80 && !bridge.health().onebot.ready; i++) await new Promise((r) => setTimeout(r, 15));

  const sendGroup = async (msgId, userId, nickname, segments) => {
    const before = prompts.length;
    bridge.client.onEvent({
      post_type: 'message', message_type: 'group', group_id: 444,
      self_id: 10000, user_id: userId, message_id: msgId, time: Math.floor(Date.now() / 1000),
      sender: { nickname }, message: segments,
    });
    for (let i = 0; i < 120 && prompts.length <= before; i++) await new Promise((r) => setTimeout(r, 15));
    assert.equal(prompts.length, before + 1);
    const prompt = prompts.at(-1);
    return { prompt, body: JSON.parse(prompt.split('\n').at(-1)) };
  };

  // 首轮建立续聊会话（确保后续走 delta 分支）
  await sendGroup(9800, 20011, '群友甲', [{ type: 'at', data: { qq: '10000' } }, { type: 'text', data: { text: '新年好' } }]);

  // 写入机器人自己发的表情图 + 群友甲发的历史图片
  const baseTs = Date.now();
  bridge.store.insert({
    chatKey: 'group:444', scope: 'group', msgId: '9801', senderId: '10000', senderName: '吉米奈', isSelf: true,
    content: '[表情: 震撼美味]', media: [{ type: 'image', file: 'self.png', url: 'https://example.org/self.png' }], ts: baseTs,
  });
  bridge.store.insert({
    chatKey: 'group:444', scope: 'group', msgId: '9802', senderId: '20011', senderName: '群友甲',
    content: '[图片]', media: [{ type: 'image', file: 'ss.png', url: 'https://example.org/ss.png' }], ts: baseTs + 1000,
  });

  // 1) 群友甲引用机器人自己的表情图 -> delta.focus 带引用、[我]吉米奈；media.images 标 quoted+fromSelf+by=我；不提示收藏自己表情
  const qSelf = await sendGroup(9810, 20011, '群友甲', [
    { type: 'reply', data: { id: '9801' } },
    { type: 'at', data: { qq: '10000' } },
    { type: 'text', data: { text: '新的一年也要一起玩啊' } },
  ]);
  assert.match(qSelf.body.focus[0], /↳ 引用 .*\[我\]吉米奈/u);
  assert.equal(qSelf.body.media.images[0][0].quoted, true);
  assert.equal(qSelf.body.media.images[0][0].fromSelf, true);
  assert.equal(qSelf.body.media.images[0][0].by, '我');
  assert.match(qSelf.prompt, /标有 quoted: true 的图是对方引用的历史图片/u);
  assert.doesNotMatch(qSelf.prompt, /\[\[COLLECT_STICKER:/u);

  // 2) 群友乙引用群友甲之前发的图片 -> delta.focus 带引用群友甲；media.images 标 quoted+by=群友甲，不是群友乙发的
  const qOther = await sendGroup(9811, 20012, '群友乙', [
    { type: 'reply', data: { id: '9802' } },
    { type: 'at', data: { qq: '10000' } },
    { type: 'text', data: { text: '这啥啊' } },
  ]);
  assert.match(qOther.body.focus[0], /↳ 引用 .*群友甲/u);
  assert.equal(qOther.body.media.images[0][0].quoted, true);
  assert.equal(qOther.body.media.images[0][0].fromSelf, undefined);
  assert.equal(qOther.body.media.images[0][0].by, '群友甲');

  // 3) 备用模型多模态附图标签同步标明引用来源
  const mediaDir = join(dir, 'quote-origin-data', 'sandbox-cwd', 'media');
  const testPng = join(mediaDir, 'fallback-origin.png');
  mkdirSync(mediaDir, { recursive: true });
  writeFileSync(testPng, fakePng);
  const fbParts = buildFallbackContent('看图', {
    images: [[{ handle: 'img1', path: testPng, quoted: true, fromSelf: true, by: '我' }],
      [{ handle: 'img2', path: testPng, quoted: true, by: '群友甲' }]],
  }, mediaDir, 'chat');
  assert(fbParts.some((p) => p.type === 'text' && p.text.includes('引用你自己之前发过的图')));
  assert(fbParts.some((p) => p.type === 'text' && p.text.includes('引用 群友甲 之前发的图')));
});

test('群聊插队自动带 QQ 引用、多发言巡视支持 REPLY_TO、跟进提示动态同步时长且过滤机器人用户画像', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'qq-agy-quote-bot-profile-'));
  let bridge;
  const sends = [];
  const sockets = new Set();
  const onebotServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      if (req.url === '/send_group_msg') sends.push(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      const data = req.url === '/get_login_info' ? { user_id: 10000 }
        : req.url === '/get_status' ? { online: true, good: true }
        : req.url === '/send_group_msg' ? { message_id: 9900 + sends.length }
        : {};
      res.end(JSON.stringify({ status: 'ok', retcode: 0, data }));
    });
  });
  onebotServer.on('upgrade', (req, socket) => {
    const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
    socket.on('data', (data) => { if ((data[0] & 0x0f) === 8) socket.end(Buffer.from([0x88, 0])); });
  });
  t.after(async () => {
    await bridge?.stop();
    for (const socket of sockets) socket.destroy();
    onebotServer.closeAllConnections?.();
    await new Promise((r) => onebotServer.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  });
  await new Promise((r) => onebotServer.listen(0, '127.0.0.1', r));
  const mockPort = onebotServer.address().port;

  const dataDir = join(dir, 'data');
  const usersDir = join(dataDir, 'memory', 'users');
  mkdirSync(usersDir, { recursive: true });
  // 模拟历史上误给已知机器人和忽略机器人写入的画像，以及真实人类的画像
  writeFileSync(join(usersDir, '20099.md'), '- 兴趣爱好：会画画\n', 'utf8');
  writeFileSync(join(usersDir, '20098.md'), '- 兴趣爱好：被忽略机器人\n', 'utf8');
  writeFileSync(join(usersDir, '20011.md'), '- 喜好：爱喝乌龙茶\n', 'utf8');

  let clockNow = Date.now();
  const timers = new Map();
  let nextTimer = 1;
  const clock = {
    now: () => clockNow,
    setTimeout(fn, ms) {
      const id = nextTimer++;
      timers.set(id, { at: clockNow + Math.max(0, ms), fn });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    advance(ms) {
      clockNow += ms;
      for (const [id, item] of [...timers].sort((a, b) => a[1].at - b[1].at)) {
        if (item.at <= clockNow && timers.delete(id)) item.fn();
      }
    },
  };

  const prompts = [];
  let holdTurn2 = null;
  let turn2Started = null;
  let holdTurn3 = null;
  let turn3Started = null;
  const config = makeConfig({
    healthPort: 0,
    bot: { selfId: '10000' },
    onebot: { wsUrl: `ws://127.0.0.1:${mockPort}`, httpUrl: `http://127.0.0.1:${mockPort}` },
    access: { ownerIds: ['20001'], groupWhitelist: ['444'] },
    trigger: {
      burstDebounceMs: 0, cooldownMs: 0, followUpWindowMs: 120000, followUpDebounceMs: 1000,
      knownBotIds: ['20099'], ignoreBotIds: ['20098'],
    },
    groupProactive: { enabled: true, startupDelayMs: 5000, intervalMs: 60000, minHumanMessages: 1, maxMessageAgeMs: 180000, minGapAfterBotMs: 60000 },
    rateLimit: { minDelayMs: 0, maxDelayMs: 0 },
    presence: { enabled: false },
    webui: { enabled: false },
    qzoneDaily: { enabled: false },
    qzoneComments: { enabled: false },
    privateCatchup: { enabled: false },
    reminders: { enabled: false },
  });

  bridge = createBridge(config, {
    root: process.cwd(),
    dataDir,
    triggerClock: clock,
    groupProactiveClock: clock,
    brain: {
      policyHealth: () => ({ policyReady: true }),
      warmup() {},
      closeSession() {},
      stop: async () => {},
      async run(_tier, prompt) {
        prompts.push(prompt);
        if (prompts.length === 1) return { text: '直接回不重复引用', conversationId: 'conv-q' };
        if (prompts.length === 2) {
          turn2Started?.();
          await new Promise((r) => { holdTurn2 = r; });
          return { text: '[[REPLY_TO: 8803]]\n只隔两条不该引用', conversationId: 'conv-q' };
        }
        if (prompts.length === 3) {
          turn3Started?.();
          await new Promise((r) => { holdTurn3 = r; });
          return { text: '隔了三条自动引用', conversationId: 'conv-q' };
        }
        if (prompt.includes('盯群跟进观察期')) return { text: '[[NO_REPLY]]', conversationId: 'conv-q' };
        return { text: '[[REPLY_TO: 8805]]\n选定引用甲那条', conversationId: 'conv-q-pro' };
      },
    },
    log: { info() {}, warn() {}, error() {} },
  });
  await bridge.start();
  for (let i = 0; i < 80 && !bridge.health().onebot.ready; i++) await new Promise((r) => setTimeout(r, 15));

  const emitGroup = (msgId, userId, nickname, segments) => bridge.client.onEvent({
    post_type: 'message', message_type: 'group', group_id: 444,
    self_id: 10000, user_id: userId, message_id: msgId, time: Math.floor(clock.now() / 1000),
    sender: { nickname }, message: segments,
  });

  // 先让已知机器人和忽略机器人发过言，再由真人 @ 触发 -> 确认上下文绝不加载机器人画像
  emitGroup(8800, 20099, '机器人同伴', [{ type: 'text', data: { text: '我也说一句' } }]);
  emitGroup(8801, 20098, '忽略机器人', [{ type: 'text', data: { text: '忽略我' } }]);
  emitGroup(8802, 20011, '群友甲', [{ type: 'at', data: { qq: '10000' } }, { type: 'text', data: { text: '在吗' } }]);
  clock.advance(0);
  for (let i = 0; i < 80 && sends.length < 1; i++) await new Promise((r) => setTimeout(r, 15));
  assert.equal(sends.length, 1);
  // 无人插队 -> 不带冗余 reply 段
  assert.deepEqual(sends[0].message, [{ type: 'text', data: { text: '直接回不重复引用' } }]);
  const body1 = JSON.parse(prompts[0].split('\n').at(-1));
  assert.equal(body1.users['20011'], '- 喜好：爱喝乌龙茶');
  assert.equal(body1.users['20099'], undefined);
  assert.equal(body1.users['20098'], undefined);

  // 第 2 轮：只隔了 2 条新消息 -> 即使模型写了 [[REPLY_TO]] 也不带引用，避免占屏
  const waitTurn2 = new Promise((r) => { turn2Started = r; });
  emitGroup(8803, 20011, '群友甲', [{ type: 'at', data: { qq: '10000' } }, { type: 'text', data: { text: '问你个事' } }]);
  clock.advance(0);
  await waitTurn2;
  emitGroup(8804, 20012, '群友乙', [{ type: 'text', data: { text: '插一句' } }]);
  emitGroup(88040, 20013, '群友丙', [{ type: 'text', data: { text: '再插一句' } }]);
  holdTurn2();
  for (let i = 0; i < 80 && sends.length < 2; i++) await new Promise((r) => setTimeout(r, 15));
  assert.equal(sends.length, 2);
  assert.deepEqual(sends[1].message, [{ type: 'text', data: { text: '只隔两条不该引用' } }]);

  // 第 3 轮：隔了 3 条新消息 -> 发送时自动补上对 #88042 的 QQ 引用
  const waitTurn3 = new Promise((r) => { turn3Started = r; });
  emitGroup(88042, 20011, '群友甲', [{ type: 'at', data: { qq: '10000' } }, { type: 'text', data: { text: '这个要隔好几条' } }]);
  clock.advance(0);
  await waitTurn3;
  emitGroup(88043, 20012, '群友乙', [{ type: 'text', data: { text: '新话题1' } }]);
  emitGroup(88044, 20013, '群友丙', [{ type: 'text', data: { text: '新话题2' } }]);
  emitGroup(88045, 20012, '群友乙', [{ type: 'text', data: { text: '新话题3' } }]);
  holdTurn3();
  for (let i = 0; i < 80 && sends.length < 3; i++) await new Promise((r) => setTimeout(r, 15));
  assert.equal(sends.length, 3);
  assert.deepEqual(sends[2].message, [
    { type: 'reply', data: { id: '88042' } },
    { type: 'text', data: { text: '隔了三条自动引用' } },
  ]);
  assert.equal(bridge.store.byMid('group:444', '9903')?.reply_to_mid, '88042');

  // 跟进提示词动态反映 2 分钟配置且防单字感叹对号入座
  clock.advance(500);
  emitGroup(88046, 20011, '群友甲', [{ type: 'text', data: { text: '魔' } }]);
  clock.advance(1100);
  for (let i = 0; i < 80 && prompts.length < 4; i++) await new Promise((r) => setTimeout(r, 15));
  assert.match(prompts[3], /盯群跟进观察期（当前 2 分钟）/u);
  assert.match(prompts[3], /单字感叹/u);

  // 先过首次启动巡视（仍在 60s 冷却内）再让 2 分钟跟进窗和旧单字消息自然过期，随后发多人消息（#8805 后隔 3 条）触发巡视
  clock.advance(5000);
  for (let i = 0; i < 40 && !bridge.health().groupProactive.lastScanAt; i++) await new Promise((r) => setTimeout(r, 10));
  const firstScanAt = bridge.health().groupProactive.lastScanAt;
  clock.advance(185000);
  for (let i = 0; i < 40 && bridge.health().groupProactive.lastScanAt === firstScanAt; i++) await new Promise((r) => setTimeout(r, 10));
  emitGroup(8805, 20011, '群友甲', [{ type: 'text', data: { text: '刚才排位打了个 35 杀' } }]);
  emitGroup(8806, 20012, '群友乙', [{ type: 'text', data: { text: '晚上吃火锅吧' } }]);
  emitGroup(8807, 20013, '群友丙', [{ type: 'text', data: { text: '好呀去哪家' } }]);
  emitGroup(8808, 20012, '群友乙', [{ type: 'text', data: { text: '楼下那家就行' } }]);
  clock.advance(60000);
  for (let i = 0; i < 80 && sends.length < 4; i++) await new Promise((r) => setTimeout(r, 15));
  assert.equal(sends.length, 4);
  assert.deepEqual(sends[3].message, [
    { type: 'reply', data: { id: '8805' } },
    { type: 'text', data: { text: '选定引用甲那条' } },
  ]);
  assert.match(prompts[4], /默认安静潜水、宁缺毋滥/u);
  assert.match(prompts[4], /\[\[REPLY_TO: 消息编号\]\]/u);
});
