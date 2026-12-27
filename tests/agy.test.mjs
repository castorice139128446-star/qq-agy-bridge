import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AgyBrain, buildFallbackContent, prepareAgyProfile, pruneAgyCliLogs, resolveAgy } from '../src/brain/agy.js';
import { makeConfig } from '../src/config.js';

function temporaryHome(t) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'qq-agy-platform-')));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 3 }));
  return home;
}

test('Linux 依次查找 PATH、用户本地目录和 agy 安装目录，Windows 保留原位置', (t) => {
  const home = temporaryHome(t);
  const options = { platform: 'linux', env: { HOME: home, PATH: join(home, 'bin') } };
  for (const dir of [join(home, '.agy', 'bin'), join(home, '.local', 'bin'), options.env.PATH]) {
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'agy');
    writeFileSync(file, '', { mode: 0o755 });
    assert.equal(resolveAgy('agy', home, options), file);
  }
  const win = join(home, 'agy', 'bin');
  mkdirSync(win, { recursive: true });
  writeFileSync(join(win, 'agy.exe'), '');
  assert.equal(resolveAgy('agy', home, { platform: 'win32', env: { LOCALAPPDATA: home } }), join(win, 'agy.exe'));
});

test('Linux agy 隔离 HOME 与 XDG，只透传安全的代理例外列表', (t) => {
  const home = temporaryHome(t);
  const source = { HOME: home, XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home, XDG_DATA_HOME: home,
    NO_PROXY: 'localhost,127.0.0.1,::1,.example.org', no_proxy: '10.0.0.0/8, fd00::/8',
    http_proxy: 'http://127.0.0.1:8080', https_proxy: 'https://example.org' };
  const { env } = prepareAgyProfile(home, { platform: 'linux', env: source });
  const profile = join(home, 'agy-profile');
  assert.equal(env.HOME, profile);
  assert.equal(realpathSync(env.XDG_CONFIG_HOME), join(profile, '.config'));
  assert.equal(realpathSync(env.XDG_DATA_HOME), join(profile, '.local', 'share'));
  assert.equal(realpathSync(env.XDG_CACHE_HOME), join(profile, '.cache'));
  for (const key of ['no_proxy', 'NO_PROXY', 'http_proxy']) assert.equal(env[key], source[key]);
  assert.equal(env.https_proxy, undefined);
  const windows = prepareAgyProfile(home, { platform: 'win32', env: source }).env;
  assert.equal(windows.USERPROFILE, profile);
  assert.equal(windows.XDG_CONFIG_HOME, undefined);
  for (const value of ['a\nb', 'a\tb', 'https://example.org', 'user@host', '10.0.0.1/33', '::1/129', 'a,'.repeat(512) + 'b']) {
    const isolated = prepareAgyProfile(home, { platform: 'linux', env: { NO_PROXY: value, no_proxy: value } }).env;
    assert.equal(isolated.NO_PROXY, undefined);
    assert.equal(isolated.no_proxy, undefined);
  }
});

test('Linux XDG 拒绝经 .local 重定向到隔离目录之外', (t) => {
  const home = temporaryHome(t);
  const profile = join(home, 'agy-profile');
  const outside = join(home, 'outside');
  mkdirSync(profile);
  mkdirSync(outside);
  symlinkSync(outside, join(profile, '.local'), 'junction');
  assert.throws(() => prepareAgyProfile(home, { platform: 'linux', env: {} }), /必须是 data 内的实际目录/u);
});

