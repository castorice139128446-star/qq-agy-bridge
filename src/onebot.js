import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { isLoopback, isQqId } from './config.js';
import { webUrl } from './media-download.js';
import { cardText, richPart } from './media.js';
import { facePlaceholder, splitTextWithQqFaces } from './qq-faces.js';

const placeholders = { image: '[图片]', face: '[表情]', mface: '[表情]', record: '[语音]', video: '[视频]', file: '[文件]', forward: '[转发]', json: '[卡片]', xml: '[卡片]', sticker: '[表情]' };
const cqPattern = /\[CQ:([a-zA-Z0-9_-]+)((?:,[^\[\]\r\n]*)?)\]/g;

function cqDecode(text, parameter = false) {
  const decoded = parameter ? text.replaceAll('&#44;', ',') : text;
  return decoded.replaceAll('&#91;', '[').replaceAll('&#93;', ']').replaceAll('&amp;', '&');
}

export function parseSegments(message) {
  if (Array.isArray(message)) return message.filter((item) => item && typeof item.type === 'string');
  if (typeof message !== 'string') return [];
  const segments = [];
  let previous = 0;
  for (const match of message.matchAll(cqPattern)) {
    if (previous < match.index) segments.push({ type: 'text', data: { text: cqDecode(message.slice(previous, match.index)) } });
    const params = match[2].split(',').slice(1).flatMap((pair) => {
      const equal = pair.indexOf('=');
      return equal > 0 ? [[pair.slice(0, equal), cqDecode(pair.slice(equal + 1), true)]] : [];
    });
    segments.push({ type: match[1], data: Object.fromEntries(params) });
    previous = match.index + match[0].length;
  }
  if (previous < message.length) segments.push({ type: 'text', data: { text: cqDecode(message.slice(previous)) } });
  return segments;
}

export function idString(value) {
  return typeof value === 'string' ? value : Number.isSafeInteger(value) ? String(value) : '';
}

export function messageId(value) {
  const id = idString(value);
  return /^-?\d{1,30}$/u.test(id) && /[1-9]/u.test(id) ? id : '';
}

export function readChatKey(key) {
  const [scope, id, extra] = key.split(':');
  if (extra !== undefined || !['group', 'private'].includes(scope) || !isQqId(id)) throw new Error('无效会话键');
  return { scope, id };
}

function trimDisplay(value, max) {
  return typeof value === 'string' ? Array.from(value.replace(/[\x00-\x1f\x7f]/gu, ' ').trim()).slice(0, max).join('') : '';
}

function eventTimestamp(value) {
  const ts = Number(value) * 1000;
  return Number.isSafeInteger(ts) && ts > 0 && ts <= 8.64e15 ? ts : Date.now();
}

function normalizePoke(event, selfId) {
  const senderId = idString(event.user_id);
  if (!isQqId(selfId) || idString(event.target_id) !== selfId || !isQqId(senderId) || senderId === selfId) return null;
  const privatePoke = event.group_id == null;
  const peer = privatePoke ? senderId : idString(event.group_id);
  if (!isQqId(peer)) return null;
  const scope = privatePoke ? 'private' : 'group';
  // A numeric OneBot message ID or recall can never target this synthetic row.
  const msgId = 'poke:' + randomUUID();
  const parts = Array.isArray(event.raw_info) ? event.raw_info.slice(0, 8) : [];
  const suffix = parts.filter((part) => part?.type === 'nor' && typeof part.txt === 'string' && part.txt.length <= 30)
    .map(({ txt }) => txt.trim()).findLast((text) => /^(?:的[\p{Script=Han}\p{N}]{1,16}|(?:并|又)(?:拍|摸|捏|敲|弹|戳)[\p{Script=Han}\p{N}]{1,16})[。！!]?$/u.test(text));
  return {
    kind: 'message', scope, chatKey: scope + ':' + peer, msgId, senderId, selfId,
    senderName: trimDisplay(event.sender?.card, 50) || trimDisplay(event.sender?.nickname ?? event.nickname, 50) || senderId,
    isPoke: true, isSelf: false, atMe: false, atOther: false, replyToMid: '', media: [], text: '',
    content: suffix ? '[戳了戳你' + suffix + ']' : '[戳了戳你]',
    ts: eventTimestamp(event.time),
  };
}

