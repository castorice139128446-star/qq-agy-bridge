import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join, relative, resolve } from 'node:path';
import { kindOfImage, maxImageBytes } from './media.js';
import { outsideCode, stripReplyDirectives as stripStickerDirectives } from './directives.js';
import { atomicWrite } from './memory/manager.js';
import { tokenize } from './memory/store.js';

const idPattern = /^(?:[a-f0-9]{8}|[a-f0-9]{32}|s\d{2,6})$/iu;
const handlePattern = /^img[1-9]\d*$/u;
const digestPattern = /^[a-f0-9]{32}$/u;
const filePattern = /^([a-f0-9]{32})\.(png|jpe?g|gif|webp)$/u;
const chatPattern = /^(?:group|private):[1-9]\d{0,19}$/u;
const digest = (bytes) => createHash('md5').update(bytes).digest('hex');

function shortText(value, max) {
  return typeof value === 'string'
    ? Array.from(value.replace(/[\s\x00-\x1f\x7f]+/gu, ' ').trim().toWellFormed()).slice(0, max).join('')
    : '';
}

function normalizedTags(tags) {
  return [...new Set(tags.map((tag) => shortText(tag, 24)).filter(Boolean))].slice(0, 6);
}

export { stripStickerDirectives };

export function parseStickerReply(text) {
  const collections = [];
  let sendId = '';
  let sendBeforeText = false;
  let hasText = false;
  if (typeof text !== 'string') return { text: '', collections, sendId, sendBeforeText };
  for (const line of outsideCode(text).split(/\r?\n/u)) {
    const collect = /^\s*\[\[COLLECT_STICKER:\s*(img[1-9]\d*)\s*\|\s*([^|\[\]]+)\|\s*([^|\[\]]*)\]\]\s*$/iu.exec(line);
    if (collect) {
      const desc = shortText(collect[2], 60);
      if (desc) collections.push({ handle: collect[1].toLowerCase(), desc, tags: normalizedTags(collect[3].split(/[,，]/u)) });
    }
    const send = /^\s*\[\[SEND_STICKER:\s*([a-z\d]+)\s*\]\]\s*$/iu.exec(line);
    if (!sendId && send && (idPattern.test(send[1]) || handlePattern.test(send[1].toLowerCase()))) {
      sendId = send[1].toLowerCase();
      sendBeforeText = !hasText;
    }
    if (!sendId && !hasText && stripStickerDirectives(line).trim()) hasText = true;
  }
  return { text: stripStickerDirectives(text).trim(), collections, sendId, sendBeforeText };
}

function checkedFile(path, directory) {
  try {
    if (relative(directory, dirname(path)) || relative(path, realpathSync(path))) return null;
    const info = lstatSync(path);
    return info.isFile() && info.nlink === 1 ? info : null;
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes(error.code)) return null;
    throw error;
  }
}

function readImage(path, directory) {
  const info = checkedFile(path, directory);
  if (!info || info.size > maxImageBytes) return null;
  const bytes = readFileSync(path);
  if (bytes.length > maxImageBytes) return null;
  const kind = kindOfImage(bytes);
  const extension = extname(path).toLowerCase().slice(1);
  return kind && (extension === kind || (kind === 'jpg' && extension === 'jpeg')) ? { bytes, kind } : null;
}

export function readLocalSticker(sourcePath) {
  if (typeof sourcePath !== 'string' || !sourcePath) return null;
  const path = resolve(sourcePath);
  try {
    const directory = realpathSync(dirname(path));
    return readImage(join(directory, basename(path)), directory);
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes(error.code)) return null;
    throw error;
  }
}

function validSource(source) {
  return source === undefined || (typeof source === 'string' && source === shortText(source, 40));
}

