import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { mkdir, readdir, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { downloadPublic, webUrl } from './media-download.js';
import { kindOfImage, withImageDownload } from './media.js';

const browser = { 'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
  'Accept-Language': 'zh-CN,zh;q=0.9' };
const pixiv = 'https://www.pixiv.net/';
const danbooru = 'https://danbooru.donmai.us/';
const bot = { 'User-Agent': 'HakimiBot/1.0' };
const outputName = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.(?:jpg|png|webp|gif)$/u;
const urls = (values) => [...new Set(values.map((value) => webUrl(value)?.href).filter(Boolean))];
const urlKey = (url) => 'url:' + createHash('sha256').update(url).digest('hex');
const originKey = (chatKey, msgId) => chatKey + '\0' + msgId;

function label(value, max) {
  return typeof value === 'string' ? Array.from(value.replace(/[\p{Cc}\p{Cf}\u2028\u2029\[\]［］]/gu, ' ').trim())
    .slice(0, max).join('').toWellFormed() : '';
}

function numericId(value) {
  return (typeof value === 'string' || Number.isSafeInteger(value)) && /^[1-9]\d{0,19}$/u.test(value) ? String(value) : '';
}

function metadata(entry) {
  const pageCount = Number.isSafeInteger(entry.pageCount) && entry.pageCount > 0 ? entry.pageCount : 1;
  const pageIndex = Number.isSafeInteger(entry.pageIndex) && entry.pageIndex >= 0 && entry.pageIndex < pageCount ? entry.pageIndex : 0;
  return { title: label(entry.title, 120), author: label(entry.author, 80), authorId: numericId(entry.authorId),
    pageIndex, pageCount, sourceUrl: webUrl(entry.sourceUrl)?.href ?? '' };
}

function validImageUrl(value) {
  const url = webUrl(value);
  return url && /\.(?:jpe?g|png|webp|gif)$/iu.test(url.pathname) ? url.href : '';
}

function imageHeaders(source) {
  if (source === 'pixiv') return { ...browser, Referer: pixiv };
  return source === 'danbooru' ? bot : browser;
}

async function readText(url, options) {
  const { body } = await downloadPublic(url, { ...options, maxBytes: 4 * 1024 * 1024 });
  return body.toString('utf8');
}

async function readJson(url, options) {
  return JSON.parse(await readText(url, options));
}

function bingUrls(html) {
  const entities = { quot: '"', amp: '&', lt: '<', gt: '>', apos: "'" };
  const decoded = html.replace(/&(quot|amp|lt|gt|apos|#\d{1,7}|#x[\da-f]{1,6});/giu, (_, name) => {
    if (!name.startsWith('#')) return entities[name.toLowerCase()];
    const n = Number(name.slice(1).replace(/^x/iu, '0x'));
    return n <= 0x10ffff ? String.fromCodePoint(n) : '';
  });
  const found = [];
  for (const match of decoded.matchAll(/\bmurl"\s*:\s*("(?:[^"\\]|\\.)*")/giu)) {
    try { found.push(JSON.parse(match[1])); } catch { continue; }
    if (found.length === 24) break;
  }
  return urls(found);
}

function bookmarkTier(tags) {
  let highest = 0;
  for (const tag of Array.isArray(tags) ? tags : []) {
    if (typeof tag !== 'string') continue;
    for (const match of tag.matchAll(/(\d+)users入り/giu)) highest = Math.max(highest, Number(match[1]));
  }
  return highest;
}

function sources({ source, query }) {
  if (source === 'bing') return ['bing'];
  if (source === 'pixiv' || source === 'danbooru') return [source, 'bing'];
  return /^[\x20-\x7e]+$/u.test(query) ? ['pixiv', 'danbooru', 'bing'] : ['pixiv', 'bing'];
}

export class ImageSearcher {
  constructor(settings, dataDir, { download = downloadPublic, fetchJson = readJson, fetchText = readText,
    maxImageBytes = 20 * 1024 * 1024, now = Date.now, log = console } = {}) {
    Object.assign(this, { settings, dataDir, download, fetchJson, fetchText, maxImageBytes, now, log });
    this.jobs = [];
    this.hourly = new Map();
    this.recent = new Map();
    this.pinned = new Set();
    this.shutdown = new AbortController();
    this.stats = { ok: 0, failed: 0, bySource: { pixiv: 0, danbooru: 0, bing: 0 } };
    this.origins = new Map();
    this.originWrite = Promise.resolve();
    this.loadOrigins();
  }

  loadOrigins() {
    try {
      const path = join(this.dataDir, 'searched-images', 'origins.json');
      const info = lstatSync(path);
      if (!info.isFile() || info.size > 3 * 1024 * 1024
        || relative(realpathSync(path), join(realpathSync(this.dataDir), 'searched-images', 'origins.json'))) return;
      const entries = JSON.parse(readFileSync(path, 'utf8'));
      if (Array.isArray(entries)) for (const entry of entries) this.remember(entry);
    } catch (error) {
      if (error.code !== 'ENOENT') this.log.warn('搜图来源记录读取失败，已忽略');
    }
  }

  remember(entry) {
    if (!entry || typeof entry.chatKey !== 'string' || !entry.chatKey.trim() || entry.chatKey.includes('\0')
      || !['pixiv', 'danbooru', 'bing'].includes(entry.source)) return false;
    const { chatKey, source } = entry;
    const msgId = Number.isSafeInteger(entry.msgId) ? String(entry.msgId) : entry.msgId;
    const originalUrl = webUrl(entry.originalUrl)?.href;
    if (!originalUrl || typeof msgId !== 'string' || !/^-?\d{1,20}$/u.test(msgId) || !/[1-9]/u.test(msgId)) return false;
    const sentUrl = webUrl(entry.sentUrl)?.href ?? '';
    const id = originKey(chatKey, msgId);
    this.origins.delete(id);
    this.origins.set(id, {
      chatKey, msgId, source, originalUrl, sentUrl, ...metadata(entry),
      isOriginal: entry.isOriginal === true || sentUrl === originalUrl,
      key: typeof entry.key === 'string' && entry.key ? entry.key : urlKey(originalUrl),
      query: typeof entry.query === 'string' ? entry.query : '',
      ts: Number.isFinite(entry.ts) ? entry.ts : this.now(),
    });
    if (this.origins.size > 120) this.origins.delete(this.origins.keys().next().value);
    return true;
  }

  recordSent(chatKey, msgId, image, query) {
    if (!this.remember({ ...image, chatKey, msgId, query, ts: this.now() })) return;
    // Publish to lookups immediately, but serialize disk writes so an old snapshot cannot win.
    this.originWrite = this.originWrite.then(async () => {
      const dir = await this.directory();
      const tmp = join(dir, randomUUID() + '.tmp');
      try {
        await writeFile(tmp, JSON.stringify([...this.origins.values()]), { flag: 'wx', mode: 0o600 });
        await rename(tmp, join(dir, 'origins.json'));
      } catch (error) {
        if (error.code !== 'EEXIST') await unlink(tmp).catch(() => {});
        throw error;
      }
    }).catch(() => this.log.warn('搜图来源记录保存失败'));
    return this.originWrite;
  }

  lookup(chatKey, msgId) {
    const entry = this.origins.get(originKey(chatKey, msgId));
    if (!entry) return null;
    const { source, key, query, originalUrl, sentUrl, isOriginal } = entry;
    return { source, key, query, originalUrl, sentUrl, isOriginal, ...metadata(entry) };
  }

  health() {
    return { ...this.stats, bySource: { ...this.stats.bySource }, queued: this.jobs.length, active: this.running ? 1 : 0 };
  }

  enqueue(chatKey, spec, options) {
    if (!spec?.query) return null;
    return this.schedule(chatKey, { source: 'auto', ...spec }, null, options);
  }

  enqueueOriginal(chatKey, msgId, options) {
    const origin = this.lookup(chatKey, msgId);
    if (!origin?.originalUrl || origin.isOriginal) return null;
    return this.schedule(chatKey, null, origin, options);
  }

  enqueuePage(chatKey, msgId, targetPage, { quality = 'hd', ...options } = {}) {
    const origin = this.lookup(chatKey, msgId);
    const id = /^pixiv:([1-9]\d{0,19})$/u.exec(origin?.key)?.[1];
    if (!id || origin.source !== 'pixiv' || origin.pageCount <= 1) return null;
    // Numeric requests use the page number as displayed to the user.
    const index = targetPage === 'next' ? origin.pageIndex + 1 : targetPage === 'prev' ? origin.pageIndex - 1
      : numericId(targetPage) ? Number(targetPage) - 1 : -1;
    if (!Number.isSafeInteger(index) || index < 0 || index >= origin.pageCount) return null;
    return this.schedule(chatKey, { page: { id, index }, quality }, origin, options);
  }

  enqueueArtist(chatKey, msgId, { count = 2, quality = 'hd', ...options } = {}) {
    const artist = this.lookup(chatKey, msgId);
    if (!artist || !Number.isInteger(count) || count < 1) return null;
    const query = artist.source === 'pixiv' ? artist.authorId
      : artist.source === 'danbooru' ? artist.author.split(/\s/u)[0] : '';
    if (!query || /^[-~]|[:*]/u.test(query)) return null;
    return this.schedule(chatKey, { artist, source: artist.source, query, count, quality }, null, options);
  }

  schedule(chatKey, spec, origin, { signal: parent, deliver } = {}) {
    if (!this.settings.enabled || this.shutdown.signal.aborted || parent?.aborted
      || typeof deliver !== 'function' || (this.running && this.jobs.length >= this.settings.maxQueued)) return null;
    const now = this.now();
    for (const [key, times] of this.hourly) {
      const current = times.filter((ts) => now - ts < 3600000);
      if (current.length) this.hourly.set(key, current);
      else this.hourly.delete(key);
    }
    const times = this.hourly.get(chatKey) ?? [];
    if (times.length >= this.settings.maxPerHourPerChat) return null;
    this.hourly.set(chatKey, [...times, now]);
    const signal = parent ? AbortSignal.any([parent, this.shutdown.signal]) : this.shutdown.signal;
    const { promise, resolve } = Promise.withResolvers();
    const job = { chatKey, spec, origin, deliver, signal, resolve };
    job.cancel = () => {
      const index = this.jobs.indexOf(job);
      if (index >= 0) this.jobs.splice(index, 1);
      resolve(null);
    };
    signal.addEventListener('abort', job.cancel, { once: true });
    this.jobs.push(job);
    this.next();
    return promise;
  }

  next() {
    if (this.running || !this.jobs.length || this.shutdown.signal.aborted) return;
    const job = this.jobs.shift();
    job.signal.removeEventListener('abort', job.cancel);
    this.running = this.run(job).catch(() => {
      if (!job.signal.aborted) this.log.warn('搜图任务失败');
      return { found: 0, sent: 0 };
    }).then((result) => {
      if (result.sent) this.stats.ok++;
      else if (!job.signal.aborted) this.stats.failed++;
      this.running = null;
      job.resolve(job.signal.aborted ? null : result);
      this.next();
    });
  }

  async stop() {
    this.shutdown.abort();
    await this.running;
    await this.originWrite;
  }

  async pixivPage(id, item, index, quality, signal) {
    signal.throwIfAborted();
    const pages = await this.fetchJson(pixiv + 'ajax/illust/' + id + '/pages', { signal, headers: browser, timeoutMs: 10000 });
    const page = Array.isArray(pages?.body) && pages.body[index]?.urls;
    if (!page) return null;
    const originalUrl = webUrl(page.original)?.href ?? '';
    const variants = quality === 'original' ? urls([originalUrl, page.regular, page.small])
      : urls([page.regular, originalUrl, page.small]);
    return { key: 'pixiv:' + id, variants, originalUrl, headers: imageHeaders('pixiv'),
      ...metadata({ title: item.title, author: item.userName ?? item.author, authorId: item.userId ?? item.authorId,
        pageIndex: index, pageCount: Math.max(pages.body.length, Number.isSafeInteger(item.pageCount) ? item.pageCount : 1),
        sourceUrl: pixiv + 'artworks/' + id }) };
  }

  async *pixivArtist(artist, count, seen, signal, quality) {
    const options = { signal, headers: browser, timeoutMs: 10000 };
    const profile = await this.fetchJson(pixiv + 'ajax/user/' + artist.authorId + '/profile/all', options);
    const ids = Object.keys(profile?.body?.illusts ?? {}).filter((id) => numericId(id) && !seen.has('pixiv:' + id))
      .sort((a, b) => b.length - a.length || b.localeCompare(a)).slice(0, count + 3);
    for (const id of ids) {
      signal.throwIfAborted();
      try {
        // profile/all is only an ID list. Check authorship and restrictions before fetching files.
        const { body } = await this.fetchJson(pixiv + 'ajax/illust/' + id, options);
        if (!body || numericId(body.userId) !== artist.authorId || ![0, '0'].includes(body.xRestrict)) continue;
        const page = await this.pixivPage(id, body, 0, quality, signal);
        if (page) yield page;
      } catch { signal.throwIfAborted(); }
    }
  }

  async *candidates(source, query, count, seen, signal, quality = 'hd', artist) {
    if (artist && source === 'pixiv') {
      yield* this.pixivArtist(artist, count, seen, signal, quality);
      return;
    }
    const q = encodeURIComponent(query);
    const options = { signal, headers: browser, timeoutMs: 10000 };
    if (source === 'pixiv') {
      const tiers = /users入り/iu.test(query) ? [query] : [
        query + ' (10000users入り OR 5000users入り OR 1000users入り)',
        query + ' (500users入り OR 100users入り)',
        query,
      ];
      let remaining = count + 3;
      const tried = new Set();
      for (const tier of tiers) {
        signal.throwIfAborted();
        if (remaining === 0) break;
        const word = encodeURIComponent(tier);
        let result;
        try {
          result = await this.fetchJson(pixiv + 'ajax/search/artworks/' + word
            + '?word=' + word + '&order=date_d&mode=all&p=1&s_mode=s_tag&type=all', options);
        } catch { signal.throwIfAborted(); continue; }
        const items = result?.body?.illustManga?.data;
        if (!Array.isArray(items)) continue;
        const ranked = items.filter((item) => numericId(item?.id)
          && !item.isAdContainer && Number(item.xRestrict || 0) === 0
          && !seen.has('pixiv:' + item.id) && !tried.has('pixiv:' + item.id))
          .map((item) => ({ item, bookmarks: bookmarkTier(item.tags) }))
          .sort((a, b) => b.bookmarks - a.bookmarks);
        for (const { item } of ranked) {
          const { id } = item;
          signal.throwIfAborted();
          if (remaining === 0) return;
          const key = 'pixiv:' + id;
          if (tried.has(key)) continue;
          tried.add(key);
          remaining--;
          try {
            const page = await this.pixivPage(id, item, 0, quality, signal);
            if (page) yield page;
          } catch { signal.throwIfAborted(); }
        }
      }
    } else if (source === 'danbooru') {
      options.headers = bot;
      let tag = query.trim().replace(/\s+/gu, '_');
      if (!artist && !/^[a-z0-9]+_[a-z0-9_():.-]+$/iu.test(query)) {
        try {
          const tags = await this.fetchJson(danbooru + 'autocomplete.json?search[query]=' + q
            + '&search[type]=tag_query&limit=5', options);
          const ranks = [4, 3, 0];
          const rank = (tag) => ranks.indexOf(Number(tag.category));
          const best = tags.filter((t) => typeof t?.value === 'string' && t.value && rank(t) >= 0 && !/\s/u.test(t.value))
            .sort((a, b) => rank(a) - rank(b) || Number(b.post_count || 0) - Number(a.post_count || 0))[0];
          tag = best?.value ?? tag;
        } catch { signal.throwIfAborted(); }
      }
      signal.throwIfAborted();
      const fetchPosts = (order) => this.fetchJson(danbooru + 'posts.json?tags='
        + encodeURIComponent(tag + ' -rating:explicit' + order) + '&limit=25', options);
      let posts;
      try { posts = await fetchPosts(' order:score'); }
      catch { signal.throwIfAborted(); }
      if (!Array.isArray(posts) || !posts.length) {
        signal.throwIfAborted();
        posts = await fetchPosts('');
      }
      if (!Array.isArray(posts)) return;
      for (const post of posts.filter((p) => p && p.rating !== 'e' && p.rating !== 'explicit')
        .sort((a, b) => Number(b.score || 0) - Number(a.score || 0)).slice(0, 25)) {
        const originalUrl = validImageUrl(post.file_url);
        const sample = validImageUrl(post.large_file_url);
        const variants = quality === 'original' ? urls([originalUrl, sample]) : urls([sample, originalUrl]);
        const id = numericId(post.id);
        const author = label(post.tag_string_artist, 80);
        if (artist && !author.split(/\s+/u).includes(tag)) continue;
        if (variants.length) yield { key: id ? 'danbooru:' + id : urlKey(variants[0]), variants, originalUrl, headers: bot,
          author, sourceUrl: id ? danbooru + 'posts/' + id : '' };
      }
    } else {
      const html = await this.fetchText('https://www.bing.com/images/async?q=' + q + '&first=1&count=24&adlt=moderate', options);
      for (const url of bingUrls(html)) yield { key: urlKey(url), variants: [url], originalUrl: url, headers: browser };
    }
  }

  async acquire({ key, variants, headers, originalUrl, ...details }, seen, signal, timeoutMs = 10000) {
    if (seen.has(key) || variants.some((url) => seen.has(urlKey(url)))) return;
    for (const url of variants) {
      signal.throwIfAborted();
      let bytes;
      try {
        const result = await withImageDownload(signal, () => this.download(url, {
          signal, headers, timeoutMs, maxBytes: this.maxImageBytes,
          accept: (type) => ['', 'image/png', 'image/jpeg', 'image/gif', 'image/webp', 'application/octet-stream'].includes(type),
        }));
        bytes = Buffer.isBuffer(result) ? result : result.body;
      } catch { continue; }
      signal.throwIfAborted();
      if (!Buffer.isBuffer(bytes) || bytes.length < 4096 || bytes.length > this.maxImageBytes) continue;
      const kind = kindOfImage(bytes);
      if (!kind) continue;
      const md5 = createHash('md5').update(bytes).digest('hex');
      if (seen.has('md5:' + md5)) return;
      const image = await this.save(bytes, kind, signal);
      return { ...image, ...metadata(details), md5, key, keys: [key, urlKey(url), 'md5:' + md5],
        sentUrl: url, originalUrl: originalUrl || url, isOriginal: !originalUrl || originalUrl === url };
    }
  }

  async collect(spec, recent, budget, images) {
    const count = Math.max(1, Math.min(4, this.settings.maxCountPerTurn, spec.count ?? 2));
    const seen = new Set(recent);
    for (const source of spec.artist ? [spec.source] : sources(spec)) {
      if (budget.aborted || (spec.source !== 'auto' && images.length)) break;
      try {
        for await (const candidate of this.candidates(source, spec.query, count, seen, budget, spec.quality, spec.artist)) {
          budget.throwIfAborted();
          const image = await this.acquire(candidate, seen, budget);
          if (!image) continue;
          images.push({ ...image, source });
          for (const key of image.keys) seen.add(key);
          if (images.length >= count) return;
        }
      } catch {
        if (!budget.aborted) this.log.warn('搜图来源不可用 ' + source);
      }
    }
  }

  async run({ chatKey, spec, origin, deliver, signal }) {
    // The search deadline applies only to acquisition. QQ uploads have their own deadline.
    const budget = AbortSignal.any([signal, AbortSignal.timeout(this.settings.timeoutMs)]);
    const recent = this.recent.get(chatKey) ?? new Set();
    const images = [];
    let sent = 0;
    try {
      if (origin) {
        // A specific page or original must not fall back to unrelated search results.
        const { source, originalUrl, query } = origin;
        const candidate = spec?.page
          ? await this.pixivPage(spec.page.id, origin, spec.page.index, spec.quality, budget)
          : { ...origin, variants: [originalUrl], headers: imageHeaders(source) };
        const image = candidate && await this.acquire(candidate, new Set(), budget, Math.min(20000, this.settings.timeoutMs));
        if (image) images.push({ ...image, source, query });
      } else {
        const seen = new Set(recent);
        if (spec.artist) {
          seen.add(spec.artist.key);
          for (const row of this.origins.values()) if (row.chatKey === chatKey) seen.add(row.key);
        }
        await this.collect(spec, seen, budget, images);
      }
      for (const image of images) {
        if (signal.aborted) break;
        try {
          if (!await deliver(image, signal)) continue;
          sent++;
          image.sent = true;
          this.stats.bySource[image.source]++;
          for (const key of image.keys) recent.add(key);
          while (recent.size > 100) recent.delete(recent.values().next().value);
          this.recent.delete(chatKey);
          this.recent.set(chatKey, recent);
          if (this.recent.size > 200) this.recent.delete(this.recent.keys().next().value);
        } catch {
          if (!signal.aborted) this.log.warn('搜图发送失败');
          break; // An upload timeout may already have delivered the image.
        }
      }
      return { found: images.length, sent };
    } finally {
      for (const image of images) await image.release(image.sent);
      if (images.length) await this.prune().catch(() => this.log.warn('搜图目录清理失败'));
    }
  }

  async directory() {
    const dir = join(this.dataDir, 'searched-images');
    await mkdir(dir, { recursive: true });
    const canonical = await realpath(dir);
    if (relative(canonical, join(await realpath(this.dataDir), 'searched-images'))) throw new Error('搜图目录路径无效');
    return canonical;
  }

  async save(bytes, kind, signal) {
    const path = join(await this.directory(), randomUUID() + '.' + kind);
    try { await writeFile(path, bytes, { flag: 'wx', signal }); }
    catch (error) {
      if (error.code !== 'EEXIST') await unlink(path).catch(() => {});
      throw error;
    }
    this.pinned.add(path);
    return {
      path,
      exists: () => {
        try {
          const info = lstatSync(path);
          return this.pinned.has(path) && info.isFile() && info.nlink === 1 && !relative(path, realpathSync(path));
        } catch { return false; }
      },
      release: async (keep) => {
        if (this.pinned.delete(path) && !keep) await unlink(path).catch(() => {});
      },
    };
  }

  async prune() {
    const dir = await this.directory();
    const files = [];
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !outputName.test(entry.name)) continue;
      const path = join(dir, entry.name);
      const info = await stat(path);
      files.push({ path, time: info.mtimeMs });
    }
    files.sort((a, b) => b.time - a.time);
    for (const { path } of files.slice(this.settings.keepFiles)) {
      if (!this.pinned.has(path)) await unlink(path);
    }
  }
}
