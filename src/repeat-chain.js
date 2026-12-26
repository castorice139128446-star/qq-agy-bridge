import { webUrl } from './media-download.js';

function signature(message) {
  if (message.isSelf || message.isPoke || message.atMe || message.atOther || message.atAll || message.replyToMid || message.mixed) return null;
  const text = (message.text ?? '').trim();
  const media = message.media ?? [];
  if (!media.length && text && Array.from(text).length <= 80 && !text.startsWith('/') && /[^\p{P}\p{C}\s]/u.test(text)) {
    return { kind: 'text', key: 'text:' + text.normalize('NFC').replace(/\s+/gu, ' '), text };
  }
  if (text || media.length !== 1 || media[0].type !== 'image') return null;
  const part = media[0];
  const stable = [part.file_unique, part.md5, part.file].find((s) => typeof s === 'string' && /^[\w+=.-]{1,256}$/u.test(s));
  const key = stable || webUrl(part.url)?.href || webUrl(part.file)?.href;
  return key ? { kind: 'image', key: 'img:' + key, media: part } : null;
}

export class RepeatTracker {
  constructor(settings, { gate, now = Date.now } = {}) {
    Object.assign(this, { settings, gate, now });
    this.streaks = new Map();
    this.last = new Map();
  }

  reset(chatKey) { this.streaks.delete(chatKey); }
  clear() { this.streaks.clear(); }
  noteSent(chatKey) { this.last.set(chatKey, this.now()); }

  observe(message) {
    const { chatKey, senderId } = message;
    const { enabled, windowMs, minCount, cooldownMs } = this.settings;
    if (!enabled || message.scope !== 'group') return null;
    const candidate = this.gate?.isIgnored(senderId) || this.gate?.isKnownBot(senderId) ? null : signature(message);
    if (!candidate) { this.reset(chatKey); return null; }
    const now = this.now();
    if (now >= (this.nextSweep ?? 0)) {
      this.nextSweep = now + Math.min(60000, windowMs);
      for (const [key, entry] of this.streaks) if (now - entry.updated > windowMs) this.streaks.delete(key);
      for (const [key, ts] of this.last) if (now - ts >= cooldownMs) this.last.delete(key);
    }
    let streak = this.streaks.get(chatKey);
    if (streak?.key !== candidate.key || now - streak.updated > windowMs) {
      streak = { key: candidate.key, senders: new Map(), fired: false };
      this.streaks.set(chatKey, streak);
    }
    streak.updated = now;
    if (streak.fired) return null;
    for (const [id, ts] of streak.senders) if (now - ts > windowMs) streak.senders.delete(id);
    streak.senders.set(senderId, now);
    if (streak.senders.size < minCount || now - (this.last.get(chatKey) ?? -Infinity) < cooldownMs) return null;
    streak.fired = true;
    streak.senders.clear();
    return candidate;
  }
}
