import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, closeSync, fstatSync, lstatSync, openSync, readFileSync, readSync, readdirSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { join } from 'node:path';
import { isLoopback, isQqId, makeRedactor } from './config.js';
import { reminderTime } from './directives.js';
import { atomicWrite } from './memory/manager.js';
import { filterSensitiveLine, todayCounts } from './owner-commands.js';
import { shanghaiMinute } from './reminders.js';
import { kindOfImage } from './media.js';

const assets = new Map([
  ['/', ['index.html', 'text/html']],
  ['/styles.css', ['styles.css', 'text/css']],
  ['/app.js', ['app.js', 'application/javascript']],
]);
const maxBody = 256 * 1024;
const diary = /^\d{4}-\d\d-\d\d\.md$/u;
const cleanInput = (value) => typeof value === 'string' ? value.replace(/[\u0000\ufeff]/gu, '') : null;
const hash = (text) => createHash('sha256').update(text).digest('hex').slice(0, 16);
const info = (path) => lstatSync(path, { throwIfNoEntry: false });
const updatedAt = (path) => info(path)?.mtime.toISOString() ?? null;

// All components are constants, validated IDs, or directory entries selected by an exact pattern.
function checked(root, ...parts) {
  let path = root;
  for (const part of parts) {
    path = join(path, part);
    if (info(path)?.isSymbolicLink()) throw new Error('路径不可用');
  }
  return path;
}

function names(dir, pattern, folders = false) {
  if (!info(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => (folders ? entry.isDirectory() : entry.isFile()) && pattern.test(entry.name))
    .map(({ name }) => name).sort().reverse();
}

function tokenFor(file) {
  const existing = info(file);
  const value = existing && readFileSync(file, 'utf8').trim();
  const token = value && /^[a-f0-9]{64}$/u.test(value) ? value : randomBytes(32).toString('hex');
  if (token !== value) atomicWrite(file, token + '\n');
  chmodSync(file, 0o600);
  return token;
}

function localOrigin(headers) {
  try {
    const port = (url) => url.port || (url.protocol === 'https:' ? '443' : '80');
    const host = new URL('http://' + headers.host);
    if (!isLoopback(host.hostname)) return false;
    return [headers.origin, headers.referer].every((value) => {
      if (value === undefined) return true;
      const url = new URL(value);
      return ['http:', 'https:'].includes(url.protocol) && isLoopback(url.hostname) && port(url) === port(host);
    });
  } catch { return false; }
}

async function readBody(request) {
  let size = 0;
  const chunks = [];
  if (Number(request.headers['content-length']) > maxBody) { request.resume(); return null; }
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxBody) { request.resume(); return null; }
    chunks.push(chunk);
  }
  if (!size) return {};
  const body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('无效请求');
  return body;
}

function memoryViews(store, memory, file) {
  const lines = (key, path) => memory.visibleLines(key, path, { global: !key })
    .filter((line) => !/^\s*#/u.test(line)).map((line) => line.replace(/^\s*[-*]\s+/u, '').trim()).filter(Boolean);
  const nickname = store.query("SELECT sender_name FROM messages WHERE sender_id=? AND is_self=0 AND recalled=0"
    + " AND sender_name NOT IN ('',sender_id) ORDER BY ts DESC,id DESC LIMIT 1");
  const nick = (id) => nickname.get(id)?.sender_name ?? '';
  const profile = (id) => file('memory', 'users', id + '.md');
  const diaries = (dir, key, limit) => names(dir, diary).slice(0, limit).map((name) => ({
    date: name.slice(0, -3), lines: lines(key, join(dir, name)),
  }));
  return {
    users() {
      return names(file('memory', 'users'), /^[1-9]\d{0,19}\.md$/u).map((name) => {
        const id = name.slice(0, -3);
        return { id, nick: nick(id), lineCount: lines(null, profile(id)).length, updatedAt: updatedAt(profile(id)),
          hasPrivateDiary: names(file('memory', 'private', id), diary).length > 0 };
      });
    },
    user(id) {
      const path = profile(id);
      const rawProfile = info(path) ? readFileSync(path, 'utf8') : '';
      return { id, nick: nick(id), profileLines: lines(null, path), rawProfile, hash: hash(rawProfile), updatedAt: updatedAt(path),
        privateDiaries: diaries(file('memory', 'private', id), 'private:' + id, 10) };
    },
    groups() {
      const counts = new Map(store.stats().filter((row) => row.scope === 'group').map((row) => [row.chat_key.slice(6), row]));
      const ids = new Set([...counts.keys(), ...names(file('memory', 'groups'), /^[1-9]\d{0,19}$/u, true)]);
      return [...ids].filter(isQqId).map((id) => {
        const chatKey = 'group:' + id;
        const { messages = 0, rotations = 0 } = counts.get(id) ?? {};
        return { id, chatKey, messages, rotations, profileLines: lines(chatKey, file('memory', 'groups', id, 'GROUP.md')),
          recentDiaries: diaries(file('memory', 'groups', id), chatKey, 5) };
      });
    },
  };
}

function posts(file) {
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'));
    return Object.keys(data).filter((date) => /^\d{4}-\d\d-\d\d$/u.test(date) && data[date])
      .sort().reverse().slice(0, 14).map((date) => {
        const { status, content, ts, tid, error } = data[date];
        return { date, status, content, ts, tid, error };
      });
  } catch { return []; }
}

