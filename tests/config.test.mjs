import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { blockedHost, isLoopback, isQqId, loadConfig, makeConfig, makeLogger, makeRedactor } from '../src/config.js';

function tempDir(t, prefix = 'qq-config-test-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

test('isQqId、isLoopback 与 blockedHost 基础与边界判定', () => {
  for (const ok of ['1', '10001', '99999999999999999999']) assert.equal(isQqId(ok), true);
  for (const bad of ['', '0', '01234', '-1', '123a', ' 123', '1'.repeat(21), 12345, null, undefined]) {
    assert.equal(isQqId(bad), false);
  }

  for (const ok of ['localhost', '127.0.0.1', '[::1]']) assert.equal(isLoopback(ok), true);
  for (const bad of ['LOCALHOST', '127.0.0.2', '::1', '0.0.0.0', 'example.com', '']) {
    assert.equal(isLoopback(bad), false);
  }

  assert.equal(blockedHost('example.com', ''), false);
  assert.equal(blockedHost('', 'example.com'), false);
  assert.equal(blockedHost(null, 'example.com'), false);
  assert.equal(blockedHost('Example.COM', ' a.test , example.com '), true);
  assert.equal(blockedHost('sub.example.com', 'example.com'), false);
  // IPv4-mapped IPv6 matching
  assert.equal(blockedHost('[::ffff:7f00:1]', '127.0.0.1'), true);
  assert.equal(blockedHost('[::ffff:c0a8:101]', '192.168.1.1'), true);
  assert.equal(blockedHost('[::ffff:c0a8:102]', '192.168.1.1'), false);
  assert.equal(blockedHost('999.0.0.1', '999.0.0.1'), true);
  // Host with port or path parsed via URL fallback
  assert.equal(blockedHost('proxy.internal', 'proxy.internal:8080'), true);
  assert.equal(blockedHost('[::1]', '[::1]:3000'), true);
  assert.equal(blockedHost('not-matching', 'invalid host with spaces'), false);
});

test('blockedHost 与 makeConfig 读取 QQ_AGY_BLOCKED_HOSTS 环境变量并能安全恢复', (t) => {
  const prev = process.env.QQ_AGY_BLOCKED_HOSTS;
  t.after(() => {
    if (prev === undefined) delete process.env.QQ_AGY_BLOCKED_HOSTS;
    else process.env.QQ_AGY_BLOCKED_HOSTS = prev;
  });

  process.env.QQ_AGY_BLOCKED_HOSTS = 'blocked.example, 127.0.0.1';
  assert.equal(blockedHost('blocked.example'), true);
  assert.equal(blockedHost('[::ffff:7f00:1]'), true);
  assert.equal(blockedHost('allowed.example'), false);
  assert.throws(
    () => makeConfig({ onebot: { wsUrl: 'ws://127.0.0.1:3001' } }),
    /onebot\.wsUrl/u,
  );
  assert.throws(
    () => makeConfig({ onebot: { wsUrl: 'ws://localhost:3001', httpUrl: 'http://127.0.0.1:3000' } }),
    /onebot\.httpUrl/u,
  );
  assert.throws(
    () => makeConfig({
      onebot: { wsUrl: 'ws://localhost:3001', httpUrl: 'http://localhost:3000' },
      agyOps: { url: 'http://localhost:3212' },
      brain: { openaiFallback: { enabled: true, baseUrl: 'https://blocked.example/v1', apiKey: 'k', model: 'm' } },
    }),
    /brain\.openaiFallback\.baseUrl/u,
  );
});

test('makeConfig 默认值、注释字段剥离、数组去重修剪与未知/类型错误校验', () => {
  const cfg = makeConfig();
  assert.equal(cfg.bot.name, '小星');
  assert.deepEqual(cfg.bot.aliases, ['小星', '星宝']);
  assert.equal(cfg.healthPort, 3199);
  assert.equal(Object.hasOwn(cfg, '_comment'), false);
  assert.equal(Object.hasOwn(cfg, '_healthPortComment'), false);
  assert.equal(Object.hasOwn(cfg.bot, '_comment'), false);

  // Underscore keys in overrides are ignored, string arrays trimmed and deduplicated
  const merged = makeConfig({
    _note: 'custom comment',
    bot: { _comment: 'ignored', aliases: [' 星宝 ', '小星', '星宝', '星星'] },
    trigger: { keywords: ['  你好 ', '你好'] },
  });
  assert.equal(Object.hasOwn(merged, '_note'), false);
  assert.deepEqual(merged.bot.aliases, ['星宝', '小星', '星星']);
  assert.deepEqual(merged.trigger.keywords, ['你好']);

  // Non-object root or section
  for (const bad of [null, [], 'str', 42]) assert.throws(() => makeConfig(bad), /必须是对象/u);
  assert.throws(() => makeConfig({ bot: [] }), /config\.bot 必须是对象/u);
  assert.throws(() => makeConfig({ bot: null }), /config\.bot 必须是对象/u);

  // Unknown non-underscore key
  assert.throws(() => makeConfig({ unknownTopLevel: true }), /未知配置项 config\.unknownTopLevel/u);
  assert.throws(() => makeConfig({ bot: { unknownNested: 1 } }), /未知配置项 config\.bot\.unknownNested/u);

  // Array validation
  for (const badArr of ['not-array', [''], ['   '], [123], ['ok', '']]) {
    assert.throws(() => makeConfig({ bot: { aliases: badArr } }), /config\.bot\.aliases 必须为非空字符串的数组/u);
  }

  // Primitive type mismatch
  assert.throws(() => makeConfig({ healthPort: '3199' }), /config\.healthPort 的类型应为 number/u);
  assert.throws(() => makeConfig({ webui: { enabled: 'yes' } }), /布尔值/u);
  assert.throws(() => makeConfig({ bot: { name: 123 } }), /config\.bot\.name 的类型应为 string/u);
});

test('makeConfig 校验核心 bot/access/onebot/brain/openaiFallback/relay 字段', () => {
  // bot & brain prefix/selfId
  assert.throws(() => makeConfig({ bot: { name: '   ' } }));
  assert.throws(() => makeConfig({ brain: { agyBin: '  ' } }));
  for (const badPrefix of ['pro', '/', '/pro/sub', '/pro test', '']) {
    assert.throws(() => makeConfig({ brain: { deep: { triggerPrefix: badPrefix } } }));
  }
  assert.equal(makeConfig({ brain: { deep: { triggerPrefix: '/深度' } } }).brain.deep.triggerPrefix, '/深度');
  assert.equal(makeConfig({ bot: { selfId: '123456' } }).bot.selfId, '123456');
  assert.throws(() => makeConfig({ bot: { selfId: '0123' } }), /bot\.selfId/u);

  // access & trigger QQ IDs
  for (const key of ['ownerIds', 'groupWhitelist', 'privateWhitelist']) {
    assert.throws(() => makeConfig({ access: { [key]: ['0123'] } }), new RegExp(`access\\.${key}`, 'u'));
  }
  for (const key of ['ignoreBotIds', 'knownBotIds']) {
    assert.throws(() => makeConfig({ trigger: { [key]: ['abc'] } }), new RegExp(`trigger\\.${key}`, 'u'));
  }

  // onebot endpoints: loopback & protocol enforcement
  assert.equal(makeConfig({ onebot: { wsUrl: 'wss://[::1]:3001', httpUrl: 'https://localhost:3000' } }).onebot.wsUrl, 'wss://[::1]:3001');
  for (const badWs of ['not-a-url', 'http://127.0.0.1:3001', 'ws://example.com:3001', 'ws://u:p@127.0.0.1:3001', 'ws://127.0.0.1:3001/#frag']) {
    assert.throws(() => makeConfig({ onebot: { wsUrl: badWs } }), /onebot\.wsUrl/u);
  }
  for (const badHttp of ['ws://127.0.0.1:3000', 'http://192.168.1.2:3000', 'http://user@localhost:3000']) {
    assert.throws(() => makeConfig({ onebot: { httpUrl: badHttp } }), /onebot\.httpUrl/u);
  }

  // agyOps validation
  assert.equal(makeConfig({ agyOps: { enabled: true, url: 'http://[::1]:3212', token: 'ok_tok-1', timeoutMs: 1000 } }).agyOps.enabled, true);
  assert.throws(() => makeConfig({ agyOps: { enabled: true, token: '' } }), /agyOps\.token/u);
  assert.throws(() => makeConfig({ agyOps: { enabled: true, token: 'bad token' } }), /agyOps\.token/u);
  assert.throws(() => makeConfig({ agyOps: { url: 'https://127.0.0.1:3212' } }), /agyOps\.url/u);
  assert.throws(() => makeConfig({ agyOps: { timeoutMs: 999 } }), /agyOps\.timeoutMs/u);

  // brain workers & tiers
  assert.throws(() => makeConfig({ brain: { maxWorkers: 2, maxIdleWorkers: 3 } }), /brain\.maxIdleWorkers/u);
  assert.equal(makeConfig({ brain: { maxWorkers: 4, maxIdleWorkers: 4 } }).brain.maxIdleWorkers, 4);
  for (const tier of ['chat', 'deep', 'summarizer']) {
    assert.throws(() => makeConfig({ brain: { [tier]: { model: '  ' } } }));
    assert.throws(() => makeConfig({ brain: { [tier]: { effort: 'ultra' } } }));
    assert.throws(() => makeConfig({ brain: { [tier]: { timeoutMs: 0 } } }));
    assert.throws(() => makeConfig({ brain: { [tier]: { timeoutMs: 300001 } } }));
  }
  assert.throws(() => makeConfig({ brain: { chat: { sandbox: false } } }), /沙箱/u);
  assert.throws(() => makeConfig({ brain: { deep: { sandbox: false } } }), /沙箱/u);

  // openaiFallback
  assert.equal(
    makeConfig({ brain: { openaiFallback: { enabled: true, baseUrl: 'http://127.0.0.1:8080/v1', apiKey: 'sk-1', model: 'gpt' } } }).brain.openaiFallback.enabled,
    true,
  );
  assert.equal(
    makeConfig({ brain: { openaiFallback: { enabled: true, baseUrl: 'https://api.example.com/v1', apiKey: 'sk-1', model: 'gpt' } } }).brain.openaiFallback.enabled,
    true,
  );
  for (const badFb of [
    { enabled: true, baseUrl: 'http://api.example.com/v1', apiKey: 'sk-1', model: 'gpt' },
    { enabled: true, baseUrl: 'https://api.example.com/v1?a=1', apiKey: 'sk-1', model: 'gpt' },
    { enabled: true, baseUrl: 'https://api.example.com/v1', apiKey: '  ', model: 'gpt' },
    { enabled: true, baseUrl: 'https://api.example.com/v1', apiKey: 'sk-1', model: '  ' },
    { enabled: true, baseUrl: 'ftp://api.example.com/v1', apiKey: 'sk-1', model: 'gpt' },
  ]) {
    assert.throws(() => makeConfig({ brain: { openaiFallback: badFb } }));
  }

  // imageGen.relay & codex.bin
  assert.throws(() => makeConfig({ imageGen: { codex: { bin: ' ' } } }), /imageGen\.codex\.bin/u);
  assert.equal(
    makeConfig({ imageGen: { relay: { baseUrl: 'https://relay.example/v1', apiKey: 'key_123', model: 'img' } } }).imageGen.relay.baseUrl,
    'https://relay.example/v1',
  );
  for (const badRelay of [
    { baseUrl: 'http://127.0.0.1:8000', apiKey: 'key_123', model: 'img' },
    { baseUrl: 'https://relay.example/v1?x=1', apiKey: 'key_123', model: 'img' },
    { baseUrl: 'https://relay.example/v1', apiKey: 'bad key', model: 'img' },
    { baseUrl: 'https://relay.example/v1', apiKey: '', model: 'img' },
    { baseUrl: '', apiKey: 'key_only', model: 'img' },
    { baseUrl: 'https://relay.example/v1', apiKey: 'key_123', model: '  ' },
  ]) {
    assert.throws(() => makeConfig({ imageGen: { relay: badRelay } }));
  }
});

test('makeConfig 校验各子模块数值范围、关系及 qzoneDaily.topics 限制', () => {
  // rateLimit relation and bounds
  assert.throws(() => makeConfig({ rateLimit: { minDelayMs: 4000, maxDelayMs: 3000 } }), /minDelayMs/u);
  assert.equal(makeConfig({ rateLimit: { minDelayMs: 0, maxDelayMs: 0 } }).rateLimit.minDelayMs, 0);

  // Representative integer boundary tests across sections
  const invalidCases = [
    { trigger: { maxBotTurns: -1 } },
    { trigger: { maxBotTurns: 21 } },
    { trigger: { followUpMaxChecks: 0 } },
    { trigger: { burstDebounceMs: 1.5 } },
    { qqActions: { maxReadSteps: 5 } },
    { qqActions: { maxSendsPerTurn: 0 } },
    { qqActions: { historyCount: 21 } },
    { groupProactive: { intervalMs: 59999 } },
    { groupProactive: { minHumanMessages: 0 } },
    { groupProactive: { maxGroupsPerScan: 21 } },
    { memory: { freshTailCount: 0 } },
    { memory: { recallTopK: 11 } },
    { memory: { maxUserProfileBytes: 16001 } },
    { healthPort: -1 },
    { healthPort: 65536 },
    { presence: { onlineStatus: -1 } },
    { presence: { batteryStatus: 0x100000000 } },
    { privateCatchup: { maxAgeMs: 59999 } },
    { privateCatchup: { maxFriends: 501 } },
    { replyStyle: { casualMaxChars: 0 } },
    { repeatChain: { minCount: 1 } },
    { repeatChain: { windowMs: 0 } },
    { groupWelcome: { batchWindowMs: 60001 } },
    { longForward: { minLines: 0 } },
    { fileTransfer: { maxFileBytes: 1048575 } },
    { fileTransfer: { maxDiskBytes: 10485759 } },
    { fileTransfer: { retentionHours: 169 } },
    { fileTransfer: { maxQueued: 17 } },
    { qzoneDaily: { hour: 24 } },
    { qzoneDaily: { minute: 60 } },
    { qzoneComments: { maxLikesPerRun: -1 } },
    { qzoneComments: { maxFriendPostAgeMs: 3599999 } },
    { stickers: { maxCount: 301 } },
    { stickers: { maxCatalogInPrompt: 201 } },
    { imageSearch: { maxCountPerTurn: 7 } },
    { imageSearch: { timeoutMs: 2999 } },
    { imageGen: { maxQueued: 33 } },
    { imageGen: { codex: { cooldownMs: 0 } } },
    { imageGen: { relay: { downloadTimeoutMs: 900001 } } },
  ];
  for (const overrides of invalidCases) {
    assert.throws(() => makeConfig(overrides), `应拒绝非法配置: ${JSON.stringify(overrides)}`);
  }

  // qzoneDaily.topics count, emoji-aware codepoint length, control chars
  const thirtyEmoji = '🌟'.repeat(30);
  assert.deepEqual(makeConfig({ qzoneDaily: { topics: [thirtyEmoji] } }).qzoneDaily.topics, [thirtyEmoji]);
  assert.throws(() => makeConfig({ qzoneDaily: { topics: ['🌟'.repeat(31)] } }), /qzoneDaily\.topics/u);
  assert.throws(
    () => makeConfig({ qzoneDaily: { topics: Array.from({ length: 21 }, (_, i) => `t${i}`) } }),
    /qzoneDaily\.topics/u,
  );
  for (const badTopic of ['line1\nline2', 'tab\there', 'sep\u2028end', 'sep\u2029end', 'del\x7f']) {
    assert.throws(() => makeConfig({ qzoneDaily: { topics: [badTopic] } }), /qzoneDaily\.topics/u);
  }
});

test('loadConfig 读取配置、剥离 UTF-8 BOM、处理缺失与语法错误', (t) => {
  const dir = tempDir(t);
  assert.throws(() => loadConfig(dir), /缺少 config\.json/u);

  writeFileSync(join(dir, 'config.json'), '{ bad json', 'utf8');
  assert.throws(() => loadConfig(dir), /config\.json 格式无效/u);

  // UTF-8 BOM + partial override
  writeFileSync(join(dir, 'config.json'), '\uFEFF' + JSON.stringify({ bot: { name: '测试星' }, healthPort: 0 }), 'utf8');
  const loaded = loadConfig(dir);
  assert.equal(loaded.bot.name, '测试星');
  assert.equal(loaded.healthPort, 0);

  // Non-ENOENT error (directory instead of file) rethrows native error
  const badRoot = tempDir(t);
  mkdirSync(join(badRoot, 'config.json'));
  assert.throws(() => loadConfig(badRoot), (err) => err && err.code !== 'ENOENT');
});

test('makeRedactor 脱敏所有密钥、URL 查询密钥、编码变体、正则字符与重叠子串', () => {
  const clean = makeRedactor(makeConfig());
  assert.equal(clean('no secrets here'), 'no secrets here');

  const config = makeConfig({
    onebot: {
      wsUrl: 'ws://127.0.0.1:3001/?access_token=ws+tok/1&other=visible',
      httpUrl: 'http://127.0.0.1:3000/?api_key=http.key*2&secret=sec%20val',
      accessToken: 'abc',
      httpToken: 'abcdef+ghi',
    },
    brain: {
      openaiFallback: { enabled: true, baseUrl: 'https://api.example.com/v1', apiKey: 'sk-a b/c', model: 'm' },
    },
    imageGen: {
      relay: { baseUrl: 'https://relay.example.com/v1', apiKey: 'rel$1(2)', model: 'img' },
    },
    agyOps: { enabled: true, token: 'ops^token[0]' },
  });
  const redact = makeRedactor(config);
  const input = [
    'longer=abcdef+ghi',
    'shorter=abc',
    'encoded=' + encodeURIComponent('sk-a b/c'),
    'form=' + new URLSearchParams({ t: 'sk-a b/c' }).toString().slice(2),
    'ws=' + 'ws tok/1',
    'httpKey=http.key*2',
    'sec=' + encodeURIComponent('sec val'),
    'relay=rel$1(2)',
    'ops=ops^token[0]',
    'keep=visible',
  ].join(' ');
  const out = redact(input);
  assert.equal(
    out,
    'longer=[REDACTED] shorter=[REDACTED] encoded=[REDACTED] form=[REDACTED] ws=[REDACTED] httpKey=[REDACTED] sec=[REDACTED] relay=[REDACTED] ops=[REDACTED] keep=visible',
  );
});

test('makeLogger 脱敏输出、按上海日期落盘、折叠换行、清理过期日志且忽略落盘失败', (t) => {
  const logDir = tempDir(t, 'qq-logger-test-');
  const consoleOut = { info: [], warn: [], error: [] };
  const output = {
    info: (s) => consoleOut.info.push(s),
    warn: (s) => consoleOut.warn.push(s),
    error: (s) => consoleOut.error.push(s),
  };
  let nowMs = Date.parse('2026-12-20T01:02:03+08:00');
  const config = makeConfig({ onebot: { accessToken: 'top-secret-42' } });

  // Seed old/boundary/unrelated files before first log call
  writeFileSync(join(logDir, 'bridge-2026-12-12.log'), 'expired\n', 'utf8'); // < 2026-12-13 cutoff
  writeFileSync(join(logDir, 'bridge-2026-12-13.log'), 'boundary\n', 'utf8'); // === cutoff, kept
  writeFileSync(join(logDir, 'other-2020-01-01.log'), 'keep\n', 'utf8');
  mkdirSync(join(logDir, 'bridge-2020-01-01.log')); // directory with matching name, must not delete

  const log = makeLogger(config, output, { logDir, now: () => nowMs });
  log.info('hello', 'top-secret-42\nline2\u2028line3');
  log.warn(new Error('boom top-secret-42'));
  log.error('err', 500);

  assert.deepEqual(consoleOut.info, ['hello [REDACTED]\nline2\u2028line3']);
  assert.deepEqual(consoleOut.warn, ['boom [REDACTED]']);
  assert.deepEqual(consoleOut.error, ['err 500']);

  const day1File = readFileSync(join(logDir, 'bridge-2026-12-20.log'), 'utf8');
  assert.equal(
    day1File,
    '[2026-12-20 01:02:03] [INFO] hello [REDACTED] line2 line3\n'
    + '[2026-12-20 01:02:03] [WARN] boom [REDACTED]\n'
    + '[2026-12-20 01:02:03] [ERROR] err 500\n',
  );

  let files = readdirSync(logDir).sort();
  assert.equal(files.includes('bridge-2026-12-12.log'), false);
  assert.equal(files.includes('bridge-2026-12-13.log'), true);
  assert.equal(files.includes('other-2020-01-01.log'), true);
  assert.equal(files.includes('bridge-2020-01-01.log'), true);

  // Advance date by 1 day -> cutoff becomes 2026-12-14 -> 2026-12-13 gets swept
  nowMs = Date.parse('2026-12-21T00:05:00+08:00');
  log.info('next day');
  files = readdirSync(logDir).sort();
  assert.equal(files.includes('bridge-2026-12-13.log'), false);
  assert.equal(files.includes('bridge-2026-12-21.log'), true);

  // Unwritable logDir (file path where dir is expected) never breaks console output
  const blockingFile = join(logDir, 'not-a-dir');
  writeFileSync(blockingFile, 'x', 'utf8');
  const resilient = makeLogger(config, output, { logDir: join(blockingFile, 'sub'), now: () => nowMs });
  resilient.info('still logs', 'top-secret-42');
  assert.equal(consoleOut.info.at(-1), 'still logs [REDACTED]');
});
