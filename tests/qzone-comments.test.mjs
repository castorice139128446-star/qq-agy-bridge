import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as settled } from 'node:timers/promises';
import { test } from 'node:test';
import { makeConfig } from '../src/config.js';
import { commentQzonePost, fetchQzoneFeeds, likeQzonePost, QzoneComments, replyQzoneComment } from '../src/qzone-comments.js';
import { maxFeedBytes, parseJsPayload } from '../src/qzone-feeds.js';
import { getGtk, getQzoneCookies } from '../src/qzone.js';

const account = '12345';
const owner = '23456';
const bot = '34567';
const friend = '45678';
const tid = 'abcdef1234567890abcd';
const cookie = 'uin=o0000012345; p_uin=o0000012345; p_skey=mock-only; skey=mock-fallback';
const epoch = Date.parse('2026-12-07T14:00:00+08:00');

function comment(id, user, content, { type = 'commentroot', postId = tid, target, nested = '', nick = '小伙伴' } = {}) {
  const attrs = type ? 'data-type="' + type + '"' : '';
  const targetHtml = target ? ' 回复 <a class="nickname" link="nameCard_' + target + '">另一位</a>' : '';
  const targetQuery = target ? '&amp;t2_uin=' + target + '&amp;t2_tid=1' : '';
  return `<li class="comments-item bor3" ${attrs} data-tid="${id}" data-uin="${user}" data-nick="${nick}">
    <div class="comments-content"><a class="nickname" link="nameCard_${user}">${nick}</a>${targetHtml}&nbsp;:&nbsp;${content}</div>
    <div class="comments-op"><a data-param="t1_tid=${postId}${targetQuery}">回复</a></div>
    ${nested ? '<div class="mod-comments-sub"><ul>' + nested + '</ul></div>' : ''}</li>`;
}

function feed(user, comments, postId = tid, time = Math.floor(epoch / 1000)) {
  return { opuin: Number(user), key: postId, html: `<div data-key="${postId}" id="feed_${user}_311_0_${time}_0_1">
    <div class="f-info">海边 &amp; 新照片</div><i name="feed_data" data-uin="${user}" data-tid="1784200000"></i>
    <ul>${comments}</ul></div>` };
}