export function normalizeEvent(event, configuredSelf = '') {
  if (!event || typeof event !== 'object') return null;
  const reportedSelf = idString(event.self_id);
  if (configuredSelf && reportedSelf && configuredSelf !== reportedSelf) return null;
  const selfId = configuredSelf || reportedSelf;
  if (event.post_type === 'notice' && event.notice_type === 'group_increase') {
    const groupId = idString(event.group_id);
    const userId = idString(event.user_id);
    if (!isQqId(groupId) || !isQqId(userId) || userId === selfId) return null;
    return { kind: 'group_increase', chatKey: 'group:' + groupId, groupId, userId,
      operatorId: idString(event.operator_id), subType: typeof event.sub_type === 'string' ? event.sub_type : 'approve',
      selfId, ts: eventTimestamp(event.time) };
  }
  if (event.post_type === 'request' && event.request_type === 'friend') {
    const userId = idString(event.user_id);
    if (!isQqId(userId) || userId === selfId || typeof event.flag !== 'string'
        || event.flag.length > 256 || !event.flag.trim()) return null;
    return { kind: 'friend_request', userId, flag: event.flag.trim(), comment: trimDisplay(event.comment, 200),
      via: trimDisplay(event.via, 80), selfId, ts: eventTimestamp(event.time) };
  }
  if (event.post_type === 'notice' && event.notice_type === 'notify' && event.sub_type === 'poke') return normalizePoke(event, selfId);
  const isMessage = event.post_type === 'message' || event.post_type === 'message_sent';
  const isRecall = event.post_type === 'notice' && ['group_recall', 'friend_recall'].includes(event.notice_type);
  if (!isMessage && !isRecall) return null;
  const scope = isRecall ? (event.notice_type === 'group_recall' ? 'group' : 'private') : event.message_type;
  if (scope !== 'group' && scope !== 'private') return null;
  if (isMessage && scope === 'private' && event.sub_type === 'group') return null;
  const senderId = idString(event.user_id);
  const isSelf = event.post_type === 'message_sent' || Boolean(selfId && selfId === senderId);
  const peer = scope === 'group' ? idString(event.group_id) : (isSelf && isMessage ? idString(event.target_id) : senderId);
  const mid = messageId(event.message_id);
  if (!isQqId(peer) || !mid) return null;
  const chatKey = `${scope}:${peer}`;
  if (isRecall) return { kind: 'recall', chatKey, scope, msgId: mid };
  if (!isQqId(senderId)) return null;
  let atMe = false;
  let atAll = false;
  let atOther = false;
  let replyToMid = '';
  const visible = [];
  const text = [];
  const media = [];
  let mixed = false;
  for (const { type, data } of parseSegments(event.message ?? event.raw_message)) {
    if (type === 'text' && typeof data?.text === 'string') {
      visible.push(data.text);
      text.push(data.text);
    } else if (type === 'at') {
      const at = idString(data?.qq);
      if (isQqId(selfId) && at === selfId) {
        atMe = true;
        visible.push(' @你 ');
      } else if (at === 'all' || isQqId(at)) {
        if (at === 'all') atAll = true;
        else atOther = true;
        visible.push(` @${at} `);
      }
      text.push(' ');
    } else if (type === 'reply') {
      replyToMid ||= messageId(data?.id);
    } else if (Object.hasOwn(placeholders, type)) {
      const part = richPart(type, data);
      if (!part || part.type !== 'image') mixed = true;
      if (part && media.length < 20 && Buffer.byteLength(JSON.stringify(part)) <= 65536) media.push(part);
      visible.push(part?.type === 'card' ? cardText(part)
        : part?.type === 'file' && part.name ? '[文件: ' + Array.from(part.name).slice(0, 80).join('') + ']'
          : (type === 'face' || type === 'mface' || type === 'sticker') ? facePlaceholder(type, data) : placeholders[type]);
      text.push(' ');
    } else mixed = true;
  }
  return {
    ...(mixed || atAll ? { mixed: true } : {}),
    kind: 'message', chatKey, scope, msgId: mid, senderId, isSelf, atMe, atOther: atOther && !atMe && !atAll, replyToMid, media, selfId,
    senderName: trimDisplay(event.sender?.card, 50) || trimDisplay(event.sender?.nickname, 50) || senderId,
    text: trimDisplay(text.join(''), 2500), content: trimDisplay(visible.join(''), 2500),
    ts: eventTimestamp(event.time),
  };
}

