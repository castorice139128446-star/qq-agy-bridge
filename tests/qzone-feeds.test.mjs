import assert from 'node:assert/strict';
import { test } from 'node:test';
import { likeKeys, maxFeedBytes, parseJsPayload, parseQzoneFeeds, qzoneItemId } from '../src/qzone-feeds.js';

const account = '12345';
const friend = '45678';
const postTid = 'abcdef1234567890abcd';

test('qzoneItemId 与 likeKeys 校验合法性、主机限制与回退策略', () => {
  for (const ok of ['a', 'abc_123-XYZ', 'a'.repeat(128)]) assert.equal(qzoneItemId(ok), true);
  for (const bad of ['', 'a'.repeat(129), 'a/b', 'a.b', 'a b', '中文', 123, null]) assert.equal(qzoneItemId(bad), false);

  const fallback = `http://user.qzone.qq.com/${friend}/mood/${postTid}`;
  assert.deepEqual(likeKeys({ uin: friend, tid: postTid }), { unikey: fallback, curkey: fallback });

  const validUni = `https://user.qzone.qq.com/${friend}/mood/${postTid}?x=1&y=%E4%B8%AD`;
  const validCur = `http://user.qzone.qq.com/${friend}/mood/${postTid}/sub`;
  assert.deepEqual(
    likeKeys({ uin: friend, tid: postTid, unikey: validUni, curkey: validCur }),
    { unikey: validUni, curkey: validCur },
  );
  // Valid unikey + invalid curkey -> curkey inherits unikey
  assert.deepEqual(
    likeKeys({ uin: friend, tid: postTid, unikey: validUni, curkey: 'https://evil.example/x' }),
    { unikey: validUni, curkey: validUni },
  );
  // Invalid unikey (wrong host, spaces, bad percent encoding, >2048) falls back
  for (const badUni of [
    'https://evil.example/mood/1',
    'https://user.qzone.qq.com/with space',
    'https://user.qzone.qq.com/%ZZ',
    'https://user.qzone.qq.com/' + 'a'.repeat(2040),
  ]) {
    assert.deepEqual(likeKeys({ uin: friend, tid: postTid, unikey: badUni }), { unikey: fallback, curkey: fallback });
  }
});

test('parseJsPayload 解析 JSONP/JS 字面量、数字进制、转义、原型污染防护与畸形拒绝', () => {
  assert.equal(maxFeedBytes, 2 * 1024 * 1024);

  const payload = parseJsPayload(
    "  _Callback( { key: 'val\\x3C\\u003E\\n\\t\\/\\'\\\"', $num: +0x1f, bin: 0b1010, oct: 0o17, neg: -2.5e1, dot: .5, trail: 5., list: [true, false, null, undefined,], } ) ; ",
  );
  assert.deepEqual(payload, {
    key: "val<>\n\t/'\"",
    $num: 31,
    bin: 10,
    oct: 15,
    neg: -25,
    dot: 0.5,
    trail: 5,
    list: [true, false, null, undefined],
  });

  // Lowercase callback(...) without trailing semicolon
  assert.deepEqual(parseJsPayload('callback([1, 2])'), [1, 2]);

  // Prototype pollution safety: "__proto__" stored as plain own property
  const protoSafe = parseJsPayload('{"__proto__": {"polluted": true}, "ok": 1}');
  assert.equal(Object.hasOwn(protoSafe, '__proto__'), true);
  assert.deepEqual(protoSafe['__proto__'], { polluted: true });
  assert.equal(({}).polluted, undefined);

  // Oversized payloads (both char length and UTF-8 byte length)
  assert.throws(() => parseJsPayload('"' + 'a'.repeat(maxFeedBytes) + '"'), /长度超限/u);
  assert.throws(() => parseJsPayload('"' + '中'.repeat(Math.ceil(maxFeedBytes / 3)) + '"'), /长度超限/u);
  assert.throws(() => parseJsPayload(null), /长度超限/u);

  // Excess nesting depth (>= 64)
  assert.throws(() => parseJsPayload('['.repeat(65) + ']'.repeat(65)), /嵌套过深/u);

  // Malformed syntax / escapes / trailing tokens / non-finite numbers
  for (const bad of [
    '',
    '{"a": 1} trailing',
    '_Callback({"a": 1}',
    '{"a": foo()}',
    '{"a": NaN}',
    '{"a": 1e999}',
    '{"a": "raw\nnewline"}',
    '{"a": "\\x1"}',
    '{"a": "\\u123g"}',
    '{"a": "\\a"}',
    '{"a": "unterminated}',
    '{a 1}',
    '[1 2]',
  ]) {
    assert.throws(() => parseJsPayload(bad), SyntaxError, `应拒绝非法字面量: ${bad}`);
  }
});

