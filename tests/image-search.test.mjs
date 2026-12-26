import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { makeConfig } from '../src/config.js';
import { parseImageSearchDirective as parse, parseOriginalImageDirective, stripReplyDirectives } from '../src/directives.js';
import { ImageSearcher } from '../src/image-search.js';
import { downloadPublic } from '../src/media-download.js';
import { SendQueue } from '../src/onebot.js';

const png = (value, size = 5000) => Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(size - 8, value)]);
const link = (id) => 'https://image.example/' + id + '.png';
const bing = (...ids) => ids.map((id) => '{&quot;murl&quot;:&quot;' + link(id) + '&quot;}').join(' ');
const works = (...data) => ({ body: { illustManga: { data } } });
const pages = (original, regular, small) => ({ body: [{ urls: { original, regular, small } }] });

function setup(t, injected, settings = {}) {
  const root = mkdtempSync(join(tmpdir(), 'qq-image-search-'));
  const seen = [];
  const unexpected = () => { seen.push('unexpected request'); throw new Error('unexpected'); };
  const searcher = new ImageSearcher(makeConfig({ imageSearch: settings }).imageSearch, root, {
    fetchJson: unexpected, fetchText: unexpected, download: unexpected, log: { warn() {} }, ...injected,
  });
  t.after(async () => {
    await searcher.stop();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    assert.deepEqual(seen, []);
  });
  const sent = [];
  const deliver = async (image) => {
    sent.push({ image, pinned: image.exists(), bytes: readFileSync(image.path) });
    return true;
  };
  const run = (source, count = 2, query = '遐蝶', key = 'a', { quality, ...opts } = {}) =>
    searcher.enqueue(key, { source, count, query, quality }, { deliver, ...opts });
  return { searcher, run, sent, root, deliver, folder: join(root, 'searched-images') };
}

test('搜图配置严格验证，默认每轮最多四张', () => {
  assert.deepEqual(makeConfig().imageSearch, { enabled: true, maxQueued: 4, maxPerHourPerChat: 10,
    maxCountPerTurn: 4, keepFiles: 30, timeoutMs: 30000 });
  for (const [key, low, high] of [['maxQueued', 0, 16], ['maxPerHourPerChat', 1, 60],
    ['maxCountPerTurn', 1, 6], ['keepFiles', 1, 200], ['timeoutMs', 3000, 120000]]) {
    for (const value of [low, high]) assert.equal(makeConfig({ imageSearch: { [key]: value } }).imageSearch[key], value);
    for (const value of [low - 1, high + 1, low + 0.5]) assert.throws(() => makeConfig({ imageSearch: { [key]: value } }), /imageSearch/u);
  }
  assert.throws(() => makeConfig({ imageSearch: { enabled: 1 } }), /imageSearch/u);
});

test('搜图只接受代码外的独立行，控制字符、数量、来源和泄漏处理', () => {
  const simple = '[[SEARCH_IMAGE: 遐蝶]]';
  const tick = String.fromCharCode(96);
  const code = tick.repeat(3) + 'md\n' + simple + '\n' + tick.repeat(3) + '\n' + tick + simple + tick;
  assert.equal(parse(code), null);
  assert.equal(stripReplyDirectives(code), code);
  for (const input of ['前文' + simple, simple + '后文', '[[SEARCH_IMAGE: |count=3]]', '[[SEARCH_IMAGE: 坏指令']) {
    assert.equal(parse(input), null);
    assert.doesNotMatch(stripReplyDirectives(input), /SEARCH_IMAGE/u);
  }
  assert.deepEqual(parse(simple), { query: '遐蝶', source: 'auto', count: 2, quality: 'hd' });
  assert.equal(parse('[[SEARCH_IMAGE: 猫 | QUALITY=OriGinal]]').quality, 'original');
  assert.equal(parse('[[SEARCH_IMAGE: 猫 | quality=HD]]').quality, 'hd');
  assert.equal(parse('[[SEARCH_IMAGE: 猫 | quality=ultra]]').quality, 'hd');
  assert.deepEqual(parse(code + '\n[[search_image: 猫\u0000猫 | SOURCE=PiXiV | count=7]]', 3),
    { query: '猫猫', source: 'pixiv', count: 3, quality: 'hd' });
  assert.deepEqual(parse('[[SEARCH_IMAGE: test | source=invalid | count=-2]]'), { query: 'test', source: 'auto', count: 1, quality: 'hd' });
  const long = parse('[[SEARCH_IMAGE: ' + '🌸'.repeat(125) + '|count=9]]', 6);
  assert.equal(long.query, '🌸'.repeat(120));
  assert.equal(long.count, 4);
  assert.equal(parse(simple, 1).count, 1);
  assert.equal(stripReplyDirectives('没问题\n' + simple).trim(), '没问题');
});