// Only HTTP history omits the envelope. Never infer a conversation from an unverified sender.
export function normalizeHistoryEvent(raw, selfId, { scope, peerId, groupId }) {
  const sender = idString(raw?.user_id);
  const sent = sender === selfId;
  if (!isQqId(selfId) || !isQqId(sender)
      || (raw.self_id != null && idString(raw.self_id) !== selfId)
      || (raw.message_type != null && raw.message_type !== scope)
      || (raw.post_type != null && !['message', 'message_sent'].includes(raw.post_type))
      || (raw.post_type === 'message_sent' && !sent)) return null;
  const target = idString(raw.target_id);
  if (scope === 'private') {
    if (!isQqId(peerId) || peerId === selfId || raw.group_id != null
        || (sent ? target !== peerId : sender !== peerId || (raw.target_id != null && target !== selfId))) return null;
  } else if (scope !== 'group' || !isQqId(groupId) || idString(raw.group_id) !== groupId
      || (raw.target_id != null && target !== groupId)) return null;
  return normalizeEvent({ ...raw, post_type: sent ? 'message_sent' : 'message', self_id: selfId,
    message_type: scope, message_id: raw.message_id ?? raw.real_id }, selfId);
}

export function splitText(value, limit = 1000) {
  if (!Number.isSafeInteger(limit) || limit < 2) throw new Error('文本长度上限至少为 2');
  const text = value.toWellFormed();
  const chunks = [];
  for (let start = 0; start < text.length;) {
    let end = Math.min(start + limit, text.length);
    if (end < text.length && /[\uDC00-\uDFFF]/u.test(text[end])) end--;
    chunks.push(text.slice(start, end));
    start = end;
  }
  return chunks;
}

function safeText(text) {
  if (typeof text !== 'string' || /\[object Object\]/i.test(text)) throw new Error('无效出站文本');
  return text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/gu, '').trim();
}

export function validReplyMid(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  const text = String(value).trim();
  return /^-?\d{1,19}$/u.test(text) && text !== '0' && text !== '-0' ? text : '';
}

export function outgoingBubbles(input, scope, limit = 1000) {
  const segments = typeof input === 'string' ? [{ type: 'text', data: { text: input } }] : input;
  if (!Array.isArray(segments)) throw new Error('出站消息须为纯文本或消息段数组');
  const bubbles = [];
  let current = [];
  let size = 0;
  let pendingReply = null;
  const flush = () => {
    if (current.length) {
      if (pendingReply && !bubbles.length) {
        bubbles.push([pendingReply, ...current]);
        pendingReply = null;
      } else {
        bubbles.push(current);
      }
    }
    current = [];
    size = 0;
  };
  for (const segment of segments) {
    if (segment?.type === 'reply') {
      const id = validReplyMid(segment.data?.id);
      if (!id) throw new Error('无效出站引用消息 ID');
      if (!pendingReply && !bubbles.length && !current.some((item) => item.type === 'reply')) {
        pendingReply = { type: 'reply', data: { id } };
      }
      continue;
    }
    if (segment?.type === 'at') {
      if (scope === 'private') continue;
      const qq = idString(segment.data?.qq);
      if (!isQqId(qq)) throw new Error('无效出站 @ 目标');
      if (size + qq.length + 2 > limit) flush();
      current.push({ type: 'at', data: { qq } });
      size += qq.length + 2;
      continue;
    }
    if (segment?.type === 'face') {
      const faceId = String(segment.data?.id ?? '').trim();
      if (!/^\d{1,6}$/u.test(faceId)) throw new Error('无效出站表情 ID');
      if (size + 6 > limit) flush();
      current.push({ type: 'face', data: { id: faceId } });
      size += 6;
      continue;
    }
    if (segment?.type !== 'text') throw new Error('出站仅支持 text、at、face 和 reply 消息段');
    let text = safeText(segment.data?.text);
    if (text && current.at(-1)?.type === 'at' && segment.data.text.startsWith(' ')) text = ' ' + text;
    if (!text) continue;
    for (const part of splitTextWithQqFaces(text)) {
      if (part.type === 'face') {
        if (size + 6 > limit) flush();
        current.push(part);
        size += 6;
        continue;
      }
      for (const chunk of splitText(part.data.text, limit)) {
        if (size + chunk.length > limit) flush();
        current.push({ type: 'text', data: { text: chunk } });
        size += chunk.length;
      }
    }
  }
  flush();
  return bubbles;
}

const maxResponseBytes = 8 * 1024 * 1024;

async function readResponse(response) {
  const oversized = Number(response.headers?.get('content-length')) > maxResponseBytes;
  if (!response.ok || oversized) {
    try { await response.body?.cancel?.(); } catch { /* retain original HTTP status */ }
    throw new Error(!response.ok ? 'HTTP ' + response.status : '响应过大');
  }
  if (!response.body) return response.json();
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > maxResponseBytes) throw new Error('响应过大');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
}