function indexEntry(entry) {
  return entry && idPattern.test(entry.id ?? '') && digestPattern.test(entry.md5 ?? '')
    && filePattern.exec(entry.file ?? '')?.[1] === entry.md5
    && typeof entry.desc === 'string' && entry.desc === shortText(entry.desc, 60) && entry.desc
    && Array.isArray(entry.tags) && entry.tags.length <= 6
    && entry.tags.every((tag) => typeof tag === 'string' && tag === shortText(tag, 24) && tag)
    && Number.isSafeInteger(entry.useCount) && entry.useCount >= 0 && Number.isFinite(entry.createdAt)
    && (entry.lastUsedAt === null || Number.isFinite(entry.lastUsedAt))
    && (entry.protected === undefined || typeof entry.protected === 'boolean') && validSource(entry.source);
}

const lastActivity = (entry) => entry.lastUsedAt ?? entry.createdAt;
const descKey = (entry) => entry.desc.normalize('NFKC');

function uniqueDescriptions(entries) {
  const matches = new Map();
  for (const entry of entries) {
    const key = descKey(entry);
    matches.set(key, matches.has(key) ? null : entry);
  }
  return matches;
}

export class StickerStore {
  constructor(dataDir, { maxCount = 300, now = Date.now, log = console } = {}) {
    Object.assign(this, { maxCount, now, log });
    this.dataDir = resolve(dataDir);
    this.directory = join(this.dataDir, 'stickers');
    this.images = join(this.directory, 'images');
    this.entries = [];
    this.lastByChat = {};
    this.pins = new Map();
    this.writable = true;
    try { this.load(); } catch {
      this.writable = false;
      log.warn('表情索引无法读取，已暂停表情收发');
    }
  }

