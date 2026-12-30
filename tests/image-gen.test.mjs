import assert from 'node:assert/strict';
import { link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { replyBubbles } from '../src/brain/agy.js';
import { makeConfig, makeLogger } from '../src/config.js';
import { parseImageDirective, stripReplyDirectives } from '../src/directives.js';
import { cooldownDelay, hasSelfRefImages, ImageGenerator, isGeneratedPng, maxGeneratedImageBytes, runAgyImage, runCodex } from '../src/image-gen.js';
import { maxImageBytes, mediaDirectory } from '../src/media.js';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAACgAAAA8CAIAAACb22+3AAAAXklEQVR4nO3NMQGAMADEwBL/nmF+A+lAzsA977mDS+8p1uBVq1iDV61iDV61ijV41SrW4FWrWINXrWINXrWKNXjVKtbgVatYg1etYg1etYo1eNUq1uBVq1iDV52fxx8CngF3dwtkDQAAAABJRU5ErkJggg==', 'base64');
const relay = { baseUrl: 'https://relay.example.test:28444/', apiKey: 'mock-drawing-secret', model: 'gpt-image-2.5-flare' };
const draw = { prompt: 'A cat at a window, soft evening light', orientation: 'landscape', refs: [] };
const fixture = fileURLToPath(new URL('./fixtures/mock-codex-image.mjs', import.meta.url));

const mockCodex = (mode) => ({ args, ...options }) => runCodex({
  ...options, bin: process.execPath, args: [fixture, mode, ...args],
});
const json = (entry) => Response.json({ data: [entry] });

async function engine(t, config = {}, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'qq-image-test-'));
  const generator = new ImageGenerator(makeConfig({ imageGen: config }).imageGen, directory, {
    relayFetch: () => { assert.fail('unexpected Relay request'); }, ...options,
  });
  t.after(async () => { await generator.stop(); await rm(directory, { recursive: true, force: true, maxRetries: 3 }); });
  return { directory, generator };
}

test('绘图与空间指令分流、最多一条，清除控制标记并保留下一行正文', () => {
  const first = '[[GENERATE_IMAGE: 柔光下的窗边小猫 | orientation=landscape | ref=img1,img2,img1]]';
  const qzone = '[[QZONE_IMAGE: 一幅晚霞水彩 | orientation=portrait]]';
  const text = '等我画两笔\n' + first + '\n[[GENERATE_IMAGE: 第二条]]\n' + qzone;
  assert.deepEqual(parseImageDirective(text), { prompt: '柔光下的窗边小猫', orientation: 'landscape', refs: ['img1', 'img2'] });
  assert.deepEqual(parseImageDirective(text, { qzone: true }), { prompt: '一幅晚霞水彩', orientation: 'portrait', refs: [] });
  assert.deepEqual(parseImageDirective('[[GENERATE_IMAGE: 小猫]]'), { prompt: '小猫', orientation: 'square', refs: [] });
  assert.equal(stripReplyDirectives(text).trim(), '等我画两笔');
  assert.equal(parseImageDirective('前文 ' + first), null);
  assert.equal(parseImageDirective('[[GENERATE_IMAGE: 小猫 | ref=../config.json]]'), null);
  assert.equal(parseImageDirective('[[QZONE_IMAGE: 小猫 | ref=img1]]', { qzone: true }), null);
  assert.equal(parseImageDirective('[[GENERATE_IMAGE: 小猫 | orientation=wide]]'), null);
  assert.deepEqual(replyBubbles('前文 [[GENERATE_IMAGE: ??]]\n---\n后文\n［［QZONE_IMAGE: 坏指令\n带括号］］的正文\n[[GENERATE_IMAGE: 没结束'),
    ['前文', '后文\n\n带括号］］的正文']);
  assert.deepEqual(replyBubbles('["\\u005b\\u005bGENERATE_IMAGE: x\\u005d\\u005d","正文"]'), ['正文']);
  assert.deepEqual(replyBubbles('正文\n---\n[[GENERATE_IMAGE: 坏指令\n---\n下一句里的 ]] 是正文'), ['正文', '下一句里的 ]] 是正文']);
});

