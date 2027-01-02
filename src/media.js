import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { readdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { downloadPublic, webUrl } from './media-download.js';

// Reserve a slot until the operation settles (including child close after abort).
function limiter(capacity) {
  const pending = new Set();
  let active = 0;
  return async (signal, run) => {
    signal?.throwIfAborted();
    if (active < capacity) active++;
    else await new Promise((resolve, reject) => {
      const grant = () => {
        pending.delete(grant);
        signal?.removeEventListener('abort', abort);
        resolve();
      };
      const abort = () => {
        pending.delete(grant);
        reject(signal.reason);
      };
      pending.add(grant);
      signal?.addEventListener('abort', abort, { once: true });
    });
    try {
      signal?.throwIfAborted();
      return await run();
    } finally {
      if (pending.size) pending.values().next().value();
      else active--;
    }
  };
}

export const withImageDownload = limiter(3);
const withVideoDownload = limiter(1);
const withFfmpeg = limiter(1);
const withPillow = limiter(1);

export function terminateOnAbort(child, signal) {
  let timer;
  const terminate = () => {
    if (timer) return;
    child.kill('SIGTERM');
    timer = setTimeout(() => child.kill('SIGKILL'), 1000);
    timer.unref();
  };
  child.once('close', () => {
    clearTimeout(timer);
    signal?.removeEventListener('abort', terminate);
  });
  if (signal?.aborted) terminate();
  else signal?.addEventListener('abort', terminate, { once: true });
  return terminate;
}

export function runPillow(python, args, signal, timeoutMs, binaryLimit = 0) {
  return withPillow(signal, () => new Promise((resolve, reject) => {
    const timeout = AbortSignal.timeout(timeoutMs);
    const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const { AGY_PROXY_URL: _proxy, ...env } = process.env;
    const child = spawn(python, ['-E', '-P', ...args], { env, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const terminate = terminateOnAbort(child, deadline);
    const chunks = [];
    let size = 0;
    let failure;
    child.stdout.on('data', (chunk) => {
      if (failure) return;
      size += chunk.length;
      if (size > (binaryLimit || 80)) {
        failure = new Error('图片处理输出过大');
        terminate();
      } else chunks.push(chunk);
    });
    child.on('error', (error) => { failure = error; });
    child.on('close', (code) => {
      if (deadline.aborted || failure || code !== 0) reject(deadline.reason ?? failure ?? new Error('图片处理失败'));
      else {
        const output = Buffer.concat(chunks, size);
        resolve(binaryLimit ? output : output.toString('utf8').trim());
      }
    });
  }));
}

export const defaultPython = process.platform === 'win32' ? 'python' : 'python3';
export const maxImageBytes = 15 * 1024 * 1024;
export const maxAudioBytes = 10 * 1024 * 1024;
export const maxVideoBytes = 35 * 1024 * 1024;
export const maxReadFileBytes = 20 * 1024 * 1024;
export const maxFullVideoSec = 180;
const maxLocalImageBytes = 20 * 1024 * 1024;
const localImageDirs = new Set(['searched-images', 'generated-images', 'stickers']);
const docFileExts = new Set(['.pdf', '.docx', '.doc', '.pptx', '.ppt', '.odt', '.odp']);
const sheetFileExts = new Set(['.xlsx', '.xls', '.ods']);
const textFileExts = new Set([
  '.txt', '.md', '.markdown', '.csv', '.tsv', '.json', '.xml', '.yaml', '.yml', '.log',
  '.ini', '.toml', '.conf', '.html', '.htm', '.css', '.js', '.mjs', '.cjs', '.ts',
  '.tsx', '.jsx', '.py', '.java', '.kt', '.c', '.cpp', '.h', '.hpp', '.go', '.rs',
  '.rb', '.php', '.sh', '.sql', '.bat', '.ps1',
]);
const zipDocExts = new Set(['.docx', '.pptx', '.xlsx', '.odt', '.ods', '.odp']);

export function safeLocalImagePath(dataDir, raw) {
  if (typeof raw !== 'string' || !raw || raw.split(/[\\/]/u).includes('..')) return '';
  try {
    // Match fs.promises.realpath used by the image stores, including Windows 8.3 aliases.
    const root = realpathSync.native(dataDir);
    let path;
    if (raw.startsWith('file://')) {
      const url = new URL(raw);
      if (url.host || url.search || url.hash) return '';
      path = fileURLToPath(url);
      if (/^[\\/]{2}/u.test(path)) return '';
    } else {
      if (isAbsolute(raw) || raw.includes(':')) return '';
      path = join(root, raw);
    }
    const canonical = realpathSync.native(path);
    const parts = relative(root, canonical).split(sep);
    if (parts.length < 2 || !localImageDirs.has(parts[0]) || parts.some((part) => part.includes(':'))) return '';
    const info = lstatSync(canonical);
    return info.isFile() && info.nlink === 1 && info.size > 0 && info.size <= maxLocalImageBytes ? canonical : '';
  } catch { return ''; }
}

const mediaName = /^[a-f0-9-]{36}(?:-(?:[1-4]|f[1-4]))?\.(?:png|jpg|webp|gif|mp3|wav|ogg|m4a|flac|mp4|webm|pdf|docx?|pptx?|xlsx?|od[tps]|txt|md|markdown|csv|tsv|json|xml|ya?ml|log|ini|toml|conf|html?|css|[cm]?js|tsx?|jsx|py|java|kt|c|cpp|hpp|h|go|rs|rb|php|sh|sql|bat|ps1)$/u;
const slicer = fileURLToPath(new URL('./slice-media.py', import.meta.url));
const objects = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const imageFailureReasons = new Set([
  'DNS 解析失败', '请求超时', '未取得图片地址', '图片格式不受支持', '网页地址不允许', '拒绝访问非公网地址',
  '重定向超过上限', '网页响应类型、状态或长度不允许', '下载超过长度上限',
]);

function imageFailure(error, signal) {
  if (signal.reason?.name === 'TimeoutError' || error?.name === 'TimeoutError' || error?.code === 'ETIMEDOUT') return '请求超时';
  if (['ENOTFOUND', 'EAI_AGAIN'].includes(error?.code)) return 'DNS 解析失败';
  return imageFailureReasons.has(error?.message) ? error.message : '请求或图片处理异常';
}

export function decodeHtml(value) {
  return value.replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/giu, (entity, key) => {
    if (key.startsWith('#')) {
      const code = key[1].toLowerCase() === 'x' ? Number.parseInt(key.slice(2), 16) : Number(key.slice(1));
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    }
    return ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' })[key.toLowerCase()] ?? entity;
  });
}

function clean(value, limit) {
  return typeof value === 'string' ? decodeHtml(value).replace(/[\s\x00-\x1f\x7f]+/gu, ' ').trim().slice(0, limit) : '';
}

function noTags(value) {
  return value.replace(/<[^>]*>/gu, ' ');
}

export function parseCard(type, data) {
  const raw = data?.data ?? data?.content ?? data;
  let entries;
  if (type === 'json') {
    let parsed = raw;
    if (typeof raw === 'string' && raw.length <= 65536) {
      try { parsed = JSON.parse(raw); } catch { return null; }
    }
    if (!objects(parsed)) return null;
    const detail = parsed.meta;
    entries = [detail?.detail_1, detail?.news, detail?.music, detail?.video, detail?.miniapp, detail?.contact, parsed].filter(objects);
  } else if (type === 'xml' && typeof raw === 'string' && raw.length <= 65536) {
    // Consume display fields only. No XML parser, entity expansion, or external DTD access.
    const field = (name) => {
      const match = new RegExp('<' + name + '\\b[^>]*>([\\s\\S]*?)<\\/' + name + '\\s*>', 'iu').exec(raw);
      return match ? noTags(match[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/gu, '$1')) : '';
    };
    const url = /\b(?:url|jumpUrl)\s*=\s*(?:"([^"]*)"|'([^']*)')/iu.exec(raw);
    entries = [{ title: field('title'), desc: field('summary'), url: url?.[1] ?? url?.[2] ?? field('url') }];
  } else return null;
  const field = (...keys) => entries.flatMap((item) => keys.map((key) => item[key])).find((value) => typeof value === 'string' && value.trim());
  const title = clean(field('title', 'prompt', 'tag'), 160);
  const description = clean(field('desc', 'description', 'summary', 'prompt'), 300);
  const url = normalizeLink(field('qqdocurl', 'jumpUrl', 'jump_url', 'url', 'docurl', 'contentUrl'));
  const preview = normalizeLink(field('preview', 'cover', 'picture'));
  return title || description || url || preview ? { title, description, url, preview } : null;
}

function normalizeLink(value) {
  if (typeof value !== 'string') return '';
  let text = decodeHtml(value).trim();
  if (/^(?:b23\.tv|(?:www\.)?bilibili\.com)\//iu.test(text)) text = 'https://' + text;
  return webUrl(text)?.href ?? '';
}

export function cardText(card) {
  if (!card) return '[卡片]';
  const fields = [card.title, card.description === card.title ? '' : card.description, card.url].filter(Boolean);
  return fields.length ? '[卡片] ' + fields.join(' · ') : '[卡片]';
}

export function linksIn(text) {
  if (typeof text !== 'string') return [];
  return [...text.matchAll(/(?:https?:\/\/|(?<![\w.\/])(?:b23\.tv|(?:www\.)?bilibili\.com)\/)[^\s<>"“”‘’【】（）。，、！？]+/giu)]
    .map(([url]) => normalizeLink(url.replace(/[)\]，。!?;]+$/u, ''))).filter(Boolean);
}

export function richPart(type, data) {
  if (['image', 'mface', 'sticker'].includes(type)) {
    const url = normalizeLink(data?.url) || normalizeLink(data?.file);
    const file = typeof data?.file === 'string' && /^[\w+.=-]{1,256}$/u.test(data.file) && !data.file.includes('..') ? data.file : '';
    if (!url && !file) return null;
    const image = { type: 'image', file, url };
    for (const key of ['file_unique', 'md5']) {
      if (typeof data[key] === 'string' && /^[\w+=.-]{1,256}$/u.test(data[key])) image[key] = data[key];
    }
    return image;
  }
  if (type === 'video' || type === 'record') {
    const url = normalizeLink(data?.url) || normalizeLink(data?.file);
    const file = typeof data?.file === 'string' && /^[\w+.=-]{1,256}$/u.test(data.file) && !data.file.includes('..') ? data.file : '';
    if (!url && !file) return null;
    return { type, file, url };
  }
  if (type === 'file') {
    const url = normalizeLink(data?.url);
    const rawName = [data?.name, data?.file_name, data?.file].find((v) => typeof v === 'string' && v.trim() && !/^https?:\/\//iu.test(v.trim())) ?? '';
    const name = clean(rawName, 160).replace(/[\\/]/gu, '');
    const rawId = [data?.file_id, data?.id].find((v) => typeof v === 'string' && v.trim());
    const fileId = rawId && /^[\w./+=:-]{1,256}$/u.test(rawId) && !rawId.includes('..') ? rawId : '';
    const fileHash = typeof data?.file_hash === 'string' && /^[a-f0-9]{1,128}$/iu.test(data.file_hash) ? data.file_hash : '';
    const rawSize = Number(data?.file_size ?? data?.size);
    const size = Number.isSafeInteger(rawSize) && rawSize > 0 ? rawSize : 0;
    if (!url && !fileId) return null;
    return { type: 'file', name, fileId, fileHash, size, url };
  }
  if (type === 'forward') {
    const id = data?.id ?? data?.res_id ?? data?.forward_id ?? data?.message_id ?? data?.resid;
    if ((typeof id === 'string' || Number.isSafeInteger(id)) && /^[\w+=/-]{1,256}$/u.test(String(id))) return { type, id: String(id) };
    if (Array.isArray(data?.content)) return { type, content: data.content };
  }
  if (type === 'xml' || type === 'json') {
    const card = parseCard(type, data);
    if (card) return { type: 'card', ...card };
  }
  return null;
}

function metaContent(html, names) {
  for (const tag of html.matchAll(/<meta\b[^>]{1,1200}>/giu)) {
    const raw = tag[0];
    const key = /\b(?:property|name)\s*=\s*(?:"([^"]+)"|'([^']+)')/iu.exec(raw);
    const attr = (key?.[1] ?? key?.[2] ?? '').trim().toLowerCase();
    if (!names.includes(attr)) continue;
    const val = /\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)')/iu.exec(raw);
    const text = clean(val?.[1] ?? val?.[2] ?? '', 600);
    if (text) return text;
  }
  return '';
}

function extractBetween(text, openRe, closeTag, maxSlice = 262144) {
  const match = openRe.exec(text);
  if (!match) return null;
  const start = match.index + match[0].length;
  const lower = text.slice(start, start + maxSlice).toLowerCase();
  const endOffset = lower.indexOf(closeTag);
  if (endOffset === -1) return null;
  return text.slice(start, start + endOffset);
}

function jsonLdSummary(html) {
  const pieces = [];
  const openRe = /<script\b[^>]{0,1200}type\s*=\s*(?:"application\/ld\+json"|'application\/ld\+json')[^>]{0,1200}>/giu;
  const lowerHtml = html.toLowerCase();
  for (const match of html.matchAll(openRe)) {
    const start = match.index + match[0].length;
    const end = lowerHtml.indexOf('</script', start);
    if (end === -1 || end - start > 32768) continue;
    try {
      const parsed = JSON.parse(html.slice(start, end));
      const items = Array.isArray(parsed) ? parsed : [parsed];
      for (const item of items) {
        if (!objects(item)) continue;
        for (const key of ['headline', 'name', 'description', 'articleBody']) {
          if (typeof item[key] === 'string') {
            const text = clean(item[key], 800);
            if (text && !pieces.includes(text)) pieces.push(text);
          }
        }
      }
    } catch { /* ignore malformed JSON-LD */ }
  }
  return pieces.join(' · ').slice(0, 1200);
}

export function readablePage(body, type) {
  const raw = Buffer.isBuffer(body) ? body.toString('utf8') : String(body);
  if (type === 'text/plain') return { title: '', text: clean(raw, 1500) };
  const text = raw.length > 524288 ? raw.slice(0, 524288) : raw;
  const rawTitle = clean(noTags(extractBetween(text, /<title\b[^>]{0,512}>/iu, '</title', 4096) ?? ''), 240);
  const ogTitle = metaContent(text, ['og:title', 'twitter:title']);
  const metaDesc = metaContent(text, ['og:description', 'twitter:description', 'description']);
  const metaAuthor = metaContent(text, ['author', 'og:site_name']);
  const ldText = jsonLdSummary(text);
  const title = rawTitle || ogTitle;
  const html = text
    .replace(/<!--[\s\S]*?(?:-->|$)/gu, '')
    .replace(/<(head|script|style|noscript|svg|nav|footer|template)\b[^>]{0,512}>[\s\S]*?(?:<\/\1\s*>|$)/giu, ' ');
  const articleOpen = /<(article|main)\b[^>]{0,512}>/iu.exec(html);
  let article = html;
  if (articleOpen) {
    const start = articleOpen.index + articleOpen[0].length;
    const end = html.toLowerCase().indexOf('</' + articleOpen[1].toLowerCase(), start);
    if (end !== -1) article = html.slice(start, end);
  }
  const bodyText = clean(noTags(article), 1500);
  if (bodyText.length >= 60 || (!metaDesc && !ldText)) return { title, text: bodyText };
  const extras = [metaAuthor && !title.includes(metaAuthor) ? metaAuthor : '', ogTitle && ogTitle !== title ? ogTitle : '', metaDesc, ldText, bodyText]
    .filter((part, index, list) => part && list.indexOf(part) === index);
  return { title, text: extras.join(' · ').slice(0, 1500) };
}

const biliHost = (hostname) => hostname === 'bilibili.com' || hostname.endsWith('.bilibili.com');
function biliId(url) {
  if (!biliHost(url.hostname)) return null;
  const id = /^\/video\/(BV[\da-z]{6,20}|av\d{1,20})(?:\/|$)/iu.exec(url.pathname)?.[1];
  return id?.slice(0, 2).toLowerCase() === 'av' ? { aid: id.slice(2) } : id ? { bvid: id.replace(/^bv/iu, 'BV') } : null;
}

export function isBilibiliVideo(value) {
  const url = webUrl(value);
  return !!url && (url.hostname === 'b23.tv' || !!biliId(url));
}

export async function bilibiliInfo(value, download = downloadPublic, signal) {
  let url = webUrl(value);
  if (url?.hostname === 'b23.tv') {
    const result = await download(url.href, {
      headersOnly: true, signal, enforceUrl: (target) => !target.port && (target.hostname === 'b23.tv' || biliHost(target.hostname)),
    });
    url = webUrl(result.url);
  }
  const id = url && biliId(url);
  if (!id) throw new Error('无法识别哔哩哔哩视频');
  const query = new URLSearchParams(id);
  const response = await download('https://api.bilibili.com/x/web-interface/view?' + query, {
    maxBytes: 512 * 1024, signal, accept: (type) => type === 'application/json',
    enforceUrl: (target) => target.origin === 'https://api.bilibili.com',
  });
  const payload = JSON.parse(response.body.toString('utf8'));
  if (payload?.code !== 0 || !payload.data) throw new Error('哔哩哔哩视频资料不可用');
  const data = payload.data;
  return {
    url: url.href, title: clean(data.title, 200), uploader: clean(data.owner?.name, 80),
    durationSeconds: data.duration, views: data.stat?.view, likes: data.stat?.like, description: clean(data.desc, 450),
  };
}

export function kindOfImage(bytes) {
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'png';
  if (bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))) return 'jpg';
  if (['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6))) return 'gif';
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  return '';
}

export function kindOfAudio(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 12) return '';
  if (bytes.toString('ascii', 0, 3) === 'ID3' || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0)) return 'mp3';
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WAVE') return 'wav';
  if (bytes.toString('ascii', 0, 4) === 'OggS') return 'ogg';
  if (bytes.toString('ascii', 0, 4) === 'fLaC') return 'flac';
  if (bytes.toString('ascii', 4, 8) === 'ftyp' && /^(?:M4A |mp42|isom|M4B )/u.test(bytes.toString('ascii', 8, 12))) return 'm4a';
  return '';
}