test('引用原图指令支持正负消息号与省略目标，拒绝零和不安全整数，代码示例不执行', () => {
  for (const msgId of ['12345', '-998877', '']) {
    const directive = msgId ? '[[SEND_ORIGINAL: ' + msgId + ']]' : '[[SEND_ORIGINAL]]';
    assert.deepEqual(parseOriginalImageDirective('正文\n  ' + directive), { msgId });
    assert.equal(stripReplyDirectives('正文\n' + directive).trim(), '正文');
    const code = '\x60' + directive + '\x60\n~~~\n' + directive + '\n~~~';
    assert.equal(parseOriginalImageDirective(code), null);
    assert.equal(stripReplyDirectives(code), code);
  }
  for (const input of ['文字[[SEND_ORIGINAL]]', '［［SEND_ORIGINAL：坏指令］］', '[[SEND_ORIGINAL: 未闭合',
    ...['', '0', '-0', '000', '12.3', '9007199254740992', '123456789012345678901'].map((id) => '[[SEND_ORIGINAL: ' + id + ']]')]) {
    assert.equal(parseOriginalImageDirective(input), null);
    assert.doesNotMatch(stripReplyDirectives(input), /SEND_ORIGINAL/u);
  }
});

test('下载头仅允许安全字段，同源保留来源，跨源后永久移除并重新验证地址', async () => {
  const requests = [];
  const locations = ['/other', 'https://cdn.example/x', 'https://img.example/back', 'http://127.0.0.1/local'];
  const headers = { Referer: 'https://www.pixiv.net/', 'User-Agent': 'test', 'Accept-Language': 'zh-CN' };
  const options = {
    headers, resolveHost: async () => [{ address: '8.8.8.8', family: 4 }],
    request: async (url, options) => {
      requests.push(options.headers);
      return Object.assign(Readable.from([]), { statusCode: 302, headers: { location: locations.shift() } });
    },
  };
  await assert.rejects(downloadPublic('https://img.example/a', options), /非公网/u);
  assert.deepEqual(requests.map((r) => r.Referer), [headers.Referer, headers.Referer, undefined, undefined]);
  assert(requests.every((r) => r['User-Agent'] === 'test' && r['Accept-Encoding'] === 'identity'));
  for (const bad of [{ Host: 'localhost' }, { Authorization: 'test' }, { 'user-agent': 'x\r\nCookie: a' }]) {
    await assert.rejects(downloadPublic('https://img.example/a', { ...options, headers: bad }), /请求头/u);
  }
});

for (const source of ['pixiv', 'danbooru']) {
  test(source + ' 默认先发高清样图，样图失效退回原图，记录实际版本', async (t) => {
    const calls = [];
    const { run, sent } = setup(t, {
      async fetchJson(url) {
        if (source === 'danbooru') return [1, 2].map((id) => ({
          id, rating: 'g', file_url: link(id), large_file_url: link('hd' + id),
        }));
        if (url.includes('/search/')) return works({ id: 1 }, { id: 2 });
        const id = url.split('/').at(-2);
        return pages(link(id), link('hd' + id));
      },
      async download(url) {
        calls.push(url);
        if (url === link('hd2')) throw new Error('403');
        return png(calls.length);
      },
    });
    await run(source, 2, 'blue_hair');
    assert.deepEqual(calls, [link('hd1'), link('hd2'), link(2)]);
    assert.deepEqual(sent.map(({ image }) => [image.originalUrl, image.sentUrl, image.isOriginal]),
      [[link(1), link('hd1'), false], [link(2), link(2), true]]);
  });
}