function fixture(t, policyRunner, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'qq-policy-test-'));
  const brain = new AgyBrain(makeConfig().brain, dir, {
    launch: { bin: process.execPath }, policyRunner, ...options,
    request: () => assert.fail('权限检查不能触发模型请求'),
  });
  t.after(async () => {
    await brain.stop();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  return brain;
}

function confirmed(env) {
  const source = join(env.USERPROFILE, '.gemini', 'config', 'hooks.json');
  const [[name, settings]] = Object.entries(JSON.parse(readFileSync(source, 'utf8')));
  const [{ matcher, hooks: [{ command, type }] }] = settings.PreToolUse;
  const actions = [{ event: 'PreToolUse', matcher, command, type }];
  const hooks = [{ name, source, enabled: true, actions }];
  return { code: 0, stdout: JSON.stringify({ command: { data: { hooks } } }) };
}

for (const [code, result] of [
  ['TIMEOUT', () => { throw new DOMException('模拟超时', 'TimeoutError'); }],
  ['SPAWN_FAILED', () => { throw Object.assign(new Error('模拟启动失败'), { code: 'ENOENT' }); }],
  ['INVALID_JSON', () => ({ code: 0, stdout: '原始输出禁止外泄' })],
  ['HOOK_MISMATCH', () => ({ code: 0, stdout: '{"command":{"data":{"hooks":[]}}}' })],
]) {
  test('预热失败安全分类与重试次数 ' + code, async (t) => {
    const timeouts = [];
    const brain = fixture(t, (_bin, _args, { timeout }) => {
      timeouts.push(timeout);
      return result();
    });
    assert.deepEqual(brain.policyHealth(), { policyReady: false, lastPolicyCheckAt: null, lastPolicyError: null });
    const first = brain.warmup();
    assert.equal(brain.warmup(), first);
    await assert.rejects(first, (error) => {
      assert.equal(error.code, code);
      assert.equal(error.safety, true);
      assert.doesNotMatch(error.message, /原始输出|模拟/u);
      return true;
    });
    assert.deepEqual(timeouts, ['TIMEOUT', 'SPAWN_FAILED'].includes(code) ? [20000, 20000] : [20000]);
    const state = brain.policyHealth();
    assert.equal(state.policyReady, false);
    assert.equal(state.lastPolicyError, code);
    assert.equal(new Date(state.lastPolicyCheckAt).toISOString(), state.lastPolicyCheckAt);
  });
}

test('预热第二次通过完整 Hook 校验，清除错误并复用结果', async (t) => {
  const timeouts = [];
  const brain = fixture(t, (_bin, _args, { timeout, env }) => {
    timeouts.push(timeout);
    if (timeouts.length === 1) throw Object.assign(new Error(), { code: 'TIMEOUT' });
    return confirmed(env);
  }, { policyTimeoutMs: 50 });
  await brain.warmup();
  await brain.warmup();
  assert.deepEqual(timeouts, [50, 50]);
  assert.equal(brain.policyHealth().policyReady, true);
  assert.equal(brain.policyHealth().lastPolicyError, null);
});

test('真实计时器终止超时的本地 Mock 子进程，直接检查仅执行一次', async (t) => {
  const brain = fixture(t, undefined, {
    policyTimeoutMs: 45, launch: { bin: process.execPath, prefixArgs: ['-e', 'setInterval(()=>{}, 5000)', '--'] },
  });
  await assert.rejects(brain.verifyPolicy(), { code: 'TIMEOUT', safety: true });
  assert.equal(brain.policyHealth().lastPolicyError, 'TIMEOUT');
});

test('精简代理只自动升级两版完整的历史定义，手动修改仍然拒绝', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'qq-agent-upgrade-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  prepareAgyProfile(dir);
  const path = join(dir, 'agy-profile', '.gemini', 'config', 'agents', 'qq-bridge-chat.md');
  const lean = readFileSync(path, 'utf8');
  assert.match(lean, /tools: \[search_web, view_file\]/u);
  assert.match(lean, /excludeDefaultComponents: true\ninheritCustomizations: false/u);
  const previous = lean.replace('excludeDefaultComponents: true\ninheritCustomizations: false', 'inheritCustomizations: true');
  const first = previous.replace('QQ chat with read-only web search and media.', 'Text-only QQ chat and memory summarization.')
    .replace('tools: [search_web, view_file]', 'tools: [send_message]')
    .replace(/For QQ replies,.*$/mu, 'Do not invoke any tools.');
  for (const legacy of [previous, first]) {
    writeFileSync(path, legacy);
    prepareAgyProfile(dir);
    assert.equal(readFileSync(path, 'utf8'), lean);
  }
  writeFileSync(path, previous + '# modified');
  assert.throws(() => prepareAgyProfile(dir), /agy 代理定义或规则文件不匹配/u);
});

