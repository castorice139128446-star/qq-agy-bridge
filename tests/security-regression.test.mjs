import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { blockedHost, makeConfig } from '../src/config.js';
import { readablePage } from '../src/media.js';
import { withPublicResponse } from '../src/media-download.js';
import { buildFallbackContent, replyBubbles } from '../src/brain/agy.js';
import { parseLearningDirectives, parseReactDirective, stripReplyDirectives } from '../src/directives.js';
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