test('搜图来源原子写盘、按会话隔离、重启恢复，仅保留最新 120 条有效记录', async (t) => {
  const { searcher, root, folder } = setup(t, {});
  const image = { source: 'pixiv', key: 'pixiv:1', sentUrl: link('hd'), originalUrl: link(1), isOriginal: false };
  const key = 'group:444';
  const writes = [];
  for (let i = 1; i <= 121; i++) writes.push(searcher.recordSent(key, String(i), image, '猫'));
  writes.push(searcher.recordSent(key, '-13', image, '猫'));
  writes.push(searcher.recordSent('private:444', '-13', { ...image, originalUrl: link(2) }, '狗'));
  for (const invalid of ['', '0', '-0', 'xx', '1'.repeat(21)]) await searcher.recordSent(key, invalid, image, '猫');
  await searcher.recordSent(key, '122', { ...image, originalUrl: 'file:///bad' }, '猫');
  assert.equal(searcher.lookup(key, '-13').query, '猫');
  await Promise.all(writes);
  assert.deepEqual(readdirSync(folder), ['origins.json']);
  const file = join(folder, 'origins.json');
  const records = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(records.length, 120);
  const restored = new ImageSearcher(searcher.settings, root);
  assert.equal(restored.lookup(key, '3'), null);
  const expected = { ...image, query: '猫', title: '', author: '', authorId: '', pageIndex: 0, pageCount: 1, sourceUrl: '' };
  assert.deepEqual(restored.lookup(key, '4'), expected);
  assert.deepEqual(restored.lookup(key, '-13'), expected);
  assert.equal(restored.lookup('private:444', '-13').originalUrl, link(2));
  assert.equal(restored.lookup('group:445', '-13'), null);
  await restored.stop();
  writeFileSync(file, '{broken');
  const corrupt = new ImageSearcher(searcher.settings, root, { log: { warn() {} } });
  assert.equal(corrupt.lookup(key, '-13'), null);
  await corrupt.stop();
});

test('来源文件替换失败只告警，临时文件清理后仍可从内存查找', async (t) => {
  const warnings = [];
  const { searcher, folder } = setup(t, { log: { warn: (message) => warnings.push(message) } });
  mkdirSync(join(folder, 'origins.json'), { recursive: true });
  await searcher.recordSent('group:444', '-42', {
    source: 'pixiv', originalUrl: link(42), sentUrl: link('hd'),
  }, '遐蝶');
  assert.equal(searcher.lookup('group:444', '-42').originalUrl, link(42));
  assert.equal(warnings.length, 1);
  assert.deepEqual(readdirSync(folder), ['origins.json']);
});

test('升级只取已存原图，忽略磁盘请求头和近期去重，重启后仍能原样发送', async (t) => {
  const { searcher, root, folder, sent, deliver } = setup(t, {});
  const key = 'group:444';
  const image = { source: 'pixiv', key: 'pixiv:42', originalUrl: link(42), sentUrl: link('hd'), isOriginal: false };
  await searcher.recordSent(key, '-42', image, '遐蝶');
  const file = join(folder, 'origins.json');
  const [entry] = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, JSON.stringify([{ ...entry, headers: { Authorization: 'not-trusted' } },
    { ...entry, source: 'other', msgId: '1' }, { ...entry, originalUrl: 'file:///tmp/x', msgId: '2' }]));
  const calls = [];
  const restored = new ImageSearcher(searcher.settings, root, {
    async download(url, options) { calls.push({ url, options }); return png(42); },
  });
  restored.recent.set(key, new Set([image.key]));
  assert.equal(restored.lookup(key, '1'), null);
  assert.equal(restored.lookup(key, '2'), null);
  assert.equal(restored.enqueueOriginal('group:445', '-42', { deliver }), null);
  assert.deepEqual(await restored.enqueueOriginal(key, '-42', { deliver }), { found: 1, sent: 1 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, link(42));
  assert.equal(calls[0].options.headers.Referer, 'https://www.pixiv.net/');
  assert.equal(calls[0].options.headers.Authorization, undefined);
  assert.equal(calls[0].options.timeoutMs, 20000);
  assert.equal(calls[0].options.maxBytes, 20 * 1024 * 1024);
  assert.deepEqual(sent[0].bytes, png(42));
  assert.equal(sent[0].image.query, '遐蝶');
  assert.equal(sent[0].image.isOriginal, true);
  assert.equal(sent[0].image.sentUrl, link(42));
  void restored.recordSent(key, '43', sent[0].image, '遐蝶');
  assert.equal(restored.enqueueOriginal(key, '43', { deliver }), null);
  await restored.stop();
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).at(-1).isOriginal, true);
});