test('空间只接受 self，聊天可混用 self 和用户图，参数换序并拒绝重复参数键', () => {
  for (const options of ['orientation=square | ref=self', 'REF=Self | orientation=SQUARE', 'ref=self']) {
    assert.deepEqual(parseImageDirective(`[[QZONE_IMAGE: 喝奶茶 | ${options}]]`, { qzone: true }),
      { prompt: '喝奶茶', orientation: 'square', refs: ['self'] });
  }
  for (const options of ['ref=img1', 'ref=self,img1', 'ref=self,self']) {
    assert.equal(parseImageDirective(`[[QZONE_IMAGE: 喝奶茶 | ${options}]]`, { qzone: true }), null);
  }
  for (const [value, refs] of [['SeLf', ['self']], ['SELF,img1,self,img1', ['self', 'img1']], ['img1,self', ['img1', 'self']]]) {
    assert.deepEqual(parseImageDirective(`[[GENERATE_IMAGE: 喝奶茶 | ref=${value} | orientation=portrait]]`),
      { prompt: '喝奶茶', orientation: 'portrait', refs });
  }
  for (const options of ['ref=self | REF=img1', 'orientation=square | ORIENTATION=portrait',
    'ref=self,img1,img2,img3,img4', 'ref=self,img5', 'ref=self,', 'ref=self=img1', 'ref=http://example.test/foo']) {
    assert.equal(parseImageDirective(`[[GENERATE_IMAGE: 喝奶茶 | ${options}]]`), null);
  }
});

test('自身图按文件名取最多两张，Codex 只读加载并区分角色外貌及用户改图', async (t) => {
  const commands = [];
  const { generator, directory } = await engine(t, {}, { codexRun: async (command) => {
    commands.push(command);
    return { code: 0, image: png };
  } });
  const folder = join(directory, 'self-refs');
  const self = { ...draw, refs: ['self'] };
  const edit = join(mediaDirectory(directory), 'user.png');
  await mkdir(folder);
  await writeFile(join(folder, '00.txt'), png);
  await writeFile(join(folder, '01.webp'), png);
  await writeFile(join(folder, '02.png'), png);
  assert(hasSelfRefImages(directory));
  const first = await generator.enqueue('group:1234', self);
  assert(first);
  await first.release();
  await writeFile(join(folder, '03.PNG'), png);
  await writeFile(join(folder, '04.png'), png);
  await writeFile(edit, png);
  const second = await generator.enqueue('private:1234', { ...draw, refs: ['img1', 'self'] }, { originals: new Map([['img1', edit]]) });
  assert(second);
  await second.release();

  const selfPaths = await Promise.all(['02.png', '03.PNG'].map((name) => realpath(join(folder, name))));
  const editPath = await realpath(edit);
  const imagePaths = (args) => args.slice(args.indexOf('--image') + 1, -2);
  assert.deepEqual(imagePaths(commands[0].args), selfPaths.slice(0, 1));
  const { args, prompt, cwd } = commands[1];
  assert.deepEqual(imagePaths(args), [...selfPaths, editPath]);
  const permissions = [JSON.stringify(cwd) + ' = "write"', ...[...selfPaths, editPath].map((path) => JSON.stringify(path) + ' = "read"')];
  assert(args.includes('permissions.qq-image.filesystem={ ' + permissions.join(', ') + ' }'));
  assert(args.includes('web_search="disabled"'));
  for (const tool of ['shell_tool', 'browser_use']) assert(args.some((arg, i) => arg === '--disable' && args[i + 1] === tool));
  const [, character, user, , brief] = prompt.split('\n');
  assert.match(character, /character appearance references with view_image.*recurring character.*right eye red.*left eye gold.*four-point star/su);
  assert.match(character, /gradient hair.*new setting, composition, pose, action, lighting and outfit/su);
  assert.match(character, /Do not copy the character reference backgrounds or composition/u);
  assert(character.includes(JSON.stringify(selfPaths)));
  assert.match(user, /user-supplied edit or composition references with view_image/u);
  assert(user.includes(JSON.stringify([editPath])));
  assert(!character.includes(JSON.stringify(editPath)));
  assert(!commands[0].prompt.includes('user-supplied edit'));
  assert.deepEqual(JSON.parse(brief), { orientation: draw.orientation, visualBrief: draw.prompt });
});