test('2C4G 池默认值和边界，空闲上限不能超过总数', () => {
  const { maxWorkers, maxIdleWorkers, idleMs, queueTimeoutMs } = makeConfig().brain;
  assert.deepEqual([maxWorkers, maxIdleWorkers, idleMs, queueTimeoutMs], [2, 1, 300000, 45000]);
  for (const [key, bad] of Object.entries({ maxWorkers: [0, 9], maxIdleWorkers: [-1, 3],
    idleMs: [9999, 3600001], queueTimeoutMs: [999, 300001] })) {
    for (const value of [...bad, 1.5]) assert.throws(() => makeConfig({ brain: { [key]: value } }), new RegExp(key));
  }
});

test('AGY_PROXY_URL 仅传给隔离环境并覆盖旧代理，禁止被封主机和控制字符', (t) => {
  const home = temporaryHome(t);
  for (const value of ['http://127.0.0.1:1234', 'https://example.org', 'socks5://user:pass@example.org:8888', 'socks5h://proxy:7890']) {
    const source = { AGY_PROXY_URL: ' ' + value + ' ', http_proxy: 'http://localhost', no_proxy: '*' };
    const { env } = prepareAgyProfile(home, { env: source });
    for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY']) assert.equal(env[name], value);
    assert.equal(env.NO_PROXY, '127.0.0.1,localhost,::1');
    for (const name of ['http_proxy', 'no_proxy', 'AGY_PROXY_URL']) assert.equal(env[name], undefined);
    assert.equal(source.HTTP_PROXY, undefined);
  }
  for (const value of ['http://203.0.113.10', 'socks5://[::ffff:cb00:710a]', 'https://bad\nhost', 'ftp://foo', 'invalid']) {
    assert.throws(() => prepareAgyProfile(home, { env: { AGY_PROXY_URL: value, QQ_AGY_BLOCKED_HOSTS: '203.0.113.10' } }), /AGY_PROXY_URL/u);
  }
});

test('pruneAgyCliLogs 清理超过七天的旧 CLI 日志并保留近期与其他文件', (t) => {
  const home = temporaryHome(t);
  const profile = join(home, 'agy-profile');
  const logDir = join(profile, '.gemini', 'antigravity-cli', 'log');
  mkdirSync(logDir, { recursive: true });
  const now = Date.parse('2026-12-25T12:00:00Z');
  const oldLog = join(logDir, 'cli-20261210_010203.log');
  const freshLog = join(logDir, 'cli-20261224_010203.log');
  const other = join(logDir, 'keep.txt');
  for (const file of [oldLog, freshLog, other]) writeFileSync(file, 'x');
  utimesSync(oldLog, (now - 8 * 86400000) / 1000, (now - 8 * 86400000) / 1000);
  utimesSync(other, (now - 8 * 86400000) / 1000, (now - 8 * 86400000) / 1000);
  utimesSync(freshLog, (now - 86400000) / 1000, (now - 86400000) / 1000);
  assert.equal(pruneAgyCliLogs(profile, { now }), 1);
  assert.equal(existsSync(oldLog), false);
  assert.equal(existsSync(freshLog), true);
  assert.equal(existsSync(other), true);
});