test('升级遵守普通搜图的队列、限流与大小限制，失败不改发样图', async (t) => {
  const calls = [];
  const { searcher, run, deliver, sent } = setup(t, {
    maxImageBytes: 5000, download(url, options) { calls.push({ url, options }); return png(1, 5001); },
  }, { maxQueued: 0, maxPerHourPerChat: 1, timeoutMs: 5000 });
  await searcher.recordSent('a', '1', { source: 'danbooru', sentUrl: link('hd'), originalUrl: link(1) }, '猫');
  const job = searcher.enqueueOriginal('a', '1', { deliver });
  assert.equal(run('bing', 1, '猫', 'b'), null);
  assert.deepEqual(await job, { found: 0, sent: 0 });
  assert.equal(run('bing'), null);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.headers['User-Agent'], 'HakimiBot/1.0');
  assert.equal(calls[0].options.timeoutMs, 5000);
  assert.equal(sent.length, 0);
});

test('Pixiv 过滤广告和受限作品，逐张原图优先，超限或失败退回同作品，按会话去重并回收文件', async (t) => {
  const requests = [], downloads = [];
  const { run, sent, folder, searcher } = setup(t, {
    maxImageBytes: 5000,
    async fetchJson(url, options) {
      requests.push({ url, options });
      if (url.includes('/search/')) return works({ id: 41, isAdContainer: true }, { id: 42, xRestrict: '1' },
        { id: 'abc' }, ...[1, 2, 3, 4].map((id) => ({ id })));
      const id = url.split('/').at(-2);
      return pages(link(id), link(id + 'regular'), link(id + 'small'));
    },
    async download(url, opts) {
      downloads.push({ url, opts });
      if (url === link(2)) return { body: png(2, 5001) };
      if (url === link(3)) throw new Error('HTTP 403');
      return { body: png(downloads.length) };
    },
  }, { keepFiles: 1 });
  const original = { quality: 'original' };
  assert.deepEqual(await run('pixiv', 2, '遐蝶', 'a', original), { found: 2, sent: 2 });
  const word = encodeURIComponent('遐蝶 (10000users入り OR 5000users入り OR 1000users入り)');
  assert.equal(requests[0].url, 'https://www.pixiv.net/ajax/search/artworks/' + word
    + '?word=' + word + '&order=date_d&mode=all&p=1&s_mode=s_tag&type=all');
  assert.equal(requests[0].options.headers['Accept-Language'], 'zh-CN,zh;q=0.9');
  assert.equal(requests[0].options.timeoutMs, 10000);
  assert.deepEqual(requests.slice(1).map((r) => r.url.split('/').at(-2)), ['1', '2']);
  assert.deepEqual(downloads.map((d) => d.url), [link(1), link(2), link('2regular')]);
  assert(downloads.every(({ opts }) => opts.headers.Referer === 'https://www.pixiv.net/' && opts.maxBytes === 5000));
  assert.deepEqual(sent.map((s) => s.bytes), [png(1), png(3)]);
  assert(sent.every(({ pinned, image }) => pinned && !image.exists()));
  assert.equal(sent[0].image.md5, createHash('md5').update(png(1)).digest('hex'));
  assert.equal(readdirSync(folder).length, 1);
  assert.equal(sent[1].image.isOriginal, false);
  assert.equal(sent[1].image.originalUrl, link(2));
  await run('pixiv', 1, '遐蝶', 'a', original);
  await run('pixiv', 1, '遐蝶', 'b', original);
  assert.deepEqual(downloads.slice(3).map((d) => d.url), [link(3), link('3regular'), link(1)]);
  assert.equal(searcher.health().bySource.pixiv, 4);
  assert.equal(readdirSync(folder).length, 1);
});