  safeDirectory(path, create = false) {
    if (create) mkdirSync(path, { recursive: true });
    try {
      const actual = realpathSync(path);
      const expected = join(realpathSync(this.dataDir), relative(this.dataDir, path));
      if (relative(actual, expected) || !lstatSync(path).isDirectory()) throw new Error('表情目录路径不安全');
      return actual;
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }

  load() {
    const directory = this.safeDirectory(this.directory);
    if (!directory) return;
    const index = join(directory, 'index.json');
    let raw;
    try {
      lstatSync(index);
      if (!checkedFile(index, directory)) throw new Error('表情索引路径不安全');
      raw = JSON.parse(readFileSync(index, 'utf8'));
    } catch (error) { if (error.code === 'ENOENT') return; throw error; }
    if (!Array.isArray(raw?.stickers)) throw new Error('表情索引格式无效');
    const ids = new Set();
    const hashes = new Set();
    this.entries = raw.stickers.filter((entry) => {
      if (entry?.desc === '') entry.desc = '表情';
      if (!indexEntry(entry) || ids.has(entry.id) || hashes.has(entry.md5)) return false;
      ids.add(entry.id);
      hashes.add(entry.md5);
      return true;
    });
    this.lastByChat = Object.fromEntries(Object.entries(raw.lastByChat ?? {})
      .filter(([chatKey, md5]) => chatPattern.test(chatKey) && typeof md5 === 'string' && digestPattern.test(md5)));
    const available = this.available();
    const victims = this.evictionCandidates(available, available.length - this.maxCount);
    if (victims.length) {
      const evicted = new Set(victims.map((entry) => entry.id));
      this.commit(this.entries.filter((entry) => !evicted.has(entry.id)));
      for (const entry of victims) this.removeImage(entry);
    }
  }

  pathFor(entry) {
    if (filePattern.exec(entry.file ?? '')?.[1] !== entry.md5) return null;
    const directory = this.safeDirectory(this.images);
    if (!directory) return null;
    const path = join(directory, entry.file);
    const info = checkedFile(path, directory);
    return info && info.size <= maxImageBytes ? path : null;
  }

  available() {
    if (!this.writable) return [];
    try { return this.entries.filter((entry) => this.pathFor(entry)); }
    catch { return []; }
  }

  count() { return this.available().length; }

  listAll() { return structuredClone(this.available()); }

  getById(id) {
    if (!this.writable || !idPattern.test(id)) return null;
    const entry = this.entries.find((item) => item.id === id);
    const path = entry && this.pathFor(entry);
    return path ? { ...structuredClone(entry), path } : null;
  }

  removeById(id) {
    if (this.pins.has(id)) return false;
    const entry = this.getById(id);
    if (!entry) return false;
    const entries = this.entries.filter((item) => item.id !== id);
    const recent = Object.fromEntries(Object.entries(this.lastByChat).filter(([, hash]) => hash !== entry.md5));
    this.commit(entries, recent);
    if (!entries.some((item) => item.file === entry.file)) this.removeImage(entry);
    return true;
  }

  evictionCandidates(entries, count) {
    if (count <= 0) return [];
    return entries.filter((entry) => entry.protected !== true && !this.pins.has(entry.id))
      .sort((a, b) => lastActivity(a) - lastActivity(b)).slice(0, count);
  }

  commit(entries, lastByChat = this.lastByChat) {
    const directory = this.safeDirectory(this.directory, true);
    atomicWrite(join(directory, 'index.json'), JSON.stringify({ stickers: entries, lastByChat }, null, 2) + '\n');
    this.entries = entries;
    this.lastByChat = lastByChat;
  }

  removeImage(entry) {
    try {
      const path = this.pathFor(entry);
      if (path) unlinkSync(path);
    } catch (error) {
      if (error.code !== 'ENOENT') this.log.warn('表情图片清理失败');
    }
  }

  collect(handle, originals, { desc, tags = [] } = {}) {
    if (!this.writable || !handlePattern.test(handle) || !(originals instanceof Map)) return null;
    const path = originals.get(handle);
    if (typeof path !== 'string') return null;
    const media = this.safeDirectory(join(this.dataDir, 'sandbox-cwd', 'media'));
    const image = media && readImage(path, media);
    return this.#saveImage(image, { desc, tags });
  }

  importFile(sourcePath, { desc, tags = [], protected: keep = true, source } = {}) {
    if (!this.writable || typeof keep !== 'boolean' || !validSource(source)) return null;
    return this.#saveImage(readLocalSticker(sourcePath), { desc, tags, protected: keep, source }, true);
  }

  replaceSource(source, files) {
    if (!this.writable || !source || !validSource(source) || !files.length) throw new Error('表情来源或替换清单无效');
    const oldEntries = this.entries.filter((entry) => entry.source === source);
    if (oldEntries.some((entry) => this.pins.has(entry.id))) throw new Error('有待发送的同源表情，暂不能替换');
    const incoming = files.map((file) => ({
      ...file, desc: shortText(stripStickerDirectives(file.desc), 60),
      tags: normalizedTags(file.tags.map(stripStickerDirectives)),
    }));
    const hashes = new Set(incoming.map(({ md5 }) => md5));
    if (hashes.size !== incoming.length || incoming.some(({ desc, md5 }) => !desc || !digestPattern.test(md5))) {
      throw new Error('替换清单包含无效或重复的表情');
    }
    const kept = this.entries.filter((entry) => entry.source !== source && !hashes.has(entry.md5));
    if (kept.filter((entry) => this.pathFor(entry)).length + incoming.length > this.maxCount) {
      throw new Error('替换后超过 maxCount，已保留现有表情');
    }
    const byHash = new Map(this.entries.map((entry) => [entry.md5, entry]));
    const oldByDesc = uniqueDescriptions(oldEntries.filter((entry) => !hashes.has(entry.md5)));
    const newByDesc = uniqueDescriptions(incoming);
    const ids = new Set(this.entries.map((entry) => entry.id));
    const redirects = new Map();
    const staged = [];
    this.safeDirectory(this.directory, true);
    const images = this.safeDirectory(this.images, true);
    let entries;
    try {
      entries = incoming.map(({ path, md5, desc, tags }) => {
        const image = readLocalSticker(path);
        if (!image || digest(image.bytes) !== md5) throw new Error('源图片在导入前发生变更');
        const existing = byHash.get(md5);
        if (existing?.source && existing.source !== source) throw new Error('图片已被另一来源引用');
        const key = desc.normalize('NFKC');
        const previous = existing?.source === source ? existing : newByDesc.get(key) && oldByDesc.get(key);
        const stats = [...new Set([existing, previous].filter(Boolean))];
        const lastUsed = stats.map((entry) => entry.lastUsedAt).filter((time) => time != null);
        const id = existing?.id ?? (ids.has(md5.slice(0, 8)) ? md5 : md5.slice(0, 8));
        if (!existing && ids.has(id)) throw new Error('新表情 ID 与现有条目冲突');
        ids.add(id);
        if (previous) redirects.set(previous.md5, md5);
        const entry = { id, md5, file: existing?.file ?? md5 + '.' + image.kind, desc, tags, protected: true, source,
          useCount: Math.min(Number.MAX_SAFE_INTEGER, stats.reduce((sum, item) => sum + item.useCount, 0)),
          lastUsedAt: lastUsed.length ? Math.max(...lastUsed) : null,
          createdAt: stats.length ? Math.min(...stats.map((item) => item.createdAt)) : this.now() };
        const created = this.#writeImage(image, entry, images);
        if (created === null) throw new Error('目标图片冲突');
        if (created) staged.push(entry);
        return entry;
      });
      const oldHashes = new Set(oldEntries.map((entry) => entry.md5));
      const lastByChat = Object.fromEntries(Object.entries(this.lastByChat).flatMap(([chatKey, md5]) =>
        redirects.has(md5) ? [[chatKey, redirects.get(md5)]] : oldHashes.has(md5) && !hashes.has(md5) ? [] : [[chatKey, md5]]));
      this.commit([...kept, ...entries], lastByChat);
    } catch (error) {
      for (const entry of staged) this.removeImage(entry);
      throw error;
    }
    const referenced = new Set(this.entries.map((entry) => entry.file));
    for (const entry of oldEntries) if (!referenced.has(entry.file)) this.removeImage(entry);
    return entries;
  }

  #writeImage(image, entry, images) {
    const destination = join(images, entry.file);
    try {
      writeFileSync(destination, image.bytes, { flag: 'wx', flush: true });
      return true;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const existing = readImage(destination, images);
      return existing && digest(existing.bytes) === entry.md5 ? false : null;
    }
  }