test('自身图缺失或非法时保留原有绘图，拒绝硬链接和目录联接逃逸', async (t) => {
  const commands = [];
  const { generator, directory } = await engine(t, {}, { codexRun: async (command) => {
    commands.push(command);
    return { code: 0, image: png };
  } });
  const folder = join(directory, 'self-refs');
  const external = join(directory, 'external');
  const self = { ...draw, refs: ['self'] };
  for (let stage = 0; stage < 3; stage++) {
    if (stage === 1) {
      await mkdir(folder);
      await writeFile(join(folder, 'README.txt'), png);
      await writeFile(join(folder, 'bad.png'), 'not an image');
      const large = join(folder, 'large.png');
      await writeFile(large, png);
      await truncate(large, maxImageBytes + 1);
      const outside = join(directory, 'outside.png');
      await writeFile(outside, png);
      await link(outside, join(folder, 'linked.png'));
    } else if (stage === 2) {
      await rm(folder, { recursive: true });
      await mkdir(external);
      await writeFile(join(external, 'escape.png'), png);
      await symlink(external, folder, process.platform === 'win32' ? 'junction' : 'dir');
    }
    assert.equal(hasSelfRefImages(directory), false);
    assert.deepEqual(await generator.selfReferences(), []);
    const result = await generator.enqueue('group:1234', self);
    assert(result);
    await result.release();
  }
  assert(commands.every(({ args }) => !args.includes('--image')));
  const edit = join(mediaDirectory(directory), 'user.png');
  await writeFile(edit, png);
  const result = await generator.enqueue('private:1234', { ...draw, refs: ['self', 'img1'] }, { originals: new Map([['img1', edit]]) });
  assert(result);
  const last = commands.at(-1);
  assert.deepEqual(last.args.slice(last.args.indexOf('--image') + 1, -2), [await realpath(edit)]);
  assert.doesNotMatch(last.prompt, /recurring character/u);
  await result.release();
});

test('Codex 失败后 Relay 区分角色与用户参考文件，并追加角色一致性说明', async (t) => {
  const requests = [];
  const { generator, directory } = await engine(t, { relay }, {
    log: { warn() {} }, codexRun: async () => ({ code: 1 }),
    async relayFetch(url, { body }) {
      const files = body.getAll('image');
      for (const file of files) assert(Buffer.from(await file.arrayBuffer()).equals(png));
      requests.push({ path: url.pathname, prompt: body.get('prompt'), names: files.map(({ name }) => name) });
      return json({ b64_json: png.toString('base64') });
    },
  });
  await mkdir(join(directory, 'self-refs'));
  await writeFile(join(directory, 'self-refs', 'profile.png'), png);
  const edit = join(mediaDirectory(directory), 'user.png');
  await writeFile(edit, png);
  for (const refs of [['self'], ['self', 'img1']]) {
    const result = await generator.enqueue('group:1234', { ...draw, refs }, { originals: new Map([['img1', edit]]) });
    assert(result);
    await result.release();
  }
  assert.equal(generator.health().relayOk, 2);
  assert.deepEqual(requests.map(({ path, names }) => [path, names]), [
    ['/v1/images/edits', ['character-ref-1.png']], ['/v1/images/edits', ['character-ref-1.png', 'reference-1.png']],
  ]);
  for (const { prompt } of requests) {
    assert(prompt.startsWith(draw.prompt));
    assert.match(prompt, /character-ref images as appearance references.*right eye red.*left eye gold.*new setting.*Do not copy/su);
  }
});

test('本机 Codex 子进程的工作目录与权限参数受限，读取文件或内置事件，不调用中转', async (t) => {
  for (const mode of ['path', 'event', 'saved-path']) {
    const { generator, directory } = await engine(t, { relay }, { codexRun: mockCodex(mode) });
    const result = await generator.enqueue('group:1234', draw);
    assert(result);
    assert(result.exists());
    assert((await readFile(result.path)).equals(png));
    assert.match(result.path, /\.png$/u);
    await result.release();
    assert(!result.exists());
    assert.deepEqual(await readdir(join(directory, 'generated-images')), [result.path.split(/[\\/]/u).at(-1)]);
    assert.equal(generator.health().codexOk, 1);
    assert.equal(generator.health().relayOk, 0);
  }
});

