import { EventEmitter } from 'node:events';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { safeLocalImagePath } from '../src/media.js';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { parseAgyOutput, prepareAgyProfile } from '../src/brain/agy.js';
import { downloadPublic, publicAddress } from '../src/media-download.js';
import { mediaHookDecision } from '../src/media-policy.js';
import { bilibiliInfo, expandForwards, isBilibiliVideo, kindOfAudio, kindOfVideo, mediaDirectory, MediaService, parseCard, pruneMedia, readablePage, sliceScreenshot, runPillow, sampleFrameTimes, terminateOnAbort, richPart } from '../src/media.js';
import { normalizeEvent, parseSegments } from '../src/onebot.js';
import { MemoryStore } from '../src/memory/store.js';

function temp(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'qq-bridge-media-test-')));
  t.after(() => rmSync(root, { force: true, recursive: true, maxRetries: 4 }));
  return root;
}

const textSegment = (text) => ({ type: 'text', data: { text } });
const forwardSegment = (id) => ({ type: 'forward', data: { id } });
const jsonSegment = (data) => ({ type: 'json', data: { data: JSON.stringify(data) } });
const pngName = () => randomUUID() + '.png';

test('历史本人图片回查 get_msg 仅接受安全本地图片，撤回和普通消息不回查', async (t) => {
  const dir = temp(t);
  const store = new MemoryStore(':memory:');
  t.after(() => store.close());
  const chatKey = 'group:444';
  const bytes = Buffer.from('89504e470d0a1a0aabcdef', 'hex');
  mkdirSync(join(dir, 'searched-images'));
  const safe = join(dir, 'searched-images', '昔涟.png');
  const outside = join(dir, 'outside.png');
  for (const file of [safe, outside]) writeFileSync(file, bytes);
  const urls = [pathToFileURL(safe).href, pathToFileURL(outside).href, 'file:///etc/passwd'];
  const calls = [];
  const service = new MediaService(dir, {
    store, parseSegments, slice: async (path) => [path],
    client: { async action(name, { message_id: id }) {
      calls.push([name, id]);
      if (id === '4') throw new Error('unavailable');
      return { message_type: 'group', group_id: 444, user_id: 10000,
        message: [{ type: 'image', data: { url: urls[Number(id) - 1], ...(id === '1' ? { file: 'abc.png' } : {}) } }] };
    } },
    download: async () => { calls.push('unexpected download'); throw new Error(); },
  });
  const labels = ['[搜图: 昔涟]', '[画图: 猫]', '[表情: 赞]', '[图片]', '[图片]', '普通消息'];
  for (const [i, content] of labels.entries()) {
    const msgId = String(i + 1);
    store.insert({ chatKey, scope: 'group', msgId, content, ts: Date.now(), senderName: '吉米奈', senderId: '10000', isSelf: true });
    if (msgId === '5') store.recall(chatKey, msgId);
    const result = await service.enrich(chatKey, [{ replyToMid: msgId, selfId: '10000' }], {
      recentImage: i < 5 ? () => assert.fail('无法读取引用图时不应拿另一张图替代') : undefined,
    });
    if (i === 0) {
      const [view] = result.body.images[0];
      assert.equal(view.handle, 'img1');
      assert.deepEqual(readFileSync(view.originalPath), bytes);
    } else assert.equal(result.body.images, undefined);
    await result.release();
  }
  assert.deepEqual(calls, ['1', '2', '3', '4'].map((id) => ['get_msg', id]));
});

