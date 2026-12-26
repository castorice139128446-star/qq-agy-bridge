import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { loadConfig } from '../src/config.js';
import { readLocalSticker, StickerStore, stripStickerDirectives } from '../src/stickers.js';

const readJson = (path) => JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/u, ''));

export function importStickerPack(store, packDir, catalogFile, { source: fallbackSource, replaceSource = false } = {}) {
  const root = realpathSync(packDir);
  let source;
  try { source = readJson(join(root, 'manifest.json'))?.id; } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    source = fallbackSource;
  }
  if (typeof source !== 'string' || !/^[a-z\d][a-z\d_-]{0,39}$/iu.test(source)) {
    throw new Error('需要有效的 manifest.id 或 --source <id>');
  }
  const catalog = readJson(catalogFile);
  if (!catalog || typeof catalog !== 'object' || Array.isArray(catalog) || !Object.keys(catalog).length) {
    throw new Error('表情映射须为以相对路径作键的非空 JSON 对象');
  }
  if (!store.writable) throw new Error('表情索引无法写入');

  const files = new Map();
  for (const [name, metadata] of Object.entries(catalog)) {
    const parts = name.split('/');
    if (parts.some((part) => !part || part === '.' || part === '..' || /[<>:"\\|?*\x00-\x1f]/u.test(part))) {
      throw new Error('表情映射含无效相对路径');
    }
    if (typeof metadata?.desc !== 'string' || !stripStickerDirectives(metadata.desc).replace(/[\x00-\x1f\x7f]/gu, ' ').trim()
      || !Array.isArray(metadata.tags) || !metadata.tags.every((tag) => typeof tag === 'string')) {
      throw new Error('表情映射缺少说明或标签 ' + name);
    }
    const path = join(root, ...parts);
    if (relative(path, realpathSync(path))) throw new Error('表情文件不得重定向 ' + name);
    const image = readLocalSticker(path);
    if (!image) throw new Error('图片格式或大小无效 ' + name);
    const md5 = createHash('md5').update(image.bytes).digest('hex');
    if (!files.has(md5)) files.set(md5, { name, path, desc: metadata.desc, tags: metadata.tags });
  }
  if (replaceSource) return store.replaceSource(source, [...files].map(([md5, file]) => ({ ...file, md5 })));
  const existing = store.available();
  const protectedHashes = new Set([...existing.filter((entry) => entry.protected === true).map((entry) => entry.md5), ...files.keys()]);
  if (protectedHashes.size > store.maxCount) throw new Error('待保留的受保护表情超过 maxCount');
  const existingHashes = new Set(existing.map((entry) => entry.md5));
  // Protect existing matches before inserting new files that could evict them.
  const ordered = [...files].sort(([a], [b]) => Number(existingHashes.has(b)) - Number(existingHashes.has(a)));
  const imported = new Map();
  for (const [md5, { name, path, desc, tags }] of ordered) {
    const entry = store.importFile(path, { desc, tags, protected: true, source });
    if (!entry) throw new Error('无法导入表情 ' + name);
    imported.set(md5, entry);
  }
  return [...files.keys()].map((md5) => imported.get(md5));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { values, positionals } = parseArgs({ allowPositionals: true,
      options: { source: { type: 'string' }, 'replace-source': { type: 'boolean' } } });
    if (positionals.length !== 2) throw new Error('用法：node scripts/import-sticker-pack.mjs <表情包目录> <映射 JSON> [--source <id>] [--replace-source]');
    const [packDir, catalogFile] = positionals;
    const project = fileURLToPath(new URL('..', import.meta.url));
    const store = new StickerStore(join(project, 'data'), loadConfig(project).stickers);
    const entries = importStickerPack(store, packDir, catalogFile, { source: values.source, replaceSource: values['replace-source'] });
    console.log('已核验并导入 ' + entries.length + ' 张受保护表情，当前库中 ' + store.count() + ' 张');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