test('Codex 额度按主机本地 AM/PM 重置，明确时间最长冷却六小时', () => {
  const now = new Date(2026, 11, 8, 13, 9).getTime();
  const fallback = 900000;
  assert.equal(cooldownDelay({ diagnostics: 'Usage limit: try again at 2:09 PM' }, now, fallback), 3600000);
  assert.equal(cooldownDelay({ diagnostics: 'Try again at 4:30 AM' }, now, fallback), 6 * 3600000);
  assert.equal(cooldownDelay({ diagnostics: 'try again at 4:30 AM' }, new Date(2026, 11, 8, 3, 0).getTime(), fallback), 5400000);
  assert.equal(cooldownDelay({ resetAt: Math.floor(now / 1000) + 7200 }, now, fallback), 7200000);
  assert.equal(cooldownDelay({ diagnostics: 'Temporary error, retry after 55 minutes' }, now, fallback), fallback);
});

test('Codex saved_path 拒绝目录联接逃逸，回退诊断只记录安全类别', async (t) => {
  const warnings = [];
  const { generator, directory } = await engine(t, { relay }, {
    log: { warn: (message) => warnings.push(message) },
    relayFetch: () => json({ b64_json: png.toString('base64') }),
    async codexRun({ cwd }) {
      const target = join(cwd, 'junction');
      await symlink(directory, target, process.platform === 'win32' ? 'junction' : 'dir');
      return { code: 0, savedPath: join(target, 'outside.png'), diagnostics: relay.apiKey };
    },
  });
  await writeFile(join(directory, 'outside.png'), png);
  const result = await generator.enqueue('group:1234', draw);
  assert(result);
  assert.equal(generator.health().relayOk, 1);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /^Codex 绘图未完成，转用中转服务（图片产物无效） 耗时=\d+ms$/u);
  await result.release();
});

test('Codex 额度错误按解析的恢复时间静默冷却，中转支持安全 URL 和 Base64', async (t) => {
  let now = 1_800_000_000_000;
  let codexCalls = 0;
  let calls = 0;
  const options = {
    now: () => now,
    codexRun: async (command) => { codexCalls++; return mockCodex(codexCalls === 1 ? 'quota' : 'path')(command); },
    relayFetch(url, request) {
      assert.equal(url.href, 'https://relay.example.test:28444/v1/images/generations');
      assert.deepEqual(JSON.parse(request.body), {
        model: relay.model, prompt: draw.prompt + '\nCanvas orientation: landscape.', response_format: 'url',
      });
      assert.equal(request.redirect, 'error');
      assert.equal(request.headers.Authorization, 'Bearer ' + relay.apiKey);
      assert(!request.signal.aborted);
      return json(++calls === 1 ? { url: 'https://images.example.test/p.png' } : { b64_json: png.toString('base64') });
    },
    download(url, request) {
      assert.equal(url, 'https://images.example.test/p.png');
      assert.equal(request.timeoutMs, 180000);
      assert.equal(request.maxBytes, maxGeneratedImageBytes);
      assert(!Object.hasOwn(request, 'headers'));
      return { body: png };
    },
  };
  const settings = makeConfig({ imageGen: { relay } }).imageGen;
  assert.equal(settings.codex.timeoutMs, 300000);
  assert.equal(settings.relay.timeoutMs, 900000);
  assert.equal(settings.relay.downloadTimeoutMs, 180000);
  const { generator } = await engine(t, { relay }, options);
  for (let index = 0; index < 2; index++) {
    const result = await generator.enqueue('group:1234', draw);
    assert(result);
    assert((await readFile(result.path)).equals(png));
    await result.release();
  }
  assert.equal(codexCalls, 1);
  assert.equal(generator.health().codexCooldownUntil, now + 25000);
  assert.equal(generator.health().relayOk, 2);
  now += 25001;
  const recovered = await generator.enqueue('private:1234', draw);
  assert(recovered);
  await recovered.release();
  assert.equal(generator.health().codexCooldownUntil, 0);
  assert.equal(codexCalls, 2);
});