test('本地引用按相对路径去重，支持三种目录，拒绝越界、链接、空文件及过大文件', async (t) => {
  const root = temp(t);
  const dir = join(root, 'data');
  const paths = ['searched-images/a.png', 'generated-images/a.png', 'stickers/images/a.png'];
  for (const [index, path] of paths.entries()) {
    mkdirSync(join(dir, path, '..'), { recursive: true });
    writeFileSync(join(dir, path), Buffer.from([255, 216, 255, index]));
    assert.equal(safeLocalImagePath(dir, path), realpathSync.native(join(dir, path)));
  }
  const service = new MediaService(dir, { slice: async (path) => [path] });
  const media = [...paths, paths[0]].map((localPath) => ({ type: 'image', localPath }));
  const result = await service.enrich('group:444', [{ media }]);
  assert.deepEqual(result.body.images.map(([v]) => v.handle), ['img1', 'img2', 'img3']);
  await result.release();
  writeFileSync(join(root, 'outside.jpg'), 'x');
  symlinkSync(root, join(dir, 'stickers', 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
  linkSync(join(root, 'outside.jpg'), join(dir, 'stickers', 'linked.jpg'));
  writeFileSync(join(dir, 'stickers', 'empty.jpg'), '');
  writeFileSync(join(dir, 'stickers', 'big.jpg'), '');
  const big = join(dir, 'stickers', 'big.jpg');
  writeFileSync(big, Buffer.from([255, 216, 255]));
  truncateSync(big, 20 * 1024 * 1024);
  const local = await service.downloadImage({ localPath: 'stickers/big.jpg' }, null, new AbortController().signal);
  assert.equal(local.body.length, 20 * 1024 * 1024);
  truncateSync(big, 20 * 1024 * 1024 + 1);
  for (const path of ['stickers/escape/outside.jpg', 'stickers/linked.jpg', 'stickers/empty.jpg', 'stickers/big.jpg',
    'stickers/../../outside.jpg', 'stickers/images', 'file://remote/share/x.jpg', 'file:///etc/passwd']) {
    assert.equal(safeLocalImagePath(dir, path), '');
  }
});

test('本地图片清理后使用保留的 file 回退 get_image', async (t) => {
  const calls = [];
  const service = new MediaService(temp(t), {
    download: async (url) => { calls.push(url); return { body: Buffer.from('ffd8ff', 'hex') }; },
  });
  await service.downloadImage({ localPath: 'searched-images/gone.jpg', file: 'abc.png' }, async (name, { file }) => {
    calls.push([name, file]);
    return { url: 'https://example.org/image.jpg' };
  }, new AbortController().signal, 'group');
  assert.deepEqual(calls, [['get_image', 'abc.png'], 'https://example.org/image.jpg']);
});

test('空间配图复用受限下载，单张失败不影响其他图片并可释放路径保护', async (t) => {
  const dataDir = temp(t);
  const attempts = [];
  const service = new MediaService(dataDir, {
    download: async (url, { signal, accept }) => {
      signal.throwIfAborted();
      attempts.push(url);
      assert(accept('image/png'));
      if (url.endsWith('/missing.png')) throw new Error('模拟图片不可用');
      return { body: Buffer.from('89504e470d0a1a0a', 'hex') };
    },
    slice: async (path) => [path],
  });
  const urls = ['file:///local.jpg', 'https://cdn.example/missing.png', 'https://cdn.example/ok.png',
    'https://cdn.example/ok.png', 'https://cdn.example/overflow.png'];
  const { images, release } = await service.fetchImages(urls);
  assert.deepEqual(attempts, urls.slice(1, 3));
  assert.equal(images.length, 1);
  const [view] = images[0];
  assert.equal(view.handle, 'img1');
  assert.equal(view.originalPath, view.path);
  assert.equal(view.path, join(mediaDirectory(dataDir), view.file));
  assert(existsSync(view.path) && service.protectedPaths.has(view.path));
  await release();
  await release();
  assert.equal(service.protectedPaths.size, 0);
  service.stop();
  const stopped = await service.fetchImages(urls);
  assert.deepEqual(stopped.images, []);
  assert.equal(attempts.length, 2);
  await stopped.release();
});

test('JSON 及 XML 分享卡会保存标题、摘要和跳转链接', () => {
  const card = {
    meta: { detail_1: { title: '公园里的猫', desc: '哔哩哔哩', qqdocurl: 'https://b23.tv/abc', preview: 'https://i0.hdslb.com/cat.jpg' } },
    prompt: '[分享] 哔哩哔哩',
  };
  const ordinary = { prompt: '[分享] 新闻', meta: { news: { title: '今日 &amp; 明日', desc: '新闻正文', jumpUrl: 'https://example.com/news/' } } };
  const xml = '<msg url="https://example.org/?a=1&amp;b=2"><item><title><![CDATA[分享标题]]></title><summary>一段 &lt;文字&gt;</summary></item></msg>';
  assert.deepEqual(parseCard('json', jsonSegment(card).data), {
    title: '公园里的猫', description: '哔哩哔哩', url: 'https://b23.tv/abc', preview: 'https://i0.hdslb.com/cat.jpg',
  });
  assert.equal(parseCard('json', jsonSegment(ordinary).data).title, '今日 & 明日');
  assert.equal(parseCard('json', jsonSegment({ meta: { music: { title: '歌曲', jumpUrl: 'https://example.org/song' } } }).data).title, '歌曲');
  assert.deepEqual(parseCard('xml', { data: xml }), {
    title: '分享标题', description: '一段 <文字>', url: 'https://example.org/?a=1&b=2', preview: '',
  });
  assert.equal(parseCard('json', { data: '{invalid' }), null);
  assert.equal(parseCard('xml', { data: '<!DOCTYPE x SYSTEM "file:///ignored"><msg />' }), null);
  const event = normalizeEvent({ post_type: 'message', message_type: 'group', group_id: 321, user_id: 123, message_id: 1,
    message: [jsonSegment(card), jsonSegment(ordinary), { type: 'xml', data: { data: xml } }] });
  assert.match(event.content, /公园里的猫.*今日 & 明日.*分享标题/u);
  assert.deepEqual(event.media.map(({ type }) => type), ['card', 'card', 'card']);
});

test('已有消息库升级媒体字段时保留旧消息和撤回状态', (t) => {
  const path = join(temp(t), 'legacy.db');
  const legacy = new DatabaseSync(path);
  legacy.exec("CREATE TABLE messages (id INTEGER PRIMARY KEY, chat_key TEXT NOT NULL, scope TEXT NOT NULL, msg_id TEXT NOT NULL, sender_id TEXT NOT NULL, sender_name TEXT NOT NULL, reply_to_mid TEXT NOT NULL, content TEXT NOT NULL, ts INTEGER NOT NULL, recalled INTEGER NOT NULL DEFAULT 0, is_self INTEGER NOT NULL DEFAULT 0, UNIQUE(chat_key, msg_id))");
  legacy.prepare('INSERT INTO messages VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0)')
    .run('group:321', 'group', '123', '432', '发送者', '', '[图片]', 12345);
  legacy.close();
  const store = new MemoryStore(path);
  try {
    assert.deepEqual(store.mediaMessage('group:321', '123'), { content: '[图片]', recalled: true, media: [] });
    const message = normalizeEvent({ post_type: 'message', message_type: 'group', group_id: 321, user_id: 432, message_id: 124,
      message: [{ type: 'image', data: { file: 'new.image' } }] });
    assert(store.insert(message));
    assert.equal(store.mediaMessage('group:321', '124').media[0].file, 'new.image');
    assert.equal(store.mediaMessage('private:321', '124'), undefined);
  } finally { store.close(); }
});

test('Bilibili 短链检查跳转主机，BV 和 av 使用公共元数据接口', async () => {
  const visited = [];
  const download = async (url, options) => {
    visited.push(url);
    if (url.startsWith('https://b23.tv/')) {
      assert.equal(options.headersOnly, true);
      assert.equal(options.enforceUrl(new URL('https://www.bilibili.com/video/BV1abcde1234')), true);
      assert.equal(options.enforceUrl(new URL('https://bilibili.com.example.org/')), false);
      return { url: 'https://www.bilibili.com/video/BV1abcde1234' };
    }
    assert.equal(options.enforceUrl(new URL(url)), true);
    return { body: Buffer.from(JSON.stringify({ code: 0, data: {
      title: '长视频', owner: { name: '测试作者' }, duration: 96, stat: { view: 1024, like: 32 }, desc: '简介片段',
    } })) };
  };
  assert(isBilibiliVideo('https://b23.tv/link'));
  assert(!isBilibiliVideo('https://bilibili.com.example.org/video/BV1abcde1234'));
  assert.deepEqual(await bilibiliInfo('https://b23.tv/link', download), {
    url: 'https://www.bilibili.com/video/BV1abcde1234', title: '长视频', uploader: '测试作者',
    durationSeconds: 96, views: 1024, likes: 32, description: '简介片段',
  });
  await bilibiliInfo('https://www.bilibili.com/video/av123', download);
  assert.deepEqual(visited, ['https://b23.tv/link', 'https://api.bilibili.com/x/web-interface/view?bvid=BV1abcde1234',
    'https://api.bilibili.com/x/web-interface/view?aid=123']);
  await assert.rejects(bilibiliInfo('https://www.bilibili.com/video/av123', async () => ({ body: Buffer.from('{"code":-404}') })), /不可用/u);
});

test('合并转发展开嵌套节点和图片，限制深度、消息数、字符数并处理空响应', async () => {
  const fetched = [];
  const data = new Map([
    ['first', { message: [{ sender: { nickname: '阿一' }, time: 1796613780, message: [
      textSegment('见下面'), jsonSegment({ meta: { news: { title: '卡片题目' } } }), forwardSegment('second'),
    ] }] }],
    ['second', { content: [{ type: 'node', data: { nickname: '阿二', content: [
      { type: 'image', data: { url: 'https://example.org/image.png' } }, forwardSegment('third'),
    ] } }] }],
    ['third', [{ name: '阿三', content: [forwardSegment('fourth'), forwardSegment('first')] }]],
    ['bulk', Array.from({ length: 60 }, (_, id) => ({ name: '发言人' + id, content: [textSegment('短消息')] }))],
    ['wide', [{ name: '长文', content: [textSegment('长'.repeat(8000))] }]],
  ]);
  const action = async (name, { id }) => { assert.equal(name, 'get_forward_msg'); fetched.push(id); return data.get(id); };
  const small = await expandForwards([{ id: 'first' }, { id: 'missing' }], { action, parseSegments });
  assert.deepEqual(fetched, ['first', 'second', 'third', 'missing']);
  assert.equal(small.messages, 3);
  assert.match(small.text, /UTC 阿一：见下面.*卡片题目/u);
  assert.match(small.text, /阿二：\[图片\]/u);
  assert.match(small.text, /更深的转发已省略|无法读取这条转发/u);
  assert.match(small.text, /无法读取这条转发/u);
  assert.equal(small.media.find((item) => item.type === 'image').url, 'https://example.org/image.png');
  const bulk = await expandForwards([{ id: 'bulk' }], { action, parseSegments });
  assert.equal(bulk.messages, 40);
  assert.doesNotMatch(bulk.text, /发言人40：/u);
  const wide = await expandForwards([{ id: 'wide' }], { action, parseSegments });
  assert.equal(wide.text.length, 4000);
});

function response(statusCode, headers, body = []) {
  return Object.assign(Readable.from(body), { statusCode, headers });
}

test('安全网页读取提取标题和正文，连接使用已校验的 DNS 地址', async () => {
  const checked = [];
  const pinned = [];
  const page = '<!doctype html><head><title>Alpha &amp; Beta</title></head><nav>导航</nav><main><script>不要读</script><h1>故事</h1><p>正文 &lt;1&gt;</p></main>';
  const fetched = await downloadPublic('https://example.org/', {
    resolveHost: async (hostname) => {
      checked.push(hostname);
      return [{ address: '93.184.216.34', family: 4 }];
    },
    request: async (url, options) => {
      assert.equal(options.agent, false);
      options.lookup(url.hostname, { all: false }, (error, address, family) => {
        assert.ifError(error);
        pinned.push([address, family]);
      });
      return url.hostname === 'example.org' ? response(302, { location: 'https://example.net/page' }) :
        response(200, { 'content-type': 'text/html; charset=utf-8' }, [Buffer.from(page)]);
    },
  });
  assert.deepEqual(checked, ['example.org', 'example.net']);
  assert.deepEqual(pinned, [['93.184.216.34', 4], ['93.184.216.34', 4]]);
  assert.deepEqual(readablePage(fetched.body, fetched.type), { title: 'Alpha & Beta', text: '故事 正文 <1>' });
  assert.equal(readablePage('x'.repeat(1700), 'text/plain').text.length, 1500);
});

test('网页下载拒绝私网、混合 DNS、重定向到内网和超限响应', async (t) => {
  const prevBlocked = process.env.QQ_AGY_BLOCKED_HOSTS;
  process.env.QQ_AGY_BLOCKED_HOSTS = '203.0.113.10';
  t.after(() => { if (prevBlocked === undefined) delete process.env.QQ_AGY_BLOCKED_HOSTS; else process.env.QQ_AGY_BLOCKED_HOSTS = prevBlocked; });
  const neverConnect = async () => { assert.fail('非公网请求不应发出'); };
  for (const url of ['http://127.0.0.1/', 'http://2130706433/', 'https://10.0.0.4/', 'http://169.254.169.254/',
    'https://[::1]/', 'https://[::ffff:7f00:1]/', 'https://[fe80::1]/', 'http://203.0.113.10/']) {
    await assert.rejects(downloadPublic(url, { request: neverConnect }), /非公网/u);
  }
  assert(publicAddress('2606:4700:4700::1111'));
  await assert.rejects(downloadPublic('https://example.org/', {
    resolveHost: async () => [{ address: '93.184.216.34', family: 4 }, { address: '192.168.1.5', family: 4 }], request: neverConnect,
  }), /非公网/u);
  let requests = 0;
  const wire = {
    resolveHost: async () => [{ address: '93.184.216.34', family: 4 }],
    request: async () => { requests++; return response(302, { location: 'http://127.0.0.1/' }); },
  };
  await assert.rejects(downloadPublic('https://example.org/', wire), /非公网/u);
  assert.equal(requests, 1);
  await assert.rejects(downloadPublic('https://example.org/', {
    ...wire, maxBytes: 4, request: async () => response(200, {}, [Buffer.from('longer')]),
  }), /下载超过长度/u);
  await assert.rejects(downloadPublic('https://example.org/', {
    ...wire, maxRedirects: 1, request: async () => response(302, { location: '/moved' }),
  }), /重定向超过上限/u);
});

test('公开域名的 TUN DNS 结果允许并固定 Fake-IP，存在 IPv4 时优先使用', async () => {
  const fake = { address: '198.18.0.130', family: 4 };
  const v6 = { address: '2606:4700:4700::1111', family: 6 };
  const domain = 'multimedia.nt.qq.com.cn';
  assert.equal(publicAddress(fake.address), false);
  for (const [answers, expected] of [[[fake], fake], [[v6, fake], fake], [[v6], v6]]) {
    const fetched = await downloadPublic('https://' + domain + '/image', {
      resolveHost: async (host) => { assert.equal(host, domain); return answers; },
      request: async (url, options) => {
        assert.equal(options.family, expected.family);
        options.lookup(url.hostname, { all: true }, (error, addresses) => {
          assert.ifError(error);
          assert.deepEqual(addresses, [expected]);
        });
        return response(200, { 'content-type': 'image/png' }, [Buffer.from('mock image')]);
      },
    });
    assert.equal(fetched.body.toString(), 'mock image');
  }
});

test('Fake-IP 例外拒绝裸 IP、本地域名和混合禁访 DNS 结果，重定向重新检查', async (t) => {
  const prevBlocked = process.env.QQ_AGY_BLOCKED_HOSTS;
  process.env.QQ_AGY_BLOCKED_HOSTS = '203.0.113.10';
  t.after(() => { if (prevBlocked === undefined) delete process.env.QQ_AGY_BLOCKED_HOSTS; else process.env.QQ_AGY_BLOCKED_HOSTS = prevBlocked; });
  const fake = { address: '198.18.0.130', family: 4 };
  const neverConnect = () => assert.fail('禁访地址不应发出请求');
  const localHosts = ['198.18.0.130', '198.19.255.255', '[::ffff:198.18.0.130]', 'printer', 'printer.local',
    'printer.localhost', 'printer.lan', 'printer.internal', 'printer.home.arpa', 'printer.localdomain', 'printer.LOCAL.', 'home.arpa'];
  for (const host of localHosts) {
    await assert.rejects(downloadPublic('http://' + host + '/', {
      resolveHost: async () => [fake], request: neverConnect,
    }), /非公网/u);
  }
  for (const address of ['127.0.0.1', '192.168.1.1', '10.0.0.8', '172.16.0.3', '100.64.0.5',
    '169.254.1.1', '0.0.0.1', '203.0.113.10', '::1', 'fd00::1', 'fe80::1']) {
    await assert.rejects(downloadPublic('https://multimedia.nt.qq.com.cn/', {
      resolveHost: async () => [fake, { address, family: address.includes(':') ? 6 : 4 }], request: neverConnect,
    }), /非公网/u);
  }
  const requested = [];
  await assert.rejects(downloadPublic('https://multimedia.nt.qq.com.cn/', {
    resolveHost: async () => [fake],
    request: async (url) => {
      requested.push(url.hostname);
      return response(302, { location: 'http://printer.local/' });
    },
  }), /非公网/u);
  assert.deepEqual(requested, ['multimedia.nt.qq.com.cn']);
});

test('图片下载失败记录脱敏类别，签名地址不进入告警', async (t) => {
  const warnings = [];
  const signed = 'https://multimedia.nt.qq.com.cn/download?rkey=mock-sensitive-signature';
  const media = new MediaService(temp(t), {
    client: {}, store: {}, parseSegments, log: { warn: (warning) => warnings.push(warning) },
    download: async (url) => { throw Object.assign(new Error('Lookup failed: ' + url), { code: 'ENOTFOUND' }); },
  });
  const result = await media.enrich('private:12345', [{ media: [{ type: 'image', url: signed }] }]);
  assert.equal(result.body.unavailableImages, 1);
  assert.deepEqual(warnings, ['图片下载失败：DNS 解析失败']);
  assert.doesNotMatch(warnings.join(' '), /multimedia|rkey|mock-sensitive-signature/u);
  await result.release();
  media.stop();
});

const pythonBin = process.platform === 'win32' ? 'python' : 'python3';

test('长截图分为可读重叠 PNG，旧缓存按上限清理并保留使用中的图片', async (t) => {
  const dir = mediaDirectory(temp(t));
  const image = join(dir, pngName());
  const python = spawnSync(pythonBin, ['-E', '-P', '-c',
    'from PIL import Image\nimport sys\nim=Image.new("RGB",(180,3700))\nfor y in range(3700): im.paste((y % 251,y // 251,12),(0,y,180,y+1))\nim.save(sys.argv[1])', image], { encoding: 'utf8' });
  assert.equal(python.status, 0, python.stderr);
  const tiles = await sliceScreenshot(image);
  assert.equal(tiles.length, 3);
  const verification = spawnSync(pythonBin, ['-E', '-P', '-c',
    'from PIL import Image\nimport sys\nimages=[Image.open(p) for p in sys.argv[1:]]\nfor im in images: im.load(); assert im.width==180 and im.height<2000\nfor a,b in zip(images,images[1:]): assert a.crop((0,a.height-80,a.width,a.height)).tobytes()==b.crop((0,0,b.width,80)).tobytes()\nassert sum(im.height for im in images)-160==3700',
    ...tiles], { encoding: 'utf8' });
  assert.equal(verification.status, 0, verification.stderr);
  const compressed = join(dir, 'qzone.jpg');
  const jpeg = spawnSync(pythonBin, ['-E', '-P', 'src/slice-media.py', image, compressed, '--jpeg'], { encoding: 'utf8' });
  assert.equal(jpeg.status, 0, jpeg.stderr);
  const jpegCheck = spawnSync(pythonBin, ['-E', '-P', '-c',
    'from PIL import Image\nimport sys\nim=Image.open(sys.argv[1]); im.load(); assert im.format=="JPEG" and im.mode=="RGB" and max(im.size)==2048',
    compressed], { encoding: 'utf8' });
  assert.equal(jpegCheck.status, 0, jpegCheck.stderr);
  assert.deepEqual(await sliceScreenshot(image, { python: 'missing-test-python-executable' }), [image]);
  assert(tiles.every(existsSync));
  const pinned = join(dir, pngName());
  writeFileSync(pinned, 'leased');
  utimesSync(pinned, 1, 1);
  for (let count = 0; count < 56; count++) {
    const file = join(dir, pngName());
    writeFileSync(file, 'cache');
    utimesSync(file, count + 2, count + 2);
  }
  writeFileSync(join(dir, 'leave.txt'), 'other');
  await pruneMedia(dir, 50, new Set([pinned]));
  assert(existsSync(pinned));
  assert(tiles.every(existsSync));
  assert.equal(readdirSync(dir).filter((file) => file.endsWith('.png')).length, 51);
  await pruneMedia(dir);
  assert(!existsSync(pinned));
  assert(existsSync(join(dir, 'leave.txt')));
  assert.equal(readdirSync(dir).filter((file) => file.endsWith('.png')).length, 50);
});

test('超像素图片在 EXIF 解码之前被截断', () => {
  const check = spawnSync(pythonBin, ['-E', '-P', '-c', [
    'import runpy,sys',
    'from unittest.mock import MagicMock,patch',
    'mod=runpy.run_path("src/slice-media.py")',
    'image=MagicMock(); image.__enter__.return_value.width=7000; image.__enter__.return_value.height=7000',
    'with patch("PIL.Image.open",return_value=image), patch("PIL.ImageOps.exif_transpose",side_effect=AssertionError("decoded too early")):',
    ' sys.argv=["slice-media.py","mock.png","mock"]; mod["main"]()',
  ].join('\n')], { encoding: 'utf8' });
  assert.equal(check.status, 0, check.stderr);
  assert.equal(check.stdout.trim(), '0');
});

test('钩子和流式输出只接受搜索与媒体文件，任何 PC 工具、外部路径或绕行均拒绝', (t) => {
  const root = temp(t);
  const dir = mediaDirectory(root);
  const scoped = join(dir, pngName());
  const outside = join(root, 'outside.png');
  const hardlink = join(dir, pngName());
  writeFileSync(scoped, 'test image');
  writeFileSync(outside, 'outside');
  linkSync(outside, hardlink);
  const fixture = (name, args) => ({ hookEventName: 'PreToolUse', toolCall: { name, args } });
  const search = fixture('search_web', { query: '公开信息' });
  const read = fixture('read_file', { Path: scoped });
  assert.equal(mediaHookDecision(search, dir).decision, 'auto_approve');
  assert.equal(mediaHookDecision(read, dir).decision, 'auto_approve');
  assert.equal(mediaHookDecision(fixture('view_file', { AbsolutePath: join('media', basename(scoped)) }), dir).decision, 'auto_approve');
  assert.equal(mediaHookDecision(search, dir, false).decision, 'deny');
  const denied = [
    ...['run_command', 'command', 'shell', 'write_to_file', 'write_file', 'edit_file', 'delete', 'browser_subagent', 'invoke_subagent', 'call_mcp_tool', 'manage_task'].map((name) =>
      fixture(name, { Path: scoped })),
    fixture('read_file', { Path: outside }), fixture('read_file', { Path: hardlink }), fixture('read_file', { Path: dir }),
    fixture('read_file', { Path: 'media/../media/' + basename(scoped) }), fixture('read_file', { Path: 'media\\..\\outside.png' }),
    fixture('read_file', { Path: scoped, AbsolutePath: outside }), fixture('read_file', { Path: scoped + ':secret' }),
  ];
  const result = { event: 'result', result: { response: 'ok' } };
  const toRecord = ({ toolCall }) => ({ event: 'step_update', step_update: { step_type: 'tool', tool_name: toolCall.name,
    tool_info: { name: toolCall.name, parameters: toolCall.args } } });
  const ndjson = (...records) => records.map((record) => JSON.stringify(record)).join('\n');
  assert.equal(parseAgyOutput(ndjson(toRecord(search), toRecord(read), result), '', '', dir).text, 'ok');
  for (const item of denied) {
    assert.equal(mediaHookDecision(item, dir).decision, 'deny', JSON.stringify(item));
    assert.throws(() => parseAgyOutput(ndjson(toRecord(item), result), '', '', dir), /许可范围之外/u);
  }
  const runtime = prepareAgyProfile(root);
  const child = spawnSync(process.execPath, ['--input-type=module', '-e',
    'import {runHook} from ' + JSON.stringify(new URL('../src/media-policy.js', import.meta.url).href) + ';runHook()'], {
    ...runtime, input: JSON.stringify(read), encoding: 'utf8',
  });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(JSON.parse(child.stdout).decision, 'auto_approve');
});

const ntImage = 'https://multimedia.nt.qq.com.cn/download?appid=42&rkey=expired';
const mockPng = { body: Buffer.from('89504e470d0a1a0a', 'hex') };

function imageRecovery(t, action, download) {
  const warnings = [];
  const service = new MediaService(temp(t), { client: { action }, download, slice: async (file) => [file],
    log: { warn: (message) => warnings.push(message) } });
  t.after(() => service.stop());
  const fetchImage = async (scope, url = ntImage, file = '') => {
    const result = await service.enrich(scope + ':12345', [{ media: [{ type: 'image', url, file }] }]);
    try { return result.originals.size; } finally { await result.release(); }
  };
  return { service, fetchImage, warnings };
}

test('QQ NT 图片 HTTP 400 后按群聊与私聊换签，跨轮缓存并强制更新相同或已失效的签名', async (t) => {
  let version = 1;
  const actions = [], attempts = [];
  const { fetchImage, warnings } = imageRecovery(t, async (name, params) => {
    actions.push([name, params]);
    return { group_key: '&rkey=g' + version, private_key: 'rkey=p' + version, expired_time: Date.now() / 1000 + 600 };
  }, async (url) => {
    const parsed = new URL(url);
    const key = parsed.searchParams.get('rkey');
    attempts.push(key);
    if (parsed.searchParams.get('appid') !== '42' || !['g' + version, 'p' + version].includes(key)) throw new Error('HTTP 400');
    return mockPng;
  });
  assert.equal(await fetchImage('group'), 1);
  assert.equal(await fetchImage('private'), 1);
  assert.equal(await fetchImage('group'), 1);
  assert.deepEqual(actions, [['get_rkey', {}]]);
  version = 2;
  assert.equal(await fetchImage('group', ntImage.replace('expired', 'g1')), 1);
  version = 3;
  assert.equal(await fetchImage('private'), 1);
  assert.equal(actions.length, 3);
  assert.deepEqual(attempts, ['expired', 'g1', 'expired', 'p1', 'expired', 'g1', 'g1', 'g2', 'expired', 'p2', 'p3']);
  assert.deepEqual(warnings, []);
});

test('临近过期的签名不缓存，同轮并发图片共享刷新，五分钟后重新获取', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  let count = 0;
  const { service, fetchImage } = imageRecovery(t, async () => {
    count++;
    return { group_key: 'valid', expired_time: now + (count === 1 ? 50000 : 3600000) };
  }, async (url) => {
    if (new URL(url).searchParams.get('rkey') !== 'valid') throw new Error('HTTP 403');
    return mockPng;
  });
  const result = await service.enrich('group:123', [{ media: [1, 2].map((id) => ({ type: 'image', url: ntImage + '&id=' + id })) }]);
  try { assert.equal(result.originals.size, 2); } finally { await result.release(); }
  assert.equal(count, 1);
  assert.equal(await fetchImage('group'), 1);
  assert.equal(count, 2);
  now += 300001;
  assert.equal(await fetchImage('group'), 1);
  assert.equal(count, 3);
});

test('换签失败或非 QQ NT 地址只通过文件名刷新，不向仿冒域名和 HTTP 地址注入签名', async (t) => {
  const calls = [], attempts = [];
  const replacement = 'https://example.org/new.png';
  const { fetchImage } = imageRecovery(t, async (name, params) => {
    calls.push([name, params]);
    if (name === 'get_rkey') throw new Error('unsupported');
    return { url: replacement };
  }, async (url) => {
    attempts.push(url);
    if (url !== replacement) throw new Error('HTTP 404');
    return mockPng;
  });
  for (const url of [ntImage, 'https://nt.qq.com.cn.example.org/x', 'http://multimedia.nt.qq.com.cn/x', 'https://example.org/x']) {
    assert.equal(await fetchImage('group', url, 'one.png'), 1);
    assert.deepEqual(attempts.splice(0), [url, replacement]);
    if (url === ntImage) assert.deepEqual(calls.shift(), ['get_rkey', {}]);
    assert.deepEqual(calls.splice(0), [['get_image', { file: 'one.png', download: false }]]);
  }
  assert.equal(await fetchImage('private', '', 'one.png'), 1);
  assert.deepEqual(calls, [['get_image', { file: 'one.png' }]]);
});

test('无效签名和重复链接不重试，最终异常与日志均不带原始地址', async (t) => {
  const attempts = [];
  const { service, fetchImage, warnings } = imageRecovery(t, async (name) =>
    name === 'get_rkey' ? { group_key: 'invalid key&x=1' } : { url: ntImage },
  async (url) => { attempts.push(url); throw new Error('HTTP 400 ' + url); });
  assert.equal(await fetchImage('group', ntImage, 'one.png'), 0);
  assert.equal(attempts.length, 1);
  assert.deepEqual(warnings, ['图片下载失败：请求或图片处理异常']);
  await assert.rejects(service.saveImage({ url: ntImage }, async () => { throw new Error(ntImage); },
    new AbortController().signal, new Set(), 'group'), (error) => error.message === '请求或图片处理异常');
});

test('换签请求期间中止后不再发起下载或文件名回退', async (t) => {
  const parent = new AbortController();
  let downloads = 0;
  const actions = [];
  const { service, warnings } = imageRecovery(t, async (name) => {
    actions.push(name);
    parent.abort();
    return { group_key: 'unused' };
  }, async () => { downloads++; throw new Error('HTTP 400'); });
  const result = await service.enrich('group:123', [{ media: [{ type: 'image', url: ntImage, file: 'one' }] }], { signal: parent.signal });
  await result.release();
  assert.equal(downloads, 1);
  assert.deepEqual(actions, ['get_rkey']);
  assert.deepEqual(warnings, []);
});

test('转发字段别名及 SnowLuma 分场景换签，兼容空数组和另一种对象字段', async (t) => {
  for (const key of ['res_id', 'forward_id']) assert.equal(richPart('forward', { [key]: 'abc' }).id, 'abc');
  let now = 1800000000000;
  t.mock.method(Date, 'now', () => now);
  const replies = [
    [{ type: 10, rkey: 'p', create_time: now / 1000, ttl: 120 }, { type: 20, rkey: 'g', create_time: now / 1000, ttl: 600 }],
    { group_rkey: 'g', private_rkey: 'p', expired_time: 'bad' }, [],
  ];
  let expected;
  const { fetchImage } = imageRecovery(t, async () => replies.shift(), async (url) => {
    if (new URL(url).searchParams.get('rkey') !== expected) throw new Error('HTTP 403');
    return mockPng;
  });
  expected = 'p';
  assert.equal(await fetchImage('private'), 1);
  now += 125000;
  expected = 'g';
  assert.equal(await fetchImage('group'), 1);
  assert.equal(replies.length, 2);
  expected = 'p';
  assert.equal(await fetchImage('private'), 1);
  assert.equal(replies.length, 1);
  now += 65000;
  assert.equal(await fetchImage('private'), 0);
});

test('不同会话最多并行三次图片下载，Pillow 子进程互斥且排队可取消', async (t) => {
  let active = 0, peak = 0;
  const download = async () => {
    peak = Math.max(peak, ++active);
    await new Promise((resolve) => setTimeout(resolve, 15));
    active--;
    return mockPng;
  };
  const services = [1, 2].map(() => imageRecovery(t, null, download).fetchImage);
  await Promise.all(Array.from({ length: 8 }, (_, i) => services[i % 2]('group', 'https://example.org/' + i)));
  assert.equal(peak, 3);
  const args = ['-c', 'import time;print(time.time());time.sleep(0.12);print(time.time())'];
  const first = runPillow(pythonBin, args, undefined, 5000);
  const controller = new AbortController();
  const skipped = assert.rejects(runPillow(pythonBin, args, controller.signal, 5000), { name: 'AbortError' });
  controller.abort();
  const second = runPillow(pythonBin, args, undefined, 5000);
  const [a, b] = await Promise.all([first, second, skipped]);
  assert(Number(a.split(/\s+/u)[1]) <= Number(b.split(/\s+/u)[0]));
});

test('图片进程中止后等待一秒再强杀，正常退出取消强杀', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const exits of [true, false]) {
    const child = new EventEmitter(), calls = [], controller = new AbortController();
    child.kill = (signal) => calls.push(signal);
    terminateOnAbort(child, controller.signal);
    controller.abort();
    t.mock.timers.tick(999);
    assert.deepEqual(calls, ['SIGTERM']);
    if (exits) child.emit('close');
    t.mock.timers.tick(1);
    assert.deepEqual(calls, exits ? ['SIGTERM'] : ['SIGTERM', 'SIGKILL']);
  }
});

