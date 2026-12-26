import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';

// For small bounded lists only. Never overwrite an unreadable file with an empty snapshot.
export class LocalList {
  constructor(root, name, limit, valid, log) {
    Object.assign(this, { root, name, limit, valid, log });
    this.rows = [];
    try {
      const path = this.checkedPath();
      const info = lstatSync(path, { throwIfNoEntry: false });
      if (!info) return;
      if (info.size > 1024 * 1024) throw new Error();
      const list = JSON.parse(readFileSync(path, 'utf8'));
      if (!Array.isArray(list)) throw new Error();
      const ids = new Set();
      this.rows = list.filter((row) => {
        if (!row || !valid(row)) return false;
        const key = (row.chatKey ?? '') + '/' + row.id;
        if (ids.has(key)) return false;
        ids.add(key);
        return true;
      }).slice(0, limit);
    } catch {
      this.disabled = true;
      log.warn(name + ' 读取失败，已暂停写入');
    }
  }

  checkedPath() {
    const root = realpathSync(this.root);
    const path = join(root, this.name);
    const dir = dirname(path);
    if (lstatSync(dir, { throwIfNoEntry: false }) && relative(dir, realpathSync(dir))) throw new Error();
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (info && (!info.isFile() || info.nlink !== 1 || relative(path, realpathSync(path)))) throw new Error();
    return path;
  }

  save(rows) {
    if (this.disabled || rows.length > this.limit || !rows.every(this.valid)) return false;
    let tmp;
    try {
      const path = this.checkedPath();
      mkdirSync(dirname(path), { recursive: true });
      tmp = path + '.' + randomUUID() + '.tmp';
      writeFileSync(tmp, JSON.stringify(rows) + '\n', { flag: 'wx', mode: 0o600, flush: true });
      renameSync(tmp, path);
      this.rows = rows;
      return true;
    } catch (error) {
      if (tmp && error.code !== 'EEXIST') {
        try { unlinkSync(tmp); } catch { /* temporary file may not exist */ }
      }
      this.log.warn(this.name + ' 保存失败');
      return false;
    }
  }
}