function feeds(...records) {
  const json = JSON.stringify({ code: 0, data: { main: { hasMoreFeeds: false }, data: records } });
  return new Response('_Callback(' + json.replace(/</gu, '\\x3C').replace(/\//gu, '\\/') + ');');
}

function clockAt() {
  let now = epoch;
  let id = 0;
  const timers = new Map();
  return {
    now: () => now,
    setTimeout(fn, ms) { timers.set(++id, { fn, time: now + ms }); return id; },
    clearTimeout(handle) { timers.delete(handle); },
    next() { return [...timers.values()].at(0)?.time; },
    async advance(ms) {
      now += ms;
      for (const [handle, timer] of [...timers]) if (timer.time <= now && timers.delete(handle)) timer.fn();
      await settled();
    },
  };
}

function setup(t, settings, overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'qq-qzone-comments-'));
  const file = join(dir, 'qzone-comments.json');
  const clock = clockAt();
  const options = {
    clock,
    postDelayMs: 0,
    client: { async action(name, params) {
      assert.equal(name, 'get_cookies');
      assert.equal(params.domain, 'user.qzone.qq.com');
      return { cookies: cookie };
    } },
    persona: () => '模拟人设',
    profile: () => '模拟全局画像',
    ownerIds: [owner], ignoreBotIds: [bot],
    log: { info() {}, warn() {} },
    ...overrides,
  };
  const config = makeConfig({ qzoneComments: settings }).qzoneComments;
  const monitor = new QzoneComments(config, file, options);
  t.after(async () => {
    await monitor.stop();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  return { monitor, file, clock, restart: () => new QzoneComments(config, file, options) };
}

test('空间评论配置默认启用并检查字段类型和范围', () => {
  assert.deepEqual(makeConfig().qzoneComments, {
    enabled: true, intervalMs: 3600000, startupDelayMs: 60000, maxPosts: 12, maxRepliesPerRun: 5, maxDraftsPerRun: 10,
    likeFriends: true, maxLikesPerRun: 5, maxFriendPostAgeMs: 259200000,
  });
  for (const [key, value] of Object.entries({ enabled: 'true', intervalMs: 59999, startupDelayMs: 3600001,
    maxPosts: 0, maxRepliesPerRun: 21, maxFriendPostAgeMs: 3599999, likeFriends: 1, maxLikesPerRun: 21 })) {
    assert.throws(() => makeConfig({ qzoneComments: { [key]: value } }), new RegExp('qzoneComments\\.' + key, 'u'));
  }
  assert.throws(() => makeConfig({ qzoneComments: { maxFriendPostAgeMs: 2592000001 } }), /maxFriendPostAgeMs/u);
});

test('空间凭据每个域名默认等待 12 秒，并支持覆盖超时和备选域名', async () => {
  const calls = [];
  const client = { async action(action, { domain }, { timeoutMs }) {
    calls.push([action, domain, timeoutMs]);
    if (domain === 'user.qzone.qq.com') throw new DOMException('模拟超时', 'TimeoutError');
    return { cookies: cookie };
  } };
  assert.ok(await getQzoneCookies(client, account));
  assert.ok(await getQzoneCookies(client, account, undefined, { timeoutMs: 8000 }));
  assert.deepEqual(calls, [
    ['get_cookies', 'user.qzone.qq.com', 12000], ['get_cookies', 'h5.qzone.qq.com', 12000],
    ['get_cookies', 'user.qzone.qq.com', 8000], ['get_cookies', 'h5.qzone.qq.com', 8000],
  ]);
});

test('解析 feeds3 JSONP 和 JS 转义的正文、一级评论与楼中楼，保留好友动态并排除串帖', async () => {
  const nested = comment('1', owner, '收到 &amp; 谢谢', { type: 'replyroot', target: account });
  const legacyText = String.raw`旧版评论 \x3C 只是文字`;
  const own = feed(account, comment('1', friend, '第一楼', { nested }) + comment('2', friend, legacyText, { type: '' })
    + comment('3', friend, '串帖', { postId: 'd12345_1784200011_0_1_end' }));
  const secondTid = 'abcdef1234567890ef00';
  const second = { appid: '311', opuin: Number(account), key: secondTid,
    html: ('<div class="f-info">无外层 ID</div><i name="feed_data" data-uin="' + account + '"></i>'
      + comment('1', friend, '还是自己的说说', { postId: secondTid })).replace(/</gu, '\\x3C').replace(/\//gu, '\\/') };
  const parsed = await fetchQzoneFeeds(account, cookie, { fetcher: async (url, options) => {
    assert.equal(url.origin, 'https://user.qzone.qq.com');
    assert.match(url.pathname, /\/feeds\/feeds3_html_more$/u);
    assert.equal(options.method, 'GET');
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.Cookie, cookie);
    assert.equal(options.headers.Referer, 'https://user.qzone.qq.com/');
    assert.equal(options.headers.Origin, 'https://user.qzone.qq.com');
    assert.match(options.headers['User-Agent'], /Chrome\//u);
    const query = url.searchParams;
    assert.equal(query.get('uin'), account);
    assert.equal(query.get('scope'), '0');
    assert.equal(query.get('count'), '20');
    assert.equal(query.get('format'), 'json');
    assert.equal(query.get('outputhtmlfeed'), '1');
    assert.equal(query.get('g_tk'), String(getGtk('mock-only')));
    return feeds(own, feed(friend, comment('9', owner, '别人的说说'), 'abcdef1234567890aaaa'), second);
  } });
  assert.deepEqual(parsed.map(({ uin, tid: postId, content }) => [uin, postId, content]), [
    [account, tid, '海边 & 新照片'], [friend, 'abcdef1234567890aaaa', '海边 & 新照片'], [account, secondTid, '无外层 ID'],
  ]);
  assert.deepEqual(parsed[1].comments, []);
  assert.deepEqual(parsed[0].comments.map((c) => [c.commentId, c.uin, c.content, c.isReply, c.parentCommentId, c.replyToUin]), [
    ['1', friend, '第一楼', false, '', ''],
    ['1', owner, '收到 & 谢谢', true, '1', account],
    ['2', friend, legacyText, false, '', ''],
  ]);
  assert.equal(new Set(parsed[0].comments.map(({ commentKey }) => commentKey)).size, 3);
  assert.equal(parsed[0].comments[1].parentCommentUin, friend);
  await assert.rejects(fetchQzoneFeeds(account, cookie, { fetcher: () =>
    new Response('x'.repeat(2 * 1024 * 1024 + 1)) }), /空间响应过大/u);
});

test('实机风格对象字面量解析 fct 说说正文和两条好友评论，并限定评论归属', async () => {
  const html = `<li class="f-single f-s-s" id="fct_${account}_311_0_1796711480_0_1">
    <div class="f-info">下楼喂猫 &amp; 回来喝茶</div>
    <i name="feed_data" data-fkey="${tid}" data-tid="1796711480" data-uin="${account}"></i>
    <ul>${comment('1', friend, "猫咪说 '喵'！", { nick: '桃子' })}${comment('2', owner, '下次带我去呀', { nick: '小周' })}</ul>
  </li>${comment('3', friend, '不在该说说节点下')}`;
  const escapedHtml = html.replace(/\\/gu, '\\\\').replace(/'/gu, "\\'").replace(/"/gu, '\\x22')
    .replace(/</gu, '\\x3C').replace(/\//gu, '\\/').replace(/\n/gu, '\\n');
  const literal = `{
    "code":0, "subcode":0, "message":"", "default":0, "data":
    {main:{attach:'${'x'.repeat(87 * 1024)}',searchtype :'',hasMoreFeeds:true,next:undefined,},
      data:[{ver:'1',appid:'311',typeid:'0',key:'${tid}',opuin:'${account}',uin:'${account}',html:'${escapedHtml}',},],}
  }`;
  const fetcher = () => new Response(literal);
  const parsed = await fetchQzoneFeeds(account, cookie, { fetcher });
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].tid, tid);
  assert.equal(parsed[0].content, '下楼喂猫 & 回来喝茶');
  assert.deepEqual(parsed[0].comments.map(({ commentId, uin, nick, content }) => ({ commentId, uin, nick, content })), [
    { commentId: '1', uin: friend, nick: '桃子', content: "猫咪说 '喵'！" },
    { commentId: '2', uin: owner, nick: '小周', content: '下次带我去呀' },
  ]);
  await assert.rejects(fetchQzoneFeeds(account, cookie, { fetcher: () => new Response("{ret:'-3000',data:{data:[]}}") }),
    /空间拒绝拉取动态/u);
  assert.deepEqual(await fetchQzoneFeeds(account, cookie, { fetcher: () => new Response("{ret:'0',data:{data:[]}}") }), []);
});

test('说说正文取首个非空 f-info，支持 f-single-content 并排除评论区', async () => {
  const record = { opuin: account, key: tid, html: `<li class="f-single f-s-s" id="fct_${account}_311_0_1796711480_0_1">
    <div class="comments-list"><div class="f-info">评论区文字</div></div>
    <div class="f-info">\t\t&nbsp;<span></span></div>
    <div class="f-single-content"><div class="f-info">\t\t下午两点半的阳光<br>穿过窗户。</div></div>
    <div class="f-info">后面的补充节点</div>
  </li>` };
  const [post] = await fetchQzoneFeeds(account, cookie, { fetcher: () => feeds(record) });
  assert.equal(post.content, '下午两点半的阳光 穿过窗户。');
});

test('同帖 fct 和 feed 嵌套时，正文、内层 data-key 与外层评论归入同一条说说', async () => {
  const record = { opuin: account, html: `<li class="f-single f-s-s" id="fct_${account}_311_0_1796711480_0_1">
    <div id="feed_${friend}_311_0_1796711490_0_1" data-key="abcdef1234567890eeee">
      <div class="f-info">另一条动态的正文</div>
      <ul>${comment('9', friend, '另一条动态的评论', { postId: 'abcdef1234567890eeee' })}</ul>
    </div>
    <div class="f-item f-s-i" id="feed_${account}_311_0_1796711480_0_1" data-key="${tid}">
      <div class="f-info">下午两点半的阳光</div>
      <i name="feed_data" data-tid="1796711480" data-uin="${account}"></i>
    </div>
    <ul>${comment('1', friend, '666')}${comment('2', owner, '<img src="/qzone/em/e179.png">'.repeat(3))}</ul>
  </li>` };
  const posts = await fetchQzoneFeeds(account, cookie, { fetcher: () => feeds(record) });
  assert.equal(posts.length, 1);
  assert.equal(posts[0].tid, tid);
  assert.equal(posts[0].content, '下午两点半的阳光');
  assert.deepEqual(posts[0].comments.map(({ content }) => content), ['666', '[doge] [doge] [doge]']);
});

test('评论正文截掉内嵌操作栏和子回复列表，子回复仍单独入列', async () => {
  const nested = comment('1', owner, '子回复正文', { type: 'replyroot', target: account, nick: '楼友' });
  const markup = `<li class="comments-item bor3" data-type="commentroot" data-tid="1" data-uin="${friend}" data-nick="赵勋达">
    <div class="comments-content"><a class="nickname">赵勋达</a>&nbsp; : 666
      <div class="comments-op"><span>20:35</span><a>回复</a><a>删除</a></div>
    </div>
  </li>
  <li class="comments-item bor3" data-type="commentroot" data-tid="2" data-uin="${friend}" data-nick="赵勋达">
    <div class="comments-content"><a class="nickname">赵勋达</a>&nbsp; : 这条有楼中楼
      <div class="mod-comments-sub"><ul>${nested}</ul></div>
      <div class="comments-op"><span>20:36</span><a>回复</a></div>
    </div>
  </li>`;
  const [post] = await fetchQzoneFeeds(account, cookie, { fetcher: () => feeds(feed(account, markup)) });
  assert.deepEqual(post.comments.map(({ content }) => content), ['666', '这条有楼中楼', '子回复正文']);
  assert.equal(post.comments[2].parentCommentId, '2');
});

test('纯 QQ 空间表情评论保留 doge，未知表情和普通配图有文字占位', async () => {
  const doge = '<img src="http://qzonestyle.gtimg.cn/qzone/em/e179.png" title=""/>';
  const mixed = '<img src="/qzone/em/e100.gif"><img src="/qzone/em/e999.png" title="开心">' +
    '<img src="/qzone/em/e998.gif" title=" " alt="困"><img src="/qzone/em/e997.png">' +
    '<img src="https://example.test/pic.jpg" title="普通配图">';
  const markup = comment('1', owner, doge.repeat(3)) + comment('2', friend, mixed);
  const [post] = await fetchQzoneFeeds(account, cookie, { fetcher: () => feeds(feed(account, markup)) });
  assert.deepEqual(post.comments.map(({ content }) => content), ['[doge] [doge] [doge]', '[微笑] 开心 困 [表情] [图片]']);
});

test('字面量解析只接受纯数据，支持两种 JSONP，限制深度与长度', () => {
  const literal = String.raw`{label:'\x3C\/tag\u003E \n\r\t\'\"\\', entries:[true,false,null,undefined,-1.25e2,],}`;
  const expected = { label: '</tag> \n\r\t\'"\\', entries: [true, false, null, undefined, -125] };
  assert.deepEqual(parseJsPayload(literal), expected);
  assert.deepEqual(parseJsPayload('_Callback(' + literal + ');'), expected);
  assert.deepEqual(parseJsPayload('callback(' + literal + ')'), expected);
  assert.deepEqual(parseJsPayload('{"entries":[1,null,"原文"]}'), { entries: [1, null, '原文'] });
  const data = parseJsPayload('{__proto__:{value:1}}');
  assert.equal(Object.getPrototypeOf(data), Object.prototype);
  assert.deepEqual(Object.getOwnPropertyDescriptor(data, '__proto__').value, { value: 1 });
  for (const unsafe of ['{value:discover()}', '{get value(){return 1}}', 'callback({code:0}); another()',
    'callback({[key]:1})', '{a:1+2}', '{a:\'bad\\xZZ\'}', '[1,,2]', '{a:1} trailing']) {
    assert.throws(() => parseJsPayload(unsafe), /字面量格式无效/u);
  }
  assert.throws(() => parseJsPayload('['.repeat(65) + '0' + ']'.repeat(65)), /嵌套过深/u);
  assert.throws(() => parseJsPayload('界'.repeat(Math.ceil(maxFeedBytes / 3))), /长度超限/u);
});

test('好友动态保留昵称、时间、主题及最多两张配图，过滤广告、非法作者和评论区图片', async () => {
  const own = feed(account, '');
  const friendFeed = { appid: '311', uin: friend, opuin: friend, nickname: '阿梨 &amp; 猫', key: tid, abstime: 1796711499,
    html: `<li id="fct_${friend}_311_0_1796711480_0_1"><div class="f-name">备用昵称</div>
      <div class="f-info"><img src="http://qzonestyle.gtimg.cn/qzone/em/e179.png"></div>
      <i name="feed_data" data-uin="${friend}" data-fkey="${tid}" data-topicid="${friend}_${tid}__2"
        data-feedstype="101" data-platformid="54" data-abstime="1796711488"></i>
      <div class="ui-avatar"><img src="https://cdn.example/avatar.jpg"></div>
      <img src="https://qlogo4.store.qq.com/avatar.jpg"><img src="https://a.qlogo.cn/avatar.jpg">
      <img class="item q_namecard" src="https://cdn.example/namecard.jpg"><img src="https://qzs.qq.com/style.png">
      <img src="https://cdn.example/qzone/em/e179.png"><img src="http://127.0.0.1/private.jpg">
      <ul class="comments-list">${comment('1', owner, '<img src="https://cdn.example/comment.png">')}
        ${comment('2', owner, '错误作者').replace('t1_tid=', `t1_uin=${account}&amp;t1_tid=`)}</ul>
      <img src="//cdn.example/one.jpg?a=1&amp;b=2"><img src="https://cdn.example/one.jpg?a=1&amp;b=2">
      <img src="https://cdn.example/two.jpg"><img src="https://cdn.example/three.jpg"></li>` };
  const htmlName = { appid: '311', opuin: owner, key: 'name-test', abstime: '1796711499',
    html: `<div class="f-info">图文 <span class="f-name" data-nick="正文中提到的人">正文中提到的人</span></div>
      <div class="f-name">版面昵称</div><i name="feed_data" data-topicid="${friend}_${tid}" data-abstime="x"></i>` };
  const records = [own, friendFeed, htmlName, { ...own, appid: '6600', uin: '0' },
    feed(owner, '', 'Advertisement_sponsored'), { ...own, uin: '0' }, { ...own, uin: owner }, null, 42];
  const parsed = await fetchQzoneFeeds(account, cookie, { fetcher: () =>
    new Response(`_Callback({code:0,data:{data:[${records.map((record) => JSON.stringify(record)).join(',')},undefined,],},});`) });
  assert.deepEqual(parsed.map(({ uin }) => uin), [account, friend, owner]);
  assert.deepEqual(parsed[1], {
    uin: friend, nick: '阿梨 & 猫', tid, topicId: `${friend}_${tid}__2`, feedsType: '101', platformid: '54', abstime: 1796711488,
    liked: false, unikey: `http://user.qzone.qq.com/${friend}/mood/${tid}`, curkey: `http://user.qzone.qq.com/${friend}/mood/${tid}`,
    content: '[doge]', images: ['https://cdn.example/one.jpg?a=1&b=2', 'https://cdn.example/two.jpg'],
    comments: [{ commentId: '1', commentKey: `root..${owner}.1`, uin: owner, nick: '小伙伴', content: '[图片]',
      isReply: false, parentCommentId: '', parentCommentUin: '', replyToUin: '' }],
  });
  assert.equal(parsed[0].abstime, epoch / 1000);
  assert.equal(parsed[2].abstime, 1796711499);
  assert.equal(parsed[2].nick, '版面昵称');
  assert.equal(parsed[2].topicId, `${owner}_name-test__1`);
  assert.equal(parsed[2].feedsType, '100');
  assert.equal(parsed[2].platformid, '52');
});

test('明确拒绝走 h5 完整表单，超时保留不确定结果并避免二次提交', async () => {
  const post = { uin: account, tid };
  const target = { uin: owner, commentId: '12', nick: '小,伙}伴' };
  const body = '谢谢你呀！';
  const requests = [];
  const status = await replyQzoneComment(account, cookie, post, target, body, { fetcher: (url, options) => {
    requests.push({ url, options });
    return requests.length === 1 ? new Response('_Callback({"ret":-3000});') : Response.json({ ret: '0' });
  } });
  assert.equal(status, 'replied');
  assert.equal(requests.length, 2);
  const shared = { hostUin: account, uin: account, t1_uin: account, t1_tid: tid, content: `@{uin:${owner},nick:小伙伴,auto:1} ${body}`,
    qzreferrer: 'https://user.qzone.qq.com/' + account, commentId: '12', commentUin: owner, replyUin: owner,
    feedsType: '100', inCharset: 'utf-8', outCharset: 'utf-8', plat: 'qzone', source: 'ic',
    isSignIn: '', platformid: '52', ref: 'feeds', richval: '', richtype: '', private: '0', paramstr: '2',
    t2_uin: owner, t2_tid: '12' };
  assert.deepEqual(Object.fromEntries(requests[0].options.body), { ...shared, topicId: account + '_' + tid, format: 'json' });
  assert.deepEqual(Object.fromEntries(requests[1].options.body), { ...shared, topicId: account + '_' + tid + '__1', format: 'fs' });
  assert.deepEqual(requests.map(({ url }) => url.hostname), ['user.qzone.qq.com', 'h5.qzone.qq.com']);
  assert(requests.every(({ url, options }) => url.searchParams.get('g_tk') === String(getGtk('mock-only'))
    && options.method === 'POST' && options.headers.Cookie === cookie && options.redirect === 'error'));
  let attempts = 0;
  assert.equal(await replyQzoneComment(account, cookie, post, target, body, { fetcher: () => {
    attempts++;
    throw new DOMException('模拟请求超时', 'TimeoutError');
  } }), 'uncertain');
  assert.equal(attempts, 1);
  await assert.rejects(replyQzoneComment(account, cookie, { ...post, uin: friend }, target, body, {
    fetcher: () => assert.fail('不得对别人的说说回评'),
  }), /回复目标无效/u);
});

test('好友动态一级评论主接口及 h5 表单完整，结果不确定时只提交一次', async () => {
  const post = { uin: friend, tid, topicId: `${friend}_${tid}__2`, feedsType: '103', platformid: '55' };
  const text = '这张拍得真好';
  const requests = [];
  const status = await commentQzonePost(account, cookie, post, text, { fetcher(url, options) {
    requests.push({ host: url.hostname, gtk: url.searchParams.get('g_tk'), method: options.method, body: Object.fromEntries(options.body) });
    return Response.json(requests.length === 1 ? { ret: '-3000' } : { code: 0 });
  } });
  assert.equal(status, 'replied');
  const fields = { hostUin: friend, uin: account, topicId: post.topicId, feedsType: '103',
    inCharset: 'utf-8', outCharset: 'utf-8', plat: 'qzone', source: 'ic', isSignIn: '', platformid: '55', ref: 'feeds',
    content: text, richval: '', richtype: '', private: '0', paramstr: '1', t1_uin: friend, t1_tid: tid,
    qzreferrer: 'https://user.qzone.qq.com/' + account };
  assert.deepEqual(requests.map(({ host, body }) => [host, body]), [
    ['user.qzone.qq.com', { ...fields, format: 'json' }], ['h5.qzone.qq.com', { ...fields, format: 'fs' }],
  ]);
  assert(requests.every(({ method, gtk }) => method === 'POST' && gtk === String(getGtk('mock-only'))));
  let calls = 0;
  assert.equal(await commentQzonePost(account, cookie, { uin: friend, tid }, text, { fetcher(_url, options) {
    calls++;
    assert.equal(options.body.get('topicId'), `${friend}_${tid}__1`);
    throw new DOMException('模拟超时', 'TimeoutError');
  } }), 'uncertain');
  for (const invalid of [{ ...post, uin: account }, { ...post, uin: '0' }, { ...post, tid: 'bad/id' }]) {
    await assert.rejects(commentQzonePost(account, cookie, invalid, text, { fetcher: () => { calls++; } }), /评论目标无效/u);
  }
  assert.equal(calls, 1);
});

test('好友动态只允许回复明确回给自己的楼中楼，两端都按帖子作者路由', async () => {
  const post = { uin: friend, tid };
  const nested = { uin: owner, commentId: '12', nick: '小周', isReply: true, replyToUin: account };
  const forms = [];
  const fetcher = (url, options) => {
    forms.push(Object.fromEntries(options.body));
    return Response.json({ code: url.hostname === 'user.qzone.qq.com' ? -3000 : 0 });
  };
  assert.equal(await replyQzoneComment(account, cookie, post, nested, '说得也是呀', { fetcher }), 'replied');
  assert.deepEqual(forms.map((form) => [form.hostUin, form.t1_uin, form.uin, form.topicId, form.content]), [
    [friend, friend, account, `${friend}_${tid}`, `@{uin:${owner},nick:小周,auto:1} 说得也是呀`],
    [friend, friend, account, `${friend}_${tid}__1`, `@{uin:${owner},nick:小周,auto:1} 说得也是呀`],
  ]);
  for (const invalid of [{ ...nested, isReply: false }, { ...nested, replyToUin: friend }, { ...nested, replyToUin: '' }]) {
    await assert.rejects(replyQzoneComment(account, cookie, post, invalid, '不会发送', { fetcher }), /回复目标无效/u);
  }
  assert.equal(forms.length, 2);
});

test('每小时巡检，过滤机器人和好友互评，主动跳过与回复均持久化，单轮限额生效', async (t) => {
  const input = comment('1', account, '机器人自己的评论')
    + comment('2', bot, '另一台机器人')
    + comment('3', friend, '好友之间互评', { type: 'replyroot', target: owner })
    + comment('4', owner, '我不需要回复', { type: 'replyroot', target: account })
    + comment('5', friend, '空回复') + comment('6', friend, '想回复的评论') + comment('7', friend, '下轮回复');
  const calls = [];
  const sent = [];
  const sentContents = [];
  let closes = 0;
  let read = 0;
  const { monitor, clock, file, restart } = setup(t, { maxPosts: 1, maxRepliesPerRun: 1 }, {
    brain: {
      async run(tier, prompt, options) {
        assert.equal(tier, 'chat');
        assert.deepEqual(options, { chatKey: 'qzone:comment', conversationId: '', allowEmpty: true });
        assert.match(prompt, /模拟人设/u);
        const input = JSON.parse(prompt.split('\n').at(-1));
        calls.push(input.comment);
        assert.equal(input.commenter.profile, '模拟全局画像');
        if (input.comment === '我不需要回复') {
          assert(input.commenter.owner);
          return { text: '[[NO_REPLY]]' };
        }
        if (input.comment === '空回复') return { text: '' };
        if (input.comment === '想回复的评论') return { text: '笑死 才不是呢！你别乱说' };
        return { text: '当然啦' };
      },
      async closeSession(key) { assert.equal(key, 'qzone:comment'); closes++; },
    },
    fetcher(_url, options) {
      if (options.method === 'POST') {
        const key = Object.keys(JSON.parse(readFileSync(file, 'utf8'))).at(-1);
        assert.equal(JSON.parse(readFileSync(file, 'utf8'))[key].status, 'uncertain');
        sent.push(options.body.get('commentId'));
        sentContents.push(options.body.get('content'));
        return Response.json({ code: 0 });
      }
      read++;
      return feeds(feed(account, input), feed(account, comment('8', friend, '超出 maxPosts', { postId: 'abcdef1234567890eeee' }), 'abcdef1234567890eeee'));
    },
  });
  monitor.setAccount(account);
  assert.equal(clock.next(), epoch + 60000);
  await clock.advance(59999);
  assert.equal(read, 0);
  await clock.advance(1);
  await monitor.active?.task;
  assert.deepEqual(calls, ['我不需要回复', '空回复', '想回复的评论']);
  assert.deepEqual(sent, ['6']);
  assert.match(sentContents[0], /笑死 才不是呢！你别乱说$/u);
  assert.equal(closes, 3);
  assert.deepEqual(monitor.health(), { enabled: true, lastCheckedAt: new Date(epoch + 60000).toISOString(),
    lastSuccessAt: new Date(epoch + 60000).toISOString(), lastError: null, replied: 1, liked: 0, skipped: 2, failed: 0 });
  assert.equal(clock.next(), epoch + 60000 + 3600000);
  await clock.advance(3600000);
  await monitor.active?.task;
  assert.deepEqual(calls, ['我不需要回复', '空回复', '想回复的评论', '下轮回复']);
  assert.deepEqual(sent, ['6', '7']);
  await monitor.stop();
  const resumed = restart();
  try {
    resumed.setAccount(account);
    await clock.advance(60000);
    await resumed.active?.task;
    assert.equal(read, 3);
    assert.equal(calls.length, 4);
    assert.equal(sent.length, 2);
    assert.deepEqual(Object.values(JSON.parse(readFileSync(file, 'utf8'))).map(({ status }) => status),
      ['skipped', 'skipped', 'replied', 'replied']);
  } finally { await resumed.stop(); }
});

test('巡检失败日志标明解析或网络类别，省略响应原文和 Cookie', async (t) => {
  const warnings = [];
  let attempts = 0;
  const { monitor, clock } = setup(t, { startupDelayMs: 0 }, {
    brain: { run: () => assert.fail('拉取失败时不生成回复') },
    log: { warn: (line) => warnings.push(line) },
    fetcher(_url, options) {
      assert.equal(options.method, 'GET');
      if (++attempts === 1) return new Response(`{code:0,data:失败(${options.headers.Cookie})}`);
      if (attempts === 2) throw new Error('mock failure ' + options.headers.Cookie);
      return feeds();
    },
  });
  monitor.setAccount(account);
  await clock.advance(0);
  await monitor.active?.task;
  assert.equal(clock.next(), epoch + 300000);
  await clock.advance(299999);
  assert.equal(attempts, 1);
  await clock.advance(1);
  await monitor.active?.task;
  assert.equal(monitor.health().failed, 2);
  assert.match(warnings[0], /^空间评论巡检失败：空间动态字面量格式无效（位置 \d+）$/u);
  assert.equal(warnings[1], '空间评论巡检失败：网络或本地处理异常');
  assert.doesNotMatch(warnings.join('\n'), /mock-only|mock-fallback|p_skey|data:/u);
  assert.equal(clock.next(), epoch + 1200000);
  await clock.advance(900000);
  await monitor.active?.task;
  assert.equal(clock.next(), epoch + 1200000 + 3600000);
});

test('巡检好友动态配图和双向楼中楼，尊重已评论记录、时间、忽略列表与同伴回复上限', async (t) => {
  const ignored = '56789';
  const peerTid = 'peer-post';
  const oldTid = 'old-post';
  const reviewedTid = 'reviewed-post';
  const existingTid = 'existing-reply';
  const myPost = feed(account, comment('1', owner, '我的动态下面') + comment('2', bot, '同伴接梗一')
    + comment('3', bot, '同伴接梗二') + comment('4', ignored, '忽略评论者'));
  const friendPost = feed(friend, comment('5', owner, '好友动态回给我', { type: 'replyroot', target: account })
    + comment('6', bot, '同伴在好友动态回给我', { type: 'replyroot', target: account })
    + comment('7', bot, '同伴在好友动态再回我', { type: 'replyroot', target: account })
    + comment('8', owner, '无关一级评论') + comment('9', owner, '回给别人', { type: 'replyroot', target: friend }));
  friendPost.html = friendPost.html.replace('海边 &amp; 新照片', '好友配图</div><img src="https://cdn.example/friend.jpg"><div>');
  const peerPost = feed(bot, '', peerTid);
  peerPost.nickname = '机器人同伴昵称';
  const oldPost = feed(friend, '', oldTid, epoch / 1000 - 259201);
  const reviewed = feed(friend, comment('1', account, '我已评论过', { postId: reviewedTid }), reviewedTid);
  const existing = feed(account, comment('1', bot, '空间已经显示回过同伴', { postId: existingTid })
    + comment('2', account, '我在平台上的回复', { postId: existingTid, type: 'replyroot', target: bot }), existingTid);
  const sent = [];
  const draftInputs = [];
  const imageCalls = [];
  const infos = [];
  const likes = [];
  let releases = 0;
  const image = [[{ handle: 'img1', path: 'mock-sandbox/media/friend.jpg' }]];
  const { monitor, clock, file } = setup(t, { startupDelayMs: 0, maxRepliesPerRun: 10 }, {
    knownBotIds: [bot], ignoreBotIds: [ignored],
    log: { info: (line) => infos.push(line), warn() {} },
    media: { async fetchImages(urls, { signal, limit }) {
      assert(!signal.aborted);
      assert.equal(limit, 2);
      imageCalls.push(urls);
      return { images: image, async release() { releases++; } };
    } },
    brain: { async run(_tier, prompt) {
      const input = JSON.parse(prompt.split('\n').at(-1));
      draftInputs.push(input.comment ?? input.author.uin);
      if (input.media) {
        assert.deepEqual(input.media.images, image);
        assert.match(prompt, /read_file/u);
        assert.equal(input.author.profile, '模拟全局画像');
      }
      if (input.author?.uin === bot || input.commenter?.uin === bot) assert.match(prompt, /也是机器人同伴/u);
      if (input.comment === '好友动态回给我') assert.match(prompt, /好友说说下有人回复了你的评论/u);
      return { text: '噢我也这么觉得' };
    } },
    fetcher(_url, options) {
      if (options.method === 'GET') return feeds(myPost, friendPost, peerPost, oldPost, reviewed, existing, feed(ignored, '', 'ignored-post'));
      const body = options.body;
      if (body.has('fid')) { likes.push(body.get('fid')); return Response.json({ ret: 0 }); }
      sent.push([body.get('hostUin'), body.get('t1_tid'), body.get('commentId')]);
      return Response.json({ ret: 0 });
    },
  });
  monitor.setAccount(account);
  await clock.advance(0);
  await monitor.active?.task;
  assert.deepEqual(sent, [[account, tid, '1'], [account, tid, '2'], [friend, tid, null], [friend, tid, '1'], [friend, tid, '1'], [bot, peerTid, null]]);
  assert.deepEqual(likes, [tid, peerTid, reviewedTid]);
  assert.deepEqual(draftInputs, ['我的动态下面', '同伴接梗一', friend, '好友动态回给我', '同伴在好友动态回给我', bot]);
  assert.deepEqual(imageCalls, [['https://cdn.example/friend.jpg']]);
  assert.equal(releases, 1);
  assert.match(infos[0], /^空间评论巡检 动态=7 候选=\d+ 发送=6 点赞=3 跳过=0 失败=0$/u);
  const state = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(state[`${friend}:${tid}:post`].status, 'replied');
  assert.equal(state[`${friend}:${tid}:reply.1.${bot}.6`].replyToUin, bot);
  await clock.advance(3600000);
  await monitor.active?.task;
  assert.equal(sent.length, 6);
  assert.equal(likes.length, 3);
  assert.equal(draftInputs.length, 6);
});

test('巡检一级评论和回复共享发送上限，两次提交间隔两秒', async (t) => {
  const drafted = [];
  const sent = [];
  const { monitor, clock } = setup(t, { startupDelayMs: 0, maxRepliesPerRun: 2, likeFriends: false }, {
    postDelayMs: 2000,
    brain: { async run(_tier, prompt) {
      drafted.push(JSON.parse(prompt.split('\n').at(-1)));
      return { text: '这条我也挺喜欢' };
    } },
    fetcher(_url, options) {
      if (options.method === 'GET') return feeds(feed(friend, comment('1', owner, '回给吉米奈', { type: 'replyroot', target: account })),
        feed(account, comment('2', owner, '这一条超过本轮上限')));
      sent.push([options.body.get('commentId'), clock.now()]);
      return Response.json({ code: 0 });
    },
  });
  monitor.setAccount(account);
  await clock.advance(0);
  assert.equal(clock.next(), epoch + 2000);
  assert.deepEqual(sent, [[null, epoch]]);
  await clock.advance(1999);
  assert.equal(sent.length, 1);
  await clock.advance(1);
  await monitor.active?.task;
  assert.deepEqual(sent, [[null, epoch], ['1', epoch + 2000]]);
  assert.equal(drafted.length, 2);
  await clock.advance(3600000 - 2000);
  await monitor.active?.task;
  assert.equal(sent[2][0], '2');
});

test('空间巡检断线时取消评论间隔和后续写入，好友动态跳过仍释放配图', async (t) => {
  const postId = 'image-post';
  const imagePost = feed(friend, '', postId);
  imagePost.html = imagePost.html.replace('海边 &amp; 新照片', '<img src="https://cdn.example/post.png">');
  let released = 0;
  const sent = [];
  const { monitor, clock, file } = setup(t, { startupDelayMs: 0 }, {
    postDelayMs: 2000,
    media: { async fetchImages() { return { images: [], release() { released++; } }; } },
    brain: { async run(_tier, prompt) {
      const data = JSON.parse(prompt.split('\n').at(-1));
      return { text: data.author ? '[[NO_REPLY]]' : '这句话很有意思' };
    } },
    fetcher(_url, options) {
      if (options.method === 'GET') return feeds(imagePost,
        feed(account, comment('1', owner, '先回这一条') + comment('2', owner, '等待时断线')));
      sent.push(options.body.get('commentId'));
      return Response.json({ code: 0 });
    },
  });
  monitor.setAccount(account);
  await clock.advance(0);
  assert.equal(released, 1);
  assert.equal(clock.next(), epoch + 2000);
  const task = monitor.active.task;
  monitor.setAccount('');
  await task;
  assert.equal(clock.next(), undefined);
  assert.deepEqual(sent, ['1']);
  const ledger = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(ledger[`${friend}:${postId}:post`].status, 'skipped');
  assert.equal(ledger[`${account}:${tid}:root..${owner}.2`], undefined);
});

test('结果不确定会入账，明确拒绝下轮重试，台账保留最近 1000 条', async (t) => {
  const attempts = new Map();
  const warnings = [];
  const { monitor, file, clock } = setup(t, { startupDelayMs: 0 }, {
    log: { warn: (line) => warnings.push(line) },
    brain: { async run() { return { text: '好呀！' }; } },
    fetcher(url, options) {
      if (options.method === 'GET') return feeds(feed(account, comment('1', friend, '结果不明') + comment('2', friend, '可以重试')));
      const id = options.body.get('commentId');
      attempts.set(id, (attempts.get(id) ?? 0) + 1);
      if (id === '1') throw new Error('Mock failure after dispatch');
      return Response.json({ code: url.hostname === 'h5.qzone.qq.com' || attempts.get(id) === 1 ? -3000 : 0 });
    },
  });
  writeFileSync(file, JSON.stringify(Object.fromEntries(Array.from({ length: 1000 }, (_, i) =>
    [`12345:prior:${i}`, { status: 'skipped' }]))));
  monitor.setAccount(account);
  await clock.advance(0);
  await monitor.active?.task;
  let rows = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(monitor.health().lastSuccessAt, null);
  assert(monitor.health().lastError);
  assert.deepEqual([...attempts], [['1', 1], ['2', 2]]);
  assert.deepEqual(warnings, ['空间写入失败 kind=reply result=uncertain', '空间写入失败 kind=reply result=rejected']);
  assert.equal(Object.values(rows).at(-1).status, 'uncertain');
  await clock.advance(3600000);
  await monitor.active?.task;
  rows = JSON.parse(readFileSync(file, 'utf8'));
  assert(monitor.health().lastSuccessAt);
  assert.deepEqual([...attempts], [['1', 1], ['2', 3]]);
  assert.equal(Object.values(rows).at(-1).status, 'replied');
  assert(Object.keys(rows).length <= 1000);
});

test('断线取消定时器，停机中止在途拉取并等待任务结束', async (t) => {
  let fetchSignal;
  const reached = Promise.withResolvers();
  const { monitor, clock, file } = setup(t, {}, { brain: { run: () => assert.fail('停机不应生成回复') },
    fetcher(_url, { signal }) {
      fetchSignal = signal;
      reached.resolve();
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    },
  });
  monitor.setAccount(account);
  monitor.setAccount('');
  assert.equal(clock.next(), undefined);
  await clock.advance(3600000);
  assert.equal(fetchSignal, undefined);
  monitor.setAccount(account);
  await clock.advance(60000);
  await reached.promise;
  await monitor.stop();
  assert(fetchSignal.aborted);
  assert.equal(monitor.active, null);
  assert.equal(clock.next(), undefined);
  assert.equal(existsSync(file), false);
});

test('断线关闭正在生成的评论会话，迟到的草稿不会发送', async (t) => {
  const reached = Promise.withResolvers();
  const pending = Promise.withResolvers();
  let closes = 0;
  const { monitor, clock, file } = setup(t, { startupDelayMs: 0 }, {
    brain: {
      run() { reached.resolve(); return pending.promise; },
      closeSession(key) { assert.equal(key, 'qzone:comment'); closes++; pending.resolve({ text: '迟到的回复' }); },
    },
    fetcher(_url, options) {
      assert.equal(options.method, 'GET');
      return feeds(feed(account, comment('1', friend, '还在吗')));
    },
  });
  monitor.setAccount(account);
  await clock.advance(0);
  await reached.promise;
  const active = monitor.active.task;
  monitor.setAccount('');
  await active;
  assert.equal(closes, 1);
  assert.equal(existsSync(file), false);
  assert.equal(clock.next(), undefined);
});

test('巡检未登录分级退避，成功、断线复核后恢复首档且保留上次成功时间', async (t) => {
  const warnings = [];
  const { monitor, clock } = setup(t, { startupDelayMs: 0 }, {
    fetcher: () => feeds(), log: { warn: (line) => warnings.push(line) },
  });
  const original = monitor.client;
  const offline = { async action() { throw new Error('retcode 200 模拟原始响应'); } };
  monitor.client = offline;
  monitor.setAccount(account);
  for (const minutes of [5, 15, 30, 60, 60]) {
    await clock.advance(clock.next() - clock.now());
    await monitor.active?.task;
    assert.equal(clock.next() - clock.now(), minutes * 60000);
    assert.equal(monitor.health().lastSuccessAt, null);
    assert.equal(monitor.health().lastCheckedAt, new Date(clock.now()).toISOString());
    assert.equal(monitor.health().lastError, '客户端未登录');
  }
  assert.deepEqual(warnings, Array(5).fill('空间评论巡检失败：客户端未登录'));
  monitor.client = original;
  await clock.advance(3600000);
  await monitor.active?.task;
  const success = new Date(clock.now()).toISOString();
  assert.equal(monitor.health().lastSuccessAt, success);
  assert.equal(monitor.health().lastError, null);
  monitor.client = offline;
  await clock.advance(3600000);
  assert.equal(clock.next() - clock.now(), 300000);
  assert.equal(monitor.health().lastSuccessAt, success);
  monitor.setAccount('');
  monitor.setAccount(account);
  await clock.advance(0);
  assert.equal(clock.next() - clock.now(), 300000);
});

test('草稿次数独立于发送上限，失败和静默都计入本轮', async (t) => {
  for (const maxDraftsPerRun of [0, 31, 1.5]) {
    assert.throws(() => makeConfig({ qzoneComments: { maxDraftsPerRun } }), /maxDraftsPerRun/u);
  }
  let drafts = 0;
  let writes = 0;
  const { monitor, clock } = setup(t, { startupDelayMs: 0, maxDraftsPerRun: 3, maxRepliesPerRun: 1 }, {
    brain: { async run() {
      if (++drafts === 1) throw new Error('模型不可用');
      return { text: '[[NO_REPLY]]' };
    } },
    fetcher: (_url, options) => {
      if (options.method !== 'GET') writes++;
      return feeds(feed(account, Array.from({ length: 8 }, (_, i) => comment(String(i + 1), friend, '问候')).join('')));
    },
  });
  monitor.setAccount(account);
  await clock.advance(0);
  await monitor.active?.task;
  assert.equal(drafts, 3);
  assert.equal(writes, 0);
  assert.equal(monitor.health().failed, 1);
  assert.equal(monitor.health().skipped, 2);
});

test('好友楼中楼按根评论路由，三级通道只在明确拒绝后切换，目标仍为本次回复人', async () => {
  const nested = comment('88', owner, '新回复', { type: 'replyroot', target: account, nick: '小周' });
  const [post] = await fetchQzoneFeeds(account, cookie, { fetcher: () =>
    feeds(feed(friend, comment('77', account, '我发的根评论', { nested }))) });
  const child = post.comments[1];
  assert.equal(child.parentCommentId, '77');
  assert.equal(child.parentCommentUin, account);
  assert.equal(child.replyToUin, account);
  Object.assign(post, { topicId: friend + '_' + tid + '__2', feedsType: '103', platformid: '55' });
  const calls = [];
  const results = ["_Callback({code:-1,msg:'明确拒绝',});",
    '<script>document.domain="qq.com";frameElement.callback({ret:"-2"})</script>',
    '<script>callback({code:0,msg:"\\x41",})</script>'];
  const result = await replyQzoneComment(account, cookie, post, child, '收到啦', { fetcher(url, options) {
    calls.push([url.hostname, url.pathname.split('/').at(-1), Object.fromEntries(options.body)]);
    return new Response(results.shift());
  } });
  assert.equal(result, 'replied');
  assert.deepEqual(calls.map(([host, api]) => [host, api]), [
    ['user.qzone.qq.com', 'emotion_cgi_re_feeds'], ['h5.qzone.qq.com', 'emotion_cgi_re_feeds'],
    ['user.qzone.qq.com', 'emotion_cgi_addreply_ugc'],
  ]);
  for (const [, , body] of calls) {
    assert.deepEqual([body.commentId, body.t2_tid, body.commentUin, body.t2_uin], ['77', '77', account, account]);
    assert.equal(body.replyUin, owner);
    assert.equal(body.content, '@{uin:' + owner + ',nick:小周,auto:1} 收到啦');
    assert.deepEqual([body.topicId, body.feedsType, body.platformid], [post.topicId, '103', '55']);
  }
});

test('楼中楼解析异常、超大响应、未知状态都不再发送，安全解析不执行脚本', async () => {
  const target = { commentId: '3', uin: owner, isReply: true, replyToUin: account };
  for (const [payload, expected, count] of [
    ['callback({code:run()})', 'uncertain', 1],
    ['<script>callback({code:0});run()</script>', 'uncertain', 1],
    ['{"code":0}' + ' '.repeat(65536), 'uncertain', 1],
    ['frameElement.callback({"ret":"0","msg":"\\x41"})', 'replied', 1],
    ['_Callback({ret:undefined})', 'uncertain', 2],
    ['callback({code:-8})', 'rejected', 3],
  ]) {
    let attempts = 0;
    const status = await replyQzoneComment(account, cookie, { uin: friend, tid }, target, '收到', {
      fetcher() { return new Response(++attempts === 1 && count === 2 ? '{code:-1}' : payload); },
    });
    assert.equal(status, expected);
    assert.equal(attempts, count);
  }
});

test('点赞按钮忽略正文和评论，校验域名和非法字符，重复动态保留已赞状态', async () => {
  const valid = 'https://user.qzone.qq.com/' + friend + '/mood/' + tid;
  const button = (key, cur, liked) => '<a class="item qz_like_btn_v3" data-islike="' + liked
    + '" data-unikey="' + key + '" data-curkey="' + cur + '"></a>';
  const first = feed(friend, comment('1', owner, button(valid, valid, 1)));
  first.html = first.html.replace('海边', button(valid, valid, 1) + '海边')
    .replace('<ul>', button(valid, valid + '?a=2&amp;b=3', 0) + '<ul>');
  const second = feed(friend, '', 'second');
  second.html = second.html.replace('<ul>', button('https://user.qzone.qq.com.bad/path', valid + ' bad', 1) + '<ul>');
  const third = feed(friend, '', 'third');
  third.html = third.html.replace('<ul>', '<a data-unikey="' + valid + '" data-islike="1"></a><ul>');
  const posts = await fetchQzoneFeeds(account, cookie, { fetcher: () => feeds(first, second, third, feed(friend, '', 'third')) });
  assert.deepEqual(posts.map((p) => p.liked), [false, true, true]);
  assert.equal(posts[0].unikey, valid);
  assert.equal(posts[0].curkey, valid + '?a=2&b=3');
  assert.equal(posts[1].unikey, 'http://user.qzone.qq.com/' + friend + '/mood/second');
  assert.equal(posts[1].curkey, posts[1].unikey);
  assert.equal(posts[2].curkey, valid);
});

test('点赞完整主备表单，仅明确拒绝才走 h5，目标无效不发请求', async () => {
  const unikey = 'https://user.qzone.qq.com/' + friend + '/mood/' + tid;
  const post = { uin: friend, tid, unikey, curkey: unikey + '?v=2', abstime: epoch / 1000 };
  const calls = [];
  const result = await likeQzonePost(account, cookie, post, { fetcher(url, options) {
    calls.push([url.origin, url.pathname, options.method, Object.fromEntries(options.body)]);
    return new Response(calls.length === 1 ? 'callback({code:-1})' : '<script>frameElement.callback({ret:0})</script>');
  } });
  assert.equal(result, 'liked');
  assert.deepEqual(calls, ['user', 'h5'].map((host) => ['https://' + host + '.qzone.qq.com',
    '/proxy/domain/w.qzone.qq.com/cgi-bin/likes/internal_dolike_app', 'POST', {
      opuin: account, unikey, curkey: post.curkey, from: '1', appid: '311', typeid: '0', abstime: String(post.abstime),
      fid: tid, active: '0', fupdate: '1', format: host === 'user' ? 'json' : 'fs', qzreferrer: 'https://user.qzone.qq.com/' + account,
    }]));
  let attempts = 0;
  const fetcher = () => { attempts++; throw new Error('模拟超时'); };
  assert.equal(await likeQzonePost(account, cookie, post, { fetcher }), 'uncertain');
  for (const invalid of [{ ...post, uin: account }, { ...post, tid: 'a/b' }, { ...post, uin: '0' }]) {
    await assert.rejects(likeQzonePost(account, cookie, invalid, { fetcher }), /点赞目标无效/u);
  }
  assert.equal(attempts, 1);
});

test('评论静默也点赞，按尝试数限额，先占位再发送，重启后只重试明确拒绝的赞', async (t) => {
  const calls = [];
  const warnings = [];
  const done = feed(friend, '', 'done');
  done.html = done.html.replace('<ul>', '<a class="qz_like_btn_v3" data-islike="1"></a><ul>');
  const { monitor, restart, clock, file } = setup(t, { startupDelayMs: 0, maxLikesPerRun: 2, maxDraftsPerRun: 1 }, {
    brain: { run: async () => ({ text: '[[NO_REPLY]]' }) },
    log: { warn: (line) => warnings.push(line) },
    fetcher(_url, { body, method }) {
      if (method === 'GET') return feeds(done, feed(account, ''), feed(bot, ''), feed(friend, '', 'old', epoch / 1000 - 259201),
        ...['lost', 'retry', 'next'].map((key) => feed(friend, '', key)));
      const fid = body.get('fid');
      const row = JSON.parse(readFileSync(file, 'utf8'))[friend + ':' + fid + ':like'];
      calls.push([fid, row?.status]);
      if (fid === 'lost') throw new Error('敏感响应');
      return Response.json({ code: calls.length <= 3 ? -1 : 0 });
    },
  });
  monitor.setAccount(account);
  await clock.advance(0);
  await monitor.active?.task;
  assert.deepEqual(calls, [['lost', 'uncertain'], ['retry', 'uncertain'], ['retry', 'uncertain']]);
  assert.deepEqual(warnings, ['空间写入失败 kind=like result=uncertain', '空间写入失败 kind=like result=rejected']);
  assert.equal(monitor.health().failed, 2);
  const ledger = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(ledger[friend + ':lost:like'].status, 'uncertain');
  assert.equal(ledger[friend + ':retry:like'], undefined);
  await monitor.stop();
  const again = restart();
  t.after(() => again.stop());
  again.setAccount(account);
  await clock.advance(0);
  await again.active?.task;
  assert.equal(again.health().liked, 2);
  assert.equal(JSON.parse(readFileSync(file, 'utf8'))[friend + ':next:like'].status, 'replied');
  await clock.advance(3600000);
  await again.active?.task;
  assert.deepEqual(calls.slice(3), [['retry', 'uncertain'], ['next', 'uncertain']]);
});

test('点赞与评论共享间隔，零配额关闭点赞', async (t) => {
  for (const maxLikesPerRun of [0, 1]) {
    const calls = [];
    const { monitor, clock } = setup(t, { startupDelayMs: 0, maxLikesPerRun }, {
      postDelayMs: 2000, brain: { run: async () => ({ text: '真好看呀' }) },
      fetcher(_url, { method, body }) {
        if (method === 'GET') return feeds(feed(friend, ''));
        calls.push([body.has('fid'), clock.now()]);
        return Response.json({ code: 0 });
      },
    });
    monitor.setAccount(account);
    await clock.advance(0);
    await clock.advance(1999);
    assert.deepEqual(calls, [[false, epoch]]);
    await clock.advance(1);
    await monitor.active?.task;
    assert.equal(calls.length, 1 + maxLikesPerRun);
    if (maxLikesPerRun) assert.deepEqual(calls[1], [true, epoch + 2000]);
  }
});

test('评论滚动淘汰不删除已赞和未确认的点赞记录', async (t) => {
  const writes = [];
  const { monitor, file, clock } = setup(t, { startupDelayMs: 0 }, {
    brain: { run: async () => ({ text: '[[NO_REPLY]]' }) },
    fetcher(_url, { method }) {
      if (method === 'GET') return feeds(feed(friend, '', 'first'), feed(friend, '', 'second'));
      writes.push(method);
      return Response.json({ code: 0 });
    },
  });
  const saved = { [friend + ':first:like']: { status: 'replied' }, [friend + ':second:like']: { status: 'uncertain' } };
  for (let i = 0; i < 1000; i++) saved[account + ':prior:' + i] = { status: 'skipped' };
  writeFileSync(file, JSON.stringify(saved));
  monitor.setAccount(account);
  await clock.advance(0);
  await monitor.active?.task;
  const after = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual(writes, []);
  assert.equal(after[friend + ':first:like'].status, 'replied');
  assert.equal(after[friend + ':second:like'].status, 'uncertain');
  assert.equal(after[account + ':prior:0'], undefined);
  assert.equal(Object.keys(after).length, 1002);
});

test('点赞检查双状态字段，旧点赞和未确认记录同样按容量淘汰', async (t) => {
  const post = { uin: friend, tid };
  for (const data of [{ code: 0, ret: -1 }, { ret: 0, code: -1 }, { ret: 0, code: null }]) {
    const result = await likeQzonePost(account, cookie, post, { fetcher: () => Response.json(data) });
    assert.equal(result, 'uncertain');
  }
  const { monitor, file, clock } = setup(t, { startupDelayMs: 0 }, { fetcher: () => feeds(feed(account, '')) });
  const saved = {};
  for (let i = 0; i < 1050; i++) saved[friend + ':' + i + ':like'] = { status: i % 2 ? 'uncertain' : 'replied' };
  writeFileSync(file, JSON.stringify(saved));
  monitor.setAccount(account);
  await clock.advance(0);
  await monitor.active?.task;
  const after = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(Object.keys(after).length, 1000);
  assert.equal(after[friend + ':0:like'], undefined);
  assert.equal(after[friend + ':1049:like'].status, 'uncertain');
});