const maxLogTailBytes = 1024 * 1024;
function readLogTail(filePath, maxBytes = maxLogTailBytes) {
  const fd = openSync(filePath, 'r');
  try {
    const { size } = fstatSync(fd);
    if (size <= 0) return '';
    const start = Math.max(0, size - maxBytes);
    const length = size - start;
    const buffer = Buffer.allocUnsafe(length);
    let offset = 0;
    while (offset < length) {
      const read = readSync(fd, buffer, offset, length - offset, start + offset);
      if (read <= 0) break;
      offset += read;
    }
    const text = buffer.subarray(0, offset).toString('utf8');
    if (start === 0) return text;
    const newline = text.indexOf('\n');
    return newline === -1 ? '' : text.slice(newline + 1);
  } finally { closeSync(fd); }
}

function logs(dir, params, safe) {
  const file = names(dir, /^bridge-\d{4}-\d\d-\d\d\.log$/u)[0];
  if (!file) return { date: null, file: null, lines: [] };
  const count = Number(params.get('lines') ?? 150);
  const limit = Number.isInteger(count) ? Math.max(1, Math.min(500, count)) : 150;
  const level = params.get('level')?.toUpperCase();
  const filter = ['INFO', 'WARN', 'ERROR'].includes(level) ? '[' + level + ']' : '';
  const query = params.get('q')?.trim().toLowerCase();
  const lines = readLogTail(join(dir, file)).split(/\r?\n/u)
    .filter((line) => line && (!filter || line.replace(/^\[[\d-]+ [^\]]+\]\s*/u, '').startsWith(filter)))
    .filter((line) => !query || safe(line).toLowerCase().includes(query)).slice(-limit);
  return { date: file.slice(7, -4), file, lines };
}