test('Danbooru 自动补全角色名、排序、排除露骨及视频，原图失败或过大再取样图', async (t) => {
  const api = [], files = [];
  const { run, sent } = setup(t, {
    maxImageBytes: 5000,
    async fetchJson(url, options) {
      api.push([new URL(url), options.headers['User-Agent']]);
      if (url.includes('autocomplete')) return [
        { value: 'other', category: 0, post_count: 5000 }, { value: 'minor', category: 4, post_count: 2 },
        { value: 'castorice_(honkai:_star_rail)', category: 4, post_count: 200 },
      ];
      return [
        { id: 4, rating: 'e', score: 100, file_url: link(4) },
        { id: 5, rating: 'g', score: 90, file_url: link(5) + '.mp4' },
        ...[1, 3, 2].map((id) => ({ id, rating: id === 3 ? 's' : 'g', score: id * 10,
          file_url: link(id), large_file_url: link(id + 'sample') })),
      ];
    },
    async download(url) {
      files.push(url);
      if (url === link(2)) throw new Error('403');
      return { body: png(files.length, url === link(1) ? 5500 : 5000) };
    },
  });
  await run('danbooru', 4, 'castorice', 'a', { quality: 'original' });
  assert.equal(api[0][0].searchParams.get('search[query]'), 'castorice');
  assert.equal(api[1][0].searchParams.get('tags'), 'castorice_(honkai:_star_rail) -rating:explicit order:score');
  assert.equal(api.length, 2);
  assert(api.every(([, agent]) => agent === 'HakimiBot/1.0'));
  assert.deepEqual(files, [3, 2, '2sample', 1, '1sample'].map(link));
  assert.equal(sent.length, 3);
});

const tiers = ['遐蝶 (10000users入り OR 5000users入り OR 1000users入り)', '遐蝶 (500users入り OR 100users入り)', '遐蝶'];

function pixivMock(t, search, download) {
  const words = [], ids = [];
  const fixture = setup(t, {
    async fetchJson(url) {
      if (url.includes('/search/')) {
        words.push(new URL(url).searchParams.get('word'));
        return search(words.length);
      }
      const id = Number(url.split('/').at(-2));
      ids.push(id);
      return pages(link(id));
    },
    download: download ?? (async () => png(ids.length)),
    fetchText: async () => '',
  });
  return { ...fixture, words, ids };
}

test('Pixiv 按最高收藏标签稳定排序，足量时不查下一档', async (t) => {
  const { run, words, ids } = pixivMock(t, () => works(
    { id: 1, tags: ['1000users入り'] }, { id: 2, tags: ['5000users入り'] },
    { id: 3, tags: ['100users入り', '崩壊:スターレイル10000users入り'] },
    { id: 4, tags: ['5000users入り'] }, { id: 5, tags: ['50000users入り'], xRestrict: 1 }));
  await run('pixiv', 3);
  assert.deepEqual(words, tiers.slice(0, 1));
  assert.deepEqual(ids, [3, 2, 4]);
});

test('Pixiv 跨档跳过已发和失败作品，空档继续到普通查询', async (t) => {
  const { run, words, ids } = pixivMock(t, (i) => {
    if (i <= 2) return works({ id: 1 });
    if (i === 3) return works({ id: 2 }, { id: 2 });
    if (i === 4) return works({ id: 2 }, { id: 3 });
    return i === 5 ? works() : works({ id: 4 });
  }, async (url) => url === link(2) ? Buffer.alloc(0) : png(Number(url.split('/').at(-1)[0])));
  for (let i = 0; i < 3; i++) await run('pixiv', 1);
  assert.deepEqual(words, [tiers[0], ...tiers, ...tiers.slice(0, 2)]);
  assert.deepEqual(ids, [1, 2, 3, 4]);
});

test('Pixiv 搜索失败降档，各档合计最多请求 count + 3 次 pages', async (t) => {
  const { run, words, ids } = pixivMock(t, (i) => {
    if (i === 1) throw new Error('HTTP 503');
    return works(...(i === 2 ? [1, 2] : [3, 4, 5]).map((id) => ({ id })));
  }, async () => Buffer.alloc(0));
  await run('pixiv', 1);
  assert.deepEqual(words, tiers);
  assert.deepEqual(ids, [1, 2, 3, 4]);
});

test('Pixiv 已指定收藏标签时只查询原词', async (t) => {
  const { run, words } = pixivMock(t, () => works());
  await run('pixiv', 1, '遐蝶 500Users入り');
  assert.deepEqual(words, ['遐蝶 500Users入り']);
});

test('Danbooru 热度查询报错、空结果或格式异常，只退回一次并保留分级和评分排序', async (t) => {
  for (const response of [null, [], {}]) {
    const queries = [];
    const { run, sent } = setup(t, {
      async fetchJson(url) {
        queries.push(new URL(url).searchParams.get('tags'));
        if (queries.length === 1) {
          if (response === null) throw new Error('HTTP 422');
          return response;
        }
        return [{ rating: 'explicit', score: 100, file_url: link(1) },
          { rating: 'g', score: 3, file_url: link(2) }, { rating: 's', score: 40, file_url: link(3) }];
      },
      async download(url) { return png(url === link(3) ? 3 : 0); },
    });
    await run('danbooru', 1, 'blue_hair');
    assert.deepEqual(queries, ['blue_hair -rating:explicit order:score', 'blue_hair -rating:explicit']);
    assert.deepEqual(sent[0].bytes, png(3));
  }
});

