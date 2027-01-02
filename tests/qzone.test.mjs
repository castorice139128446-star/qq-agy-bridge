import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as settled } from 'node:timers/promises';
import { test } from 'node:test';
import { makeConfig } from '../src/config.js';
import { OneBotClient } from '../src/onebot.js';
import { buildPublishRequest, cleanQzonePost, collectRecentQzonePosts, getGtk, getQzoneCookies, publishQzone, QzoneDaily, qzonePrompt, shanghaiDate, uploadQzoneImage } from '../src/qzone.js';

const qq = '12345';
const cookie = 'uin=o0000012345; p_uin=o0000012345; p_skey=fake-p; skey=fake-s';
const post = '今天的风有点凉，回家时买了杯热豆浆。路灯一亮，心情也暖和了一点';
const picture = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAACgAAAA8CAIAAACb22+3AAAAXklEQVR4nO3NMQGAMADEwBL/nmF+A+lAzsA977mDS+8p1uBVq1iDV61iDV61ijV41SrW4FWrWINXrWINXrWKNXjVKtbgVatYg1etYg1etYo1eNUq1uBVq1iDV52fxx8CngF3dwtkDQAAAABJRU5ErkJggg==', 'base64');
const ok = () => new Response('{"code":0,"tid":"mock-tid"}');
const nowAt = (value) => Date.parse('2026-12-07T' + value + '+08:00');
const quiet = { warn() {} };

function fakeClock(value) {
  let now = nowAt(value);
  let id = 0;
  const timers = new Map();
  return {
    now: () => now,
    setTimeout(fn, ms) { timers.set(++id, { fn, deadline: now + ms }); return id; },
    clearTimeout(handle) { timers.delete(handle); },
    async go(time) {
      now = typeof time === 'number' ? time : nowAt(time);
      for (const [handle, timer] of [...timers]) {
        if (timer.deadline > now || !timers.delete(handle)) continue;
        timer.fn();
      }
      await settled();
    },
    next() { return [...timers.values()].map((timer) => timer.deadline).sort((a, b) => a - b)[0]; },
  };
}

function ledgerFile(t) {
  const path = mkdtempSync(join(tmpdir(), 'qq-qzone-test-'));
  t.after(() => rmSync(path, { recursive: true, force: true, maxRetries: 4 }));
  return join(path, 'qzone-daily.json');
}

function scheduler(file, clock, fetcher, overrides = {}) {
  return new QzoneDaily(makeConfig().qzoneDaily, file, {
    clock, fetcher, log: quiet,
    generate: async (date) => { assert.match(date, /^\d{4}-\d\d-\d\d$/u); return post; },
    client: { async action(name, params) {
      assert.equal(name, 'get_cookies');
      assert.equal(params.domain, 'user.qzone.qq.com');
      return { cookies: cookie };
    } },
    ...overrides,
  });
}

test('默认配置和空间短文本校验', () => {
  const config = makeConfig();
  assert.deepEqual(config.presence, { enabled: true, onlineStatus: 10, offlineStatus: 41, extStatus: 0, batteryStatus: 0 });
  assert.deepEqual(config.qzoneDaily, { enabled: true, hour: 14, minute: 30, startupCatchupDelayMs: 15000, topics: [] });
  assert.throws(() => makeConfig({ qzoneDaily: { minute: 60 } }), /minute/u);
  assert.throws(() => makeConfig({ qzoneDaily: { topics: ['含换行\n不行'] } }), /topics/u);
  assert.deepEqual(makeConfig({ qzoneDaily: { topics: [' 原神 ', '原神', '王者荣耀'] } }).qzoneDaily.topics, ['原神', '王者荣耀']);
  assert.throws(() => makeConfig({ presence: { offlineStatus: 1.5 } }), /offlineStatus/u);
  assert.equal(cleanQzonePost('<thinking>hidden</thinking>' + post), post);
  const decimalPost = '23.5 度刚刚好～喝了 1.2 升水。风很轻~。出来走走。晚点回家。';
  assert.equal(cleanQzonePost(decimalPost), decimalPost);
  assert.throws(() => cleanQzonePost('今天先~~划掉这几个字~~再出门，天气很好'), /草稿/u);
  for (const text of ['太短', post.repeat(8), '（挥手）' + post, '## ' + post, '作为一个AI，' + post, '早。中。晚。' + post]) {
    assert.throws(() => cleanQzonePost(text), /草稿/u);
  }
});

