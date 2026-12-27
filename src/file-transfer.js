import { randomUUID } from 'node:crypto';
import { createWriteStream, lstatSync, mkdirSync, readdirSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { safeFileName } from './directives.js';
import { webUrl, withPublicResponse } from './media-download.js';

const hour = 3600000;
const dayFormat = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' });
const dateName = /^\d{4}-\d{2}-\d{2}$/u;
const extensions = new Map(Object.entries({
  'application/pdf': '.pdf', 'application/zip': '.zip', 'application/x-zip-compressed': '.zip',
  'application/gzip': '.gz', 'application/x-7z-compressed': '.7z', 'application/x-rar-compressed': '.rar',
  'application/json': '.json', 'text/plain': '.txt', 'text/csv': '.csv',
  'image/png': '.png', 'image/jpeg': '.jpg', 'video/mp4': '.mp4', 'audio/mpeg': '.mp3',
}));

function decoded(value) {
  try { return decodeURIComponent(value); } catch { return ''; }
}

export function downloadName(disposition, preferred, url, type) {
  const extended = /(?:^|;)\s*filename\*\s*=\s*UTF-8'[^']*'([^;\s]+)/iu.exec(disposition);
  const plain = /(?:^|;)\s*filename\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;]+))/iu.exec(disposition);
  const name = [extended && decoded(extended[1]), plain && (plain[1]?.replace(/\\(["\\])/gu, '$1') ?? plain[2]),
    preferred, decoded(url.pathname.split('/').at(-1))].map((part) => part ? safeFileName(part) : '').find(Boolean) || 'download';
  const extension = extensions.get(type);
  if (extname(name) || !extension) return name;
  const stem = Array.from(name).slice(0, 120 - extension.length);
  while (Buffer.byteLength(stem.join('') + extension) > 190) stem.pop();
  return stem.join('').trimEnd() + extension;
}

class TransferError extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

export class FileTransfer {
  constructor(settings, dataDir, { log = console, now = Date.now, network = {} } = {}) {
    Object.assign(this, { settings, log, now, network });
    this.dataDir = resolve(dataDir);
    this.jobs = [];
    this.hourly = new Map();
    this.protected = new Set();
    this.controller = new AbortController();
    this.stats = { ok: 0, flashOk: 0, failed: 0 };
  }

  directory() {
    const root = join(realpathSync(this.dataDir), 'downloads');
    mkdirSync(root, { recursive: true });
    if (realpathSync(root) !== root) throw new TransferError('storage');
    return root;
  }

  inventory(root) {
    const files = [];
    const folders = [];
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !dateName.test(entry.name)) continue;
      const folder = join(root, entry.name);
      if (realpathSync(folder) !== folder) continue;
      folders.push(folder);
      for (const file of readdirSync(folder, { withFileTypes: true })) {
        if (!file.isFile()) continue;
        const path = join(folder, file.name);
        const info = lstatSync(path, { throwIfNoEntry: false });
        if (info?.isFile()) files.push({ path, size: info.size, mtime: info.mtimeMs });
      }
    }
    return { files, folders };
  }

  prune(root, reserve = 0, writing = '') {
    const { files, folders } = this.inventory(root);
    let bytes = files.reduce((sum, file) => sum + (file.path === writing ? 0 : file.size), 0);
    const cutoff = this.now() - this.settings.retentionHours * hour;
    let removed = 0;
    for (const file of files.sort((a, b) => a.mtime - b.mtime)) {
      if (this.protected.has(file.path) || (file.mtime >= cutoff && bytes + reserve <= this.settings.maxDiskBytes)) continue;
      unlinkSync(file.path);
      bytes -= file.size;
      removed++;
    }
    const busyFolders = new Set([...this.protected].map(dirname));
    for (const folder of folders) {
      if (!busyFolders.has(folder) && !readdirSync(folder).length) rmdirSync(folder);
    }
    if (removed) this.log.info?.(`下载目录清理了 ${removed} 个文件`);
    return this.settings.maxDiskBytes - bytes;
  }

  start() {
    if (!this.settings.enabled || this.timer || this.controller.signal.aborted) return;
    const sweep = () => {
      try { this.prune(this.directory()); } catch { this.log.warn('下载目录清理失败'); }
    };
    sweep();
    this.timer = setInterval(sweep, hour);
    this.timer.unref();
  }

  health() {
    let files = [];
    if (this.settings.enabled) {
      try {
        const root = join(realpathSync(this.dataDir), 'downloads');
        if (realpathSync(root) === root) files = this.inventory(root).files;
      } catch { /* downloads may be disabled or inaccessible */ }
    }
    return { ...this.stats, queued: this.jobs.length, active: this.running ? 1 : 0,
      storedFiles: files.length, storedBytes: files.reduce((sum, file) => sum + file.size, 0) };
  }

  enqueue(chatKey, spec, { signal, deliver } = {}) {
    if (!this.settings.enabled || this.controller.signal.aborted || signal?.aborted || !webUrl(spec?.url)
        || (this.running && this.jobs.length >= this.settings.maxQueued)) return null;
    return this.queueJob(chatKey, { kind: 'download', spec, signal, deliver });
  }

  enqueueText(chatKey, spec, { signal, deliver } = {}) {
    if (!this.settings.enabled || this.controller.signal.aborted || signal?.aborted
        || typeof spec?.name !== 'string' || !safeFileName(spec.name)
        || typeof spec?.content !== 'string' || !spec.content.trim()
        || Buffer.byteLength(spec.content, 'utf8') > Math.min(512 * 1024, this.settings.maxFileBytes, this.settings.maxDiskBytes)
        || (this.running && this.jobs.length >= this.settings.maxQueued)) return null;
    return this.queueJob(chatKey, { kind: 'text', spec: { name: safeFileName(spec.name), content: spec.content }, signal, deliver });
  }

  queueJob(chatKey, { kind, spec, signal, deliver }) {
    const now = this.now();
    for (const [key, times] of this.hourly) {
      const recent = times.filter((ts) => now - ts < hour);
      if (recent.length) this.hourly.set(key, recent);
      else this.hourly.delete(key);
    }
    const times = this.hourly.get(chatKey) ?? [];
    if (times.length >= this.settings.maxPerHourPerChat) return null;
    this.hourly.set(chatKey, [...times, now]);
    const { promise, resolve: settle } = Promise.withResolvers();
    const job = { kind, spec, signal, deliver, settle };
    job.cancel = () => {
      const index = this.jobs.indexOf(job);
      if (index !== -1) this.jobs.splice(index, 1);
      settle({ ok: false, reason: 'cancelled' });
    };
    signal?.addEventListener('abort', job.cancel, { once: true });
    this.jobs.push(job);
    this.next();
    return promise;
  }

  next() {
    if (this.running || this.controller.signal.aborted) return;
    const job = this.jobs.shift();
    if (!job) return;
    job.signal?.removeEventListener('abort', job.cancel);
    const signals = [this.controller.signal, ...(job.signal ? [job.signal] : [])];
    this.running = this.run(job, AbortSignal.any(signals)).then((result) => {
      this.running = null;
      this.next();
      job.settle(result);
    });
  }

  async run(job, signal) {
    const started = performance.now();
    let file;
    try {
      file = job.kind === 'text' ? this.writeTextFile(job.spec) : await this.download(job.spec, signal);
      signal.throwIfAborted();
      const mode = job.deliver ? await job.deliver(file, signal) : 'download';
      if (mode === 'uncertain') throw new TransferError('uncertain');
      if (mode === 'cancelled') return { ok: false, reason: 'cancelled' };
      if (!mode) {
        if (signal.aborted) return { ok: false, reason: 'cancelled' };
        throw new TransferError('upload');
      }
      this.stats[mode === 'flash' ? 'flashOk' : 'ok']++;
      this.log.info?.(`文件传输完成 模式=${mode} 字节=${file.size} 耗时=${Math.round(performance.now() - started)}ms`);
      return { ok: true, mode, file };
    } catch (error) {
      if (signal.aborted || error instanceof TransferError && error.reason === 'cancelled') return { ok: false, reason: 'cancelled' };
      const reason = error instanceof TransferError ? error.reason : file ? 'upload' : 'download';
      this.stats.failed++;
      this.log.warn(`文件传输失败 阶段=${reason} 字节=${file?.size ?? 0} 耗时=${Math.round(performance.now() - started)}ms`);
      return { ok: false, reason };
    } finally {
      if (file) this.protected.delete(file.path);
    }
  }

  writeTextFile(spec) {
    const root = this.directory();
    const data = Buffer.from(spec.content, 'utf8');
    const limit = Math.min(512 * 1024, this.settings.maxFileBytes, this.settings.maxDiskBytes);
    if (!data.length || data.length > limit) throw new TransferError('too_large');
    const available = this.prune(root, data.length);
    if (data.length > available) throw new TransferError('storage');
    const now = this.now();
    const folder = join(root, dayFormat.format(now));
    mkdirSync(folder, { recursive: true });
    if (realpathSync(folder) !== folder) throw new TransferError('storage');
    const name = safeFileName(spec.name) || 'file.txt';
    const path = join(folder, `${now}-${randomUUID()}-${name}`);
    const partial = path + '.part';
    this.protected.add(partial);
    try {
      writeFileSync(partial, data, { flag: 'wx', flush: true });
      renameSync(partial, path);
      this.protected.add(path);
      this.prune(root);
      return { path, name, size: data.length, exists: () => {
        try { return this.protected.has(path) && realpathSync(path) === path && lstatSync(path).isFile(); }
        catch { return false; }
      } };
    } catch (error) {
      if (this.protected.delete(path)) try { unlinkSync(path); } catch { /* cleanup retries at the next sweep */ }
      throw error;
    } finally {
      this.protected.delete(partial);
      try { unlinkSync(partial); } catch { /* renamed or already absent */ }
      try { rmdirSync(folder); } catch { /* other downloads may remain */ }
    }
  }

  async download(spec, signal) {
    const root = this.directory();
    this.prune(root);
    return withPublicResponse(spec.url, async (response, url, deadline) => {
      const { statusCode, headers } = response;
      const type = String(headers['content-type'] ?? '').split(';', 1)[0].trim().toLowerCase();
      const disposition = String(headers['content-disposition'] ?? '');
      if (['text/html', 'application/xhtml+xml'].includes(type) && !/^\s*attachment(?:\s*;|\s*$)/iu.test(disposition)) {
        throw new TransferError('webpage');
      }
      if (!Number.isInteger(statusCode) || statusCode < 200 || statusCode >= 300 || statusCode === 206
          || !['', 'identity'].includes(headers['content-encoding'] ?? '')) {
        throw new TransferError('download');
      }
      const length = Number(headers['content-length'] ?? 0);
      if (length > Math.min(this.settings.maxFileBytes, this.settings.maxDiskBytes)) throw new TransferError('too_large');
      if (!Number.isSafeInteger(length) || length < 0) throw new TransferError('download');
      let available = this.prune(root, length);
      if (length > available) throw new TransferError('storage');
      const now = this.now();
      const folder = join(root, dayFormat.format(now));
      mkdirSync(folder, { recursive: true });
      if (realpathSync(folder) !== folder) throw new TransferError('storage');
      const name = downloadName(disposition, spec.name, url, type);
      const path = join(folder, `${now}-${randomUUID()}-${name}`);
      const partial = path + '.part';
      const limit = Math.min(this.settings.maxFileBytes, this.settings.maxDiskBytes);
      let size = 0;
      const self = this;
      this.protected.add(partial);
      try {
        await pipeline(response, async function* (source) {
          for await (const chunk of source) {
            size += Buffer.byteLength(chunk);
            if (size > limit) throw new TransferError('too_large');
            if (size > available) available = self.prune(root, size, partial);
            if (size > available) throw new TransferError('storage');
            yield chunk;
          }
        }, createWriteStream(partial, { flags: 'wx' }), { signal: deadline });
        deadline.throwIfAborted();
        if (Number.isSafeInteger(length) && length > 0 && length !== size) throw new TransferError('download');
        renameSync(partial, path);
        this.protected.add(path);
        this.prune(root);
        return { path, name, size, exists: () => {
          try { return this.protected.has(path) && realpathSync(path) === path && lstatSync(path).isFile(); }
          catch { return false; }
        } };
      } catch (error) {
        if (this.protected.delete(path)) try { unlinkSync(path); } catch { /* cleanup retries at the next sweep */ }
        throw error;
      } finally {
        this.protected.delete(partial);
        try { unlinkSync(partial); } catch { /* renamed or already absent */ }
        try { rmdirSync(folder); } catch { /* other downloads may remain */ }
      }
    }, { ...this.network, timeoutMs: this.settings.downloadTimeoutMs, maxRedirects: 8, signal });
  }

  async stop() {
    clearInterval(this.timer);
    this.controller.abort();
    for (const job of this.jobs.splice(0)) {
      job.signal?.removeEventListener('abort', job.cancel);
      job.cancel();
    }
    await this.running;
  }
}