test('超过 1600 万像素的截图在解码前拒绝转码', async (t) => {
  const dir = temp(t);
  const file = join(dir, 'oversize.png');
  const output = join(dir, 'converted.png');
  const create = spawnSync(pythonBin, ['-E', '-P', '-c',
    'from PIL import Image;import sys;Image.new("1",(4001,4000)).save(sys.argv[1])', file]);
  assert.equal(create.status, 0);
  await assert.rejects(runPillow(pythonBin, ['src/slice-media.py', file, output, '--png'], undefined, 5000));
  assert(!existsSync(output));
});

test('引用已清理的本地图会回查 QQ，支持 CDN 和 file 字段的安全本地 URI', async (t) => {
  const dir = temp(t);
  mkdirSync(join(dir, 'searched-images'));
  const file = join(dir, 'searched-images', 'original.jpg');
  const bytes = Buffer.from('ffd8ff01', 'hex');
  writeFileSync(file, bytes);
  const calls = [];
  const cdn = 'https://example.org/original.jpg';
  const service = new MediaService(dir, {
    store: { mediaMessage: () => ({ media: [{ type: 'image', localPath: 'searched-images/gone.jpg' }] }) },
    parseSegments, slice: async (path) => [path],
    client: { async action(name, { message_id }) {
      calls.push(name);
      const data = message_id === '1' ? { url: cdn } : { file: pathToFileURL(file).href };
      return { message_type: 'group', group_id: 444, message: [{ type: 'image', data }] };
    } },
    download: async (url) => { calls.push(url); return { body: bytes }; },
  });
  for (const replyToMid of ['1', '2']) {
    const result = await service.enrich('group:444', [{ replyToMid }]);
    assert.deepEqual(readFileSync(result.originals.get('img1')), bytes);
    await result.release();
  }
  assert.deepEqual(calls, ['get_msg', cdn, 'get_msg']);
});