  #saveImage(image, { desc, tags, protected: keep, source }, imported = false) {
    const description = shortText(stripStickerDirectives(desc), 60);
    if (!image || !description) return null;
    const md5 = digest(image.bytes);
    const active = this.available();
    const existing = this.entries.find((entry) => entry.md5 === md5);
    const present = active.includes(existing);
    const shortId = md5.slice(0, 8);
    const id = existing?.id ?? (this.entries.some((entry) => entry.id === shortId) ? md5 : shortId);
    const entry = { id, md5, useCount: 0, lastUsedAt: null, createdAt: existing?.createdAt ?? this.now(), ...existing,
      file: present ? existing.file : md5 + '.' + image.kind };
    const incoming = Array.isArray(tags) ? tags.map(stripStickerDirectives) : [];
    if (!existing || imported) {
      entry.desc = description;
      entry.tags = normalizedTags(incoming);
      if (keep) entry.protected = true;
      if (source && !entry.source) entry.source = source;
    } else {
      if (!entry.desc || /^(?:这张|一个|一张)?(?:表情包?|图片?|梗图|动图|未知|未命名)$/u.test(entry.desc)) entry.desc = description;
      const additions = normalizedTags(incoming).filter((tag) => !entry.tags.includes(tag));
      entry.tags = [...entry.tags.slice(0, 6 - additions.length), ...additions];
    }
    if (present) {
      const file = this.pathFor(existing);
      const existingImage = file && readImage(file, dirname(file));
      if (!existingImage || digest(existingImage.bytes) !== md5) return null;
      if (entry.desc !== existing.desc || entry.protected !== existing.protected || entry.source !== existing.source
        || JSON.stringify(entry.tags) !== JSON.stringify(existing.tags)) this.commit(this.entries.map((item) => item === existing ? entry : item));
      return entry;
    }