test('备用模型对 Gemini 3/4 思考模型聊天档传 low 思考强度，遇 503 自动重试并记录安全诊断', async (t) => {
  const bodies = [];
  const warns = [];
  let calls = 0;
  const dir = temporaryHome(t);
  const settings = makeConfig({ brain: { openaiFallback: {
    enabled: true, baseUrl: 'http://127.0.0.1:65535/v1', apiKey: 'secret-key-xyz', model: 'gemini-3-flash-preview',
  } } }).brain;
  const brain = new AgyBrain(settings, dir, {
    launch: { bin: process.execPath },
    log: { warn: (msg) => warns.push(msg), info() {} },
    request: async (_, options) => {
      bodies.push(JSON.parse(options.body));
      calls++;
      if (calls === 1) return new Response('overload', { status: 503 });
      if (calls === 2) return Response.json({ choices: [{ finish_reason: 'stop', message: { content: '稳住了' } }] });
      return new Response('still down', { status: 503 });
    },
  });
  t.after(() => brain.stop());
  const ok = await brain.fallback('hi', 5000, brain.abort.signal, false, 'chat');
  assert.equal(ok.text, '稳住了');
  assert.equal(bodies.length, 2);
  assert.equal(bodies[0].reasoning_effort, 'low');
  await assert.rejects(brain.fallback('hi', 5000, brain.abort.signal, false, 'summarizer'), /备用模型调用失败/u);
  assert.equal(bodies[2].reasoning_effort, undefined);
  assert(warns.some((line) => /status=503/u.test(line) && !line.includes('secret-key-xyz')));
});

test('备用模型多模态附图仅读取媒体目录内有效图并附诚实防瞎编提示，跳过不支持格式与目录外路径', (t) => {
  const dir = temporaryHome(t);
  const mediaDir = join(dir, 'sandbox-cwd', 'media');
  mkdirSync(mediaDir, { recursive: true });
  const pngFile = join(mediaDir, 'a.png');
  const jpgFile = join(mediaDir, 'frame1.jpg');
  const gifFile = join(mediaDir, 'single.gif');
  const outsideFile = join(dir, 'outside.png');
  const pngBytes = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
  const jpgBytes = Buffer.from('ffd8ffe000104a464946', 'hex');
  writeFileSync(pngFile, pngBytes);
  writeFileSync(jpgFile, jpgBytes);
  writeFileSync(gifFile, Buffer.from('GIF89a01000100', 'ascii'));
  writeFileSync(outsideFile, pngBytes);

  const content = buildFallbackContent('原提示词', {
    images: [
      [{ handle: 'img1', path: pngFile }],
      [{ handle: 'img2', path: gifFile }],
      [{ handle: 'img3', path: outsideFile }],
    ],
    videoFrames: [{ durationSec: 12, frames: [{ path: jpgFile, atSec: 3.5 }] }],
    audio: [{ path: join(mediaDir, 'v.mp3') }, { transcript: '已有转写' }],
    videoFiles: [{ path: join(mediaDir, 'full.mp4') }],
    files: [{ path: join(mediaDir, 'doc.pdf'), name: 'doc.pdf' }],
  }, mediaDir, 'chat');

  assert.equal(Array.isArray(content), true);
  assert.equal(content[0].type, 'text');
  assert.match(content[0].text, /备用直连模式提示/u);
  assert.match(content[0].text, /2张未能附上的图片/u);
  assert.match(content[0].text, /未转写的语音/u);
  assert.match(content[0].text, /完整视频/u);
  assert.match(content[0].text, /文件内容/u);
  assert.match(content[0].text, /绝不允许假装看得到/u);
  const imageParts = content.filter((item) => item.type === 'image_url');
  assert.equal(imageParts.length, 2);
  assert.match(imageParts[0].image_url.url, /^data:image\/png;base64,/u);
  assert.match(imageParts[1].image_url.url, /^data:image\/jpeg;base64,/u);
  assert.equal(content[1].text, '[附图 img1]');
  assert.equal(content[3].text, '[视频截图 第1帧 @3.5s]');

  assert.equal(buildFallbackContent('摘要提示', { images: [[{ handle: 'img1', path: pngFile }]] }, mediaDir, 'summarizer'), '摘要提示');
  const textOnly = buildFallbackContent('纯聊', {}, mediaDir, 'chat');
  assert.equal(typeof textOnly, 'string');
  assert.match(textOnly, /没有.*工具|没有任何工具/u);
  assert.doesNotMatch(textOnly, /完全看不到也听不到/u);
});