test('无效 Codex PNG 后走中转 edits，严格校验参考图位置且以 multipart 上传', async (t) => {
  assert(isGeneratedPng(png));
  assert(!isGeneratedPng(png.subarray(0, -1)));
  let calls = 0;
  let reference;
  const { generator, directory } = await engine(t, { relay }, {
    async codexRun({ target, prompt, args }) {
      assert(args.includes('--image'));
      assert(args.includes(await realpath(reference)));
      assert.match(prompt, /view_image before calling image_gen/u);
      await writeFile(target, png.subarray(0, -1));
      return { code: 0 };
    },
    async relayFetch(url, { body, headers }) {
      calls++;
      assert.equal(url.pathname, '/v1/images/edits');
      assert.equal(body.get('model'), relay.model);
      assert.equal(body.get('response_format'), 'url');
      assert.match(body.get('prompt'), /orientation: landscape/u);
      assert.equal(headers['Content-Type'], undefined);
      const file = body.get('image');
      assert.equal(file.type, 'image/png');
      assert(Buffer.from(await file.arrayBuffer()).equals(png));
      return json({ b64_json: png.toString('base64') });
    },
  });
  const edit = { ...draw, refs: ['img1'] };
  assert.equal(generator.enqueue('group:1234', edit, { originals: new Map() }), null);
  const external = join(directory, 'outside.png');
  await writeFile(external, png);
  assert.equal(await generator.enqueue('group:1234', edit, { originals: new Map([['img1', external]]) }), null);
  assert.equal(calls, 0);
  reference = join(mediaDirectory(directory), 'valid.png');
  await writeFile(reference, png);
  const result = await generator.enqueue('group:1234', edit, { originals: new Map([['img1', reference]]) });
  assert(result);
  assert.equal(calls, 1);
  assert.equal(generator.health().relayOk, 1);
  await result.release();
});

test('Codex 超时回收，中转下载不允许回环地址，两路失败仅计一次', async (t) => {
  const { generator } = await engine(t, { codex: { timeoutMs: 140 }, relay }, {
    codexRun: mockCodex('timeout'),
    relayFetch: () => json({ url: 'http://127.0.0.1:1/image.png' }),
    download: (await import('../src/media-download.js')).downloadPublic,
  });
  assert.equal(await generator.enqueue('group:1234', draw), null);
  assert.equal(generator.health().failed, 1);
  assert(generator.health().codexCooldownUntil > Date.now());
});

test('等待队列、每小时限量、输出保留与租约保护', async (t) => {
  let now = 1_800_000_000_000;
  const gate = Promise.withResolvers();
  let inFlight = 0;
  let activeHigh = 0;
  const { generator } = await engine(t, { maxQueued: 1, maxPerHourPerChat: 1, keepFiles: 1 }, {
    now: () => now,
    async codexRun() {
      activeHigh = Math.max(activeHigh, ++inFlight);
      await gate.promise;
      now++;
      inFlight--;
      return { code: 0, image: png };
    },
  });
  const first = generator.enqueue('group:111', draw);
  assert.equal(generator.enqueue('group:111', draw), null);
  const second = generator.enqueue('private:222', draw);
  assert.equal(generator.enqueue('group:333', draw), null);
  assert.equal(generator.health().queued, 1);
  assert.equal(generator.health().active, 1);
  gate.resolve();
  const [old, newer] = await Promise.all([first, second]);
  assert.equal(activeHigh, 1);
  assert(old.exists() && newer.exists());
  await old.release();
  await assert.rejects(lstat(old.path), { code: 'ENOENT' });
  assert.equal(generator.enqueue('group:111', draw), null);
  now += 3600000;
  const latest = await generator.enqueue('group:111', draw);
  assert(latest);
  assert(newer.exists());
  await newer.release();
  await assert.rejects(lstat(newer.path), { code: 'ENOENT' });
  await latest.release();
});

test('取消等待项释放队列并脱敏绘图中转密钥', async (t) => {
  const pending = Promise.withResolvers();
  const { generator } = await engine(t, { maxQueued: 1 }, { codexRun: () => pending.promise });
  const first = generator.enqueue('group:111', draw);
  const controller = new AbortController();
  const waiting = generator.enqueue('group:222', draw, { signal: controller.signal });
  controller.abort();
  assert.equal(await waiting, null);
  assert.equal(generator.health().queued, 0);
  pending.resolve({ code: 0, image: png });
  await (await first).release();
  const output = [];
  const apiKey = 'mock+relay/key!?';
  const settings = makeConfig({ imageGen: { relay: { ...relay, apiKey } } });
  const log = makeLogger(settings, { warn: (line) => output.push(line) });
  log.warn(new Error('request ' + apiKey + ' ' + encodeURIComponent(apiKey)));
  assert.deepEqual(output, ['request [REDACTED] [REDACTED]']);
});