test('g_tk 与 Cookie 账号核对，空间发布 URL、表单和请求头符合约定', async () => {
  assert.equal(getGtk(''), 5381);
  assert.equal(getGtk('abc'), 193485963);
  const complex = '输入长密钥_-123'.repeat(25);
  const asBigInt = complex.split('').reduce((hash, character) => hash * 33n + BigInt(character.charCodeAt(0)), 5381n);
  assert.equal(getGtk(complex), Number(asBigInt & 0x7fffffffn));
  const request = buildPublishRequest(qq, cookie, post);
  assert.equal(request.url.origin, 'https://user.qzone.qq.com');
  assert.equal(request.url.pathname, '/proxy/domain/taotao.qzone.qq.com/cgi-bin/emotion_cgi_publish_v6');
  assert.equal(request.url.searchParams.get('g_tk'), String(getGtk('fake-p')));
  assert.equal(request.options.method, 'POST');
  assert.equal(request.options.redirect, 'error');
  assert.equal(request.options.headers.Cookie, cookie);
  assert.equal(request.options.headers.Referer, 'https://user.qzone.qq.com/');
  assert.match(request.options.headers['Content-Type'], /^application\/x-www-form-urlencoded/u);
  assert(request.options.headers['User-Agent']);
  assert.deepEqual(Object.fromEntries(request.options.body), {
    syn_tweet_verson: '1', paramstr: '1', pic_template: '', richtype: '', richval: '', special_url: '',
    subrichtype: '', who: '1', con: post, feedversion: '1', ver: '1', ugc_right: '1', to_sign: '0',
    hostuin: qq, code_version: '1', format: 'json', qzreferrer: 'https://user.qzone.qq.com/' + qq,
  });
  assert.throws(() => buildPublishRequest('99999', cookie, post), /Cookie 无效/u);
  assert.throws(() => buildPublishRequest(qq, cookie + '\r\nX-Header: value', post), /Cookie 无效/u);
  assert.throws(() => buildPublishRequest(qq, 'p_skey=unowned', post), /Cookie 无效/u);
  await assert.rejects(getQzoneCookies({ action: async () => ({ cookies: 'skey=unowned' }) }, qq), /未提供/u);
  const domains = [];
  const get = async (_, { domain }) => {
    domains.push(domain);
    return domain === 'user.qzone.qq.com' ? { cookies: 'uin=o0000012345; skey=fallback' } : { cookies: cookie };
  };
  assert.equal(await getQzoneCookies({ action: get }, qq), cookie);
  assert.deepEqual(domains, ['user.qzone.qq.com', 'h5.qzone.qq.com']);
  const fallback = await getQzoneCookies({ action: async (_, { domain }) => {
    if (domain === 'h5.qzone.qq.com') throw new Error('mock unavailable');
    return { cookies: 'uin=o0000012345; skey=fallback' };
  } }, qq);
  assert.equal(buildPublishRequest(qq, fallback, post).url.searchParams.get('g_tk'), String(getGtk('fallback')));
});

test('近期说说缺文件、损坏或结构无效时安静返回空列表', (t) => {
  const file = ledgerFile(t);
  const collect = () => collectRecentQzonePosts(file, '2026-12-18');
  assert.deepEqual(collect(), []);
  for (const source of ['{', 'null', '42', '[]', '{"bad":null}']) {
    writeFileSync(file, source);
    assert.deepEqual(collect(), []);
  }
});