test('mediaHookDecision 放行 read_file 的合法 ImageOptions，拒绝非法清晰度或附加字段', (t) => {
  const dir = temp(t);
  const mediaDir = mediaDirectory(dir);
  const file = join(mediaDir, 'sample.png');
  writeFileSync(file, Buffer.from('89504e47', 'hex'));
  const call = (args) => mediaHookDecision({ hookEventName: 'PreToolUse', toolCall: { name: 'read_file', args } }, mediaDir);
  for (const res of ['low', 'medium', 'high', 'HIGH']) {
    assert.equal(call({ Path: file, ImageOptions: { MediaResolution: res } }).decision, 'auto_approve');
  }
  for (const bad of [
    { Path: file, ImageOptions: { MediaResolution: 'ultra' } },
    { Path: file, ImageOptions: { MediaResolution: 'high', extra: 1 } },
    { Path: file, ImageOptions: ['high'] },
    { Path: file, ImageOptions: null },
    { Path: file, UnknownOption: true },
  ]) {
    assert.equal(call(bad).decision, 'deny');
  }
});

test('mediaHookDecision 放行合法音视频与对应选项，拒绝跨类型选项和非法参数', (t) => {
  const dir = temp(t);
  const mediaDir = mediaDirectory(dir);
  const mp3 = join(mediaDir, 'voice.mp3');
  const mp4 = join(mediaDir, 'clip.mp4');
  const png = join(mediaDir, 'pic.png');
  for (const p of [mp3, mp4, png]) writeFileSync(p, Buffer.from('000000206674797069736f6d', 'hex'));
  const call = (args) => mediaHookDecision({ hookEventName: 'PreToolUse', toolCall: { name: 'read_file', args } }, mediaDir);
  assert.equal(call({ Path: mp3 }).decision, 'auto_approve');
  assert.equal(call({ Path: mp3, AudioOptions: { StartTime: 0, EndTime: 5000 } }).decision, 'auto_approve');
  assert.equal(call({ Path: mp4, VideoOptions: { StartTime: 0, EndTime: 30000, FPS: 0.5, ContentLayers: ['frames', 'audio'], MediaResolution: 'low' } }).decision, 'auto_approve');
  for (const bad of [
    { Path: mp3, AudioOptions: { StartTime: 5000, EndTime: 5000 } },
    { Path: mp3, AudioOptions: { StartTime: -1 } },
    { Path: mp3, VideoOptions: { FPS: 0.5 } },
    { Path: mp4, AudioOptions: { StartTime: 0, EndTime: 1000 } },
    { Path: mp4, ImageOptions: { MediaResolution: 'high' } },
    { Path: png, VideoOptions: { FPS: 1 } },
    { Path: mp4, VideoOptions: { FPS: 0 } },
    { Path: mp4, VideoOptions: { FPS: 30 } },
    { Path: mp4, VideoOptions: { ContentLayers: ['frames', 'hack'] } },
    { Path: mp4, VideoOptions: { StartTime: 2000, EndTime: 1000 } },
  ]) {
    assert.equal(call(bad).decision, 'deny');
  }
});