// Never copy arbitrary adapter diagnostics (tokens, URLs, paths) to logs.
function classification(wording) {
  if (typeof wording !== 'string') return '';
  if (/time[ d]*out|超时|waitForSelfEcho/iu.test(wording)) return '超时';
  if (/ECONNRESET|socket hang up|connection (?:lost|reset)|network error|连接中断/iu.test(wording)) return '连接中断';
  if (/failed to resolve UID/iu.test(wording)) return 'failed to resolve UID';
  if (/unknown action|action (?:not found|not supported)|unsupported action|未找到动作|不支持的动作/iu.test(wording)) return 'unknown action';
  if (/permission denied|forbidden|权限/iu.test(wording)) return '权限不足';
  if (/invalid param|参数/iu.test(wording)) return '参数错误';
  return '';
}

export function unsupportedAction(error) {
  return [404, 1404].includes(Number(error.retcode)) || error.status === 404
    || classification(error.message) === 'unknown action' || error.message === 'unsupported';
}

export function definiteFailure(error) {
  if (['TimeoutError', 'AbortError'].includes(error.name) || ['超时', '连接中断'].includes(classification(error.message))
      || [200, 1200].includes(Number(error.retcode)) || error.status === 429) return false;
  return unsupportedAction(error) || (Number.isInteger(error.retcode) && error.retcode !== 0);
}

export class OneBotClient {
  constructor(config, { log = console, canSend = () => true, onEvent = () => {}, onConnect = () => {}, onDisconnect = () => {}, websocket = WebSocket, request = fetch, reconnectMin = 3000, reconnectMax = 30000 } = {}) {
    this.wsUrl = new URL(config.wsUrl);
    this.httpUrl = new URL(config.httpUrl);
    if (![this.wsUrl, this.httpUrl].every((url) => isLoopback(url.hostname))) throw new Error('OneBot 仅支持本机地址');
    if (config.accessToken) this.wsUrl.searchParams.set('access_token', config.accessToken);
    this.httpToken = config.httpToken || config.accessToken;
    this.log = log;
    this.canSend = canSend;
    this.onEvent = onEvent;
    this.onConnect = onConnect;
    this.onDisconnect = onDisconnect;
    this.WebSocket = websocket;
    this.request = request;
    this.reconnectMin = reconnectMin;
    this.reconnectMax = reconnectMax;
    this.backoff = reconnectMin;
    this._gen = 0;
    this.running = false;
    this.state = 'stopped';
    this.reconnections = 0;
    this.abort = new AbortController();
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.abort = new AbortController();
    this.connect();
  }

  connect() {
    const generation = ++this._gen;
    this.state = 'connecting';
    const current = () => this.running && generation === this._gen;
    const retry = () => {
      if (!current()) return;
      ++this._gen;
      const socket = this.socket;
      this.socket = null;
      clearTimeout(this.handshake);
      socket?.close();
      this.state = 'backoff';
      try { this.onDisconnect(); } catch (error) { this.log.warn('OneBot 断开回调失败', error); }
      const wait = this.backoff;
      this.backoff = Math.min(this.backoff * 2, this.reconnectMax);
      this.timer = setTimeout(() => {
        this.reconnections++;
        this.connect();
      }, wait);
    };
    let socket;
    try { socket = new this.WebSocket(this.wsUrl); } catch { retry(); return; }
    this.socket = socket;
    socket.binaryType = 'arraybuffer';
    this.handshake = setTimeout(retry, 10000);
    socket.addEventListener('open', () => {
      if (!current()) return;
      clearTimeout(this.handshake);
      this.state = 'connected';
      this.backoff = this.reconnectMin;
      Promise.resolve().then(() => current() && this.onConnect(current)).catch((error) => this.log.warn('OneBot 连接初始化失败', error));
    });
    socket.addEventListener('error', retry);
    socket.addEventListener('close', retry);
    socket.addEventListener('message', ({ data }) => {
      if (!current() || (typeof data !== 'string' && !(data instanceof ArrayBuffer))) return;
      const payload = typeof data === 'string' ? data : Buffer.from(data).toString('utf8');
      if (payload.length > 1024 * 1024) return;
      let event;
      try { event = JSON.parse(payload); } catch { return; }
      try { this.onEvent(event); } catch (error) { this.log.error('处理 OneBot 事件失败', error); }
    });
  }