test('按日期升序取最近七条已发布说说，清洗控制字符并按码点截断', (t) => {
  const file = ledgerFile(t);
  const posted = (content) => ({ status: 'posted', content });
  const ledger = {
    '2026-12-18': posted('当天'), '2026-12-19': posted('未来'),
    '2026-12-17': { status: 'uncertain', content: '未确认' },
    '2026-12-16': { status: 'pending', content: '待发布' },
    '2026-12-15': posted(' \t\u0000\n'), '2026-12-14': posted(123),
    '2026-12-13': posted('星'.repeat(159) + '🌟尾巴'),
    '2026-12-12': posted('  看\u0000到 \n\t  流星\u007f  '),
  };
  for (let n = 9; n > 0; n--) ledger['2026-12-0' + n] = posted('第' + n + '天');
  writeFileSync(file, JSON.stringify(ledger));
  const expected = [5, 6, 7, 8, 9].map((n) => ({ date: '2026-12-0' + n, content: '第' + n + '天' }));
  expected.push({ date: '2026-12-12', content: '看到 流星' }, { date: '2026-12-13', content: '星'.repeat(159) + '🌟' });
  assert.deepEqual(collectRecentQzonePosts(file, '2026-12-18'), expected);
  assert.deepEqual(collectRecentQzonePosts(file, '2026-12-18', 2), expected.slice(-2));
  assert.deepEqual(collectRecentQzonePosts(file, '2026-12-18', 0), []);
});

test('日更仅在有有效历史时追加防重复指引和最近七条说说', () => {
  const args = ['测试人设', '2026-12-18', ['群聊趣闻'], true, true];
  const original = qzonePrompt(...args);
  const invalid = [null, { date: '2026-02-30', content: '无效日期' }, { date: '2026-12-10', content: ' \n' }];
  assert.equal(qzonePrompt(...args, []), original);
  assert.equal(qzonePrompt(...args, invalid), original);
  assert.doesNotMatch(original, /recentPosts|换新角度/u);
  assert.deepEqual(JSON.parse(original.split('\n').at(-1)), { date: args[1], recentDiary: args[2] });
  const posts = Array.from({ length: 8 }, (_, i) => ({ date: '2026-12-0' + (i + 1), content: '观察' + i }));
  const prompt = qzonePrompt(...args, [...posts, ...invalid]);
  assert.match(prompt, /search_web[^\n]*\n下方 recentPosts.*换新角度.*固定意象/u);
  assert.match(prompt, /ref=self/u);
  assert.deepEqual(JSON.parse(prompt.split('\n').at(-1)), { date: args[1], recentDiary: args[2], recentPosts: posts.slice(1) });
});

test('空间仅在启用绘图且有形象参考时引导 ref=self', () => {
  const args = ['吉米奈测试人设', '2026-12-07', []];
  assert.doesNotMatch(qzonePrompt(...args, false, true), /QZONE_IMAGE|ref=self/u);
  assert.doesNotMatch(qzonePrompt(...args, true), /ref=self/u);
  const prompt = qzonePrompt(...args, true, true);
  assert.match(prompt, /\[\[QZONE_IMAGE: 画面描述 \| orientation=square \| ref=self\]\]/u);
  assert.match(prompt, /不含自己的画面时，省略 ref/u);
});