test('主模型 agy 触发账号验证风控时识别原因、记录切换日志并将图片传给备用模型', async (t) => {
  const dir = temporaryHome(t);
  const settings = makeConfig({ brain: { openaiFallback: {
    enabled: true, baseUrl: 'http://127.0.0.1:65535/v1', apiKey: 'test-key', model: 'gemini-3-flash-preview',
  } } }).brain;
  const warns = [];
  const bodies = [];
  const mockCli = "console.log('Eligibility check failed: Account verification is required for your personal Antigravity plan.'); process.exit(1);";
  const brain = new AgyBrain(settings, dir, {
    launch: { bin: process.execPath, prefixArgs: ['-e', mockCli, '--'] },
    log: { warn: (msg) => warns.push(msg), info() {} },
    policyRunner: async () => ({ code: 0, stdout: JSON.stringify({ command: { data: { hooks: [{
      name: 'qq-bridge-read-only-media', enabled: true,
      source: join(dir, 'agy-profile', '.gemini', 'config', 'hooks.json'),
      actions: [{ event: 'PreToolUse', matcher: '*', type: 'command', command: JSON.parse(readFileSync(join(dir, 'agy-profile', '.gemini', 'config', 'hooks.json'), 'utf8'))['qq-bridge-read-only-media'].PreToolUse[0].hooks[0].command }],
    }] } } }), stderr: '' }),
    request: async (_, options) => {
      bodies.push(JSON.parse(options.body));
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: '看清图了' } }] });
    },
  });
  t.after(() => brain.stop());
  const imgPath = join(brain.runtime.env.QQ_AGY_MEDIA_DIR, 'pic.jpg');
  writeFileSync(imgPath, Buffer.from('ffd8ffe000104a464946', 'hex'));
  const res = await brain.run('chat', '看这张图', {
    chatKey: 'private:10001', conversationId: '', fallbackMedia: { images: [[{ handle: 'img1', path: imgPath }]] },
  });
  assert.equal(res.text, '看清图了');
  assert.equal(bodies.length, 1);
  assert.equal(Array.isArray(bodies[0].messages[0].content), true);
  assert(bodies[0].messages[0].content.some((part) => part.type === 'image_url'));
  assert(warns.some((line) => /切换备用模型/.test(line) && /agy 账号触发风控需要验证/.test(line)));
});

test('模型队列按优先级唤醒：高优先级主人私聊排在普通群聊和后台任务前面', async (t) => {
  const dir = temporaryHome(t);
  const settings = makeConfig({ brain: { maxWorkers: 1, maxIdleWorkers: 0 } }).brain;
  const order = [];
  const brain = new AgyBrain(settings, dir, {
    maxWorkers: 1,
    maxIdleWorkers: 0,
    launch: { bin: process.execPath },
    log: { warn() {}, info() {} },
  });
  t.after(() => brain.stop());
  const deadline = performance.now() + 5000;
  const pLow = brain.waitForSlot(brain.abort.signal, deadline, brain.waiters, 0).then(() => order.push('low'));
  const pMid = brain.waitForSlot(brain.abort.signal, deadline, brain.waiters, 1).then(() => order.push('mid'));
  const pOwner = brain.waitForSlot(brain.abort.signal, deadline, brain.waiters, 3).then(() => order.push('owner'));
  brain.notifySlots();
  await Promise.all([pLow, pMid, pOwner]);
  assert.deepEqual(order, ['owner', 'mid', 'low']);
});