  stop() {
    this.running = false;
    ++this._gen;
    clearTimeout(this.handshake);
    clearTimeout(this.timer);
    this.abort.abort();
    this.socket?.close();
    this.socket = null;
    this.state = 'stopped';
  }

  setPresence(status, { extStatus, batteryStatus }, options = {}) {
    return this.action('set_online_status', { status, ext_status: extStatus, battery_status: batteryStatus }, { timeoutMs: 8000, ...options });
  }

  async action(action, params = {}, { signal, timeoutMs } = {}) {
    if (!/^[a-z][a-z0-9_]*$/u.test(action)) throw new Error('OneBot 动作名无效');
    if (!action.startsWith('get_') && !this.canSend(action, params)) throw new Error('OneBot 尚未就绪');
    const url = new URL(this.httpUrl);
    url.pathname = `${url.pathname.replace(/\/$/u, '')}/${action}`;
    const timeout = timeoutMs ?? (/^send_/u.test(action) && action !== 'send_poke' ? 30000 : 10000);
    const headers = { 'Content-Type': 'application/json' };
    if (this.httpToken) headers.Authorization = `Bearer ${this.httpToken}`;
    try {
      const response = await this.request(url, {
        method: 'POST', redirect: 'error', headers, body: JSON.stringify(params),
        signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(timeout), ...(signal ? [signal] : [])]),
      });
      const result = await readResponse(response);
      if ((result?.retcode !== 0 && result?.retcode !== '0') || result.status === 'failed') {
        const code = /^-?\d{1,9}$/u.test(String(result?.retcode)) ? String(result.retcode) : '无效';
        const wording = classification(result?.wording) || classification(result?.message);
        throw Object.assign(new Error('retcode ' + code), { wording });
      }
      return result.data;
    } catch (error) {
      const detail = error.name === 'TimeoutError' ? '超时' : error.name === 'AbortError' ? '已取消'
        : /^(?:响应过大|HTTP \d{3}|retcode (?:-?\d+|无效))$/u.test(error.message) ? error.message : '连接或响应异常';
      const wording = classification(error.wording);
      const failure = new Error('OneBot ' + action + ' 失败（' + [detail, wording].filter(Boolean).join(' ') + '）');
      if (wording) failure.wording = wording;
      if (detail.startsWith('HTTP ')) failure.status = Number(detail.slice(5));
      const retcode = /^retcode (-?\d+)$/u.exec(detail);
      if (retcode && Number.isSafeInteger(Number(retcode[1]))) failure.retcode = Number(retcode[1]);
      throw failure;
    }
  }
}

export class SendQueue {
  constructor(client, settings, { log = console, now = Date.now, random = Math.random, wait = delay,
    onSent = () => {}, stickerStore, selfId = () => '' } = {}) {
    Object.assign(this, { client, settings, log, now, random, wait, onSent, stickerStore, selfId });
    this.chains = new Map();
    this.history = new Map();
    this.abort = new AbortController();
    this.stats = { sent: 0, deduplicated: 0, rateLimited: 0, failed: 0 };
  }

  send(chatKey, input, guard = () => true, replyTarget = '', { signal: parent, replyToMid = '' } = {}) {
    const { scope, id } = readChatKey(chatKey);
    const bubbles = outgoingBubbles(input, scope);
    const quoteId = validReplyMid(replyToMid);
    if (quoteId && bubbles.length && bubbles[0][0]?.type !== 'reply') {
      bubbles[0] = [{ type: 'reply', data: { id: quoteId } }, ...bubbles[0]];
    }
    const signal = parent ? AbortSignal.any([parent, this.abort.signal]) : undefined;
    return this.enqueue(chatKey, async () => {
      let sent = false;
      for (const segments of bubbles) {
        if (signal?.aborted || !guard() || this.abort.signal.aborted) break;
        try { sent = await this.sendBubble(chatKey, scope, id, segments, guard, undefined, replyTarget, { signal }) || sent; }
        catch (error) { if (!signal?.aborted) throw error; break; }
      }
      return sent;
    });
  }