test('空间 self 配图正确入队，解析上传 JSONP、pic_bo 和 richval，发布正文不包含指令', async (t) => {
  const file = ledgerFile(t);
  const imagePath = file + '.png';
  writeFileSync(imagePath, picture);
  const calls = [];
  const logs = [];
  const freshCookie = cookie.replace('fake-p', 'refreshed-p');
  let cookieReads = 0;
  let imageFinished = false;
  const clock = fakeClock('14:29:50');
  const daily = scheduler(file, clock, async (url, options) => {
    calls.push(url.host);
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.Cookie, freshCookie);
    if (url.host === 'up.qzone.qq.com') {
      assert.equal(url.pathname, '/cgi-bin/upload/cgi_upload_image');
      assert.equal(url.searchParams.get('g_tk'), String(getGtk('refreshed-p')));
      assert.equal(options.body.get('p_skey'), 'refreshed-p');
      assert.equal(options.body.get('base64'), '1');
      assert.equal(options.headers['User-Agent'], buildPublishRequest(qq, freshCookie, post).options.headers['User-Agent']);
      assert.equal(options.body.get('zzpanelkey'), '');
      assert.equal(options.body.get('qzonetoken'), '');
      assert.equal(options.body.get('backUrls'), 'http://upbak.photo.qzone.qq.com/cgi-bin/upload/cgi_upload_image');
      assert.equal(options.body.get('url'), url.href);
      const jpeg = Buffer.from(options.body.get('picfile'), 'base64');
      assert.equal(options.body.get('filename'), 'image.jpg');
      assert.equal(jpeg.subarray(0, 3).toString('hex'), 'ffd8ff');
      assert.equal(jpeg.subarray(-2).toString('hex'), 'ffd9');
      return new Response('<html><head><meta http-equiv="Content-Type" content="text/html; charset=utf-8"/></head><body><script type="text/javascript">document.domain="qq.com";frameElement.callback({"ret":0,"data":{"albumid":"12","lloc":"abc","type":22,"height":60,"width":40,"pic_bo":"","pre":"https://img.example.test/?x=1","url":"https://img.example.test/?bo=abc%2Bdef"}});</script></body></html>');
    }
    assert.equal(url.host, 'user.qzone.qq.com');
    assert.equal(options.body.get('con'), post);
    assert.equal(options.body.get('richtype'), '1');
    assert.equal(options.body.get('subrichtype'), '1');
    assert.equal(options.body.get('richval'), ',12,abc,abc,22,60,40,,60,40');
    assert.equal(options.body.get('pic_template'), 'tpl-1-1');
    assert.equal(options.body.get('pic_bo'), 'abc+def\tabc+def');
    return ok();
  }, {
    log: { info: (message) => logs.push(message), warn() {} },
    client: { async action() {
      if (++cookieReads === 1) return { cookies: cookie };
      assert(imageFinished);
      return { cookies: freshCookie };
    } },
    generate: async () => post + '\n[[QZONE_IMAGE: 吉米奈在暖色路灯下喝奶茶 | orientation=square | ref=self]]',
    imageGenerator: {
      async enqueue(key, spec, { signal }) {
        assert.equal(key, 'qzone:daily');
        assert(!signal.aborted);
        assert.deepEqual(spec, { prompt: '吉米奈在暖色路灯下喝奶茶', orientation: 'square', refs: ['self'] });
        imageFinished = true;
        return { path: imagePath, exists: () => true, release: () => calls.push('released') };
      },
    },
  });
  try {
    daily.setAccount(qq);
    await clock.go('14:30:00');
    await daily.active?.task;
    assert.deepEqual(calls, ['released', 'up.qzone.qq.com', 'user.qzone.qq.com']);
    assert.equal(cookieReads, 2);
    assert.equal(daily.health().status, 'posted');
    assert.equal(JSON.parse(readFileSync(file, 'utf8'))['2026-12-07'].content, post);
    assert.equal(logs.length, 1);
    assert.match(logs[0], /^空间发布成功 2026-12-07 配图 耗时=\d+ms$/u);
  } finally { await daily.stop(); }
});

test('空间单图发布重复单个 bo，保留已有制表符和空值', () => {
  for (const [picBo, expected] of [['one', 'one\tone'], ['one\ttwo', 'one\ttwo'], ['', ''], [undefined, '']]) {
    const { body } = buildPublishRequest(qq, cookie, post, { richval: 'mock,attachment', picBo }).options;
    assert.equal(body.get('pic_template'), 'tpl-1-1');
    assert.equal(body.get('pic_bo'), expected);
  }
});

test('空间上传支持不同回调包装和图片标识优先级，响应上限保持 64 KiB', async () => {
  const datum = { richval: 'mock,attachment', pre: 'https://img.example.test/?bo=preview', url: 'https://img.example.test/?bo=original' };
  const wrap = (form, data) => form.replace('PAYLOAD', JSON.stringify({ ret: 0, data }));
  const fixtures = [
    ['<html><body><script type="text/javascript">document.domain="qq.com";frameElement.callback(PAYLOAD);</script></body></html>',
      { ...datum, pic_bo: 'direct' }, 'direct'],
    ["document.domain = 'qq.com';\ncallback(PAYLOAD);", datum, 'preview'],
    ['_Callback(PAYLOAD);', { ...datum, pre: 'invalid' }, 'original'],
    ['frameElement.callback(PAYLOAD)', datum, 'preview'],
  ];
  for (const [form, data, picBo] of fixtures) {
    const fetcher = () => new Response(wrap(form, data));
    assert.deepEqual(await uploadQzoneImage(qq, cookie, picture, { fetcher }), { richval: 'mock,attachment', picBo });
  }
  await assert.rejects(uploadQzoneImage(qq, cookie, picture, {
    fetcher: () => new Response(wrap('callback(PAYLOAD);', datum), { headers: { 'Content-Length': '65537' } }),
  }), /空间响应.*过大/u);
  await assert.rejects(uploadQzoneImage(qq, cookie, picture, {
    fetcher: () => new Response(wrap('callback(PAYLOAD);', datum) + ' '.repeat(65536)),
  }), /空间响应过大/u);
});