test('QQ 语音支持 get_record 转码与文字兜底，QQ 视频按 full 与 frames 双档处理并自动降级超长视频', async (t) => {
  const dir = temp(t);
  const fakeMp3 = Buffer.concat([Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00'), Buffer.alloc(16, 1)]);
  const fakeMp4 = Buffer.from('000000206674797069736f6d00000200', 'hex');
  const fakeJpg = Buffer.from('ffd8ffe000104a464946', 'hex');
  assert.equal(kindOfAudio(fakeMp3), 'mp3');
  assert.equal(kindOfVideo(fakeMp4), 'mp4');
  assert.deepEqual(sampleFrameTimes(40), [3.2, 14, 26, 36]);
  assert.deepEqual(richPart('video', { file: 'a.mp4', url: 'https://example.org/a.mp4' }), { type: 'video', file: 'a.mp4', url: 'https://example.org/a.mp4' });
  assert.deepEqual(richPart('record', { file: 'a.amr', url: 'https://example.org/a.amr' }), { type: 'record', file: 'a.amr', url: 'https://example.org/a.amr' });

  let probeDuration = 30;
  let extractedCount = 0;
  const service = new MediaService(dir, {
    store: { mediaMessage: () => null },
    parseSegments,
    slice: async (p) => [p],
    probeMedia: async () => ({ durationSec: probeDuration, hasAudio: true }),
    extractFrames: async (file, dur, { protect }) => {
      extractedCount++;
      const out = join(dirname(file), 'frame-' + extractedCount + '-f1.jpg');
      protect(out);
      writeFileSync(out, fakeJpg);
      return [{ path: out, atSec: 2.4 }, { path: out, atSec: Math.round((dur || 10) * 0.7) }];
    },
    client: {
      async action(name, params) {
        if (name === 'get_record' && params.file === 'ok.amr') return { out_format: 'mp3', base64: fakeMp3.toString('base64') };
        if (name === 'get_record') throw new Error('no cache');
        if (name === 'get_record_text') return { text: '语音转写兜底内容' };
        return null;
      },
    },
    download: async (url) => {
      if (url.endsWith('.mp4')) return { url, body: fakeMp4, type: 'application/octet-stream' };
      throw new Error('no direct');
    },
  });

  // 1) 语音 get_record 转码 + 失败时 get_record_text 兜底
  const audRes = await service.enrich('group:444', [
    { msgId: '101', media: [{ type: 'record', file: 'ok.amr', url: '' }] },
    { msgId: '102', media: [{ type: 'record', file: 'miss.amr', url: '' }] },
  ]);
  assert.equal(audRes.body.audio.length, 2);
  assert.equal(audRes.body.audio[0].format, 'mp3');
  assert(existsSync(audRes.body.audio[0].path));
  assert.equal(audRes.body.audio[1].transcript, '语音转写兜底内容');
  await audRes.release();

  // 2) videoMode=frames 抽不同时间点截图并删除原 MP4，且不进 originals
  const frameRes = await service.enrich('group:444', [{ media: [{ type: 'video', file: 'v1.mp4', url: 'https://example.org/v1.mp4' }] }], { videoMode: 'frames' });
  assert.equal(frameRes.body.videoFiles, undefined);
  assert.equal(frameRes.body.videoFrames.length, 1);
  assert.equal(frameRes.body.videoFrames[0].frames.length, 2);
  assert.equal(frameRes.originals.size, 0);
  const mediaFilesAfterFrames = readdirSync(mediaDirectory(dir));
  assert(!mediaFilesAfterFrames.some((name) => name.endsWith('.mp4')));
  await frameRes.release();

  // 3) videoMode=full 且 <= 180s 返回完整 MP4
  const fullRes = await service.enrich('group:444', [{ media: [{ type: 'video', file: 'v2.mp4', url: 'https://example.org/v2.mp4' }] }], { videoMode: 'full' });
  assert.equal(fullRes.body.videoFiles.length, 1);
  assert(fullRes.body.videoFiles[0].path.endsWith('.mp4'));
  assert(existsSync(fullRes.body.videoFiles[0].path));
  await fullRes.release();

  // 4) videoMode=full 但超长 (>180s) 自动降级抽帧
  probeDuration = 240;
  const longRes = await service.enrich('group:444', [{ media: [{ type: 'video', file: 'v3.mp4', url: 'https://example.org/v3.mp4' }] }], { videoMode: 'full' });
  assert.equal(longRes.body.videoFiles, undefined);
  assert.equal(longRes.body.videoFrames.length, 1);
  assert.match(longRes.body.videoFrames[0].note, /较长/u);
  await longRes.release();

  // 5) videoMode=audio 仅提取纯音轨 MP3（支持超过 180s 的视频并删除临时 MP4），无音轨视频标记 silentVideos
  let transcodeCalls = 0;
  let probeHasAudio = true;
  const audioOnlyService = new MediaService(dir, {
    store: { mediaMessage: () => null },
    parseSegments,
    probeMedia: async () => ({ durationSec: 240, hasAudio: probeHasAudio }),
    transcodeAudio: async (_src, out, { maxDurationSec }) => {
      transcodeCalls++;
      assert.equal(maxDurationSec, 300);
      writeFileSync(out, Buffer.from('49443303000000000000', 'hex'));
      return out;
    },
    download: async (url) => ({ url, body: fakeMp4, type: 'application/octet-stream' }),
  });
  const mp4Before = readdirSync(mediaDirectory(dir)).filter((name) => name.endsWith('.mp4')).length;
  const onlyAudioRes = await audioOnlyService.enrich('group:444', [{ media: [{ type: 'video', file: 'v4.mp4', url: 'https://example.org/v4.mp4' }] }], { videoMode: 'audio' });
  assert.equal(transcodeCalls, 1);
  assert.equal(onlyAudioRes.body.videoFiles, undefined);
  assert.equal(onlyAudioRes.body.videoFrames, undefined);
  assert.equal(onlyAudioRes.body.audio.length, 1);
  assert.equal(onlyAudioRes.body.audio[0].fromVideo, true);
  assert.equal(onlyAudioRes.body.audio[0].format, 'mp3');
  assert(existsSync(onlyAudioRes.body.audio[0].path));
  assert.equal(readdirSync(mediaDirectory(dir)).filter((name) => name.endsWith('.mp4')).length, mp4Before);
  await onlyAudioRes.release();

  probeHasAudio = false;
  const silentRes = await audioOnlyService.enrich('group:444', [{ media: [{ type: 'video', file: 'v5.mp4', url: 'https://example.org/v5.mp4' }] }], { videoMode: 'audio' });
  assert.equal(transcodeCalls, 1);
  assert.equal(silentRes.body.audio, undefined);
  assert.equal(silentRes.body.silentVideos.length, 1);
  assert.equal(silentRes.body.silentVideos[0].hasAudio, false);
  await silentRes.release();
});

test('多帧 GIF 动图自动抽四帧关键帧，保留原 GIF 供收藏，视频号 SPA 页提取 meta 与 JSON-LD 文字', async (t) => {
  const dir = temp(t);
  const mediaDir = mediaDirectory(dir);
  const gifPath = join(mediaDir, 'anim.gif');
  const gen = spawnSync(pythonBin, ['-E', '-P', '-c',
    'from PIL import Image;import sys;frames=[Image.new("RGB",(64,64),(i*40,100,200)) for i in range(6)];frames[0].save(sys.argv[1],save_all=True,append_images=frames[1:],duration=100,loop=0)',
    gifPath]);
  assert.equal(gen.status, 0);
  const gifBytes = readFileSync(gifPath);
  const service = new MediaService(dir, {
    store: { mediaMessage: () => null },
    parseSegments,
    download: async (url) => ({ url, body: gifBytes, type: 'image/gif' }),
  });
  const res = await service.enrich('group:444', [{ media: [{ type: 'image', file: 'anim.gif', url: 'https://example.org/anim.gif' }] }]);
  assert.equal(res.body.images.length, 1);
  assert.equal(res.body.images[0].length, 4);
  assert.equal(res.body.images[0][0].gifFrame, 1);
  assert.equal(res.body.images[0][3].gifFrame, 4);
  assert.equal(res.body.images[0][0].gifFrames, 4);
  assert(res.originals.get('img1').endsWith('.gif'));
  await res.release();

  const channelsHtml = `<!doctype html><html><head>
    <meta property="og:site_name" content="微信视频号">
    <meta property="og:title" content="星铁5.0前瞻亮点速览">
    <meta property="og:description" content="流萤末光技能演示与新地图介绍">
    <script type="application/ld+json">{"headline":"星铁5.0前瞻亮点速览","description":"3分钟看懂新命途终末"}</script>
  </head><body><div id="app"></div></body></html>`;
  const parsed = readablePage(channelsHtml, 'text/html');
  assert.equal(parsed.title, '星铁5.0前瞻亮点速览');
  assert.match(parsed.text, /微信视频号/u);
  assert.match(parsed.text, /流萤末光技能演示/u);
  assert.match(parsed.text, /3分钟看懂新命途终末/u);
});

test('mediaHookDecision 放行文档表格文本参数并拒绝非法文件，saveReadableFile 按需下载并校验格式', async (t) => {
  const dir = temp(t);
  const mediaDir = mediaDirectory(dir);
  const pdf = join(mediaDir, 'doc.pdf');
  const xlsx = join(mediaDir, 'sheet.xlsx');
  const md = join(mediaDir, 'note.md');
  const zip = join(mediaDir, 'pack.zip');
  for (const p of [pdf, xlsx, md, zip]) writeFileSync(p, 'content');
  const call = (args) => mediaHookDecision({ hookEventName: 'PreToolUse', toolCall: { name: 'read_file', args } }, mediaDir);
  assert.equal(call({ Path: pdf, DocumentOptions: { StartPage: 1, EndPage: 5, ContentLayers: ['page_text'], MediaResolution: 'medium' } }).decision, 'auto_approve');
  assert.equal(call({ Path: xlsx, SpreadsheetOptions: { SheetIndex: 1, VisibleCells: 'A1:D20', ContentLayers: ['data'] } }).decision, 'auto_approve');
  assert.equal(call({ Path: md, StartLine: 1, EndLine: 200 }).decision, 'auto_approve');
  for (const bad of [
    { Path: zip },
    { Path: pdf, DocumentOptions: { StartPage: 5, EndPage: 2 } },
    { Path: pdf, SpreadsheetOptions: { SheetIndex: 1 } },
    { Path: xlsx, DocumentOptions: { StartPage: 1 } },
    { Path: xlsx, SpreadsheetOptions: { VisibleCells: 'bad-range' } },
    { Path: md, DocumentOptions: { StartPage: 1 } },
  ]) {
    assert.equal(call(bad).decision, 'deny');
  }

  let downloads = 0;
  let refreshed = 0;
  const service = new MediaService(dir, {
    store: { mediaMessage: () => null },
    parseSegments,
    client: {
      async action(name) {
        if (name === 'get_group_file_url') { refreshed++; return { url: 'https://example.org/fresh.md' }; }
        return null;
      },
    },
    download: async (url) => {
      downloads++;
      if (url === 'https://example.org/expired.md') throw new Error('expired');
      if (url === 'https://example.org/fresh.md') return { url, body: Buffer.from('# 标题\n第二行\n第三行'), type: 'application/octet-stream' };
      if (url === 'https://example.org/fake.pdf') return { url, body: Buffer.from('NOT A PDF'), type: 'application/pdf' };
      return { url, body: Buffer.from('%PDF-1.7\nbody'), type: 'application/pdf' };
    },
  });
  const mdPart = richPart('file', { name: '手册.md', file_id: '/fid-1', file_size: 30, url: 'https://example.org/expired.md' });
  const zipPart = richPart('file', { name: '压缩包.zip', file_id: '/fid-2', file_size: 100, url: 'https://example.org/a.zip' });
  const fakePdf = richPart('file', { name: '假文档.pdf', file_id: '/fid-3', file_size: 10, url: 'https://example.org/fake.pdf' });

  // readFiles=false 时绝不下载
  const skipped = await service.enrich('group:444', [{ media: [mdPart] }], { readFiles: false });
  assert.equal(skipped.body.files, undefined);
  assert.equal(downloads, 0);
  await skipped.release();

  // readFiles=true 时过期直链回退 get_group_file_url 成功，不支持扩展名与伪造 PDF 合理拦截
  const active = await service.enrich('group:444', [{ media: [mdPart, zipPart] }], { readFiles: true });
  assert.equal(refreshed, 1);
  assert.equal(active.body.files.length, 2);
  assert.equal(active.body.files[0].kind, 'text');
  assert.equal(active.body.files[0].lines, 3);
  assert(existsSync(active.body.files[0].path));
  assert.equal(active.body.files[1].unavailable, true);
  assert.match(active.body.files[1].reason, /\.zip/u);
  await active.release();

  const badPdf = await service.enrich('group:444', [{ media: [fakePdf] }], { readFiles: true });
  assert.equal(badPdf.body.files[0].unavailable, true);
  assert.match(badPdf.body.files[0].reason, /PDF/u);
  await badPdf.release();
});

test('透明底白字 PNG 与透明底动图使用自适应高对比底色，不再铺纯白吞掉内容', async (t) => {
  const dir = mediaDirectory(temp(t));
  const whitePng = join(dir, pngName());
  const darkGif = join(dir, 'transparent-anim.gif');
  const gen = spawnSync(pythonBin, ['-E', '-P', '-c', [
    'from PIL import Image; import sys',
    'im = Image.new("RGBA", (64, 64), (0, 0, 0, 0))',
    'for x in range(16, 48):',
    '    for y in range(24, 40): im.putpixel((x, y), (255, 255, 255, 255))',
    'im.save(sys.argv[1])',
    'frames = []',
    'for i in range(3):',
    '    f = Image.new("RGBA", (64, 64), (0, 0, 0, 0))',
    '    for x in range(10 + i * 4, 30 + i * 4):',
    '        for y in range(20, 40): f.putpixel((x, y), (250, 250, 250, 255))',
    '    frames.append(f)',
    'frames[0].save(sys.argv[2], save_all=True, append_images=frames[1:], duration=100, loop=0, disposal=2)',
  ].join('\n'), whitePng, darkGif], { encoding: 'utf8' });
  assert.equal(gen.status, 0, gen.stderr);

  const flatViews = await sliceScreenshot(whitePng);
  assert.equal(flatViews.length, 1);
  assert.notEqual(flatViews[0], whitePng);
  const checkPng = spawnSync(pythonBin, ['-E', '-P', '-c',
    'from PIL import Image; import sys; im=Image.open(sys.argv[1]); assert im.getpixel((0,0))==(48,52,60) and im.getpixel((32,32))==(255,255,255)',
    flatViews[0]], { encoding: 'utf8' });
  assert.equal(checkPng.status, 0, checkPng.stderr);

  const gifViews = await sliceScreenshot(darkGif);
  assert.equal(gifViews.length, 3);
  const checkGif = spawnSync(pythonBin, ['-E', '-P', '-c',
    'from PIL import Image; import sys; im=Image.open(sys.argv[1]); bg=im.getpixel((0,0)); assert bg!=(255,255,255) and bg==(48,52,60)',
    gifViews[0]], { encoding: 'utf8' });
  assert.equal(checkGif.status, 0, checkGif.stderr);
});