    const toEvict = Math.max(0, active.length + 1 - this.maxCount);
    const victims = this.evictionCandidates(active, toEvict);
    if (victims.length < toEvict) return null;
    const evicted = new Set(victims.map((item) => item.id));
    const kept = this.entries.filter((item) => item !== existing && !evicted.has(item.id));
    this.safeDirectory(this.directory, true);
    const images = this.safeDirectory(this.images, true);
    const created = this.#writeImage(image, entry, images);
    if (created === null) return null;
    try { this.commit([...kept, entry]); } catch (error) {
      if (created) this.removeImage(entry);
      throw error;
    }
    for (const victim of victims) this.removeImage(victim);
    return entry;
  }

  selectCandidates(focusText, limit = 24, chatKey = '') {
    if (!Number.isSafeInteger(limit) || limit < 1) return [];
    const available = this.available();
    const active = available.filter((entry) => entry.md5 !== this.lastByChat[chatKey]);
    if (active.length <= 1) return active;
    const recentlyUsed = new Set(available.filter(({ lastUsedAt }) => lastUsedAt !== null)
      .sort((a, b) => b.lastUsedAt - a.lastUsedAt).slice(0, 3).map(({ id }) => id));
    const byRecentUse = (a, b) => Number(recentlyUsed.has(a.id)) - Number(recentlyUsed.has(b.id));
    const byUse = (a, b) => a.useCount - b.useCount || (a.lastUsedAt ?? -1) - (b.lastUsedAt ?? -1);
    const focus = shortText(focusText, 2000).normalize('NFKC').toLowerCase();
    const terms = new Set(tokenize(focus));
    const scored = active.map((entry) => {
      const matchedTags = entry.tags.filter((tag) => focus.includes(tag.normalize('NFKC').toLowerCase())).length;
      const matchedWords = [...new Set(tokenize([entry.desc, ...entry.tags].join(' ')))].filter((term) => terms.has(term)).length;
        const match = matchedTags * 4 + matchedWords;
        return { entry, match, score: match - (recentlyUsed.has(entry.id) ? 3 : 0) };
      }).sort((a, b) => Number(b.match > 0) - Number(a.match > 0) || b.score - a.score || byUse(a.entry, b.entry));
    if (active.length <= limit) return scored.map(({ entry }) => entry);
    const matching = scored.filter((item) => item.match > 0);
    const selected = matching.slice(0, matching.length < active.length ? Math.max(1, Math.floor(limit * 0.75)) : limit)
      .map(({ entry }) => entry);
    const picked = new Set(selected.map((entry) => entry.id));
    const other = scored.filter(({ entry }) => !picked.has(entry.id)).map(({ entry }) => entry);
    const lessUsed = other.toSorted((a, b) => byRecentUse(a, b) || byUse(a, b) || b.createdAt - a.createdAt);
    const recent = other.toSorted((a, b) => byRecentUse(a, b) || lastActivity(b) - lastActivity(a));
    for (let index = 0; selected.length < limit; index++) {
      for (const entry of [lessUsed[index], recent[index]]) {
        if (!picked.has(entry.id) && selected.length < limit) {
          selected.push(entry);
          picked.add(entry.id);
        }
      }
    }
    return selected;
  }

  lastUsed(chatKey) {
    const md5 = this.lastByChat[chatKey];
    return md5 && this.available().find((entry) => entry.md5 === md5);
  }

  acquire(id, chatKey, md5) {
    if (!this.writable || !chatPattern.test(chatKey)) return null;
    const entry = this.entries.find((item) => item.id === id);
    if (!entry || (md5 && entry.md5 !== md5)) return null;
    const path = this.pathFor(entry);
    const image = path && readImage(path, dirname(path));
    if (!image || digest(image.bytes) !== entry.md5) return null;
    return { ...entry, path, exists: () => this.pathFor(entry) === path, release: this.pin(id) };
  }

  pin(id) {
    this.pins.set(id, (this.pins.get(id) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const count = this.pins.get(id);
      if (count > 1) this.pins.set(id, count - 1);
      else this.pins.delete(id);
    };
  }

  markUsed(id, chatKey, ts = this.now()) {
    const used = this.entries.find((entry) => entry.id === id);
    if (!chatPattern.test(chatKey) || !used) return;
    this.commit(this.entries.map((entry) => entry.id === id
      ? { ...entry, useCount: entry.useCount + 1, lastUsedAt: ts }
      : entry), { ...this.lastByChat, [chatKey]: used.md5 });
  }
}