test('空间上传保留 PNG 兼容并拒绝只有 JPEG 头尾标记的伪造文件', async () => {
  const fetcher = (_, { body }) => {
    assert.equal(body.get('filename'), 'image.png');
    return Response.json({ code: 0, data: { richval: 'mock,attachment' } });
  };
  const fake = Buffer.from('ffd8ff0000000000000000000000ffd9', 'hex');
  await assert.rejects(uploadQzoneImage(qq, cookie, fake, { fetcher }), /图片或上传凭据无效/u);
  assert.deepEqual(await uploadQzoneImage(qq, cookie, picture, { fetcher }), { richval: 'mock,attachment', picBo: '' });
});

test('空间配图失败以脱敏日志记录阶段，按原草稿发布纯文', async (t) => {
  const reasonByMode = {
    generation: '空间配图生成失败，改用纯文本（未取得生成图片）',
    transcode: '空间配图转码失败，改用纯文本（图片读取或 JPEG 转换失败）',
    upload: '空间配图上传失败，改用纯文本（空间拒绝图片上传）',
    network: '空间配图上传失败，改用纯文本（网络或响应读取失败）',
    malformed: null,
  };
  for (const [mode, warning] of Object.entries(reasonByMode)) {
    const file = ledgerFile(t);
    const imagePath = file + '.png';
    writeFileSync(imagePath, mode === 'transcode' ? Buffer.from('invalid PNG') : picture);
    const clock = fakeClock('14:29:50');
    const warnings = [];
    const calls = [];
    let jobs = 0;
    let cookiesRead = 0;
    const daily = scheduler(file, clock, async (url, options) => {
      calls.push(url.host);
      assert.equal(options.headers.Cookie, cookie);
      if (url.host === 'up.qzone.qq.com') {
        const sensitive = options.headers.Cookie + ' picfile=' + options.body.get('picfile');
        if (mode === 'network') throw new Error(sensitive);
        return Response.json({ code: -1, message: sensitive });
      }
      assert.equal(options.body.get('con'), post);
      assert.equal(options.body.get('richtype'), '');
      assert.equal(options.body.get('pic_bo'), null);
      return ok();
    }, {
      client: { async action() {
        if (++cookiesRead === 1) return { cookies: cookie };
        throw new Error('Mock refresh unavailable');
      } },
      log: { warn: (message) => warnings.push(message) },
      generate: async () => post + (mode === 'malformed'
        ? '\n[[QZONE_IMAGE: 未闭合' : '\n[[QZONE_IMAGE: 小镇傍晚 | orientation=square]]'),
      imageGenerator: {
        async enqueue() {
          jobs++;
          if (mode === 'generation') return null;
          return { path: imagePath, exists: () => true, release() {} };
        },
      },
    });
    try {
      daily.setAccount(qq);
      await clock.go('14:30:00');
      await daily.active?.task;
      assert.equal(daily.health().status, 'posted');
      assert.equal(jobs, mode === 'malformed' ? 0 : 1);
      assert.deepEqual(calls, ['upload', 'network'].includes(mode) ? ['up.qzone.qq.com', 'user.qzone.qq.com'] : ['user.qzone.qq.com']);
      assert.deepEqual(warnings, warning ? [warning] : []);
      assert.doesNotMatch(warnings.join('\n'), /fake-p|fake-s|skey|picfile|iVBOR/u);
    } finally { await daily.stop(); }
  }
});

