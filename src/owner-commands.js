import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { isQqId, makeRedactor } from './config.js';
import { idString, parseSegments, readChatKey } from './onebot.js';
import { shanghaiMinute } from './reminders.js';

export const isAgyOpsReport = (text) => /^【AGY运维】/u.test(text);
export const isAgyOpsText = (text) => /^\/agy(?:\s|$)/iu.test(text.trimStart());

export function agyOpsCommand(message, event, gate) {
  if (!['private', 'group'].includes(message.scope) || message.isSelf || message.isPoke
      || !gate.isOwner?.(message.senderId) || gate.isIgnored?.(message.senderId)
      || message.media?.length || message.replyToMid) return null;
  // The normalized preview flattens newlines and is shorter than the ops prompt.
  const raw = event.message ?? event.raw_message;
  const parts = Array.isArray(raw) ? raw : parseSegments(raw);
  const first = parts[0];
  const mentioned = first?.type === 'at';
  if (mentioned && (message.scope !== 'group' || !message.selfId || idString(first.data?.qq) !== message.selfId)) return null;
  const body = mentioned ? parts.slice(1) : parts;
  if (!body.length || body.some((part) => part?.type !== 'text' || typeof part.data?.text !== 'string')) return null;
  const match = /^\/agy(?:\s+([\s\S]+))?$/iu.exec(body.map((part) => part.data.text).join('').trim());
  if (!match) return null;
  const prompt = match[1]?.trim() ?? '';
  const action = !prompt ? 'help' : prompt === '状态' ? 'status' : prompt === '新会话' ? 'reset' : prompt === '取消' ? 'cancel' : 'run';
  return { name: 'agy', action, prompt: clip(prompt, 4000) };
}

export function ownerCommand(message, event, gate) {
  // Remote QQ history and offline catch-up use this same classifier without dispatching.
  const ops = agyOpsCommand(message, event, gate);
  if (ops) return ops;
  if (message.scope !== 'private' || message.isSelf || message.isPoke || !gate.isOwner?.(message.senderId)
      || message.media?.length || message.replyToMid) return null;
  const raw = event.message ?? event.raw_message;
  const parts = Array.isArray(raw) ? raw : parseSegments(raw);
  if (parts.length !== 1 || parts[0]?.type !== 'text') return null;
  const text = parts[0].data?.text;
  if (typeof text !== 'string' || /[\r\n\u2028\u2029]/u.test(text)) return null;
  const match = /^\/(状态|记忆)(?:\s+(.+))?$/u.exec(text.trim());
  return match ? { name: match[1], query: match[2]?.trim() ?? '' } : null;
}

export const isOwnerReport = (text) => isAgyOpsReport(text) || /^【吉米奈(?:状态|记忆)】/u.test(text);
const clip = (value, count) => Array.from(value).slice(0, count).join('');
const time = (value) => value ? shanghaiMinute(new Date(value)) : '暂无';

