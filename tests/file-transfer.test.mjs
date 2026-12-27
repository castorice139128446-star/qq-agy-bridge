import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { makeConfig } from '../src/config.js';
import { parseFileDirective, parseTextFileDirective, safeFileName, stripReplyDirectives } from '../src/directives.js';
import { downloadName, FileTransfer } from '../src/file-transfer.js';
import { SendQueue } from '../src/onebot.js';

const instant = Date.parse('2026-12-07T16:00:01Z');
const url = 'https://downloads.example.test/download';
const quiet = { warn() {}, info() {} };
const fixtureNetwork = { resolveHost: async () => [{ address: '8.8.8.8', family: 4 }] };

function response(chunks, headers = {}, statusCode = 200) {
  return Object.assign(Readable.from(chunks), { headers, statusCode });
}

function transfer(t, settings = {}, options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'qq-files-test-'));
  const engine = new FileTransfer({ ...makeConfig().fileTransfer, ...settings }, root,
    { log: quiet, now: () => instant, network: { ...fixtureNetwork, request: () => response([]) }, ...options });
  t.after(async () => {
    await engine.stop();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  return { root, engine };
}

test('文件传输配置校验和控制标记单行剥离', () => {
  const defaults = makeConfig().fileTransfer;
  assert.equal(defaults.maxFileBytes, 500 * 1048576);
  assert.equal(defaults.retentionHours, 24);
  for (const [key, value] of Object.entries({ enabled: 'true', maxFileBytes: 1, maxDiskBytes: 1, flashThresholdBytes: 1,
    downloadTimeoutMs: 999, uploadTimeoutMs: 1800001, retentionHours: 169, maxQueued: 17, maxPerHourPerChat: 0 })) {
    assert.throws(() => makeConfig({ fileTransfer: { [key]: value } }), new RegExp('fileTransfer\\.' + key, 'u'));
  }
  assert.deepEqual(parseFileDirective('好了\n[[download_file: ' + url + ' | NAME=../../CON?.zip]]\n[[DOWNLOAD_FILE: https://other.test/]]'),
    { url, name: '_CON.zip' });
  assert.deepEqual(parseFileDirective('[[DOWNLOAD_FILE: ' + url + ']]'), { url, name: '' });
  for (const raw of ['[[DOWNLOAD_FILE: file:///secret]]', '前文 [[DOWNLOAD_FILE: ' + url + ']]',
    '[[DOWNLOAD_FILE: https://a:b@example.test/f]]', '[[DOWNLOAD_FILE: https://example.test/' + 'a'.repeat(4096) + ']]']) {
    assert.equal(parseFileDirective(raw), null);
  }
  assert.equal(stripReplyDirectives('前文 [[DOWNLOAD_FILE: 未闭合\n下一行 ]] 是正文\n[[DOWNLOAD_FILE: ' + url + ']] 再见'),
    '前文 \n下一行 ]] 是正文\n 再见');
});

test('文件名优先取 RFC 5987、普通响应头、指令与 URL，净化设备名和非法字符', () => {
  const address = new URL(url + '/%E8%B5%84%E6%96%99');
  const headers = 'attachment; filename="old.zip"; filename*=UTF-8\'\'%E7%A4%BA%E4%BE%8B.zip';
  assert.equal(downloadName(headers, '手动.zip', address, ''), '示例.zip');
  assert.equal(downloadName('attachment; filename="a;b.zip"', '手动.zip', address, ''), 'a;b.zip');
  assert.equal(downloadName('', '手动', address, 'text/plain'), '手动.txt');
  assert.equal(downloadName('', '', address, 'application/pdf'), '资料.pdf');
  assert.equal(downloadName('', '', new URL('https://example.test/'), 'application/zip'), 'download.zip');
  assert.equal(safeFileName('..\\AUX.<>:"|?*\u0000txt. '), '_AUX.txt');
  assert.equal(safeFileName('LPT9'), '_LPT9');
  assert(safeFileName('很'.repeat(180)).length <= 120);
});

test('流式写入上海日期目录，固定公网地址并拒绝私网重定向、超限和网页', async (t) => {
  const requested = [];
  const limit = 1024 * 1024;
  const { root, engine } = transfer(t, { maxFileBytes: limit }, { network: {
    ...fixtureNetwork,
    request: (address, options) => {
      options.lookup(address.hostname, { all: false }, (_, pinned, family) => requested.push([address.pathname, pinned, family]));
      switch (address.pathname) {
        case '/redirect': return response([], { location: 'http://192.168.10.5/no' }, 302);
        case '/oversize': return response([Buffer.alloc(limit), Buffer.from('!')]);
        case '/header-large': return response([], { 'content-length': String(limit + 1) });
        case '/html': return response(['<html>login</html>'], { 'content-type': 'text/html; charset=utf-8' });
        case '/attached-html': return response(['<!doctype html>'], { 'content-type': 'application/xhtml+xml',
          'content-disposition': 'attachment; filename="public.html"' });
        default: return response([Buffer.from('first'), Buffer.from('second')],
          { 'content-type': 'application/zip', 'content-length': '11', 'content-disposition': 'attachment; filename="pack.zip"' });
      }
    },
  } });
  engine.start();
  const submit = (path) => engine.enqueue('group:12', { url: new URL(path, url).href });
  const saved = await submit('/download');
  assert.equal(saved.ok, true);
  assert.equal(saved.file.name, 'pack.zip');
  assert.equal(saved.file.size, 11);
  assert.match(saved.file.path, /2026-12-08[\\/].+-pack\.zip$/u);
  assert.equal(readFileSync(saved.file.path, 'utf8'), 'firstsecond');
  assert.deepEqual(requested[0], ['/download', '8.8.8.8', 4]);
  assert.equal((await submit('http://127.0.0.1/private')).reason, 'download');
  assert.equal((await submit('/redirect')).reason, 'download');
  assert(!requested.some(([path]) => ['/private', '/no'].includes(path)));
  assert.equal((await submit('/oversize')).reason, 'too_large');
  assert.equal((await submit('/header-large')).reason, 'too_large');
  assert.equal((await submit('/html')).reason, 'webpage');
  assert.equal((await submit('/attached-html')).ok, true);
  assert.equal(readdirSync(join(root, 'downloads', '2026-12-08')).length, 2);
  assert(readdirSync(dirname(saved.file.path)).every((name) => !name.endsWith('.part')));
  assert.deepEqual(engine.health(), { ok: 2, flashOk: 0, failed: 5, queued: 0, active: 0, storedFiles: 2, storedBytes: 26 });
});

test('开机清理过期和空日期目录，额度不足按时间淘汰并保留上传租约', async (t) => {
  let now = Date.now();
  const held = Promise.withResolvers();
  const started = Promise.withResolvers();
  const { root, engine } = transfer(t, { maxDiskBytes: 18 }, { now: () => now, network: {
    ...fixtureNetwork, request: () => response([Buffer.from('123456789')], { 'content-length': '9' }),
  } });
  const folder = join(root, 'downloads', '2026-11-30');
  const empty = join(root, 'downloads', '2026-11-29');
  mkdirSync(folder, { recursive: true });
  mkdirSync(empty);
  const old = join(folder, 'expired.zip');
  const oldest = join(folder, 'first.zip');
  const newest = join(folder, 'second.zip');
  for (const [path, age] of [[old, 25 * 3600000], [oldest, 8000], [newest, 1000]]) {
    writeFileSync(path, '12345678');
    utimesSync(path, new Date(now - age), new Date(now - age));
  }
  engine.start();
  assert.equal(engine.timer.hasRef(), false);
  assert.deepEqual(readdirSync(folder).sort(), ['first.zip', 'second.zip']);
  assert(!readdirSync(dirname(folder)).includes('2026-11-29'));
  const job = engine.enqueue('group:12', { url }, { deliver: async (file) => {
    started.resolve(file);
    await held.promise;
    return 'normal';
  } });
  try {
    const file = await started.promise;
    assert.deepEqual(readdirSync(folder), ['second.zip']);
    assert.equal(engine.health().storedBytes, 17);
    now += 25 * 3600000;
    engine.prune(engine.directory());
    assert(file.exists());
    assert.equal(engine.health().storedFiles, 1);
    assert(!readdirSync(dirname(folder)).includes('2026-11-30'));
  } finally { held.resolve(); await job; }
  engine.prune(engine.directory());
  assert.equal(engine.health().storedFiles, 0);
});

test('拒绝下载目录或日期目录的符号链接，停止时撤销流并清理临时文件', async (t) => {
  const outside = mkdtempSync(join(tmpdir(), 'qq-files-link-test-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  for (const depth of [0, 1]) {
    const { root, engine } = transfer(t);
    const downloads = join(root, 'downloads');
    if (depth) mkdirSync(downloads);
    symlinkSync(outside, depth ? join(downloads, '2026-12-08') : downloads, process.platform === 'win32' ? 'junction' : 'dir');
    assert.equal((await engine.enqueue('group:12', { url })).reason, 'storage');
    assert.deepEqual(readdirSync(outside), []);
  }
  const started = Promise.withResolvers();
  const stream = new Readable({ read() { this.push(Buffer.from('one')); this._read = () => {}; } });
  const { root, engine } = transfer(t, { maxQueued: 1, maxPerHourPerChat: 1 }, { network: {
    ...fixtureNetwork, request() {
      started.resolve();
      return Object.assign(stream, { statusCode: 200, headers: {} });
    },
  } });
  const active = engine.enqueue('group:12', { url });
  await started.promise;
  assert.equal(engine.enqueue('group:12', { url }), null);
  const queued = engine.enqueue('group:13', { url });
  assert(queued);
  assert.equal(engine.enqueue('group:14', { url }), null);
  await engine.stop();
  assert.equal((await active).reason, 'cancelled');
  assert.equal((await queued).reason, 'cancelled');
  assert(stream.destroyed);
  assert.deepEqual(readdirSync(join(root, 'downloads')), []);
});

test('文件上传选群、私聊或闪传，两种上传互相回退并记录文件内容', async () => {
  const settings = makeConfig({ rateLimit: { minDelayMs: 0, maxDelayMs: 0 } }).rateLimit;
  const share = 'https://qfile.qq.com/share/test';
  const sent = [];
  const actions = [];
  const rejected = new Set();
  let simulatedOnline = true;
  let reconnected = 0;
  const client = { async action(action, params, options) {
    actions.push({ action, params, options });
    if (action === 'create_flash_task') throw Object.assign(new Error('unknown action'), { retcode: 1404 });
    if (rejected.has(action)) throw Object.assign(new Error('Mock failure'), { retcode: 1400 });
    if (action === 'upload_flash_file') {
      simulatedOnline = false;
      return { file_set_id: 'mock', share_link: share };
    }
    if (action.startsWith('send_')) return { message_id: 100 + actions.length };
    return { file_id: 'mock' };
  } };
  const queue = new SendQueue(client, settings, { log: quiet, onSent: (message) => sent.push(message) });
  const file = { name: '资料.zip', path: join(tmpdir(), '资料.zip'), size: 10, exists: () => true };
  const submit = (chat, size) => queue.sendFile(chat, { ...file, size }, () => simulatedOnline, {
    timeoutMs: 600000, flashThresholdBytes: 10,
    async waitForConnection() { reconnected++; simulatedOnline = true; return simulatedOnline; },
  });
  try {
    assert.equal(await submit('group:12', 10), 'normal');
    assert.equal(await submit('private:13', 10), 'normal');
    assert.equal(await submit('group:14', 11), 'flash');
    rejected.add('upload_private_file');
    assert.equal(await submit('private:15', 10), 'flash');
    rejected.add('upload_flash_file');
    assert.equal(await submit('group:16', 11), 'normal');
    assert.deepEqual(actions.map(({ action }) => action), [
      'upload_group_file', 'upload_private_file', 'create_flash_task', 'upload_flash_file', 'send_group_msg',
      'upload_private_file', 'create_flash_task', 'upload_flash_file', 'send_private_msg', 'create_flash_task', 'upload_flash_file', 'upload_group_file',
    ]);
    assert.deepEqual(actions[0].params, { group_id: '12', file: pathToFileURL(file.path).href, name: file.name });
    assert.equal(actions[1].params.user_id, '13');
    assert.deepEqual(actions[3].params, { title: file.name, paths: [pathToFileURL(file.path).href] });
    assert(actions.filter(({ action }) => action.startsWith('upload_')).every(({ options }) => options.timeoutMs === 600000));
    assert.match(actions[4].params.message[0].data.text, /https:\/\/qfile\.qq\.com\/share\/test/u);
    assert.equal(sent.length, 5);
    assert.equal(reconnected, 2);
    assert(sent.every(({ content }) => content === '[文件: 资料.zip]'));
    assert.match(sent[0].msgId, /^file:/u);
  } finally { await queue.stop(); }
});

test('SnowLuma 闪传两步契约和标准上传回执，任何阶段超时不重复投递', async (t) => {
  const settings = makeConfig({ rateLimit: { minDelayMs: 0, maxDelayMs: 0 } }).rateLimit;
  const file = { name: '资料.zip', path: join(tmpdir(), '资料.zip'), size: 10, exists: () => true };
  const uri = pathToFileURL(file.path).href;
  for (const fail of ['', 'create_flash_task', 'get_share_link', 'send_private_msg', 'upload_private_file', 'normal', 'reject']) {
    const calls = [], sent = [];
    const normal = ['upload_private_file', 'normal'].includes(fail);
    const queue = new SendQueue({ async action(name, params) {
      calls.push(name);
      if (name === fail) throw new DOMException('timeout', 'TimeoutError');
      if (name === 'create_flash_task') {
        assert.deepEqual(params, { files: [{ file: uri, name: file.name }], name: file.name });
        if (fail === 'reject') throw Object.assign(new Error('参数错误'), { retcode: 1400 });
        return { fileset_id: 'set1' };
      }
      if (name === 'get_share_link') {
        assert.deepEqual(params, { fileset_id: 'set1' });
        return 'https://qfile.qq.com/q/demo';
      }
      return { message_id: -7 };
    } }, settings, { log: quiet, onSent: (row) => sent.push(row) });
    t.after(() => queue.stop());
    const mode = await queue.sendFile('private:456', file, () => true, { flashThresholdBytes: normal ? 10 : 1 });
    const expected = normal ? ['upload_private_file'] : fail === 'reject' ? ['create_flash_task', 'upload_private_file']
      : ['create_flash_task', 'get_share_link', 'send_private_msg'];
    if (fail && expected.includes(fail)) {
      assert.equal(mode, 'uncertain');
      assert.deepEqual(calls, expected.slice(0, expected.indexOf(fail) + 1));
      assert.equal(sent.length, 0);
    } else {
      assert.equal(mode, fail ? 'normal' : 'flash');
      assert.deepEqual(calls, expected);
      assert.equal(sent[0].msgId, '-7');
    }
  }
});

test('SEND_TEXT_FILE 解析与清洗：支持 HTML/代码自动解栅栏、拒绝危险后缀、代码块示例保留并可入队发文件', async (t) => {
  const htmlReply = '拿去直接打开\n[[SEND_TEXT_FILE: pelican.html]]\n```html\n<!DOCTYPE html><html><body>hi</body></html>\n```\n[[/SEND_TEXT_FILE]]';
  assert.deepEqual(parseTextFileDirective(htmlReply), {
    name: 'pelican.html',
    content: '<!DOCTYPE html><html><body>hi</body></html>',
  });
  assert.equal(stripReplyDirectives(htmlReply).trim(), '拿去直接打开');

  const noExt = '[[SEND_TEXT_FILE: notes]]\nhello world\n[[/SEND_TEXT_FILE]]';
  assert.deepEqual(parseTextFileDirective(noExt), { name: 'notes.txt', content: 'hello world' });

  for (const bad of [
    '[[SEND_TEXT_FILE: evil.exe]]\nMZ\n[[/SEND_TEXT_FILE]]',
    '[[SEND_TEXT_FILE: run.bat]]\necho hi\n[[/SEND_TEXT_FILE]]',
    '[[SEND_TEXT_FILE: run.ps1]]\nWrite-Host hi\n[[/SEND_TEXT_FILE]]',
    '[[SEND_TEXT_FILE: unclosed.html]]\n<html></html>',
    '```\n[[SEND_TEXT_FILE: example.txt]]\ndemo\n[[/SEND_TEXT_FILE]]\n```',
  ]) {
    assert.equal(parseTextFileDirective(bad), null);
  }
  assert.equal(stripReplyDirectives('前面\n[[SEND_TEXT_FILE: unclosed.html]]\n<html></html>').trim(), '前面');
  assert.match(stripReplyDirectives('```\n[[SEND_TEXT_FILE: example.txt]]\ndemo\n[[/SEND_TEXT_FILE]]\n```'), /SEND_TEXT_FILE/u);

  const root = mkdtempSync(join(tmpdir(), 'qq-text-file-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const transfer = new FileTransfer(makeConfig().fileTransfer, root, { log: quiet, now: () => instant });
  let delivered;
  const result = await transfer.enqueueText('private:123', { name: 'pelican.html', content: '<html>ok</html>' }, {
    async deliver(file) {
      delivered = { name: file.name, size: file.size, body: readFileSync(file.path, 'utf8'), exists: file.exists() };
      return 'normal';
    },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(delivered, { name: 'pelican.html', size: 15, body: '<html>ok</html>', exists: true });
  await transfer.stop();
});