test('发布确认、平台拒绝与不确定响应分流，网络错误不泄露凭证', async () => {
  const request = buildPublishRequest(qq, cookie, post);
  const simulate = (fetcher) => publishQzone(request, { fetcher });
  assert.deepEqual(await simulate(ok), { status: 'posted', tid: 'mock-tid' });
  assert.equal((await simulate(() => new Response('_Callback({"code":0,"data":{"tid":"wrapped-id"}});'))).status, 'posted');
  assert.deepEqual(await simulate(() => new Response('{"code":-3000,"message":"fake-p"}', { status: 403 })),
    { status: 'rejected', error: '空间明确拒绝发布（代码 -3000）' });
  for (const fetcher of [
    () => new Response('{"code":0}'),
    () => new Response('{"code":-1,"tid":"possibly-posted"}'),
    () => new Response('{"code":-1}', { status: 500 }),
    () => new Response('<html>login</html>'),
    () => { throw new DOMException('fake-p', 'TimeoutError'); },
    () => { throw new Error('fake-p network error'); },
  ]) {
    const result = await simulate(fetcher);
    assert.equal(result.status, 'uncertain');
    assert.doesNotMatch(result.error, /fake-p/u);
  }
});

test('上海时间 14:30 触发，系统睡眠补跑，到次日可以再发一次', async (t) => {
  const file = ledgerFile(t);
  const clock = fakeClock('14:29:55');
  let sends = 0;
  const daily = scheduler(file, clock, () => { sends++; return ok(); });
  try {
    daily.setAccount(qq);
    assert.equal(clock.next(), nowAt('14:30:00'));
    await clock.go('14:29:59');
    assert.equal(sends, 0);
    await clock.go('14:32:00');
    assert.equal(sends, 1);
    assert.deepEqual(daily.health(), { date: '2026-12-07', status: 'posted', lastPostedAt: '2026-12-07T06:32:00.000Z', lastError: null, nextRetryAt: null });
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8'))['2026-12-07'], {
      status: 'posted', content: post, tid: 'mock-tid', ts: '2026-12-07T06:32:00.000Z', error: null,
    });
    await clock.go('23:59:59');
    assert.equal(sends, 1);
    const tomorrow = Date.parse('2026-12-08T14:30:00+08:00');
    assert.equal(shanghaiDate(tomorrow), '2026-12-08');
    await clock.go(tomorrow);
    assert.equal(sends, 2);
  } finally { await daily.stop(); }
});

test('错过日更的启动补发等待 15 秒，成功或不确定后重启均不会重发', async (t) => {
  for (const uncertain of [false, true]) {
    const file = ledgerFile(t);
    const clock = fakeClock('16:00:00');
    let sends = 0;
    const send = () => {
      sends++;
      if (uncertain) throw new DOMException('mock timeout', 'TimeoutError');
      return ok();
    };
    const daily = scheduler(file, clock, send);
    try {
      daily.setAccount(qq);
      await clock.go('16:00:14');
      assert.equal(sends, 0);
      await clock.go('16:00:15');
      assert.equal(sends, 1);
      const status = daily.health().status;
      assert.equal(status, uncertain ? 'uncertain' : 'posted');
      assert.equal(JSON.parse(readFileSync(file, 'utf8'))['2026-12-07'].status, status);
    } finally { await daily.stop(); }
    const restarted = scheduler(file, clock, send);
    try {
      restarted.setAccount(qq);
      await clock.go('17:00:00');
      assert.equal(sends, 1);
    } finally { await restarted.stop(); }
  }
});