test('Bing 只读 murl，跳过坏链接、缩略图和重复字节，解析实体及转义', async (t) => {
  const files = [];
  let api;
  const { run, sent } = setup(t, {
    async fetchText(url) {
      api = new URL(url);
      return '{"murl":"file:///bad","turl":"https://thumb.invalid/a"}' + bing(1, 2, 3, 4, 5)
        + '{&quot;murl&quot;:&quot;https:\\/\\/image.example/6?a=1&amp;b=2&quot;}';
    },
    async download(url) {
      files.push(url);
      if (url === link(1)) throw new Error('403');
      if (url === link(2)) return Buffer.alloc(4100);
      if (url === link(3)) return png(3, 4095);
      return png(files.length === 6 ? 6 : 4);
    },
  });
  await run('bing');
  assert.equal(api.searchParams.get('adlt'), 'moderate');
  assert.deepEqual(files, [...[1, 2, 3, 4, 5].map(link), 'https://image.example/6?a=1&b=2']);
  assert.deepEqual(sent.map((s) => s.bytes), [png(4), png(6)]);
  assert(sent.every(({ image }) => image.isOriginal && image.originalUrl === image.sentUrl));
});

test('auto 依次补图，中文跳过 Danbooru，显式 Pixiv 零张才转 Bing', async (t) => {
  const order = [];
  const { run, sent } = setup(t, {
    async fetchJson(url) {
      if (url.includes('/search/')) { order.push('pixiv'); return works({ id: 1 }); }
      if (url.includes('/pages')) return pages(link(1));
      if (url.includes('/autocomplete')) return [];
      order.push('danbooru');
      return [{ id: 2, rating: 'g', file_url: link(2) }];
    },
    async fetchText() { order.push('bing'); return bing(3, 4, 5); },
    async download(url) { return png(Number(url.split('/').at(-1)[0])); },
  });
  await run('auto', 3, 'cat');
  assert.deepEqual(order.splice(0), ['pixiv', 'pixiv', 'pixiv', 'danbooru', 'bing']);
  await run('auto', 1, '遐蝶');
  assert.deepEqual(order.splice(0), ['pixiv', 'pixiv', 'pixiv', 'bing']);
  await run('pixiv', 2);
  assert.deepEqual(order.splice(0), ['pixiv', 'pixiv', 'pixiv', 'bing']);
  await run('pixiv', 2, '猫', 'b');
  assert.deepEqual(order, ['pixiv', 'pixiv', 'pixiv']);
  assert.equal(sent.length, 6);
});

test('串行队列容量、取消释放、小时限流、停机同时终止排队和下载', async (t) => {
  let clock = 0;
  const started = Promise.withResolvers();
  const hold = Promise.withResolvers();
  const { run, searcher } = setup(t, {
    now: () => clock,
    async fetchText() { return bing(1); },
    download(url, { signal }) {
      started.resolve(signal);
      signal.addEventListener('abort', () => hold.reject(signal.reason), { once: true });
      return hold.promise;
    },
  }, { maxQueued: 1, maxPerHourPerChat: 1 });
  const first = run('bing');
  const signal = await started.promise;
  assert.equal(run('bing'), null);
  const controller = new AbortController();
  const second = run('bing', 1, '图', 'b', { signal: controller.signal });
  assert.equal(run('bing', 1, '图', 'c'), null);
  assert.equal(searcher.health().queued, 1);
  controller.abort();
  assert.equal(await second, null);
  assert.equal(searcher.health().queued, 0);
  clock += 3600000;
  const next = run('bing');
  assert(next);
  await searcher.stop();
  assert(signal.aborted);
  assert.deepEqual(await Promise.all([first, next]), [null, null]);
  assert.deepEqual(searcher.health(), { ok: 0, failed: 0, active: 0, queued: 0, bySource: { pixiv: 0, danbooru: 0, bing: 0 } });
});