export function createWebUi({ root, dataDir, config, store, memory, health, reminders, stickers, qzone, qzoneComments, selfId }) {
  const file = (...parts) => checked(dataDir, ...parts);
  const tokenPath = file('webui.token');
  const token = tokenFor(tokenPath);
  const expected = Buffer.from(token);
  const valid = (value) => typeof value === 'string' && Buffer.byteLength(value) === expected.length
    && timingSafeEqual(Buffer.from(value), expected);
  const redact = makeRedactor(config);
  const safe = (value) => redact(value.replaceAll(token, '[hidden]')).split(/\r?\n/u).map(filterSensitiveLine).join('\n');
  const views = memoryViews(store, memory, file);

  async function handle(request, response) {
    const { method, headers } = request;
    const [path, query] = request.url.split('?', 2);
    const params = new URLSearchParams(query);
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self'; style-src 'self' 'unsafe-inline'; object-src 'none'; frame-ancestors 'none'");
    response.setHeader('X-Frame-Options', 'DENY');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('Cache-Control', 'no-store');
    const send = (status, value, editable) => {
      const json = JSON.stringify(value, function (key, field) {
        if (typeof field !== 'string') return field;
        return this === value && key === editable ? field.replaceAll(token, '[hidden]') : safe(field);
      });
      response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      response.end(json);
    };
    const ok = (value) => send(200, value);
    const invalid = () => send(400, { ok: false, reason: 'invalid' });
    const missing = () => send(404, { error: 'not found' });
    const unauthorized = () => send(401, { error: 'unauthorized' });
    if (method === 'GET' && path === '/' && params.has('token')) {
      if (!valid(params.get('token'))) return unauthorized();
      response.writeHead(302, { 'Set-Cookie': 'webui_token=' + token + '; HttpOnly; SameSite=Strict; Path=/', Location: '/' });
      return response.end();
    }
    if (method === 'GET' && assets.has(path)) {
      const [name, type] = assets.get(path);
      const asset = checked(root, 'src', 'webui', name);
      if (!info(asset) && path !== '/') return missing();
      const contents = info(asset) ? readFileSync(asset) : '<!doctype html><html><body>WebUI assets pending</body></html>';
      response.writeHead(200, { 'Content-Type': type + '; charset=utf-8' });
      return response.end(contents);
    }
    if (!path.startsWith('/api/')) return missing();
    const cookie = /(?:^|;\s*)webui_token=([^;]*)/u.exec(headers.cookie ?? '')?.[1];
    const bearer = /^Bearer\s+(\S+)$/iu.exec(headers.authorization ?? '')?.[1];
    if (![headers['x-webui-token'], bearer, cookie].some(valid)) return unauthorized();
    let body;
    if (['POST', 'PUT', 'DELETE'].includes(method)) {
      if (!localOrigin(headers)) return send(403, { error: 'forbidden' });
      try { body = await readBody(request); } catch { return invalid(); }
      if (!body) return send(413, { error: 'too large' });
    }
    const saveEdit = (target, content, current, requireHash = false) => {
      const currentHash = hash(current);
      if ((requireHash || body.expectedHash) && body.expectedHash !== currentHash) {
        return send(409, { ok: false, reason: 'conflict', hash: currentHash, updatedAt: updatedAt(target) });
      }
      atomicWrite(target, content);
      return ok({ ok: true, hash: hash(content), updatedAt: updatedAt(target) });
    };
    const route = method + ' ' + path;
    if (route === 'GET /api/overview') {
      const today = todayCounts(store);
      const { name, aliases } = config.bot;
      const qzoneToday = posts(file('qzone-daily.json')).find((post) => post.date === today.date) ?? null;
      return ok({ bot: { name, selfId: selfId(), aliases }, health: health(), today, qzoneToday });
    }
    if (path === '/api/persona') {
      const path = file('persona.md');
      const current = info(path) ? readFileSync(path, 'utf8').replace(/^\ufeff/u, '') : '用简短、自然的中文回复。';
      if (method === 'GET') {
        return send(200, { text: current, hash: hash(current), maxChars: 4000, updatedAt: updatedAt(path) }, 'text');
      }
      if (method === 'PUT') {
        const text = cleanInput(body.text);
        if (!text?.trim() || Array.from(text).length > 8000) return invalid();
        return saveEdit(path, text, current);
      }
    }
    if (route === 'GET /api/memory/users') return ok({ users: views.users() });
    if (route === 'GET /api/memory/groups') return ok({ groups: views.groups() });
    const user = /^\/api\/memory\/users\/([^/]+)$/u.exec(path)?.[1];
    if (user) {
      if (!isQqId(user)) return invalid();
      if (method === 'GET') return send(200, views.user(user), 'rawProfile');
      if (method === 'PUT') {
        const content = cleanInput(body.content);
        if (content === null || Buffer.byteLength(content) > 16000) return invalid();
        const target = file('memory', 'users', user + '.md');
        const exists = Boolean(info(target));
        return saveEdit(target, content, exists ? readFileSync(target, 'utf8') : '', exists);
      }
    }
    if (route === 'GET /api/reminders') return ok({ enabled: config.reminders.enabled,
      pending: reminders.all().map((row) => ({ ...row, dueDisplay: shanghaiMinute(row.dueAt) })) });
    if (route === 'POST /api/reminders') {
      const { chatKey, userId, userName, text, due } = body;
      if (typeof chatKey !== 'string' || !isQqId(userId) || typeof text !== 'string') return invalid();
      const dueAt = typeof due === 'string' ? reminderTime(due.trim(), reminders.clock.now()) : due;
      const result = reminders.add({ chatKey, scope: chatKey.split(':')[0], userId, userName, text, dueAt });
      return send(result.ok ? 201 : 400, result);
    }
    const reminder = /^\/api\/reminders\/([^/]+)$/u.exec(path)?.[1];
    if (method === 'DELETE' && reminder) {
      if (!/^[a-f0-9]{8}$/u.test(reminder)) return invalid();
      return ok({ ok: reminders.removeById(reminder) });
    }
    if (route === 'GET /api/stickers') {
      const entries = stickers?.listAll() ?? [];
      return ok({ enabled: config.stickers.enabled, count: entries.length, maxCount: config.stickers.maxCount,
        stickers: entries.map(({ id, desc, tags, useCount, createdAt, lastUsedAt, protected: keep, source }) => ({
          id, desc, tags, useCount, createdAt, lastUsedAt, protected: Boolean(keep), source: source ?? '',
          imageUrl: '/api/stickers/' + id + '/image',
        })) });
    }
    const imageId = /^\/api\/stickers\/([\da-z]+)\/image$/iu.exec(path)?.[1];
    if (method === 'GET' && imageId) {
      const entry = stickers?.getById(imageId);
      if (!entry) return missing();
      const release = stickers.pin(imageId);
      let image;
      try {
        image = await open(entry.path, 'r');
        const header = Buffer.alloc(12);
        await image.read(header, 0, header.length, 0);
        const kind = kindOfImage(header);
        const ext = entry.file.slice(entry.file.lastIndexOf('.') + 1);
        if (!kind || kind !== (ext === 'jpeg' ? 'jpg' : ext)) return missing();
        response.writeHead(200, { 'Content-Type': 'image/' + (kind === 'jpg' ? 'jpeg' : kind) });
        await pipeline(image.createReadStream({ start: 0 }), response);
        return;
      } catch (error) {
        if (error.code === 'ENOENT' && !response.headersSent) return missing();
        throw error;
      } finally {
        try { await image?.close(); } finally { release(); }
      }
    }
    const sticker = /^\/api\/stickers\/([\da-z]+)$/iu.exec(path)?.[1];
    if (method === 'DELETE' && sticker) return ok({ ok: stickers?.removeById(sticker) ?? false });
    if (route === 'GET /api/logs') return ok(logs(file('logs'), params, safe));
    if (route === 'GET /api/qzone') return ok({ daily: qzone.health(), comments: qzoneComments.health(),
      recentPosts: posts(file('qzone-daily.json')) });
    return missing();
  }
  return { handle, tokenPath };
}