test('明确拒绝后允许重试，中断留下的 pending 在重启后视为不确定', async (t) => {
  const file = ledgerFile(t);
  const clock = fakeClock('14:29:00');
  let sends = 0;
  const daily = scheduler(file, clock, () => ++sends === 1 ? new Response('{"code":-1}') : ok(), { retryMs: 60000 });
  try {
    daily.setAccount(qq);
    await clock.go('14:30:00');
    assert.equal(sends, 1);
    assert.equal(daily.health().status, 'idle');
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {});
    await clock.go('14:31:00');
    assert.equal(sends, 2);
    assert.equal(daily.health().status, 'posted');
  } finally { await daily.stop(); }
  const pending = ledgerFile(t);
  writeFileSync(pending, JSON.stringify({ '2026-12-07': { status: 'pending', content: post, tid: null, ts: null, error: null } }));
  const restarted = scheduler(pending, clock, () => { sends++; return ok(); });
  try {
    restarted.setAccount(qq);
    await clock.go('18:05:00');
    assert.equal(restarted.health().status, 'uncertain');
    assert.equal(sends, 2);
  } finally { await restarted.stop(); }
});

test('两实例同时启动也只能占用一次发布，快照缺失时日级凭据仍防重', async (t) => {
  const file = ledgerFile(t);
  const clock = fakeClock('14:29:59');
  let sends = 0;
  const pending = Promise.withResolvers();
  const send = () => { sends++; return pending.promise; };
  const first = scheduler(file, clock, send);
  const second = scheduler(file, clock, send);
  try {
    first.setAccount(qq);
    second.setAccount(qq);
    await clock.go('14:30:00');
    assert.equal(sends, 1);
    assert([first.health().status, second.health().status].includes('pending'));
    pending.resolve(ok());
    await settled();
  } finally { pending.resolve(ok()); await Promise.all([first.stop(), second.stop()]); }
  writeFileSync(file, '{}');
  const restarted = scheduler(file, clock, send);
  try {
    restarted.setAccount(qq);
    await clock.go('18:00:00');
    assert.equal(sends, 1);
    assert.equal(restarted.health().status, 'posted');
  } finally { await restarted.stop(); }
});

test('生成跨过上海午夜时不会把前一日的草稿发到次日', async (t) => {
  const file = ledgerFile(t);
  const clock = fakeClock('23:59:40');
  const draft = Promise.withResolvers();
  let generated = 0;
  let sends = 0;
  const daily = scheduler(file, clock, () => { sends++; return ok(); }, {
    generate: () => { generated++; return draft.promise; },
  });
  try {
    daily.setAccount(qq);
    await clock.go('23:59:55');
    assert.equal(generated, 1);
    await clock.go(Date.parse('2026-12-08T00:00:01+08:00'));
    draft.resolve(post);
    await settled();
    assert.equal(sends, 0);
    assert.equal(daily.health().date, '2026-12-08');
    assert.equal(daily.health().status, 'idle');
  } finally { draft.resolve(post); await daily.stop(); }
});

test('日更连续失败分级退避至一小时，重新核验和成功发布清除失败', async (t) => {
  const clock = fakeClock('14:29:59');
  const warnings = [];
  const daily = scheduler(ledgerFile(t), clock, ok, { log: { warn: (line) => warnings.push(line) } });
  const original = daily.client;
  daily.client = { async action() { throw new Error('OneBot 失败（retcode 200）模拟敏感正文'); } };
  t.after(() => daily.stop());
  daily.setAccount(qq);
  let at = nowAt('14:30:00');
  for (const minutes of [5, 15, 30, 60, 60]) {
    await clock.go(at);
    await daily.active?.task;
    at += minutes * 60000;
    assert.equal(daily.health().nextRetryAt, new Date(at).toISOString());
    assert.equal(daily.health().lastError, 'QQ 客户端未登录');
    assert.equal(warnings.at(-1), '空间日更失败 stage=credentials reason=QQ 客户端未登录');
    await clock.go(at - 1);
  }
  assert.equal(warnings.length, 5);
  daily.setAccount('');
  assert.equal(clock.next(), undefined);
  daily.setAccount(qq);
  assert.equal(daily.health().lastError, null);
  await clock.go(clock.now() + 15000);
  assert.equal(daily.health().nextRetryAt, new Date(clock.now() + 300000).toISOString());
  daily.client = original;
  await clock.go(clock.now() + 300000);
  await daily.active?.task;
  assert.equal(daily.health().status, 'posted');
  assert.equal(daily.health().lastError, null);
  assert.equal(daily.health().nextRetryAt, null);
});

