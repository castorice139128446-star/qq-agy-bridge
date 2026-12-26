import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isQqId } from './config.js';
import { reminderText } from './directives.js';
import { atomicWrite } from './memory/manager.js';

const day = 86400000;
const systemClock = { now: Date.now, setTimeout, clearTimeout };
const displayTime = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'short', hourCycle: 'h23',
});
export const shanghaiMinute = (ms) => displayTime.format(ms);

function valid(row) {
  return typeof row?.id === 'string' && /^[a-f0-9]{8}$/u.test(row.id)
    && ['group', 'private'].includes(row.scope) && typeof row.chatKey === 'string'
    && row.chatKey.startsWith(row.scope + ':') && isQqId(row.chatKey.slice(row.scope.length + 1))
    && isQqId(row.userId) && (row.scope !== 'private' || row.chatKey === 'private:' + row.userId)
    && typeof row.userName === 'string' && row.userName.length <= 200
    && Boolean(row.text) && reminderText(row.text) === row.text
    && Number.isSafeInteger(row.createdAt) && row.createdAt >= 0 && Number.isSafeInteger(row.dueAt)
    && row.dueAt > row.createdAt && row.dueAt - row.createdAt <= 365 * day && row.dueAt <= 8.64e15;
}

export class ReminderManager {
  constructor(settings, file, { sender, clock = systemClock, log = console, allows = () => true }) {
    Object.assign(this, { settings, file, sender, clock, log, allows });
    this.rows = [];
    this.retries = new Map();
    this.account = '';
    this.fired = this.failed = 0;
    if (!settings.enabled) return;
    try {
      const rows = JSON.parse(readFileSync(file, 'utf8'));
      if (!Array.isArray(rows) || !rows.every(valid) || new Set(rows.map((row) => row.id)).size !== rows.length) {
        throw new Error('invalid');
      }
      this.rows = rows.sort((a, b) => a.dueAt - b.dueAt);
    } catch (error) {
      if (error.code !== 'ENOENT') {
        this.unavailable = true;
        this.log.warn('提醒台账异常，已暂停读写');
      }
    }
  }

  persist(rows) {
    try {
      atomicWrite(this.file, JSON.stringify(rows, null, 2) + '\n');
      this.persistenceFailed = false;
      this.rows = rows;
      return true;
    } catch {
      this.persistenceFailed = true;
      this.log.warn('提醒台账写入失败');
      return false;
    }
  }

  all() { return this.rows.map((row) => ({ ...row })); }
  list(chatKey) { return this.all().filter((row) => row.chatKey === chatKey); }

  add({ chatKey, scope, userId, userName = '', text, dueAt }) {
    if (!this.settings.enabled || this.unavailable || this.stopped) return { ok: false, reason: 'unavailable' };
    if (this.rows.length >= this.settings.maxTotal || this.list(chatKey).length >= this.settings.maxPerChat) {
      return { ok: false, reason: 'limit' };
    }
    let id;
    do { id = randomBytes(4).toString('hex'); } while (this.rows.some((row) => row.id === id));
    const createdAt = this.clock.now();
    const reminder = { id, chatKey, scope, userId, userName, text: reminderText(text), dueAt, createdAt };
    if (!valid(reminder) || dueAt - createdAt > this.settings.maxLeadDays * day || !this.allows(chatKey)) {
      return { ok: false, reason: 'invalid' };
    }
    if (!this.persist([...this.rows, reminder].sort((a, b) => a.dueAt - b.dueAt))) return { ok: false, reason: 'unavailable' };
    this.schedule();
    return { ok: true, reminder: { ...reminder } };
  }

  cancel(chatKey, query, { userId, isOwner = false } = {}) {
    const key = reminderText(query, 60).toLowerCase();
    if (!key || this.stopped || this.unavailable) return 0;
    const choices = this.rows.filter((row) => row.chatKey === chatKey && row !== this.delivering
      && (row.scope !== 'group' || isOwner === true || row.userId === userId));
    const match = choices.find((row) => row.id === key) ?? choices.find((row) => row.text.toLowerCase().includes(key));
    return match && this.removeById(match.id) ? 1 : 0;
  }

  removeById(id) {
    if (this.stopped || this.unavailable || typeof id !== 'string' || !/^[a-f0-9]{8}$/u.test(id)) return false;
    const match = this.rows.find((row) => row.id === id);
    if (!match || match === this.delivering || !this.persist(this.rows.filter((row) => row !== match))) return false;
    this.retries.delete(id);
    this.schedule();
    return true;
  }

  setAccount(account) {
    if (!this.settings.enabled || this.stopped || this.unavailable || account === this.account) return this.active;
    this.account = isQqId(account) ? account : '';
    this.session = this.account ? { since: this.clock.now() } : null;
    this.retries.clear();
    this.schedule();
    return this.active;
  }

  schedule() {
    this.clock.clearTimeout(this.timer);
    if (!this.account || this.stopped || this.active || this.unavailable) return;
    let next;
    let at = Infinity;
    for (const row of this.rows) {
      if (!this.allows(row.chatKey)) continue;
      const when = this.retries.get(row.id) ?? row.dueAt;
      if (when < at) { next = row; at = when; }
    }
    if (!next) return;
    const session = this.session;
    this.timer = this.clock.setTimeout(() => {
      if (this.stopped || session !== this.session || this.active) return;
      if (this.clock.now() < at) return this.schedule();
      this.delivering = next;
      this.active = Promise.resolve().then(() => this.deliver(next, session)).finally(() => {
        this.active = this.delivering = null;
        this.schedule();
      });
      return this.active;
    }, Math.max(0, Math.min(at - this.clock.now(), 2147483647)));
    this.timer?.unref?.();
  }

  async deliver(row, session) {
    const guard = () => !this.stopped && session === this.session && this.allows(row.chatKey);
    if (!guard()) return;
    if (this.clock.now() - row.dueAt <= day) {
      const suffix = row.dueAt < session.since ? '（刚上线补提醒一下）' : '';
      const text = '提醒时间到啦：' + row.text + suffix;
      const payload = row.scope === 'group' ? [
        { type: 'at', data: { qq: row.userId } }, { type: 'text', data: { text: ' ' + text } },
      ] : text;
      let sent;
      try { sent = await this.sender.send(row.chatKey, payload, guard); } catch { sent = false; }
      if (!sent) {
        if (guard()) {
          this.failed++;
          this.retries.set(row.id, this.clock.now() + 60000);
          this.log.warn('提醒发送失败，稍后重试');
        }
        return;
      }
      this.fired++;
    }
    this.retries.delete(row.id);
    const remaining = this.rows.filter((item) => item !== row);
    if (!this.persist(remaining)) {
      // Never redispatch an acknowledged reminder in this process.
      this.rows = remaining;
      this.unavailable = true;
      this.log.warn('提醒台账无法确认更新，已暂停投递');
    }
  }

  health() {
    return { enabled: this.settings.enabled, pending: this.rows.length, fired: this.fired, failed: this.failed,
      paused: Boolean(this.unavailable), persistenceFailed: Boolean(this.persistenceFailed),
      nextDueAt: this.rows.length ? new Date(this.rows[0].dueAt).toISOString() : null };
  }

  async stop() {
    this.stopped = true;
    this.clock.clearTimeout(this.timer);
    await this.active;
  }
}