test('前一轮发图期间文件仍被保护，下一轮按发送后的去重记录串行取图', async (t) => {
  const ready = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const fetched = [];
  const { run, searcher, folder, sent } = setup(t, {
    fetchText: async () => bing(1, 2),
    download: async (url) => { fetched.push(url); return png(fetched.length); },
  }, { keepFiles: 1 });
  const first = run('bing', 1, '猫', 'a', { deliver: (image) => {
    ready.resolve(image);
    return resume.promise;
  } });
  const pinned = await ready.promise;
  const second = run('bing', 1, '猫');
  try {
    await searcher.prune();
    assert(pinned.exists());
    assert.equal(searcher.health().queued, 1);
    assert.deepEqual(fetched, [link(1)]);
  } finally { resume.resolve(true); }
  await Promise.all([first, second]);
  assert.deepEqual(fetched, [link(1), link(2)]);
  assert.deepEqual(sent[0].bytes, png(2));
  assert.equal(readdirSync(folder).length, 1);
});

test('搜图超时保留已下载原图，撤回则释放全部未发送图片', async (t) => {
  for (const cancel of [true, false]) {
    const controller = new AbortController();
    const { run, searcher, sent, folder } = setup(t, {
      fetchText: async () => bing(1, 2),
      download: async (url, { signal }) => {
        if (url === link(1)) return png(1);
        if (cancel) controller.abort();
        await new Promise((resolve, reject) => {
          signal.throwIfAborted();
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      },
    });
    searcher.settings.timeoutMs = 300;
    const keepAlive = setTimeout(() => controller.abort(), 3000);
    try {
      const result = await run('bing', 2, '猫', 'a', { signal: controller.signal });
      assert.deepEqual(result, cancel ? null : { found: 1, sent: 1 });
      assert.equal(sent.length, cancel ? 0 : 1);
      assert.equal(readdirSync(folder).length, sent.length);
    } finally { clearTimeout(keepAlive); }
  }
});

test('搜图按原文件普通气泡发送，独立 60 秒超时，发送失败可重试相同作品', async (t) => {
  const calls = [];
  const sender = new SendQueue({ action: async (...args) => { calls.push(args); return { message_id: -13 }; } },
    { ...makeConfig().rateLimit, minDelayMs: 0, maxDelayMs: 0 });
  const { run, folder } = setup(t, { fetchText: async () => bing(1), download: async () => png(42) });
  const send = (deliver) => run('bing', 1, '原图', 'private:12345', { deliver });
  assert.deepEqual(await send(() => false), { found: 1, sent: 0 });
  assert.deepEqual(readdirSync(folder), []);
  await send((image, signal) => sender.sendSearchedImage('private:12345', image, '原图', () => true, '', { signal }));
  const [action, params, options] = calls[0];
  assert.equal(action, 'send_private_msg');
  assert.equal(options.timeoutMs, 60000);
  assert.equal(params.message[0].type, 'image');
  assert.equal(params.message[0].data.subType, 0);
  assert.deepEqual(readFileSync(new URL(params.message[0].data.file)), png(42));
  await sender.stop();
});

test('Pixiv 元数据持久化，翻页可继续引用且保留同页原图，画师按新作排序并检查分级', async (t) => {
  const chat = 'group:444', requests = [], downloads = [];
  const api = {
    async fetchJson(url) {
      requests.push(url);
      if (url.includes('/search/')) return works({ id: 45, title: '春'.repeat(140), userName: '小鱼', userId: 88, pageCount: 3 });
      if (url.endsWith('/profile/all')) return { body: { illusts: { 42: null, 47: null, 45: null, 46: null, 48: null } } };
      if (url.endsWith('/pages')) {
        const id = url.split('/').at(-2);
        return { body: [1, 2, 3].map((n) => ({ urls: { regular: link(id + 'hd' + n), original: link(id + 'full' + n) } })) };
      }
      const id = url.split('/').at(-1);
      return { body: { title: '新作' + id, userId: id === '47' ? 89 : 88, userName: '小鱼', xRestrict: id === '48' ? 1 : 0 } };
    },
    async download(url) { downloads.push(url); return png(downloads.length); },
  };
  const { searcher, root, run, sent } = setup(t, api);
  await run('pixiv', 1, '春', chat);
  await searcher.recordSent(chat, '100', sent[0].image, '春');
  const restored = new ImageSearcher(searcher.settings, root, api);
  t.after(() => restored.stop());
  const origin = restored.lookup(chat, '100');
  assert.equal(origin.sourceUrl, 'https://www.pixiv.net/artworks/45');
  assert.equal(origin.title, '春'.repeat(120));
  assert.equal(origin.author, '小鱼');
  assert.equal(origin.authorId, '88');
  assert.equal(origin.pageCount, 3);
  let id = 100;
  const deliver = async (image) => {
    await restored.recordSent(chat, String(++id), image, '春');
    return true;
  };
  assert.equal(restored.enqueuePage('group:445', '100', 'next', { deliver }), null);
  assert.equal(restored.enqueueArtist('private:444', '100', { deliver }), null);
  assert.equal(restored.enqueuePage(chat, '100', 'prev', { deliver }), null);
  assert.equal(restored.enqueuePage(chat, '100', 4, { deliver }), null);
  for (const target of ['next', 'next', 'prev', 3]) {
    assert.deepEqual(await restored.enqueuePage(chat, String(id), target, { deliver }), { found: 1, sent: 1 });
  }
  assert.equal(restored.lookup(chat, '104').pageIndex, 2);
  await restored.enqueueOriginal(chat, '104', { deliver });
  assert.equal(restored.lookup(chat, '105').pageIndex, 2);
  assert.equal(restored.lookup(chat, '105').authorId, '88');
  assert.deepEqual(await restored.enqueueArtist(chat, '105', { count: 2, quality: 'original', deliver }), { found: 2, sent: 2 });
  assert(requests.includes('https://www.pixiv.net/ajax/user/88/profile/all'));
  assert(!requests.some((url) => /\/(?:47|48)\/pages$/u.test(url)));
  assert.deepEqual(downloads, ['45hd1', '45hd2', '45hd3', '45hd2', '45hd3', '45full3', '46full1', '42full1'].map(link));
  assert.equal(restored.lookup(chat, '106').title, '新作46');
});

test('Danbooru 同画师走原标签，不做自动补全，不混入其他作者、已发或露骨作品', async (t) => {
  const requests = [];
  const { searcher, sent, run, deliver } = setup(t, {
    async fetchJson(url) {
      requests.push(new URL(url).searchParams.get('tags'));
      return [1, 2, 3, 4].map((id) => ({ id, rating: id === 2 ? 'e' : 'g', tag_string_artist: id === 3 ? 'another' : 'artist1',
        file_url: link(id), score: 10 - id }));
    },
    async download(url) { return png(url === link(1) ? 1 : 4); },
  });
  await run('danbooru', 1, 'blue_hair', 'group:444');
  await searcher.recordSent('group:444', '107', sent[0].image, 'blue_hair');
  const record = searcher.lookup('group:444', '107');
  assert.equal(record.author, 'artist1');
  assert.equal(record.sourceUrl, 'https://danbooru.donmai.us/posts/1');
  assert.deepEqual(await searcher.enqueueArtist('group:444', '107', { deliver }), { found: 1, sent: 1 });
  assert.deepEqual(requests, ['blue_hair -rating:explicit order:score', 'artist1 -rating:explicit order:score']);
  assert.equal(sent.at(-1).image.key, 'danbooru:4');
});

test('旧版来源记录可读取，异常元数据不进入翻页或画师请求', async (t) => {
  const { root, folder, searcher, deliver } = setup(t, {});
  mkdirSync(folder);
  const legacy = { chatKey: 'group:444', msgId: '1', key: 'pixiv:45', source: 'pixiv', originalUrl: link(45) };
  writeFileSync(join(folder, 'origins.json'), JSON.stringify([legacy, { ...legacy, msgId: '2',
    pageIndex: -4, pageCount: 0, authorId: '../outside', sourceUrl: 'file:///a', author: '小'.repeat(81) }]));
  const restored = new ImageSearcher(searcher.settings, root);
  for (const mid of ['1', '2']) {
    const row = restored.lookup('group:444', mid);
    assert.equal(row.pageIndex, 0);
    assert.equal(row.pageCount, 1);
    assert.equal(row.sourceUrl, '');
    assert.equal(restored.enqueueArtist('group:444', mid, { deliver }), null);
    assert.equal(restored.enqueuePage('group:444', mid, 2, { deliver }), null);
  }
  assert.equal(restored.lookup('group:444', '2').author.length, 80);
  await restored.stop();
});