export function kindOfVideo(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 12) return '';
  if (bytes.toString('ascii', 4, 8) === 'ftyp') return 'mp4';
  if (bytes.subarray(0, 4).equals(Buffer.from('1a45dfa3', 'hex'))) return 'webm';
  return '';
}

function runFfmpegTool(bin, args, signal, timeoutMs, maxStdout = 65536) {
  return withFfmpeg(signal, () => new Promise((resolve, reject) => {
    const timeout = AbortSignal.timeout(timeoutMs);
    const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const { AGY_PROXY_URL: _proxy, ...env } = process.env;
    const child = spawn(bin, args, { env, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const terminate = terminateOnAbort(child, deadline);
    const chunks = [];
    let size = 0;
    let failure;
    child.stdout.on('data', (chunk) => {
      if (failure) return;
      size += chunk.length;
      if (size > maxStdout) {
        failure = new Error('音视频工具输出过大');
        terminate();
      } else chunks.push(chunk);
    });
    child.on('error', (error) => { failure = error; });
    child.on('close', (code) => {
      if (deadline.aborted || failure || code !== 0) reject(deadline.reason ?? failure ?? new Error('音视频处理失败'));
      else resolve(Buffer.concat(chunks, size).toString('utf8').trim());
    });
  }));
}

export async function probeMediaInfo(file, { ffprobe = 'ffprobe', signal } = {}) {
  try {
    const raw = await runFfmpegTool(ffprobe, [
      '-v', 'error', '-show_entries', 'format=duration', '-show_entries', 'stream=codec_type', '-of', 'json', file,
    ], signal, 6000);
    const data = JSON.parse(raw);
    const dur = Number(data?.format?.duration);
    const durationSec = Number.isFinite(dur) && dur > 0 ? Math.round(dur * 10) / 10 : null;
    const hasAudio = Array.isArray(data?.streams) ? data.streams.some((s) => s?.codec_type === 'audio') : true;
    return { durationSec, hasAudio };
  } catch {
    return { durationSec: null, hasAudio: true };
  }
}

export function sampleFrameTimes(durationSec) {
  if (!Number.isFinite(durationSec) || durationSec <= 0) return [0];
  if (durationSec <= 2.5) return [Math.round(durationSec * 0.15 * 10) / 10, Math.round(durationSec * 0.75 * 10) / 10];
  return [0.08, 0.35, 0.65, 0.9].map((ratio) => Math.max(0, Math.round(durationSec * ratio * 10) / 10));
}

export async function extractVideoFrames(file, durationSec, { ffmpeg = 'ffmpeg', signal, protect = () => {} } = {}) {
  const times = sampleFrameTimes(durationSec);
  const prefix = join(dirname(file), randomUUID());
  const frames = [];
  for (const [index, atSec] of times.entries()) {
    signal?.throwIfAborted();
    const out = `${prefix}-f${index + 1}.jpg`;
    protect(out);
    try {
      await runFfmpegTool(ffmpeg, [
        '-y', '-loglevel', 'error', '-ss', String(atSec), '-i', file, '-frames:v', '1',
        '-vf', 'scale=768:768:force_original_aspect_ratio=decrease', '-q:v', '4', out,
      ], signal, 8000, 1024);
      const info = await stat(out);
      if (info.size > 0 && info.size <= maxImageBytes) frames.push({ path: out, atSec });
      else await unlink(out).catch(() => {});
    } catch {
      await unlink(out).catch(() => {});
      if (signal?.aborted) throw signal.reason;
    }
  }
  return frames;
}

export async function transcodeToMp3(inputFile, outputFile, { ffmpeg = 'ffmpeg', signal, maxDurationSec = 0 } = {}) {
  const args = ['-y', '-loglevel', 'error', '-i', inputFile, '-vn', '-ac', '1', '-ar', '16000', '-b:a', '48k'];
  if (Number.isFinite(maxDurationSec) && maxDurationSec > 0) args.push('-t', String(maxDurationSec));
  args.push('-f', 'mp3', outputFile);
  await runFfmpegTool(ffmpeg, args, signal, maxDurationSec > 0 ? 15000 : 10000, 1024);
  const info = await stat(outputFile);
  if (info.size <= 0 || info.size > maxAudioBytes) throw new Error('语音转码结果无效');
  return outputFile;
}

export function mediaDirectory(dataDir) {
  const sandbox = join(dataDir, 'sandbox-cwd');
  mkdirSync(sandbox, { recursive: true });
  if (realpathSync(sandbox) !== join(realpathSync(dataDir), 'sandbox-cwd')) throw new Error('媒体工作目录必须在 data 内');
  const dir = join(sandbox, 'media');
  mkdirSync(dir, { recursive: true });
  if (realpathSync(dir) !== join(realpathSync(sandbox), 'media')) throw new Error('媒体目录不得重定向到其他位置');
  return realpathSync(dir);
}

export async function pruneMedia(dir, keep = 50, protectedPaths = new Set()) {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = (await Promise.all(entries.filter((file) => file.isFile() && mediaName.test(file.name)).map(async (entry) => {
    const path = join(dir, entry.name);
    try { return { path, updated: (await stat(path)).mtimeMs }; } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  }))).filter(Boolean).sort((a, b) => b.updated - a.updated || b.path.localeCompare(a.path));
  for (const { path } of files.slice(keep)) {
    if (!protectedPaths.has(path)) await unlink(path).catch((error) => { if (error.code !== 'ENOENT' && error.code !== 'EPERM' && error.code !== 'EBUSY') throw error; });
  }
}

export async function sliceScreenshot(file, { python = defaultPython, signal, protect = () => {} } = {}) {
  const prefix = join(dirname(file), randomUUID());
  const candidates = [1, 2, 3, 4].map((number) => prefix + '-' + number + '.png');
  for (const path of candidates) protect(path);
  try {
    const count = Number(await runPillow(python, [slicer, file, prefix], signal, 5000));
    if (count === 0) return [file];
    if (![1, 2, 3, 4].includes(count)) throw new Error('截图分图数量无效');
    const tiles = candidates.slice(0, count);
    for (const path of tiles) if ((await stat(path)).size > maxImageBytes) throw new Error('截图分图过大');
    return tiles;
  } catch {
    await Promise.allSettled(candidates.map((path) => unlink(path)));
    return [file];
  }
}

function forwardNodes(value) {
  if (Array.isArray(value)) return value;
  for (const child of [value?.messages, value?.message, value?.content]) if (Array.isArray(child)) return child;
  return [];
}

export async function expandForwards(parts, { action, parseSegments, maxDepth = 3, maxMessages = 40, maxChars = 4000 }) {
  const lines = [];
  const media = [];
  const seen = new Set();
  let messages = 0;
  let fetches = 0;
  let chars = 0;
  const add = (line) => {
    if (chars >= maxChars) return;
    const text = line.slice(0, maxChars - chars);
    lines.push(text);
    chars += text.length + 1;
  };
  async function expand(part, depth) {
    if (messages >= maxMessages || chars >= maxChars) return;
    if (depth > maxDepth) { add('[更深的转发已省略]'); return; }
    if (part.id && seen.has(part.id)) return;
    if (part.id) seen.add(part.id);
    let nodes = forwardNodes(part.content);
    if (!nodes.length && part.id) {
      if (fetches >= maxMessages) { add('[更多转发已省略]'); return; }
      fetches++;
      try { nodes = forwardNodes(await action('get_forward_msg', { id: part.id, message_id: part.id })); } catch { /* common missing or inaccessible forward */ }
    }
    if (!nodes.length) { add('[无法读取这条转发]'); return; }
    for (const raw of nodes) {
      if (messages >= maxMessages || chars >= maxChars) return;
      messages++;
      const node = raw?.type === 'node' ? raw.data : raw;
      const speaker = clean(node?.sender?.card || node?.sender?.nickname || node?.nickname || node?.name, 50) || '未知发言人';
      const when = Number(node?.time);
      const date = Number.isFinite(when) && when > 0 && when <= 8640000000000 ? new Date(when * 1000).toISOString().slice(0, 16).replace('T', ' ') + ' UTC ' : '';
      const segments = parseSegments(node?.message ?? node?.content ?? node?.raw_message);
      const rich = segments.map(({ type, data }) => richPart(type, data));
      const text = segments.map((segment, index) => {
        if (segment.type === 'text') return clean(segment.data?.text, maxChars);
        if (segment.type === 'image') return '[图片]';
        if (rich[index]?.type === 'image') return '[表情]';
        if (segment.type === 'forward') return '[转发]';
        if (rich[index]?.type === 'file') return rich[index].name ? '[文件: ' + Array.from(rich[index].name).slice(0, 80).join('') + ']' : '[文件]';
        return rich[index]?.type === 'card' ? cardText(rich[index]) : '';
      }).join(' ').trim();
      add(date + speaker + '：' + text);
      for (const item of rich) {
        if (!item || chars >= maxChars) continue;
        if (item.type === 'forward') await expand(item, depth + 1);
        else media.push(item);
      }
    }
  }
  for (const part of parts) await expand(part, 1);
  return { text: lines.join('\n'), media, messages };
}

function normalizeRkey(value) {
  const key = typeof value === 'string' ? value.replace(/^&?rkey=/iu, '') : '';
  return /^[a-z0-9._~+/=-]{1,2048}$/iu.test(key) ? key : '';
}

export class MediaService {
  #rkeys = null;
  #rkeyRequests = new WeakMap();

  constructor(dataDir, { client, store, parseSegments, download = downloadPublic, slice = sliceScreenshot,
    probeMedia = probeMediaInfo, extractFrames = extractVideoFrames, transcodeAudio = transcodeToMp3, log = console }) {
    Object.assign(this, { dataDir, client, store, parseSegments, download, slice, probeMedia, extractFrames, transcodeAudio, log });
    this.protectedPaths = new Set();
    this.abort = new AbortController();
  }

  async releaseImages(leased) {
    if (!leased.size) return;
    for (const path of leased) this.protectedPaths.delete(path);
    leased.clear();
    await pruneMedia(this.dir, 50, this.protectedPaths);
  }

  imageViews(saved, originals = new Map()) {
    return saved.filter(Boolean).map(({ original, views, origin }) => {
      const handle = 'img' + (originals.size + 1);
      originals.set(handle, original);
      const originFields = origin ? {
        ...(origin.quoted ? { quoted: true } : {}),
        ...(origin.fromSelf ? { fromSelf: true } : {}),
        ...(origin.by ? { by: origin.by } : {}),
        ...(origin.fromRecent ? { fromRecent: true } : {}),
      } : {};
      return views.map((view, index) => ({
        ...view, handle,
        ...(index === 0 ? { originalPath: original, ...originFields } : {}),
      }));
    });
  }

  async fetchImages(urls, { signal, limit = 2 } = {}) {
    const deadline = AbortSignal.timeout(18000);
    const downloadSignal = AbortSignal.any([this.abort.signal, deadline, ...(signal ? [signal] : [])]);
    const leased = new Set();
    const sources = [...new Set(urls.map((url) => webUrl(url)?.href).filter(Boolean))].slice(0, limit);
    const saved = await Promise.all(sources.map((url) =>
      this.saveImage({ url }, undefined, downloadSignal, leased).catch(() => null)));
    return { images: this.imageViews(saved), release: () => this.releaseImages(leased) };
  }

  async enrich(chatKey, rows, { signal: parent, recentImage, recentMedia, recentVideo, videoMode = 'frames', readFiles = false } = {}) {
    const signal = AbortSignal.any([this.abort.signal, AbortSignal.timeout(18000), ...(parent ? [parent] : [])]);
    const action = (name, params, customSignal = signal) => this.client.action(name, params, { signal: customSignal });
    const body = {};
    const tagImage = (part, origin) => (part?.type === 'image' && origin ? { ...part, _origin: origin } : part);
    const sources = rows.map((row) => {
      const directOrigin = row.isSelf ? { fromSelf: true, by: '我' } : row.senderName ? { by: row.senderName } : null;
      return {
        ...row,
        media: (row.media ?? []).map((part) => {
          const withMsg = part?.type === 'record' && row.msgId && !part.msgId ? { ...part, msgId: row.msgId } : part;
          return tagImage(withMsg, directOrigin);
        }),
      };
    });
    const quoted = new Set();
    let missingQuotedImage = false;
    let missingQuotedVideo = false;
    let quotedAnchorTs = 0;
    const quotedReplyParents = [];
    for (const row of rows) {
      if (quoted.size >= 4) break;
      if (!row.replyToMid || quoted.has(row.replyToMid)) continue;
      quoted.add(row.replyToMid);
      const saved = this.store.mediaMessage(chatKey, row.replyToMid);
      if (saved?.recalled) {
        if (/^\[视频/u.test(saved.content ?? '') || saved.media?.some((part) => part?.type === 'video')) missingQuotedVideo = true;
        continue;
      }
      const meta = this.store.mediaMeta?.(chatKey, row.replyToMid);
      if (meta?.ts > quotedAnchorTs) quotedAnchorTs = meta.ts;
      if (meta?.replyToMid && !quoted.has(meta.replyToMid)) quotedReplyParents.push(meta.replyToMid);
      const quoteOrigin = {
        quoted: true,
        ...(meta?.isSelf ? { fromSelf: true, by: '我' } : meta?.senderName ? { by: meta.senderName } : {}),
      };
      const source = {
        msgId: row.replyToMid,
        content: saved?.content ?? '',
        media: (saved?.media ?? []).map((part) => {
          const withMsg = part?.type === 'record' && !part.msgId ? { ...part, msgId: row.replyToMid } : part;
          return tagImage(withMsg, quoteOrigin);
        }),
      };
      if (saved) {
        sources.push(source);
        const images = source.media.filter((part) => part.type === 'image');
        const pruned = images.length && images.every((part) => part.localPath && !part.url && !part.file
          && !safeLocalImagePath(this.dataDir, part.localPath));
        if (!pruned && (source.media.length || !/^\[(?:搜图|画图|表情|图片|视频|语音|文件)/u.test(source.content.trim()))) continue;
      }
      // Older outgoing images or historical video/record/file rows have only a text label. Keep it even when get_msg fails.
      try {
        const remote = await action('get_msg', { message_id: row.replyToMid });
        const scope = remote?.message_type;
        const sender = remote?.sender?.user_id ?? remote?.user_id;
        const peer = scope === 'group' ? remote?.group_id : String(sender) === row.selfId ? remote?.target_id : sender;
        if (chatKey === scope + ':' + String(peer)) {
          const remoteIsSelf = Boolean(meta?.isSelf) || (Boolean(row.selfId) && String(sender) === row.selfId);
          const remoteName = meta?.senderName || clean(remote?.sender?.card || remote?.sender?.nickname, 50) || '';
          const resolvedOrigin = {
            quoted: true,
            ...(remoteIsSelf ? { fromSelf: true, by: '我' } : remoteName ? { by: remoteName } : {}),
          };
          const segments = this.parseSegments(remote.message ?? remote.raw_message);
          source.content ||= segments.filter((seg) => seg.type === 'text').map((seg) => seg.data?.text ?? '').join(' ');
          source.media = segments.map(({ type, data }) => {
            const part = richPart(type, data);
            if (type === 'image') {
              const localPath = [data?.url, data?.file].find((value) => typeof value === 'string'
                && value.startsWith('file://') && safeLocalImagePath(this.dataDir, value));
              if (localPath) return tagImage({ type, ...part, localPath }, resolvedOrigin);
            }
            if (part?.type === 'record') return { ...part, msgId: row.replyToMid };
            return tagImage(part, resolvedOrigin);
          }).filter(Boolean);
          if (!saved) sources.push(source);
        }
      } catch { /* the replied-to message is no longer available */ }
      if (saved && /^\[(?:搜图|画图|表情|图片)/u.test(source.content.trim()) && !source.media.some((part) => part.type === 'image')) missingQuotedImage = true;
      if (saved && /^\[视频/u.test(source.content.trim()) && !source.media.some((part) => part.type === 'video')) missingQuotedVideo = true;
    }
    const parts = sources.flatMap((row) => row.media ?? []);
    const forwards = await expandForwards(parts.filter((part) => part.type === 'forward'), { action, parseSegments: this.parseSegments });
    if (forwards.text) body.forwards = forwards.text;
    parts.push(...forwards.media);
    // Resolve quoted originals first. An unavailable quote must never select an unrelated image.
    const hasPrimaryMedia = parts.some((part) => ['image', 'video', 'record'].includes(part.type) || (readFiles && part.type === 'file'));
    const fallback = !missingQuotedImage && !hasPrimaryMedia && sources.length === rows.length + quoted.size
      ? (recentMedia?.() ?? recentImage?.()) : null;
    if (fallback) {
      const recentOrigin = { fromRecent: true, ...(fallback.sender_name ? { by: fallback.sender_name } : {}) };
      parts.push(...fallback.media
        .filter((part) => ['image', 'video', 'record'].includes(part?.type) || (readFiles && part?.type === 'file'))
        .map((part) => {
          const withMsg = part.type === 'record' && fallback.msg_id && !part.msgId ? { ...part, msgId: fallback.msg_id } : part;
          return tagImage(withMsg, recentOrigin);
        }));
    }
    let videoFallback = null;
    if (recentVideo && !missingQuotedVideo && !parts.some((part) => part.type === 'video')) {
      // First follow 1-hop quote chain (e.g. user quoted a comment/reply that itself quoted the video).
      for (const parentMid of quotedReplyParents) {
        const parentSaved = this.store.mediaMessage(chatKey, parentMid);
        if (parentSaved && !parentSaved.recalled && parentSaved.media?.some((part) => part?.type === 'video')) {
          parts.push(...parentSaved.media.filter((part) => part?.type === 'video'));
          const parentMeta = this.store.mediaMeta?.(chatKey, parentMid);
          videoFallback = { id: parentMeta?.id };
          break;
        }
      }
      if (!videoFallback) {
        videoFallback = recentVideo({ anchorTs: quotedAnchorTs });
        if (videoFallback?.media?.length) {
          parts.push(...videoFallback.media.filter((part) => part?.type === 'video'));
        }
      }
    }
    const urls = [...new Set([...sources.flatMap((row) => linksIn(row.content)), ...linksIn(forwards.text),
      ...parts.filter((part) => part.type === 'card').map((part) => part.url).filter(Boolean)])];
    const imageParts = [...new Map(parts.filter((part) => part.type === 'image').map((part) => [part.localPath || part.url || part.file, part])).values()].slice(0, 4);
    const recordParts = [...new Map(parts.filter((part) => part.type === 'record').map((part) => [part.url || part.file, part])).values()].slice(0, 2);
    const videoParts = [...new Map(parts.filter((part) => part.type === 'video').map((part) => [part.url || part.file, part])).values()].slice(0, 2);
    const fileParts = readFiles
      ? [...new Map(parts.filter((part) => part.type === 'file').map((part) => [part.fileId || part.url, part])).values()].slice(0, 2) : [];
    const imageLinks = new Set([...parts.filter((part) => part.type === 'image').map((part) => part.url), ...parts.filter((part) => part.type === 'card').map((part) => part.preview)]);
    const videos = urls.filter(isBilibiliVideo).slice(0, 2);
    const pages = urls.filter((url) => !isBilibiliVideo(url) && !imageLinks.has(url) && !/\.(png|jpe?g|webp|gif)(?:[?#]|$)/iu.test(url)
      && !/(^|\.)(?:qpic\.cn|qlogo\.cn|hdslb\.com)$/iu.test(webUrl(url)?.hostname ?? '')).slice(0, 2);
    const leased = new Set();
    const release = () => this.releaseImages(leased);
    const scope = chatKey.startsWith('group:') ? 'group' : 'private';
    const avSignal = recordParts.length || videoParts.length || fileParts.length
      ? AbortSignal.any([this.abort.signal, AbortSignal.timeout(35000), ...(parent ? [parent] : [])]) : signal;
    const avAction = (name, params) => action(name, params, avSignal);
    const [images, audios, qqVideos, readableFiles, videoInfo, webPages] = await Promise.all([
      Promise.all(imageParts.map((part) => this.saveImage(part, action, signal, leased, scope).catch((error) => {
        if (!this.abort.signal.aborted && !parent?.aborted) this.log.warn(`图片下载失败：${imageFailure(error, signal)}`);
        return null;
      }))),
      Promise.all(recordParts.map((part) => this.saveAudio(part, avAction, avSignal, leased, scope).catch((error) => {
        if (!this.abort.signal.aborted && !parent?.aborted) this.log.warn(`语音处理失败：${imageFailure(error, avSignal)}`);
        return null;
      }))),
      Promise.all(videoParts.map((part, index) => {
        const mode = (videoMode === 'full' || videoMode === 'audio') && index === 0 ? videoMode : 'frames';
        return this.saveVideo(part, avAction, avSignal, leased, scope, mode).catch((error) => {
          if (!this.abort.signal.aborted && !parent?.aborted) this.log.warn(`视频处理失败：${imageFailure(error, avSignal)}`);
          return null;
        });
      })),
      Promise.all(fileParts.map((part) => this.saveReadableFile(chatKey, part, avAction, avSignal, leased).catch((error) => {
        if (!this.abort.signal.aborted && !parent?.aborted) this.log.warn(`文件读取准备失败：${error?.message || '未知错误'}`);
        return { name: part.name || '未知文件', unavailable: true, reason: error?.reason || '下载失败或格式不支持' };
      }))),
      Promise.all(videos.map((url) => bilibiliInfo(url, this.download, signal).catch(() => ({ url, unavailable: true })))),
      Promise.all(pages.map(async (url) => {
        try {
          const page = await this.download(url, { signal, accept: (type) => ['text/html', 'text/plain', 'application/xhtml+xml'].includes(type) });
          return { url: page.url, ...readablePage(page.body, page.type) };
        } catch { return { url, unavailable: true }; }
      })),
    ]);
    const originals = new Map();
    if (images.some(Boolean)) body.images = this.imageViews(images, originals);
    if (images.some((entry) => !entry)) body.unavailableImages = images.filter((entry) => !entry).length;
    const okAudios = audios.filter(Boolean);
    const videoAudios = qqVideos.filter((entry) => entry?.mode === 'audio' && entry.path)
      .map(({ path, format, durationSec }) => ({ path, format, ...(durationSec ? { durationSec } : {}), fromVideo: true }));
    const combinedAudios = [...okAudios, ...videoAudios];
    if (combinedAudios.length) body.audio = combinedAudios;
    if (audios.some((entry) => !entry)) body.unavailableAudio = audios.filter((entry) => !entry).length;
    const fullVideos = qqVideos.filter((entry) => entry?.mode === 'full').map(({ path, durationSec, hasAudio }) => ({ path, durationSec, hasAudio }));
    const frameVideos = qqVideos.filter((entry) => entry?.mode === 'frames').map(({ durationSec, frames, downgraded }) => ({
      durationSec, frames, ...(downgraded ? { note: '视频较长，已按不同时间点抽取关键帧截图' } : {}),
    }));
    const silentVideos = qqVideos.filter((entry) => entry?.mode === 'audio' && entry.noAudio)
      .map(({ durationSec }) => ({ durationSec, hasAudio: false }));
    if (fullVideos.length) body.videoFiles = fullVideos;
    if (frameVideos.length) body.videoFrames = frameVideos;
    if (silentVideos.length) body.silentVideos = silentVideos;
    if (qqVideos.some((entry) => !entry)) body.unavailableVideos = qqVideos.filter((entry) => !entry).length;
    if (readableFiles.length) body.files = readableFiles;
    if (videoInfo.length) body.videos = videoInfo;
    if (webPages.length) body.webPages = webPages;
    // Known local replies are checked again before sending a generated answer.
    return { body, originals, release, quoted: [...quoted], recentImageId: fallback?.id ?? videoFallback?.id };
  }

  async #refreshRkeys(action, signal) {
    // Share a request only among images with the same cancellation lifetime.
    const pending = this.#rkeyRequests.get(signal);
    if (pending) return pending;
    const request = Promise.resolve(action('get_rkey', {})).then((data) => {
      signal.throwIfAborted();
      const now = Date.now();
      const keys = {};
      for (const [scope, type] of [['private', 10], ['group', 20]]) {
        const entry = Array.isArray(data) ? data.find((item) => Number(item?.type) === type) : null;
        const key = normalizeRkey(entry?.rkey ?? data?.[scope + '_rkey'] ?? data?.[scope + '_key']);
        if (!key) continue;
        const start = Number(entry?.create_time);
        const ttl = Number(entry?.ttl);
        const expiry = Number(data?.expired_time);
        const expiresAt = start > 0 && ttl > 0 ? (start + ttl) * 1000 : expiry < 1e12 ? expiry * 1000 : expiry;
        if (Number.isSafeInteger(expiresAt) && expiresAt > 0) {
          if (expiresAt <= now) continue;
          keys[scope] = { key, until: Math.min(now + 300000, expiresAt - 60000) };
        } else keys[scope] = { key, until: now + 60000 };
      }
      this.#rkeys = keys;
      return this.#rkeys;
    });
    this.#rkeyRequests.set(signal, request);
    try { return await request; } finally { this.#rkeyRequests.delete(signal); }
  }

  async downloadImage(part, action, signal, scope) {
    if (part.localPath) {
      try {
        const body = await withImageDownload(signal, async () => {
          const path = safeLocalImagePath(this.dataDir, part.localPath);
          if (path) return readFile(path, { signal });
        });
        if (body?.length && body.length <= maxLocalImageBytes && kindOfImage(body)) return { body };
      } catch { signal.throwIfAborted(); }
    }
    const tried = new Set();
    let failure = '未取得图片地址';
    const attempt = async (url) => {
      signal.throwIfAborted();
      if (!url || tried.has(url)) return;
      tried.add(url);
      try {
        return await withImageDownload(signal, () => this.download(url, {
          maxBytes: maxImageBytes, signal,
          accept: (type) => ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'application/octet-stream'].includes(type),
        }));
      } catch (error) {
        signal.throwIfAborted();
        failure = imageFailure(error, signal);
      }
    };
    const resolveFile = async (refresh) => {
      signal.throwIfAborted();
      try {
        const image = await action('get_image', { file: part.file, ...(refresh ? { download: false } : {}) });
        return normalizeLink(image?.url || image?.file);
      } catch { signal.throwIfAborted(); }
    };
    const canResolve = action && part.file;
    const url = part.url || (canResolve && await resolveFile(false));
    const initial = await attempt(url);
    if (initial) return initial;

    const parsed = webUrl(url);
    if (action && (scope === 'group' || scope === 'private') && parsed?.protocol === 'https:'
        && /^(?:[a-z0-9-]+\.)?nt\.qq\.com\.cn$/iu.test(parsed.hostname)) {
      const original = parsed.searchParams.get('rkey');
      const cached = this.#rkeys?.[scope]?.until > Date.now() ? this.#rkeys[scope].key : '';
      const retry = (key) => {
        parsed.searchParams.set('rkey', key);
        return attempt(parsed.href);
      };
      if (cached && cached !== original) {
        const result = await retry(cached);
        if (result) return result;
      }
      signal.throwIfAborted();
      const keys = await this.#refreshRkeys(action, signal).catch(() => null);
      signal.throwIfAborted();
      const fresh = keys?.[scope]?.key;
      if (fresh && fresh !== original) {
        const result = await retry(fresh);
        if (result) return result;
      }
    }
    if (part.url && canResolve) {
      const result = await attempt(await resolveFile(true));
      if (result) return result;
    }
    throw new Error(failure);
  }

  async saveImage(part, action, signal, leased, scope) {
    signal.throwIfAborted();
    const download = await this.downloadImage(part, action, signal, scope);
    signal.throwIfAborted();
    const kind = kindOfImage(download.body);
    if (!kind) throw new Error('图片格式不受支持');
    this.dir = mediaDirectory(this.dataDir);
    const file = join(this.dir, randomUUID() + '.' + kind);
    const protect = (path) => { this.protectedPaths.add(path); leased.add(path); };
    protect(file);
    try { await writeFile(file, download.body, { flag: 'wx', signal }); } catch (error) {
      if (error.code !== 'EEXIST') await unlink(file).catch(() => {});
      throw error;
    }
    const tiles = await this.slice(file, { signal, protect });
    const animatedGif = kind === 'gif' && tiles.length > 1;
    return { original: file, ...(part._origin ? { origin: part._origin } : {}), views: tiles.map((path, index) => ({
      path, ...(animatedGif ? { gifFrame: index + 1, gifFrames: tiles.length }
        : tiles.length > 1 ? { tile: index + 1, tiles: tiles.length } : { file: basename(path) }),
    })) };
  }

  async saveReadableFile(chatKey, part, action, signal, leased) {
    signal.throwIfAborted();
    const ext = extname(part.name || '').toLowerCase();
    const kind = docFileExts.has(ext) ? 'document' : sheetFileExts.has(ext) ? 'spreadsheet' : textFileExts.has(ext) ? 'text' : '';
    if (!kind) throw Object.assign(new Error('文件类型不支持直接阅读'), { reason: `暂不支持直接阅读 ${ext || '该类型'} 文件` });
    if (part.size && part.size > maxReadFileBytes) throw Object.assign(new Error('文件过大'), { reason: '文件超过 20MB 上限' });
    const resolveFreshUrl = async () => {
      if (!action || !part.fileId) return '';
      const [scope, id] = chatKey.split(':');
      const numericId = Number.isSafeInteger(Number(id)) ? Number(id) : id;
      try {
        const res = scope === 'group'
          ? await action('get_group_file_url', { group_id: numericId, file_id: part.fileId })
          : await action('get_private_file_url', { user_id: numericId, file_id: part.fileId, file_hash: part.fileHash || '' });
        return normalizeLink(res?.url);
      } catch {
        signal.throwIfAborted();
        return '';
      }
    };
    const tryDownload = async (url) => {
      if (!url) return null;
      try {
        return await withVideoDownload(signal, () => this.download(url, {
          maxBytes: maxReadFileBytes, signal,
          accept: (type) => !type || type === 'application/octet-stream' || type.startsWith('text/')
            || /^application\/(?:pdf|json|xml|javascript|vnd\.|msword|rtf)/iu.test(type),
        }));
      } catch (error) {
        signal.throwIfAborted();
        return null;
      }
    };
    let downloaded = await tryDownload(part.url);
    if (!downloaded && part.fileId) {
      const freshUrl = await resolveFreshUrl();
      if (freshUrl && freshUrl !== part.url) downloaded = await tryDownload(freshUrl);
    }
    if (!downloaded?.body?.length) throw Object.assign(new Error('文件下载失败'), { reason: '文件下载失败或链接已失效' });
    const bytes = downloaded.body;
    if (ext === '.pdf' && bytes.subarray(0, 5).toString('ascii') !== '%PDF-') {
      throw Object.assign(new Error('PDF 文件格式无效'), { reason: 'PDF 文件格式无效' });
    }
    if (zipDocExts.has(ext) && !bytes.subarray(0, 4).equals(Buffer.from('504b0304', 'hex'))) {
      throw Object.assign(new Error('文档压缩容器格式无效'), { reason: '文档格式无效' });
    }
    if (kind === 'text' && bytes.subarray(0, 4096).includes(0)) {
      throw Object.assign(new Error('文本文件包含二进制内容'), { reason: '文件不是纯文本' });
    }
    this.dir = mediaDirectory(this.dataDir);
    const file = join(this.dir, randomUUID() + ext);
    this.protectedPaths.add(file);
    leased.add(file);
    try { await writeFile(file, bytes, { flag: 'wx', signal }); } catch (error) {
      if (error.code !== 'EEXIST') await unlink(file).catch(() => {});
      throw error;
    }
    let lines;
    if (kind === 'text') {
      lines = 1;
      for (let i = 0; i < bytes.length; i++) if (bytes[i] === 10) lines++;
    }
    return { path: file, name: part.name || basename(file), size: bytes.length, kind, ...(lines ? { lines } : {}) };
  }

  async #downloadNtBinary(url, action, signal, scope, { maxBytes, accept, limiterFn }) {
    const tried = new Set();
    let failure = '未取得媒体地址';
    const attempt = async (target) => {
      signal.throwIfAborted();
      if (!target || tried.has(target)) return null;
      tried.add(target);
      try {
        return await limiterFn(signal, () => this.download(target, { maxBytes, signal, accept }));
      } catch (error) {
        signal.throwIfAborted();
        failure = imageFailure(error, signal);
        return null;
      }
    };
    const initial = await attempt(url);
    if (initial) return initial;
    const parsed = webUrl(url);
    if (action && (scope === 'group' || scope === 'private') && parsed?.protocol === 'https:'
        && /^(?:[a-z0-9-]+\.)?nt\.qq\.com\.cn$/iu.test(parsed.hostname)) {
      const original = parsed.searchParams.get('rkey');
      const cached = this.#rkeys?.[scope]?.until > Date.now() ? this.#rkeys[scope].key : '';
      const retry = (key) => {
        parsed.searchParams.set('rkey', key);
        return attempt(parsed.href);
      };
      if (cached && cached !== original) {
        const result = await retry(cached);
        if (result) return result;
      }
      signal.throwIfAborted();
      const keys = await this.#refreshRkeys(action, signal).catch(() => null);
      signal.throwIfAborted();
      const fresh = keys?.[scope]?.key;
      if (fresh && fresh !== original) {
        const result = await retry(fresh);
        if (result) return result;
      }
    }
    throw new Error(failure);
  }

  async saveAudio(part, action, signal, leased, scope) {
    signal.throwIfAborted();
    this.dir = mediaDirectory(this.dataDir);
    const protect = (path) => { this.protectedPaths.add(path); leased.add(path); };
    let bytes;
    let url = part.url;
    if (action && part.file) {
      try {
        const rec = await action('get_record', { file: part.file, out_format: 'mp3' });
        if (typeof rec?.base64 === 'string' && rec.base64.length <= Math.ceil(maxAudioBytes / 3) * 4) {
          const decoded = Buffer.from(rec.base64, 'base64');
          if (decoded.length > 0 && decoded.length <= maxAudioBytes && kindOfAudio(decoded)) bytes = decoded;
        }
        if (!bytes && !url) url = normalizeLink(rec?.url || rec?.file);
      } catch { signal.throwIfAborted(); }
    }
    if (bytes) {
      const kind = kindOfAudio(bytes);
      const file = join(this.dir, randomUUID() + '.' + kind);
      protect(file);
      await writeFile(file, bytes, { flag: 'wx', signal });
      const info = await this.probeMedia(file, { signal });
      return { path: file, format: kind, ...(info.durationSec ? { durationSec: info.durationSec } : {}) };
    }
    if (url) {
      try {
        const downloaded = await this.#downloadNtBinary(url, action, signal, scope, {
          maxBytes: maxAudioBytes, limiterFn: withImageDownload,
          accept: (type) => ['', 'application/octet-stream', 'audio/mpeg', 'audio/mp3', 'audio/wav', 'audio/x-wav',
            'audio/ogg', 'audio/mp4', 'audio/x-m4a', 'audio/flac', 'audio/amr'].includes(type),
        });
        const kind = kindOfAudio(downloaded.body);
        if (kind) {
          const file = join(this.dir, randomUUID() + '.' + kind);
          protect(file);
          await writeFile(file, downloaded.body, { flag: 'wx', signal });
          const info = await this.probeMedia(file, { signal });
          return { path: file, format: kind, ...(info.durationSec ? { durationSec: info.durationSec } : {}) };
        }
        const rawTmp = join(this.dir, randomUUID() + '.raw');
        const mp3Out = join(this.dir, randomUUID() + '.mp3');
        protect(mp3Out);
        try {
          await writeFile(rawTmp, downloaded.body, { flag: 'wx', signal });
          await this.transcodeAudio(rawTmp, mp3Out, { signal });
          const info = await this.probeMedia(mp3Out, { signal });
          return { path: mp3Out, format: 'mp3', ...(info.durationSec ? { durationSec: info.durationSec } : {}) };
        } catch (error) {
          await unlink(mp3Out).catch(() => {});
          throw error;
        } finally {
          await unlink(rawTmp).catch(() => {});
        }
      } catch { signal.throwIfAborted(); }
    }
    if (action && part.msgId) {
      try {
        const ptt = await action('get_record_text', { message_id: Number(part.msgId) });
        const text = clean(ptt?.text, 1000);
        if (text) return { transcript: text };
      } catch { signal.throwIfAborted(); }
    }
    throw new Error('语音格式不受支持或无法下载');
  }

  async saveVideo(part, action, signal, leased, scope, mode = 'frames') {
    signal.throwIfAborted();
    if (!part.url) throw new Error('未取得视频地址');
    const downloaded = await this.#downloadNtBinary(part.url, action, signal, scope, {
      maxBytes: maxVideoBytes, limiterFn: withVideoDownload,
      accept: (type) => ['', 'application/octet-stream', 'video/mp4', 'video/webm', 'video/quicktime'].includes(type),
    });
    signal.throwIfAborted();
    const kind = kindOfVideo(downloaded.body);
    if (!kind) throw new Error('视频格式不受支持');
    this.dir = mediaDirectory(this.dataDir);
    const protect = (path) => { this.protectedPaths.add(path); leased.add(path); };
    const file = join(this.dir, randomUUID() + '.' + kind);
    protect(file);
    try { await writeFile(file, downloaded.body, { flag: 'wx', signal }); } catch (error) {
      if (error.code !== 'EEXIST') await unlink(file).catch(() => {});
      throw error;
    }
    const info = await this.probeMedia(file, { signal });
    if (mode === 'audio') {
      try {
        if (info.hasAudio === false) {
          return { mode: 'audio', noAudio: true, durationSec: info.durationSec };
        }
        const mp3Out = join(this.dir, randomUUID() + '.mp3');
        protect(mp3Out);
        try {
          await this.transcodeAudio(file, mp3Out, { signal, maxDurationSec: 300 });
          const audioInfo = await this.probeMedia(mp3Out, { signal });
          return {
            mode: 'audio', path: mp3Out, format: 'mp3', fromVideo: true,
            durationSec: audioInfo.durationSec ?? info.durationSec,
          };
        } catch (error) {
          this.protectedPaths.delete(mp3Out);
          leased.delete(mp3Out);
          await unlink(mp3Out).catch(() => {});
          throw error;
        }
      } finally {
        this.protectedPaths.delete(file);
        leased.delete(file);
        await unlink(file).catch(() => {});
      }
    }
    const tooLong = info.durationSec !== null && info.durationSec > maxFullVideoSec;
    if (mode === 'full' && !tooLong) {
      return { mode: 'full', path: file, durationSec: info.durationSec, hasAudio: info.hasAudio };
    }
    try {
      const frames = await this.extractFrames(file, info.durationSec, { signal, protect });
      if (!frames.length) throw new Error('视频抽帧失败');
      return { mode: 'frames', durationSec: info.durationSec, frames, downgraded: mode === 'full' && tooLong };
    } finally {
      this.protectedPaths.delete(file);
      leased.delete(file);
      await unlink(file).catch(() => {});
    }
  }

  stop() { this.abort.abort(); this.#rkeys = null; }
}