test('日志写入上海日期、级别和脱敏内容，只清理超过 7 天的桥接日志', async (t) => {
  const logDir = await mkdtemp(join(tmpdir(), 'qq-logger-test-'));
  t.after(() => rm(logDir, { recursive: true, force: true }));
  for (const name of ['bridge-2026-11-30.log', 'bridge-2026-12-01.log', 'other.log']) {
    await writeFile(join(logDir, name), 'fixture');
  }
  let now = Date.parse('2026-12-07T16:00:00Z');
  const output = [];
  const logging = Object.fromEntries(['info', 'warn', 'error'].map((level) => [level, (line) => output.push(line)]));
  const apiKey = 'mock+disk/key!?';
  const settings = makeConfig({
    onebot: { wsUrl: 'ws://127.0.0.1:3101/?access_token=mock-ws-key', httpToken: 'mock-http-key' },
    imageGen: { relay: { ...relay, apiKey } },
  });
  const log = makeLogger(settings, logging, { logDir, now: () => now });
  log.info('启动');
  log.warn(new Error('请求 ' + apiKey + ' ' + encodeURIComponent(apiKey) + '\nmock-ws-key'));
  log.error('失败 mock-http-key');
  const disk = await readFile(join(logDir, 'bridge-2026-12-08.log'), 'utf8');
  assert.equal(disk, [
    '[2026-12-08 00:00:00] [INFO] 启动',
    '[2026-12-08 00:00:00] [WARN] 请求 [REDACTED] [REDACTED] [REDACTED]',
    '[2026-12-08 00:00:00] [ERROR] 失败 [REDACTED]', '',
  ].join('\n'));
  assert.deepEqual((await readdir(logDir)).sort(), ['bridge-2026-12-01.log', 'bridge-2026-12-08.log', 'other.log']);
  now += 86400000;
  log.info('第二天');
  assert.deepEqual((await readdir(logDir)).sort(), ['bridge-2026-12-08.log', 'bridge-2026-12-09.log', 'other.log']);
  const degraded = makeLogger(settings, logging, { logDir: join(logDir, 'other.log') });
  degraded.warn('继续输出 ' + apiKey);
  assert.equal(output.at(-1), '继续输出 [REDACTED]');
  assert(!output.join('\n').includes(apiKey));
});

test('Codex 绘图不继承专用 agy 代理凭据', async (t) => {
  const old = process.env.AGY_PROXY_URL;
  process.env.AGY_PROXY_URL = 'http://proxy.example.org';
  t.after(() => {
    if (old === undefined) delete process.env.AGY_PROXY_URL;
    else process.env.AGY_PROXY_URL = old;
  });
  let childEnv;
  const { generator } = await engine(t, {}, { codexRun: async ({ env }) => {
    childEnv = env;
    return { code: 0, image: png };
  } });
  const picture = await generator.enqueue('group:1', draw);
  assert(picture);
  await picture.release();
  assert.equal(childEnv.AGY_PROXY_URL, undefined);
  assert.equal(process.env.AGY_PROXY_URL, 'http://proxy.example.org');
});

test('codex.enabled 为 false 时跳过 Codex 直接走中转且不输出 Codex 警告', async (t) => {
  const warns = [];
  let relayCalls = 0;
  const { generator } = await engine(t, { codex: { enabled: false }, relay }, {
    log: { info() {}, warn: (msg) => warns.push(msg) },
    codexRun: async () => assert.fail('关闭 Codex 时不应调用 Codex CLI'),
    relayFetch: async () => { relayCalls++; return json({ b64_json: png.toString('base64') }); },
  });
  const picture = await generator.enqueue('group:1', draw);
  assert(picture);
  await picture.release();
  assert.equal(relayCalls, 1);
  assert.equal(generator.health().relayOk, 1);
  assert.deepEqual(warns, []);
});