function files(dir, pattern) {
  try {
    return readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile() && pattern.test(e.name)).map((e) => e.name);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

export function filterSensitiveLine(value) {
  return /cookie|token|api[\s_-]*key|authorization|bearer\b|(?:p_)?skey\s*=|密钥|口令|密码|sk-[\w-]{12,}/iu.test(value)
    ? '（敏感内容已隐藏）' : value;
}

function opsStatus(data, redact) {
  const field = (value) => {
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
    if (typeof value !== 'string' || !value.trim()) return '暂无';
    return clip(filterSensitiveLine(redact(value).replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim()), 120);
  };
  return [
    '任务 ' + (data.busy ? '运行中' : '空闲') + '，排队 ' + field(data.queued),
    '模型 ' + field(data.model) + '，推理强度 ' + field(data.effort),
    '会话 ' + field(data.conversationId) + '，轮数 ' + field(data.turnCount),
    '上次状态 ' + field(data.lastStatus) + '，完成时间 ' + field(data.lastFinishedAt),
  ].join('\n');
}

export async function requestAgyOps(message, command, { config, request, signal }) {
  const { enabled, url, token, timeoutMs } = config.agyOps;
  const { action, prompt } = command;
  if (action === 'help') return '用法：/agy <要执行的任务>\n附加指令：/agy 状态、/agy 新会话、/agy 取消';
  if (!enabled) return '云端运维通道未开启。';
  const deadline = AbortSignal.timeout(timeoutMs);
  const headers = { Authorization: 'Bearer ' + token };
  const options = { headers, method: action === 'status' ? 'GET' : 'POST', redirect: 'error',
    signal: signal ? AbortSignal.any([signal, deadline]) : deadline };
  if (action === 'run') {
    const { chatKey, scope, senderId, msgId } = message;
    headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify({ chatKey, scope, peerId: readChatKey(chatKey).id, senderId, msgId, prompt });
  }
  // Never echo an exception, HTTP status text or service error body into QQ.
  const invalid = '云端运维服务调用失败（响应异常）';
  try {
    const target = new URL(url);
    target.pathname = target.pathname.replace(/\/$/u, '') + '/' + action;
    const response = await request(target.href, options);
    if (!response.ok || (action === 'run' && response.status !== 202)) {
      await response.body?.cancel?.();
      return Number.isInteger(response.status) ? '云端运维服务调用失败（HTTP ' + response.status + '）' : invalid;
    }
    const data = response.status === 204 ? {} : await response.json();
    if (!data || data.ok === false) return invalid;
    switch (action) {
      case 'status':
        return typeof data.busy === 'boolean' ? opsStatus(data, makeRedactor(config)) : invalid;
      case 'reset':
        return '已重置运维会话，下次 /agy 将重新读取交接文档并开启新会话。';
      case 'cancel':
        if (typeof data.cancelled !== 'boolean') return invalid;
        return data.cancelled ? '已中止当前运行中的运维任务。' : '当前没有正在运行的运维任务。';
      case 'run':
        if (data.ok !== true || (data.queued && !Number.isSafeInteger(data.position))) return invalid;
        return '已转给云端 AGY（Neon XHigh' + (data.queued ? '，排队第 ' + data.position + ' 位' : '') + '），完成后直接回报。';
      default: return invalid;
    }
  } catch (error) {
    return deadline.aborted || error?.name === 'TimeoutError' ? '云端运维服务调用失败（超时）' : '云端运维服务调用失败（连接或响应异常）';
  }
}

export function todayCounts(store, now = Date.now()) {
  const today = shanghaiMinute(now).slice(0, 10);
  const start = Date.parse(today + 'T00:00:00+08:00');
  const counts = store.query("SELECT COUNT(*) FILTER (WHERE is_self=0) received, COUNT(*) FILTER (WHERE is_self=1) sent,"
    + " COUNT(*) FILTER (WHERE is_self=1 AND content LIKE '[画图:%') drawings,"
    + " COUNT(*) FILTER (WHERE is_self=1 AND content LIKE '[文件:%') files FROM messages WHERE local_only=0 AND ts>=? AND ts<?")
    .get(start, start + 86400000);
  return { date: today, ...counts };
}

export function ownerReply({ name, query = '' }, { config, dataDir, store, memory, health, now = Date.now() }) {
  const redact = makeRedactor(config);
  const clean = (line) => {
    const value = redact(line.replace(/<!--\s*qq-memory:[\s\S]*?-->/gu, '')
      .replace(/\s*\[证据[^\]]*\]\s*$/u, '').replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim());
    return filterSensitiveLine(value);
  };
  const folder = join(dataDir, 'memory', 'users');
  const ids = files(folder, /^[1-9]\d{0,19}\.md$/u).map((file) => file.slice(0, -3));
  const title = '【吉米奈' + name + '】';
  if (name === '状态') {
    const { onebot, qzoneDaily: daily, qzoneComments: comments, groupProactive: groups, reminders, stickers } = health();
    const counts = todayCounts(store, now);
    const today = counts.date;
    const online = onebot.online === true ? '在线' : onebot.online === false ? '离线' : '在线状态未知';
    const connection = onebot.state === 'connected' ? '已连接' : '未连接';
    let post = ({ posted: '已发', idle: '待发', pending: '待发', disabled: '未开启' })[daily.status] ?? '异常';
    if (daily.lastError && daily.status !== 'posted') post = '异常';
    if (daily.status === 'posted') {
      try {
        const row = JSON.parse(readFileSync(join(dataDir, 'qzone-daily.json'), 'utf8'))[today];
        if (row?.status === 'posted' && typeof row.content === 'string') post += ' ' + clip(clean(row.content), 40);
      } catch { /* The ledger may be unavailable during an update. */ }
    }
    return [title, 'QQ ' + connection + '，' + online + (onebot.offlineSince ? '，掉线于 ' + time(onebot.offlineSince) : ''),
      '今日空间 ' + post,
      '空间巡检 已回复 ' + comments.replied + '，已点赞 ' + comments.liked + '，跳过 ' + comments.skipped + '，失败 ' + comments.failed,
      '上次巡检成功 ' + time(comments.lastSuccessAt),
      '群聊巡视 检查 ' + groups.checked + '，已发 ' + groups.sent + '，静默 ' + groups.skipped,
      '提醒待触发 ' + reminders.pending + (reminders.nextDueAt ? '，最近 ' + time(reminders.nextDueAt) : ''),
      '画像 ' + ids.length + ' 人，表情 ' + stickers + ' 个',
      '今日收到 ' + counts.received + '，发出 ' + counts.sent + '，绘图 ' + counts.drawings + '，传文件 ' + counts.files,
    ].join('\n');
  }

  const nickname = store.query("SELECT sender_name FROM messages WHERE sender_id=? AND is_self=0 AND recalled=0 AND local_only=0"
    + " AND sender_name NOT IN ('',sender_id) ORDER BY ts DESC,id DESC LIMIT 1");
  const lines = (key, file) => memory.visibleLines(key, file, { global: !key })
    .filter((line) => !/^\s*#/u.test(line)).map((line) => clean(line.replace(/^\s*[-*]\s+/u, ''))).filter(Boolean);
  const exact = isQqId(query);
  const people = (exact ? [query] : ids).map((id) => ({ id, nick: clean(nickname.get(id)?.sender_name ?? '') }))
    .filter(({ nick }) => exact || nick.toLowerCase().includes(query.toLowerCase()))
    .map(({ id, nick }) => ({ id, label: (nick || '未知昵称') + '（' + id + '）', profile: lines(null, join(folder, id + '.md')) }))
    .sort((a, b) => b.profile.length - a.profile.length || a.id.length - b.id.length || a.id.localeCompare(b.id));
  if (!query) return title + '\n' + (people.map((p) => p.label + ' ' + p.profile.length + ' 条').join('\n') || '暂无画像');
  if (!people.length) return title + '\n未找到匹配的画像';
  const selected = people.slice(0, 2);
  const budget = Math.floor((900 - title.length) / selected.length) - 2;
  const details = selected.map(({ id, label, profile }) => {
    const dir = join(dataDir, 'memory', 'private', id);
    const diary = [];
    for (const file of files(dir, /^\d{4}-\d\d-\d\d\.md$/u).sort().reverse()) {
      diary.unshift(...lines('private:' + id, join(dir, file)).slice(-3));
      if (diary.length >= 3) break;
    }
    const notes = diary.length ? '\n私聊日记\n' + diary.slice(-3).map((line) => clip(line, 75)).join('\n') : '';
    return label + '\n' + clip(profile.join('\n') || '暂无画像', budget - Array.from(label + notes).length - 1) + notes;
  });
  return [title, ...details].join('\n');
}