  async sendForward(chatKey, chunks, guard = () => true, { botName = '', replyTarget = '', signal: parent } = {}) {
    const { scope, id } = readChatKey(chatKey);
    const signal = parent ? AbortSignal.any([parent, this.abort.signal]) : this.abort.signal;
    const self = idString(this.selfId());
    const allowed = () => !signal.aborted && idString(this.selfId()) === self && guard();
    const parts = chunks.map(safeText).filter(Boolean);
    if (!parts.length || !allowed()) return false;
    if (isQqId(self)) {
      const nodes = parts.flatMap((part) => splitText(part, 1000)).map((text) => ({
        type: 'node', data: { name: botName || '吉米奈', uin: self, content: [{ type: 'text', data: { text } }] },
      }));
      const content = Array.from(parts.join('\n')).slice(0, 2000).join('');
      const result = await this.enqueue(chatKey, async () => {
        if (!allowed()) return false;
        try { return await this.sendBubble(chatKey, scope, id, nodes, allowed, undefined, replyTarget,
          { signal, content, forward: true }); }
        catch (error) { if (!signal.aborted) throw error; return false; }
      });
      if (result !== 'fallback') return result;
    }
    let sent = false;
    for (const part of parts) {
      if (!allowed()) break;
      sent = await this.send(chatKey, part, allowed, replyTarget, { signal }) || sent;
    }
    return sent;
  }

  sendSticker(chatKey, stickerId, md5, guard = () => true, replyTarget = '', { signal: parent } = {}) {
    const { scope, id } = readChatKey(chatKey);
    const signal = parent ? AbortSignal.any([parent, this.abort.signal]) : undefined;
    return this.enqueue(chatKey, async () => {
      if (signal?.aborted || !guard() || this.abort.signal.aborted) return false;
      const sticker = this.stickerStore?.acquire(stickerId, chatKey, md5);
      if (!sticker) return false;
      try {
        return await this.sendImageBubble(chatKey, scope, id, sticker, guard, {
          content: '[表情: ' + sticker.desc + ']', stickerId: sticker.id, replyTarget, signal,
          delivered: (ts) => this.stickerStore.markUsed(sticker.id, chatKey, ts),
        });
      } catch (error) {
        if (!signal?.aborted) throw error;
        return false;
      } finally { sticker.release(); }
    });
  }

  sendGeneratedImage(chatKey, image, description, guard = () => true, replyTarget = '') {
    const { scope, id } = readChatKey(chatKey);
    return this.enqueue(chatKey, () => this.sendImageBubble(chatKey, scope, id, image, guard, {
      content: '[画图: ' + description + ']', replyTarget, timeoutMs: 60000,
    }));
  }

  sendSearchedImage(chatKey, image, description, guard = () => true, replyTarget = '', { signal: parent, onDelivered, bypassDedupe = false } = {}) {
    const { scope, id } = readChatKey(chatKey);
    const signal = parent ? AbortSignal.any([parent, this.abort.signal]) : this.abort.signal;
    return this.enqueue(chatKey, () => this.sendImageBubble(chatKey, scope, id, image, guard, {
      content: (image.kind === 'generated' ? '[画图: ' : '[搜图: ') + description + ']', replyTarget,
      signal, subType: 0, timeoutMs: 60000, bypassDedupe,
      ...(onDelivered ? { delivered: onDelivered } : {}),
    }));
  }

  async flashLink(uri, name, options, allowed) {
    let task;
    try {
      task = await this.client.action('create_flash_task', { files: [{ file: uri, name }], name }, options);
    } catch (error) {
      if (!unsupportedAction(error) || !definiteFailure(error) || !allowed()) throw error;
      const legacy = await this.client.action('upload_flash_file', { title: name, paths: [uri] }, options);
      return legacy?.share_link;
    }
    const fileset = task?.fileset_id || task?.task_id;
    if (typeof fileset !== 'string' || !fileset.trim()) throw new Error('闪传任务回执无效');
    if (!allowed()) throw new Error('闪传已中止');
    return this.client.action('get_share_link', { fileset_id: fileset }, options);
  }