test('启用 imageGen.agy 时优先走 Nano Banana，安全暂存最多三张参考图、校验产物并清理临时 brain 目录', async (t) => {
  const calls = [];
  const convId = 'conv-nano-banana-001';
  const { generator, directory } = await engine(t, {
    agy: { enabled: true, model: 'gemini-helium-low', timeoutMs: 30000, cooldownMs: 60000 },
    codex: { enabled: false },
    relay,
  }, {
    agyRuntime: { bin: 'mock-agy', profile: join(tmpdir(), 'unused-placeholder'), env: { ...process.env } },
    agyRun: async (cmd) => {
      calls.push(cmd);
      const profile = join(directory, 'agy-profile');
      const brainDir = join(profile, '.gemini', 'antigravity-cli', 'brain', convId);
      await mkdir(brainDir, { recursive: true });
      await writeFile(join(brainDir, 'qq_generated_123.png'), png);
      return { code: 0, conversationId: convId, generated: true, ok: true, safety: false, quota: false, auth: false, diagnostics: '' };
    },
  });
  const profile = join(directory, 'agy-profile');
  await mkdir(profile, { recursive: true });
  generator.agyRuntime = { bin: 'mock-agy', profile, env: { ...process.env, USERPROFILE: profile } };

  const selfDir = join(directory, 'self-refs');
  await mkdir(selfDir, { recursive: true });
  await writeFile(join(selfDir, '01.png'), png);
  await writeFile(join(selfDir, '02.png'), png);
  const mediaDir = mediaDirectory(directory);
  const e1 = join(mediaDir, 'u1.png');
  const e2 = join(mediaDir, 'u2.png');
  const e3 = join(mediaDir, 'u3.png');
  await Promise.all([writeFile(e1, png), writeFile(e2, png), writeFile(e3, png)]);

  const picture = await generator.enqueue('group:1', {
    prompt: '手持奶茶站在晚霞街头',
    orientation: 'portrait',
    refs: ['self', 'img1', 'img2', 'img3'],
  }, { originals: new Map([['img1', e1], ['img2', e2], ['img3', e3]]) });
  assert(picture);
  assert.equal(generator.health().agyOk, 1);
  assert.equal(generator.health().relayOk, 0);
  assert.equal(calls.length, 1);
  assert(calls[0].args.includes('qq-bridge-image'));
  assert(calls[0].args.includes('--disable-slash-commands'));
  assert(calls[0].args.includes('--sandbox'));
  assert(calls[0].args.includes('--mode'));
  assert(calls[0].args.includes('plan'));
  assert.match(calls[0].prompt, /AspectRatio="3:4"/u);
  const stagedMatches = calls[0].prompt.match(/(?:char|edit)-ref-\d+\.png/gu) ?? [];
  const uniqueStaged = [...new Set(stagedMatches)];
  assert.equal(uniqueStaged.length, 3, 'ImagePaths 参考图应安全裁剪至最多 3 张');
  assert(uniqueStaged.includes('char-ref-1.png'));
  assert(uniqueStaged.includes('edit-ref-1.png'));
  assert(uniqueStaged.includes('edit-ref-2.png'));

  // 专属画图代理已落盘且仅含 generate_image，临时 brain 会话目录已清理
  const agentMd = await readFile(join(profile, '.gemini', 'config', 'agents', 'qq-bridge-image.md'), 'utf8');
  assert.match(agentMd, /tools: \[generate_image\]/u);
  assert.match(agentMd, /commandExecutionPolicy: 'off'/u);
  await assert.rejects(lstat(join(profile, '.gemini', 'antigravity-cli', 'brain', convId)), { code: 'ENOENT' });
  await picture.release();
});

