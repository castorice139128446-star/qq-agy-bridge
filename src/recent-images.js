import { createHash } from 'node:crypto';
import { createReadStream, lstatSync } from 'node:fs';
import { kindOfImage, safeLocalImagePath } from './media.js';
import { LocalList } from './local-list.js';

const lifetime = 30 * 60000;
function valid(row) {
  return typeof row.chatKey === 'string' && /^(group|private):[1-9]\d{0,19}$/u.test(row.chatKey)
    && typeof row.id === 'string' && /^-?[1-9]\d{0,29}$/u.test(row.id)
    && ['generated', 'searched'].includes(row.kind) && typeof row.path === 'string'
    && row.path.startsWith(row.kind + '-images/') && /^[a-z-]+\/[a-f0-9-]+\.(?:jpg|png|webp|gif)$/u.test(row.path)
    && typeof row.md5 === 'string' && /^[a-f0-9]{32}$/u.test(row.md5)
    && typeof row.description === 'string' && row.description.length <= 240 && Number.isSafeInteger(row.ts);
}

function bounded(rows, now) {
  const chats = new Map();
  return rows.filter(({ chatKey, ts }) => {
    if (ts > now || now - ts >= lifetime || (!chats.has(chatKey) && chats.size >= 50)) return false;
    const n = chats.get(chatKey) ?? 0;
    if (n >= 5) return false;
    chats.set(chatKey, n + 1);
    return true;
  });
}

export class RecentImages {
  constructor(dataDir, { now = Date.now, log = console } = {}) {
    Object.assign(this, { dataDir, now });
    this.list = new LocalList(dataDir, 'recent-images.json', 250, valid, log);
    this.prune();
  }

  prune() {
    const rows = bounded(this.list.rows, this.now());
    if (rows.length !== this.list.rows.length) this.list.save(rows);
    return rows;
  }

  add(chatKey, { id, kind, path, md5, description }) {
    const ts = this.now();
    const row = { chatKey, id, kind, path, md5, description, ts };
    if (!valid(row)) return false;
    const rest = this.list.rows.filter((item) => item.chatKey !== chatKey || item.id !== id);
    return this.list.save(bounded([row, ...rest], ts));
  }

  async get(chatKey, index, intact) {
    const row = this.prune().filter((item) => item.chatKey === chatKey)[index - 1];
    if (!row || !intact(row)) return null;
    const path = safeLocalImagePath(this.dataDir, row.path);
    if (!path) return null;
    try {
      const before = lstatSync(path);
      const exists = () => {
        if (this.now() - row.ts >= lifetime || !intact(row) || safeLocalImagePath(this.dataDir, row.path) !== path) return false;
        try {
          const current = lstatSync(path);
          return current.ino === before.ino && current.size === before.size && current.mtimeMs === before.mtimeMs;
        } catch { return false; }
      };
      const hash = createHash('md5');
      let first = true;
      for await (const chunk of createReadStream(path, { end: before.size - 1 })) {
        if (first && !kindOfImage(chunk)) return null;
        first = false;
        hash.update(chunk);
      }
      if (first || hash.digest('hex') !== row.md5 || !exists()) return null;
      return { ...row, path, exists };
    } catch { return null; }
  }
}