  async sendFile(chatKey, file, guard, { timeoutMs, flashThresholdBytes, signal, replyTarget, waitForConnection } = {}) {
    const { scope, id } = readChatKey(chatKey);
    const abort = AbortSignal.any([this.abort.signal, ...(signal ? [signal] : [])]);
    const allowed = () => !abort.aborted && guard() && file.exists();
    const uri = pathToFileURL(file.path).href;
    const content = '[文件: ' + file.name + ']';
    const normalAction = scope === 'group' ? 'upload_group_file' : 'upload_private_file';
    const normalParams = { [scope === 'group' ? 'group_id' : 'user_id']: id, file: uri, name: file.name };
    const modes = file.size > flashThresholdBytes ? ['flash', 'normal'] : ['normal', 'flash'];
    for (const mode of modes) {
      if (!allowed()) return null;
      let result;
      try {
        result = mode === 'flash'
          ? await this.flashLink(uri, file.name, { timeoutMs, signal: abort }, allowed)
          : await this.client.action(normalAction, normalParams, { timeoutMs, signal: abort });
      } catch (error) {
        if (abort.aborted) return 'cancelled';
        if (definiteFailure(error)) {
          this.log.warn('文件上传接口明确拒绝', error);
          continue;
        }
        this.stats.failed++;
        this.log.warn('文件上传结果未确认', error);
        return 'uncertain';
      }
      if (abort.aborted) return null;
      if (mode === 'flash') {
        const share = webUrl(result);
        if (!share) {
          this.stats.failed++;
          this.log.warn('闪传链接回执无效');
          return 'uncertain';
        }
        if (waitForConnection && !await waitForConnection()) return 'cancelled';
        const segments = [{ type: 'text', data: { text: `${file.name}的 QQ 闪传链接：${share.href}` } }];
        try {
          const sent = await this.enqueue(chatKey, () => this.sendBubble(chatKey, scope, id, segments, allowed, undefined,
            replyTarget, { signal: abort, content }));
          return sent ? mode : null;
        } catch (error) {
          if (abort.aborted) return 'cancelled';
          return definiteFailure(error) ? null : 'uncertain';
        }
      }
      this.stats.sent++;
      await this.onSent({ chatKey, scope, content, file: true, msgId: messageId(result?.message_id) || 'file:' + randomUUID(),
        ts: this.now(), replyTarget });
      return mode;
    }
    if (!abort.aborted) this.stats.failed++;
    return null;
  }

  sendImageBubble(chatKey, scope, id, image, guard, details) {
    const canSend = () => guard() && image.exists();
    if (!canSend() || this.abort.signal.aborted) return false;
    const segments = [{ type: 'image', data: { file: pathToFileURL(image.path).href,
      ...(details.stickerId ? { subType: 1 } : details.subType === 0 ? { subType: 0 } : {}) } }];
    return this.sendBubble(chatKey, scope, id, segments, canSend, { ...details, md5: image.md5, path: image.path }, details.replyTarget,
      { signal: details.signal, timeoutMs: details.timeoutMs });
  }

  enqueue(chatKey, task) {
    const previous = this.chains.get(chatKey) ?? Promise.resolve();
    const next = previous.then(task);
    const tracked = next.catch((error) => {
      if (!this.abort.signal.aborted) this.log.warn('发送队列失败', error);
    }).finally(() => {
      if (this.chains.get(chatKey) === tracked) this.chains.delete(chatKey);
    });
    this.chains.set(chatKey, tracked);
    return next;
  }

  async recoverText(error, { chatKey, scope, id, segments, started, self, signal }) {
    if (signal.aborted || this.abort.signal.aborted || !isQqId(self) || self !== idString(this.selfId())
        || !segments.every((part) => part.type === 'text' || part.type === 'face' || part.type === 'reply')
        || !(error?.name === 'TimeoutError' || error?.retcode === 200 || error?.retcode === '200'
          || /超时|\bretcode\s+200\b|waitForSelfEcho timeout/iu.test(error?.message ?? ''))) throw error;
    const expectedText = trimDisplay(segments.map((part) => part.type === 'reply' ? '' : part.type === 'face' ? facePlaceholder('face', part.data) : part.data.text).join(''), 2500);
    if (!expectedText) throw error;
    const group = scope === 'group';
    const params = group ? { group_id: id, count: 5 } : { user_id: id, count: 5 };
    let messages;
    try {
      const history = await this.client.action(group ? 'get_group_msg_history' : 'get_friend_msg_history',
        params, { signal, timeoutMs: 6000 });
      messages = history?.messages;
    } catch { throw error; }
    if (signal.aborted || this.abort.signal.aborted || !Array.isArray(messages) || self !== idString(this.selfId())) throw error;
    const latest = this.now() + 60000;
    for (const row of messages) {
      const sender = idString(row?.user_id);
      // Some older adapters label outgoing private echoes with the recipient's ID.
      const legacy = !group && row?.post_type === 'message_sent' && sender === id && idString(row.target_id) === id;
      if (sender !== self && !legacy) continue;
      const ts = Number(row.time) * 1000;
      if (!Number.isSafeInteger(ts) || ts <= 0) continue;
      if (ts < started - 10000 || ts > latest) continue;
      const body = row.message ?? row.raw_message;
      if (!messageId(row.message_id) || !(typeof body === 'string' || Array.isArray(body))) {
        continue;
      }
      const message = normalizeHistoryEvent(legacy ? { ...row, user_id: self } : row, self,
        { scope, peerId: id, groupId: id });
      if (message?.kind === 'message' && message.chatKey === chatKey && message.content.trim() === expectedText) {
        this.log.info?.(`发送超时但已确认送达 ${chatKey}`);
        return { message_id: message.msgId };
      }
    }
    // A lagging or empty history cannot prove non-delivery.
    throw error;
  }