test('imageGen.agy 额度受限或安全拦截时自动冷却并无缝回退中转，冷却期满自动恢复，且配置严格校验', async (t) => {
  let now = 1_000_000;
  let agyCalls = 0;
  let relayCalls = 0;
  const warns = [];
  const { generator, directory } = await engine(t, {
    agy: { enabled: true, model: 'gemini-helium-low', timeoutMs: 30000, cooldownMs: 60000 },
    codex: { enabled: false },
    relay,
  }, {
    now: () => now,
    log: { info() {}, warn: (msg) => warns.push(msg) },
    agyRun: async () => {
      agyCalls++;
      if (agyCalls === 1) {
        return { code: 1, conversationId: '', generated: false, ok: false, safety: false, quota: true, auth: false, diagnostics: '429 quota exceeded retry after 30 seconds' };
      }
      const convId = 'conv-recovered-002';
      const brainDir = join(directory, 'agy-profile', '.gemini', 'antigravity-cli', 'brain', convId);
      await mkdir(brainDir, { recursive: true });
      await writeFile(join(brainDir, 'ok.png'), png);
      return { code: 0, conversationId: convId, generated: true, ok: true, safety: false, quota: false, auth: false, diagnostics: '' };
    },
    relayFetch: async () => { relayCalls++; return json({ b64_json: png.toString('base64') }); },
  });
  const profile = join(directory, 'agy-profile');
  await mkdir(profile, { recursive: true });
  generator.agyRuntime = { bin: 'mock-agy', profile, env: { ...process.env, USERPROFILE: profile } };

  // 1) 首次 agy 报 429 -> 自动转中转成功并进入 30s 冷却
  const first = await generator.enqueue('group:1', draw);
  assert(first);
  await first.release();
  assert.equal(agyCalls, 1);
  assert.equal(relayCalls, 1);
  assert.equal(generator.health().agyCooldownUntil, now + 30000);
  assert.match(warns[0], /Nano Banana \(agy\) 绘图未完成，转用中转服务（额度受限）/u);

  // 2) 冷却期内直接走中转不重复撞 agy
  const second = await generator.enqueue('group:1', draw);
  assert(second);
  await second.release();
  assert.equal(agyCalls, 1);
  assert.equal(relayCalls, 2);

  // 3) 冷却到期后自动恢复优先走 Nano Banana (agy)
  now += 30001;
  const third = await generator.enqueue('group:1', draw);
  assert(third);
  await third.release();
  assert.equal(agyCalls, 2);
  assert.equal(relayCalls, 2);
  assert.equal(generator.health().agyOk, 1);
  assert.equal(generator.health().agyCooldownUntil, 0);

  // 4) runAgyImage 等 init 就绪后发送输入，且流式审计拦截非许可工具调用
  const unsafeScript = `
    console.log(JSON.stringify({ event: 'init', conversation_id: 'unsafe-conv', init: { agent: 'qq-bridge-image' } }));
    process.stdin.once('data', () => {
      console.log(JSON.stringify({ event: 'step_update', step_update: { step_type: 'tool', tool_name: 'run_command' } }));
    });
  `;
  const unsafeRes = await runAgyImage({
    bin: process.execPath, args: ['-e', unsafeScript],
    input: '{"event":"user","message":{"content":"hi"}}\n',
    cwd: directory, env: process.env, signal: AbortSignal.timeout(5000),
  });
  assert.equal(unsafeRes.safety, true);
  assert.equal(unsafeRes.ok, false);

  // 4b) init.agent 不匹配专属绘图代理时安全拦截，且未调用 generate_image 时回退中转
  const wrongAgentScript = `console.log(JSON.stringify({ event: 'init', conversation_id: 'wrong-agent', init: { agent: 'default' } }));`;
  const wrongAgentRes = await runAgyImage({
    bin: process.execPath, args: ['-e', wrongAgentScript],
    input: '{"event":"user","message":{"content":"hi"}}\n',
    cwd: directory, env: process.env, signal: AbortSignal.timeout(5000),
  });
  assert.equal(wrongAgentRes.safety, true);
  assert.equal(wrongAgentRes.ok, false);

  let fallbackRelay = 0;
  const noGenEngine = await engine(t, {
    agy: { enabled: true, model: 'gemini-helium-low', timeoutMs: 30000, cooldownMs: 60000 },
    codex: { enabled: false },
    relay,
  }, {
    log: { info() {}, warn() {} },
    agyRun: async () => ({ code: 0, conversationId: 'conv-no-tool', generated: false, ok: true, safety: false, quota: false, auth: false, diagnostics: '' }),
    relayFetch: async () => { fallbackRelay++; return json({ b64_json: png.toString('base64') }); },
  });
  const noGenProfile = join(noGenEngine.directory, 'agy-profile');
  await mkdir(noGenProfile, { recursive: true });
  noGenEngine.generator.agyRuntime = { bin: 'mock-agy', profile: noGenProfile, env: { ...process.env, USERPROFILE: noGenProfile } };
  const fallbackPic = await noGenEngine.generator.enqueue('group:1', draw);
  assert(fallbackPic);
  assert.equal(fallbackRelay, 1);
  await fallbackPic.release();

  // 5) 配置校验
  assert.throws(() => makeConfig({ imageGen: { agy: { model: '  ' } } }), /imageGen\.agy/u);
  assert.throws(() => makeConfig({ imageGen: { agy: { timeoutMs: 500 } } }), /imageGen\.agy\.timeoutMs/u);
  assert.throws(() => makeConfig({ imageGen: { agy: { cooldownMs: 0 } } }), /imageGen\.agy\.cooldownMs/u);
});