test('日更只输出安全阶段与原因，显式退避数组生效，发布不确定不重发', async (t) => {
  const clock = fakeClock('14:29:59');
  const logs = [];
  let attempts = 0;
  const daily = scheduler(ledgerFile(t), clock, () => {
    if (++attempts === 1) return Response.json({ code: -3, message: '敏感响应' });
    throw new Error('敏感网络错误');
  }, { retryMs: [10, 25], log: { warn: (line) => logs.push(line) },
    generate: async () => { throw new Error('敏感草稿'); } });
  t.after(() => daily.stop());
  daily.setAccount(qq);
  await clock.go('14:30:00');
  assert.equal(Date.parse(daily.health().nextRetryAt), clock.now() + 10);
  daily.generate = async () => post;
  await clock.go(clock.now() + 10);
  assert.equal(Date.parse(daily.health().nextRetryAt), clock.now() + 25);
  await clock.go(clock.now() + 25);
  assert.equal(daily.health().status, 'uncertain');
  assert.equal(daily.health().nextRetryAt, null);
  await clock.go(clock.now() + 3600000);
  assert.equal(attempts, 2);
  assert.deepEqual(logs, ['空间日更失败 stage=generate reason=草稿生成或校验失败',
    '空间日更失败 stage=publish reason=空间明确拒绝发布', '空间日更失败 stage=publish reason=空间未确认发布结果']);
});

test('空间凭据失败只区分明确的未登录返回码，HTTP 状态和其他返回码不误判', async (t) => {
  for (const retcode of ['200', 2000, 403]) {
    const client = new OneBotClient(makeConfig().onebot, { request: async () =>
      Response.json({ status: 'failed', retcode, message: '不应外泄的原始错误' }) });
    await assert.rejects(client.action('get_status'), (error) => error.retcode === Number(retcode)
      && !error.message.includes('原始错误'));
    const clock = fakeClock('14:29:59');
    const logs = [];
    const daily = scheduler(ledgerFile(t), clock, () => assert.fail('凭据不可用时不能发布'), {
      client, log: { warn: (line) => logs.push(line) },
    });
    t.after(() => daily.stop());
    daily.setAccount(qq);
    await clock.go('14:30:00');
    await daily.active?.task;
    const reason = retcode === '200' ? 'QQ 客户端未登录' : '账号凭据不可用';
    assert.equal(daily.health().lastError, reason);
    assert.deepEqual(logs, ['空间日更失败 stage=credentials reason=' + reason]);
  }
});

test('collectRecentQzonePosts 支持 includeToday，qzonePrompt 默认通用并按 topics 定制选题', (t) => {
  const file = ledgerFile(t);
  writeFileSync(file, JSON.stringify({
    '2026-12-24': { status: 'posted', content: '昨天抽卡' },
    '2026-12-25': { status: 'posted', content: '今天星铁前瞻' },
  }));
  assert.deepEqual(collectRecentQzonePosts(file, '2026-12-25', 5), [{ date: '2026-12-24', content: '昨天抽卡' }]);
  assert.deepEqual(collectRecentQzonePosts(file, '2026-12-25', 5, { includeToday: true }), [
    { date: '2026-12-24', content: '昨天抽卡' },
    { date: '2026-12-25', content: '今天星铁前瞻' },
  ]);
  const generic = qzonePrompt('测试人设', '2026-12-25', [], false, false, []);
  assert.match(generic, /结合你的人设兴趣/u);
  assert.match(generic, /严禁把 recentDiary 里的群友闲聊、玩梗或二创嫁接拼凑成官方/u);
  assert.doesNotMatch(generic, /原神|星穹铁道|绝区零|无畏契约|王者荣耀/u);
  const custom = qzonePrompt('测试人设', '2026-12-25', [], false, false, [{ date: '2026-12-24', content: '昨天抽卡' }], ['原神', '王者荣耀']);
  assert.match(custom, /选题以原神、王者荣耀为主/u);
  assert.match(custom, /严禁把 recentDiary 里的群友闲聊、玩梗或二创嫁接拼凑成官方联动或游戏新闻/u);
  assert.match(custom, /优先在原神\/王者荣耀的新动态/u);
});
