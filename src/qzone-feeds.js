import { isIP } from 'node:net';
import { isQqId } from './config.js';
import { decodeHtml } from './media.js';
import { publicAddress, webUrl } from './media-download.js';
import { idString } from './onebot.js';

export const qzoneItemId = (value) => typeof value === 'string' && /^[a-z\d_-]{1,128}$/iu.test(value);
export const maxFeedBytes = 2 * 1024 * 1024;
const maxPayloadDepth = 64;

export function parseJsPayload(text) {
  if (typeof text !== 'string' || text.length > maxFeedBytes || Buffer.byteLength(text) > maxFeedBytes) {
    throw new SyntaxError('空间动态字面量长度超限');
  }
  const envelope = /^\s*(?:_Callback|callback)\s*\(/u.exec(text);
  let cursor = envelope?.[0].length ?? 0;
  const whitespace = /\s*/uy;
  const identifier = /[$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*/uy;
  const number = /[+-]?(?:0[xX][\da-fA-F]+|0[bB][01]+|0[oO][0-7]+|(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)/y;
  const escapes = new Map([['"', '"'], ["'", "'"], ['\\', '\\'], ['/', '/'],
    ['n', '\n'], ['r', '\r'], ['t', '\t'], ['b', '\b'], ['f', '\f']]);
  const invalid = () => { throw new SyntaxError(`空间动态字面量格式无效（位置 ${cursor}）`); };
  const read = (pattern) => {
    pattern.lastIndex = cursor;
    const token = pattern.exec(text)?.[0];
    if (token !== undefined) cursor += token.length;
    return token;
  };
  const peek = () => { read(whitespace); return text[cursor]; };
  const take = (char) => {
    if (peek() !== char) return false;
    cursor++;
    return true;
  };

  function quoted() {
    const quote = text[cursor++];
    let start = cursor;
    const chunks = [];
    while (cursor < text.length) {
      const char = text[cursor++];
      if (char === quote) {
        chunks.push(text.slice(start, cursor - 1));
        return chunks.join('');
      }
      if (char < ' ') invalid();
      if (char !== '\\') continue;
      chunks.push(text.slice(start, cursor - 1));
      const escape = text[cursor++];
      if (escape === 'x' || escape === 'u') {
        const width = escape === 'x' ? 2 : 4;
        const hex = text.slice(cursor, cursor + width);
        if (hex.length !== width || !/^[\da-f]+$/iu.test(hex)) invalid();
        chunks.push(String.fromCharCode(Number.parseInt(hex, 16)));
        cursor += width;
      } else {
        if (!escapes.has(escape)) invalid();
        chunks.push(escapes.get(escape));
      }
      start = cursor;
    }
    return invalid();
  }

  function container(depth, object) {
    if (depth >= maxPayloadDepth) throw new SyntaxError('空间动态字面量嵌套过深');
    cursor++;
    const end = object ? '}' : ']';
    const entries = [];
    while (!take(end)) {
      if (object) {
        const first = peek();
        const key = first === '"' || first === "'" ? quoted() : read(identifier);
        if (key === undefined || !take(':')) invalid();
        entries.push([key, value(depth + 1)]);
      } else entries.push(value(depth + 1));
      if (take(end)) break;
      if (!take(',')) invalid();
    }
    // fromEntries stores even "__proto__" as a plain own data property.
    return object ? Object.fromEntries(entries) : entries;
  }

  function value(depth) {
    const char = peek();
    if (char === '{' || char === '[') return container(depth, char === '{');
    if (char === '"' || char === "'") return quoted();
    const token = read(number);
    if (token !== undefined) {
      const sign = token[0] === '-' ? -1 : 1;
      const parsed = sign * Number(token.replace(/^[+-]/u, ''));
      if (!Number.isFinite(parsed)) invalid();
      return parsed;
    }
    switch (read(identifier)) {
      case 'true': return true;
      case 'false': return false;
      case 'null': return null;
      case 'undefined': return undefined;
      default: return invalid();
    }
  }

  const result = value(0);
  if (envelope) {
    if (!take(')')) invalid();
    take(';');
  }
  if (peek() !== undefined) invalid();
  return result;
}

const voidTags = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
const hiddenHtml = /<!--[\s\S]*?(?:-->|$)|<(script|style)\b[^<>]*>[\s\S]*?(?:<\/\1\s*>|$)/giu;
const htmlTag = /<(\/?)([a-z][\w:-]*)(?=[\s/>])((?:[^<>"']|"[^"]*"|'[^']*')*)>/giu;
const feedId = /^(?:feed|fct)_(\d+)_(\d+)(?:_|$)/u;
const feedTime = /^(?:feed|fct)_\d+_\d+_\d+_(\d+)(?:_|$)/u;
const commentSection = /(?:^|\s)(?:comments-list|mod-comments(?:-sub)?|comments-content|comments-op)(?=\s|$)/u;
const emotionNames = new Map([
  ['179', 'doge'], ['100', '微笑'], ['106', '哭'], ['113', '偷笑'],
  ['119', '害羞'], ['120', '得意'], ['144', '赞'], ['178', '滑稽'],
]);
const classHas = (node, name) => (node.attrs.class ?? '').split(/\s+/u).includes(name);
const commentNode = (node) => ['commentroot', 'replyroot'].includes(node.attrs['data-type'])
  || (!node.attrs['data-type'] && classHas(node, 'comments-item'));
const postNode = (node) => feedId.test(node.attrs.id ?? '') || (!commentNode(node) && ['div', 'li', 'article'].includes(node.tag)
  && node.attrs['data-uin'] && (node.attrs['data-key'] || node.attrs['data-tid']));
const looksLikePostTid = (value) => /^(?:[\da-f]{16,}|d\d+_\d+_[\w-]+|\d{10,})$/iu.test(value);

function imageLabel(rawAttrs) {
  const { src, title, alt } = attributes(rawAttrs);
  const emotion = /\/qzone\/em\/e(\d+)\.(?:png|gif)(?:[?#]|$)/iu.exec(src ?? '');
  if (!emotion) return '[图片]';
  const known = emotionNames.get(emotion[1]);
  return known ? `[${known}]` : title?.trim() || alt?.trim() || '[表情]';
}

function plain(html, { limit = 600, keepImages = false } = {}) {
  const text = html.replace(htmlTag, (_, closing, tag, rawAttrs) =>
    keepImages && !closing && tag.toLowerCase() === 'img' ? ` ${imageLabel(rawAttrs)} ` : ' ');
  return decodeHtml(text).replace(/[\s\p{Cc}\p{Cf}]+/gu, ' ').trim().slice(0, limit).toWellFormed();
}

function attributes(source) {
  const attrs = Object.create(null);
  for (const [, name, double, single, bare] of source.matchAll(/([^\s=/<>"']+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s/>]+)))?/gu)) {
    attrs[name.toLowerCase()] ??= decodeHtml(double ?? single ?? bare ?? '');
  }
  return attrs;
}

function htmlNodes(html) {
  const nodes = [];
  const stack = [];
  for (const match of html.matchAll(htmlTag)) {
    const [token, closing, tagName, rawAttrs] = match;
    const tag = tagName.toLowerCase();
    const start = match.index;
    if (closing) {
      const index = stack.findLastIndex((node) => node.tag === tag);
      if (index >= 0) for (const open of stack.splice(index)) open.to = start;
      continue;
    }
    const parent = stack.at(-1);
    const node = { tag, attrs: attributes(rawAttrs), parent, start, from: start + token.length, to: html.length };
    node.post = parent?.post ?? (postNode(node) ? node : null);
    const outerId = parent?.post?.attrs.id ?? '';
    const innerId = node.attrs.id ?? '';
    if (feedId.test(innerId) && feedId.test(outerId)
        && innerId.slice(innerId.indexOf('_')) !== outerId.slice(outerId.indexOf('_'))) node.post = node;
    node.comment = commentNode(node) ? node : parent?.comment ?? null;
    node.inComments = Boolean(node.comment || parent?.inComments || commentSection.test(node.attrs.class ?? ''));
    node.inPostText = Boolean(parent?.inPostText || classHas(node, 'f-info'));
    nodes.push(node);
    if (voidTags.has(tag) || rawAttrs.endsWith('/')) node.to = node.from;
    else {
      if (stack.length >= 64) throw new Error('空间 HTML 嵌套过深');
      stack.push(node);
    }
  }
  return nodes;
}

function parseComments(html, nodes, post) {
  const comments = new Map();
  for (const node of nodes) {
    if (!node.comment) continue;
    const entry = comments.get(node.comment) ?? [];
    entry.push(node);
    comments.set(node.comment, entry);
  }
  const list = [];
  const keys = new Set();
  for (const [node, elements] of comments) {
    const commentId = node.attrs['data-tid'];
    const uin = node.attrs['data-uin'];
    if (!qzoneItemId(commentId) || !isQqId(uin)) continue;
    const params = elements.flatMap(({ attrs }) => [attrs['data-param'], attrs.href?.split('?')[1]])
      .filter(Boolean).map((value) => new URLSearchParams(value));
    const values = (key) => [
      ...elements.flatMap(({ attrs }) => [attrs[key], attrs['data-' + key], attrs['data-' + key.replace('_', '-')]]),
      ...params.flatMap((param) => param.getAll(key)),
    ].filter(Boolean);
    if (values('t1_tid').some((tid) => looksLikePostTid(tid) && tid !== post.tid)
        || values('t1_uin').some((author) => isQqId(author) && author !== post.uin)) continue;
    const nick = plain(node.attrs['data-nick'] ?? '', { limit: 64 }) || uin;
    const explicitTarget = values('t2_uin').find(isQqId);
    const parent = node.parent?.comment;
    const type = node.attrs['data-type'];
    const isReply = type === 'replyroot' || (!type && Boolean(parent || explicitTarget));
    const parentCommentId = isReply ? [parent?.attrs['data-tid'], ...values('t2_tid')].find(qzoneItemId) ?? '' : '';
    const contentNode = elements.find((element) => classHas(element, 'comments-content'));
    const from = contentNode?.from ?? node.from;
    const to = contentNode?.to ?? node.to;
    const boundary = elements.find((element) => element.start >= from && element.start < to
      && (classHas(element, 'comments-op') || classHas(element, 'mod-comments-sub')));
    let content = plain(node.attrs['data-content'] ?? html.slice(from, boundary?.start ?? to), { keepImages: true });
    if (content.startsWith(nick)) content = content.slice(nick.length).trimStart()
      .replace(isReply ? /^(?:回复[^:：]{0,80})?\s*[:：]\s*/u : /^[:：]\s*/u, '');
    const targetLink = elements.filter((element) => classHas(element, 'nickname') && element.attrs.link?.startsWith('nameCard_'))[1];
    const replyToUin = isReply ? [explicitTarget, targetLink?.attrs.link.slice(9)].find(isQqId) ?? '' : '';
    const parentCommentUin = isReply ? [parent?.attrs['data-uin'], replyToUin, uin].find(isQqId) : '';
    const commentKey = [isReply ? 'reply' : 'root', parentCommentId, uin, commentId].join('.');
    if (keys.has(commentKey)) continue;
    keys.add(commentKey);
    list.push({ commentId, commentKey, uin, nick, content, isReply, parentCommentId, parentCommentUin, replyToUin });
  }
  return list;
}

function postImages(elements) {
  const images = new Set();
  for (const node of elements) {
    if (node.inComments || node.tag !== 'img' || classHas(node, 'q_namecard')) continue;
    let avatar = false;
    for (let parent = node; parent; parent = parent.parent) {
      if (['ui-avatar', 'f-user-pto', 'user-pto'].some((name) => classHas(parent, name))) { avatar = true; break; }
    }
    if (avatar) continue;
    const src = node.attrs['data-src'] || node.attrs.src || '';
    const url = webUrl(src.startsWith('//') ? 'https:' + src : src);
    if (!url || /\/qzone\/em\//iu.test(url.pathname)) continue;
    const host = url.hostname.replace(/^\[|\]$|\.$/gu, '');
    if (/(?:^|\.)(?:qlogo\.cn|qzonestyle\.gtimg\.cn|qzs\.qq\.com)$|^qlogo[^.]*\.store\.qq\.com$/iu.test(host)
        || (isIP(host) ? !publicAddress(host) : !host.includes('.') || /\.(?:local|localhost|lan|internal|home\.arpa|localdomain)$/iu.test(host))) continue;
    images.add(url.href);
    if (images.size === 2) break;
  }
  return [...images];
}

export function likeKeys({ uin, tid, unikey, curkey }) {
  const valid = (value) => typeof value === 'string' && value.length <= 2048
    && /^https?:\/\/user\.qzone\.qq\.com\/(?:[\w./~?&=+#:@-]|%[\da-f]{2})+$/iu.test(value);
  const key = valid(unikey) ? unikey : `http://user.qzone.qq.com/${uin}/mood/${tid}`;
  return { unikey: key, curkey: valid(curkey) ? curkey : key };
}

function parseFragment(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record) || typeof record.html !== 'string') return [];
  if (Object.hasOwn(record, 'appid') && idString(record.appid) !== '311') return [];
  // A decoded HTML fragment may contain literal escape sequences written by a commenter.
  const decoded = /<[a-z]/iu.test(record.html) ? record.html.replace(/<\\\//gu, '</')
    : record.html.replace(/\\(?:x([\da-f]{2})|u([\da-f]{4})|([\\/]))/giu,
      (_, hex, unicode, literal) => literal ?? String.fromCharCode(Number.parseInt(hex ?? unicode, 16)));
  const html = decoded.replace(hiddenHtml, '');
  const nodes = htmlNodes(html);
  const roots = nodes.filter((node) => node.post === node && !node.parent?.post);
  const markers = nodes.filter((node) => node.attrs.name?.toLowerCase() === 'feed_data');
  if (!roots.length && markers.length > 1) return [];
  const byPost = new Map();
  for (const node of nodes) {
    const elements = byPost.get(node.post) ?? [];
    elements.push(node);
    byPost.set(node.post, elements);
  }
  const posts = [];
  for (const root of roots.length ? roots : [null]) {
    const elements = byPost.get(root) ?? [];
    const metadata = elements.filter((node) => !node.inComments && (postNode(node) || node.attrs.name?.toLowerCase() === 'feed_data'));
    const marker = metadata.find((node) => node.attrs.name?.toLowerCase() === 'feed_data');
    const ids = metadata.map((node) => feedId.exec(node.attrs.id ?? '')).filter(Boolean);
    const useRecord = roots.length <= 1;
    const owners = [...ids.map((id) => id[1]), ...metadata.map(({ attrs }) => attrs['data-uin']).filter((value) => value !== undefined),
      ...(useRecord ? ['opuin', 'uin'].filter((key) => Object.hasOwn(record, key)).map((key) => idString(record[key])) : [])];
    const [uin] = owners;
    const appids = [idString(record.appid) || undefined, ...ids.map((id) => id[2]),
      ...metadata.map(({ attrs }) => attrs['data-appid'])].filter((value) => value !== undefined);
    if (!isQqId(uin) || owners.some((owner) => owner !== uin) || !appids.length || appids.some((appid) => appid !== '311')) continue;
    const nestedKey = elements.find((node) => !node.inComments && qzoneItemId(node.attrs['data-key']))?.attrs['data-key'];
    const tid = [root?.attrs['data-key'], marker?.attrs['data-fkey'], nestedKey, useRecord && idString(record.key),
      root?.attrs['data-tid'], marker?.attrs['data-tid'], useRecord && idString(record.tid)].find(qzoneItemId);
    if (!tid || /^advertisement_/iu.test(tid)) continue;
    let text = '';
    for (const element of elements) {
      if (element.inComments || !classHas(element, 'f-info')) continue;
      text = plain(html.slice(element.from, element.to), { keepImages: true });
      if (text) break;
    }
    const outsideText = elements.filter((node) => !node.inComments && !node.inPostText);
    const nick = [useRecord && record.nickname,
      ...outsideText.filter((node) => classHas(node, 'f-name')).map((node) => html.slice(node.from, node.to)),
      ...metadata.map(({ attrs }) => attrs['data-nick']), ...outsideText.map(({ attrs }) => attrs['data-nick'])]
      .filter((name) => typeof name === 'string').map((name) => plain(name, { limit: 64 })).find(Boolean) || uin;
    const prefix = `${uin}_${tid}`;
    const topic = marker?.attrs['data-topicid'] ?? '';
    const topicId = topic === prefix || (topic.startsWith(prefix) && /^__\d+$/u.test(topic.slice(prefix.length))) ? topic : prefix + '__1';
    const feedsType = /^\d+$/u.test(marker?.attrs['data-feedstype'] ?? '') ? marker.attrs['data-feedstype'] : '100';
    const platformid = /^\d+$/u.test(marker?.attrs['data-platformid'] ?? '') ? marker.attrs['data-platformid'] : '52';
    const abstime = [marker?.attrs['data-abstime'], useRecord && idString(record.abstime),
      ...ids.map((id) => feedTime.exec(id.input)?.[1])].filter((value) => /^\d+$/u.test(value ?? ''))
      .map(Number).find((value) => Number.isSafeInteger(value) && value > 0) ?? 0;
    const like = (outsideText.find((node) => classHas(node, 'qz_like_btn_v3'))
      ?? outsideText.find((node) => node.attrs['data-unikey']))?.attrs;
    const post = { uin, nick, tid, topicId, feedsType, platformid, abstime, content: text, images: postImages(elements),
      liked: like?.['data-islike'] === '1',
      ...likeKeys({ uin, tid, unikey: like?.['data-unikey'], curkey: like?.['data-curkey'] }) };
    posts.push({ ...post, comments: parseComments(html, elements, post) });
  }
  return posts;
}

export function parseQzoneFeeds(payload, account) {
  if (!isQqId(account)) return [];
  const data = payload?.data;
  const records = Array.isArray(data?.data) ? data.data : Array.isArray(data) ? data
    : [typeof data?.html === 'string' ? data : typeof payload === 'string' ? { html: payload } : payload];
  const posts = new Map();
  for (const record of records) for (const post of parseFragment(record)) {
    const key = `${post.uin}:${post.tid}`;
    const prior = posts.get(key);
    if (!prior) posts.set(key, post);
    else {
      prior.liked ||= post.liked;
      const seen = new Set(prior.comments.map(({ commentKey }) => commentKey));
      prior.comments.push(...post.comments.filter(({ commentKey }) => !seen.has(commentKey)));
    }
  }
  return [...posts.values()];
}