  async sendBubble(chatKey, scope, id, segments, guard, image, replyTarget, { signal, timeoutMs, content: recorded, forward = false } = {}) {
    const config = this.settings;
    const hash = image ? 'image:' + image.md5 : createHash('sha256').update(JSON.stringify(segments)).digest('hex');
    const eligible = () => {
      const now = this.now();
      if (now >= (this.nextSweep ?? 0)) {
        this.nextSweep = now + 60000;
        for (const [key, records] of this.history) {
          if (!records.length || now - records.at(-1).ts >= 3600000) this.history.delete(key);
        }
      }
      const history = (this.history.get(chatKey) ?? []).filter((row) => now - row.ts < 3600000);
      if (!image?.bypassDedupe && history.some((row) => row.hash === hash && now - row.ts < config.dedupeWindowMs)) {
        this.stats.deduplicated++;
        return false;
      }
      if (history.length >= config.maxPerHourPerChat || history.filter((row) => now - row.ts < 60000).length >= config.maxPerMinutePerChat) {
        this.stats.rateLimited++;
        return false;
      }
      return true;
    };
    if (!eligible()) return false;
    const interval = config.minDelayMs + Math.floor(this.random() * (config.maxDelayMs - config.minDelayMs + 1));
    if (interval) await this.wait(interval, undefined, { signal: signal ?? this.abort.signal });
    if (signal?.aborted || !guard() || this.abort.signal.aborted || !eligible()) return false;
    const started = this.now();
    const self = idString(this.selfId());
    const params = scope === 'group' ? { group_id: id, message: segments } : { user_id: id, message: segments };
    const send = () => forward
      ? this.client.action('send_' + scope + '_forward_msg', { [scope === 'group' ? 'group_id' : 'user_id']: id, messages: segments }, { signal })
      : this.client.action(scope === 'group' ? 'send_group_msg' : 'send_private_msg', params,
        timeoutMs ? { signal, timeoutMs } : signal ? { signal } : undefined);
    let result;
    try {
      try { result = await send(); } catch (error) {
        if (forward) {
          if (signal.aborted || error?.name === 'AbortError' || /（已取消）/u.test(error?.message) || !guard()) return false;
          if (error?.status === 429 || /\bHTTP 429\b/u.test(error?.message)) {
            this.stats.rateLimited++;
            return false;
          }
          if (!definiteFailure(error)) throw error;
          return 'fallback';
        }
        if (image) throw error;
        result = await this.recoverText(error, { chatKey, scope, id, segments, started, self,
          signal: signal ?? this.abort.signal });
      }
    } catch (error) {
      if (!signal?.aborted && !this.abort.signal.aborted) this.stats.failed++;
      throw error;
    }
    const ts = this.now();
    const recent = (this.history.get(chatKey) ?? []).filter((row) => ts - row.ts < 3600000);
    recent.push({ ts, hash });
    this.history.set(chatKey, recent);
    this.stats.sent++;
    const msgId = messageId(result?.message_id) || (recorded ? (forward ? 'forward:' : 'file:') + randomUUID() : '');
    if (image?.delivered) {
      try { image.delivered(ts, msgId); } catch { this.log.warn('图片送达回调失败'); }
    }
    const replyToMid = segments.find((segment) => segment.type === 'reply')?.data?.id ?? '';
    const content = recorded ?? image?.content ?? segments.map((segment) =>
      segment.type === 'reply' ? ''
        : segment.type === 'at' ? '@' + segment.data.qq
          : segment.type === 'face' ? facePlaceholder('face', segment.data)
            : segment.data.text).join('');
    await this.onSent({ chatKey, scope, content, msgId, ts,
      ...(forward ? { forward: true } : recorded ? { file: true } : {}),
      ...(image ? { image: true } : {}), ...(image?.stickerId ? { stickerId: image.stickerId } : {}),
      ...(image?.path ? { imagePath: image.path, imageMd5: image.md5, resent: Boolean(image.bypassDedupe) } : {}),
      ...(replyToMid ? { replyToMid } : {}),
      ...(replyTarget ? { replyTarget } : {}) });
    return true;
  }

  async stop() {
    this.abort.abort();
    await Promise.all([...this.chains.values()]);
  }
}