test('parseQzoneFeeds 解析多种入参形态、转义 HTML、表情/图片过滤、点赞与时间戳提取', () => {
  assert.deepEqual(parseQzoneFeeds({ data: [] }, 'not-a-qq'), []);

  const rawHtml = [
    `<div id="feed_${friend}_311_0_1760000100_0_1" data-key="${postTid}">`,
    '<script>var x = "<div class=f-info>注入</div>";</script>',
    '<style>.hidden{display:none}</style>',
    '<!-- <div class="f-info">注释</div> -->',
    '<div class="f-user-pto"><img src="https://img.example.com/avatar.jpg" /></div>',
    '<a class="f-name">阿星 &amp; 好友</a>',
    '<div class="f-info">今天去海边 <img src="https://qzonestyle.gtimg.cn/qzone/em/e179.gif" /> <img src="https://qzonestyle.gtimg.cn/qzone/em/e999.png" title="神秘表情" /> <img src="https://img.example.com/inline.jpg" /></div>',
    '<div class="f-ct">',
    '<img data-src="//photocdn.example.com/photo1.jpg" src="https://qlogo.cn/ignore.jpg" />',
    '<img src="https://photocdn.example.com/photo1.jpg" />', // duplicate ignored
    '<img class="q_namecard" src="https://photocdn.example.com/namecard.jpg" />',
    '<img src="https://qlogo1.store.qq.com/ignore.jpg" />',
    '<img src="https://qzs.qq.com/ignore.jpg" />',
    '<img src="http://127.0.0.1/private.jpg" />',
    '<img src="http://box.local/lan.jpg" />',
    '<img src="https://photocdn.example.com/photo2.jpg" />',
    '<img src="https://photocdn.example.com/photo3.jpg" />', // capped at 2
    '</div>',
    `<i name="feed_data" data-uin="${friend}" data-appid="311" data-topicid="${friend}_${postTid}__2" data-feedstype="102" data-platformid="50" data-abstime="1760000200"></i>`,
    `<a class="qz_like_btn_v3" data-islike="1" data-unikey="https://user.qzone.qq.com/${friend}/mood/${postTid}" data-curkey="https://user.qzone.qq.com/${friend}/mood/${postTid}"></a>`,
    '</div>',
  ].join('');

  // Escaped HTML without raw "<a" decodes \x3C / \u003E / \/
  const escaped = rawHtml.replace(/</gu, '\\x3C').replace(/>/gu, '\\u003E').replace(/\//gu, '\\/');
  const [post] = parseQzoneFeeds({ data: { data: [{ appid: 311, opuin: Number(friend), html: escaped }] } }, account);
  assert.ok(post);
  assert.equal(post.uin, friend);
  assert.equal(post.nick, '阿星 & 好友');
  assert.equal(post.tid, postTid);
  assert.equal(post.topicId, `${friend}_${postTid}__2`);
  assert.equal(post.feedsType, '102');
  assert.equal(post.platformid, '50');
  assert.equal(post.abstime, 1760000200);
  assert.equal(post.content, '今天去海边 [doge] 神秘表情 [图片]');
  assert.deepEqual(post.images, [
    'https://img.example.com/inline.jpg',
    'https://photocdn.example.com/photo1.jpg',
  ]);
  assert.equal(post.liked, true);
  assert.equal(post.unikey, `https://user.qzone.qq.com/${friend}/mood/${postTid}`);

  // Raw HTML string input shape & abstime fallback to feedId 5th segment
  const [fromStr] = parseQzoneFeeds(
    `<div id="fct_${friend}_311_0_1760000333_0_1" data-key="${postTid}"><div class="f-info">纯字符串 \\x3C原样保留</div></div>`,
    account,
  );
  assert.equal(fromStr.abstime, 1760000333);
  assert.equal(fromStr.content, '纯字符串 \\x3C原样保留');
  assert.equal(fromStr.nick, friend);
  assert.equal(fromStr.topicId, `${friend}_${postTid}__1`);
  assert.equal(fromStr.feedsType, '100');
  assert.equal(fromStr.platformid, '52');
});

test('parseQzoneFeeds 过滤非 311、广告、归属不一致、多 feed_data 歧义，并支持同片段多帖与跨记录合并去重', () => {
  // Non-311 appid, advertisement tid, owner mismatch, ambiguous markers without roots -> all dropped
  const filtered = parseQzoneFeeds({
    data: [
      { appid: 4, opuin: Number(friend), html: `<div id="feed_${friend}_4_0_1_0_1" data-key="${postTid}"></div>` },
      { appid: 311, opuin: Number(friend), html: `<div id="feed_${friend}_311_0_1_0_1" data-key="advertisement_123"><div class="f-info">广告</div></div>` },
      { appid: 311, opuin: 99999, html: `<div id="feed_${friend}_311_0_1_0_1" data-key="${postTid}"><div class="f-info">伪造</div></div>` },
      { appid: 311, html: `<i name="feed_data" data-uin="${friend}" data-tid="${postTid}"></i><i name="feed_data" data-uin="${friend}" data-tid="other123456789012"></i>` },
    ],
  }, account);
  assert.deepEqual(filtered, []);

  // Deeply nested HTML throws
  assert.throws(
    () => parseQzoneFeeds('<div>'.repeat(66) + '</div>'.repeat(66), account),
    /HTML 嵌套过深/u,
  );

  // Two distinct posts in one HTML fragment + cross-record dedup merging liked & comments
  const tid2 = 'fedcba0987654321fedc';
  const c1 = `<li class="comments-item" data-type="commentroot" data-tid="1" data-uin="30001" data-nick="甲"><div class="comments-content">甲：第一条</div></li>`;
  const c2 = `<li class="comments-item" data-type="commentroot" data-tid="2" data-uin="30002" data-nick="乙"><div class="comments-content">乙：第二条</div></li>`;
  const combined = [
    `<div id="feed_${friend}_311_0_1760000100_0_1" data-key="${postTid}"><div class="f-info">帖子一</div><ul>${c1}</ul></div>`,
    `<div id="feed_55555_311_0_1760000200_0_1" data-key="${tid2}"><div class="f-info">帖子二</div></div>`,
  ].join('');
  const duplicateRecord = {
    appid: 311,
    html: `<div id="feed_${friend}_311_0_1760000100_0_1" data-key="${postTid}"><div class="f-info">帖子一</div><a class="qz_like_btn_v3" data-islike="1"></a><ul>${c1}${c2}</ul></div>`,
  };
  const posts = parseQzoneFeeds({ data: [{ html: combined }, duplicateRecord] }, account);
  assert.equal(posts.length, 2);
  assert.equal(posts[0].tid, postTid);
  assert.equal(posts[0].liked, true);
  assert.deepEqual(posts[0].comments.map((c) => [c.commentId, c.content]), [
    ['1', '第一条'],
    ['2', '第二条'],
  ]);
  assert.equal(posts[1].uin, '55555');
  assert.equal(posts[1].tid, tid2);
});

test('parseQzoneFeeds 正确提取根评论、嵌套回复、目标回复人并拦截跨帖串台评论', () => {
  const otherTid = '99999999999999999999';
  const html = `<div id="feed_${friend}_311_0_1760000500_0_1" data-key="${postTid}">
    <div class="f-info">周末爬山</div>
    <ul class="comments-list">
      <li class="comments-item" data-type="commentroot" data-tid="c1" data-uin="30001" data-nick="小明">
        <div class="comments-content">
          <a class="nickname" link="nameCard_30001">小明</a>：风景真好 <img src="https://qzonestyle.gtimg.cn/qzone/em/e144.png" />
          <div class="comments-op"><a data-param="t1_tid=${postTid}&amp;t1_uin=${friend}">回复</a></div>
        </div>
        <div class="mod-comments-sub">
          <ul>
            <li class="comments-item" data-type="replyroot" data-tid="r1" data-uin="30002" data-nick="小红">
              <div class="comments-content">
                <a class="nickname" link="nameCard_30002">小红</a> 回复 <a class="nickname" link="nameCard_30001">小明</a>：下次带我
              </div>
            </li>
            <li class="comments-item" data-type="replyroot" data-tid="r2" data-uin="30003" data-nick="小蓝">
              <div class="comments-content">小蓝 回复 小红：同去</div>
              <div class="comments-op"><a href="?t1_tid=${postTid}&amp;t2_uin=30002&amp;t2_tid=c1">回复</a></div>
            </li>
          </ul>
        </div>
      </li>
      <li class="comments-item" data-type="commentroot" data-tid="c_wrong_tid" data-uin="30004" data-nick="串台1">
        <div class="comments-content">跨帖评论</div>
        <div class="comments-op"><a data-param="t1_tid=${otherTid}">回复</a></div>
      </li>
      <li class="comments-item" data-type="commentroot" data-tid="c_wrong_uin" data-uin="30005" data-nick="串台2">
        <div class="comments-content">跨作者评论</div>
        <div class="comments-op"><a data-param="t1_uin=88888">回复</a></div>
      </li>
      <li class="comments-item" data-type="commentroot" data-tid="c1" data-uin="30001" data-nick="小明">
        <div class="comments-content">重复 commentKey 应去重</div>
      </li>
    </ul>
  </div>`;

  const [post] = parseQzoneFeeds({ data: { html } }, account);
  assert.equal(post.comments.length, 3);
  assert.deepEqual(post.comments[0], {
    commentId: 'c1',
    commentKey: 'root..30001.c1',
    uin: '30001',
    nick: '小明',
    content: '风景真好 [赞]',
    isReply: false,
    parentCommentId: '',
    parentCommentUin: '',
    replyToUin: '',
  });
  assert.deepEqual(post.comments[1], {
    commentId: 'r1',
    commentKey: 'reply.c1.30002.r1',
    uin: '30002',
    nick: '小红',
    content: '下次带我',
    isReply: true,
    parentCommentId: 'c1',
    parentCommentUin: '30001',
    replyToUin: '30001',
  });
  assert.deepEqual(post.comments[2], {
    commentId: 'r2',
    commentKey: 'reply.c1.30003.r2',
    uin: '30003',
    nick: '小蓝',
    content: '同去',
    isReply: true,
    parentCommentId: 'c1',
    parentCommentUin: '30001',
    replyToUin: '30002',
  });
});
