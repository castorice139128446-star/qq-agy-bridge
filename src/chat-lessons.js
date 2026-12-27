import { randomUUID } from 'node:crypto';
import { isQqId } from './config.js';
import { validLessonText, validWords } from './directives.js';
import { LocalList } from './local-list.js';

const hour = 3600000;
const normalize = (text) => text.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim();
const chat = (value) => typeof value === 'string' && /^(?:group|private):[1-9]\d{0,19}$/u.test(value);
const stamp = (value) => Number.isSafeInteger(value) && value >= 0;
const id = (value) => typeof value === 'string' && /^[a-z0-9_-]{1,40}$/iu.test(value);

function validCombo(row) {
  return id(row.id) && chat(row.chatKey) && isQqId(row.creatorId) && validWords(row.triggers, 5)
    && typeof row.stickerId === 'string' && /^(?:[a-f0-9]{8}|[a-f0-9]{32}|s\d{2,6})$/u.test(row.stickerId)
    && ['sticker_first', 'text_first'].includes(row.order) && validLessonText(row.text, 80, true) && stamp(row.createdAt);
}

function memeTriggers(row) {
  if (Array.isArray(row.triggers) && row.triggers.length) return row.triggers;
  return typeof row.trigger === 'string' && row.trigger ? [row.trigger] : [];
}

function validMeme(row) {
  const hasList = row.triggers !== undefined;
  return id(row.id) && (row.scope === 'global' || chat(row.scope)) && (row.creatorId === undefined || isQqId(row.creatorId))
    && validLessonText(row.trigger, hasList ? 220 : 40)
    && (!hasList || validWords(row.triggers, 5))
    && validLessonText(row.reply, 120) && stamp(row.updatedAt);
}

function validEvent(row) {
  return id(row.id) && chat(row.chatKey) && row.chatKey.startsWith('group:') && validLessonText(row.title, 60)
    && validWords(row.keywords, 8) && stamp(row.createdAt) && stamp(row.expiresAt)
    && row.expiresAt - row.createdAt >= 6 * hour && row.expiresAt - row.createdAt <= 72 * hour;
}

function validOwnerNote(row) {
  return id(row.id) && isQqId(row.creatorId) && validLessonText(row.text, 120) && stamp(row.updatedAt);
}

function activeEvents(rows, now) {
  const counts = new Map();
  return rows.filter(({ chatKey, expiresAt, createdAt }) => {
    const count = counts.get(chatKey) ?? 0;
    if (expiresAt <= now || createdAt > now || count >= 10) return false;
    counts.set(chatKey, count + 1);
    return true;
  });
}

export class ChatLessons {
  constructor(dataDir, { now = Date.now, log = console } = {}) {
    this.now = now;
    this.combos = new LocalList(dataDir, 'stickers/combos.json', 60, validCombo, log);
    this.memes = new LocalList(dataDir, 'memes.json', 120, validMeme, log);
    this.events = new LocalList(dataDir, 'group-events.json', 50, validEvent, log);
    this.ownerNotes = new LocalList(dataDir, 'owner-notes.json', 20, validOwnerNote, log);
    this.prune();
  }

  prune() {
    const rows = activeEvents(this.events.rows, this.now());
    if (rows.length !== this.events.rows.length) this.events.save(rows);
    return rows;
  }

  context(chatKey, focus, hasSticker, { ownerIds = [] } = {}) {
    const text = normalize(focus);
    const match = (word) => text.includes(normalize(word));
    const ownerSet = new Set(ownerIds);
    const byRank = (hit, time) => (a, b) => Number(hit(b)) - Number(hit(a)) || b[time] - a[time];
    const ranked = (rows, hit, time) => rows.sort(byRank(hit, time)).slice(0, 12);
    const combos = ranked(this.combos.rows.filter((row) => row.chatKey === chatKey && hasSticker?.(row.stickerId)),
      (row) => row.triggers.some(match), 'createdAt').map(({ triggers, order, stickerId, text }) =>
      triggers.join(',') + ' -> [' + (order === 'sticker_first' ? '先图后字' : '先字后图') + '] ' + stickerId + ' + ' + text);
    const localRows = this.memes.rows.filter((row) => row.scope === chatKey);
    const local = new Set(localRows.flatMap((row) => memeTriggers(row).map(normalize)));
    const localOwner = new Set(localRows.filter((row) => ownerSet.has(row.creatorId))
      .flatMap((row) => memeTriggers(row).map(normalize)));
    const isOwnerGlobal = (row) => row.scope === 'global' && ownerSet.has(row.creatorId);
    const memeHit = (row) => memeTriggers(row).some(match);
    // Owner-taught global memes stay pinned in every turn and cannot be shadowed by a non-owner local meme.
    const pinnedMemes = this.memes.rows.filter((row) => isOwnerGlobal(row)
      && memeTriggers(row).some((word) => !localOwner.has(normalize(word)))).sort(byRank(memeHit, 'updatedAt'));
    const regularVisible = this.memes.rows.filter((row) => !isOwnerGlobal(row)
      && (row.scope === chatKey || (row.scope === 'global' && memeTriggers(row).some((word) => !local.has(normalize(word))))));
    const memes = [...pinnedMemes, ...ranked(regularVisible, memeHit, 'updatedAt')]
      .map(({ trigger, reply }) => ({ trigger, reply }));
    const events = this.prune().filter((row) => row.chatKey === chatKey).map(({ title, keywords }) => ({ title, keywords }));
    const ownerNotes = this.ownerNotes.rows.map(({ text }) => text);
    return { combos, memes, events, ...(ownerNotes.length ? { ownerNotes } : {}) };
  }

  apply({ combo, meme, event, ownerNote }, { chatKey, userId, owner, resolveSticker }) {
    if (!chat(chatKey) || !isQqId(userId)) return false;
    const now = this.now();
    const editable = (row) => owner || row.creatorId === userId;
    const operations = [];
    if (combo) {
      const remove = combo.op === 'DELETE_COMBO';
      const terms = (remove ? [combo.target] : combo.triggers).map(normalize);
      const matches = this.combos.rows.filter((row) => row.chatKey === chatKey &&
        ((remove && row.id === combo.target) || row.triggers.some((word) => terms.includes(normalize(word)))));
      const [prior] = matches;
      if (matches.length > 1 || (prior && !editable(prior)) || (remove && !prior)) return false;
      const next = this.combos.rows.filter((row) => row !== prior);
      if (!remove) {
        const stickerId = resolveSticker?.(combo.stickerId);
        if (!stickerId) return false;
        next.unshift({ id: prior?.id ?? randomUUID(), chatKey, creatorId: userId, triggers: combo.triggers,
          stickerId, order: combo.order, text: combo.text, createdAt: now });
      }
      operations.push([this.combos, next]);
    }
    if (meme) {
      const remove = meme.op === 'FORGET_MEME';
      const terms = (remove ? [meme.trigger] : (meme.triggers ?? [meme.trigger])).map(normalize);
      const findAll = (scope) => this.memes.rows.filter((row) => row.scope === scope
        && memeTriggers(row).some((word) => terms.includes(normalize(word))));
      const scope = meme.scope === 'chat' ? chatKey : 'global';
      const matches = remove
        ? (findAll(chatKey).length ? findAll(chatKey) : findAll('global'))
        : findAll(scope);
      const [prior] = matches;
      if (matches.length > 1 || (prior && !editable(prior)) || (remove && !prior)) return false;
      const next = this.memes.rows.filter((row) => row !== prior);
      if (!remove) {
        const triggers = meme.triggers ?? [meme.trigger];
        next.unshift({ id: prior?.id ?? randomUUID(), creatorId: userId, trigger: triggers.join(','),
          ...(triggers.length > 1 ? { triggers } : {}), reply: meme.reply, scope, updatedAt: now });
      }
      operations.push([this.memes, next]);
    }
    if (event) {
      if (!chatKey.startsWith('group:')) return false;
      const prior = this.prune().filter((row) => row.chatKey !== chatKey || normalize(row.title) !== normalize(event.title));
      const row = { id: randomUUID(), chatKey, title: event.title, keywords: event.keywords,
        createdAt: now, expiresAt: now + event.hours * hour };
      if (!validEvent(row)) return false;
      operations.push([this.events, activeEvents([row, ...prior], now)]);
    }
    if (ownerNote) {
      if (!owner) return false;
      const remove = ownerNote.op === 'FORGET_OWNER_NOTE';
      if (remove) {
        const key = normalize(ownerNote.target);
        const exact = this.ownerNotes.rows.filter((row) => row.id === ownerNote.target || normalize(row.text) === key);
        const matches = exact.length ? exact : this.ownerNotes.rows.filter((row) => normalize(row.text).includes(key));
        if (matches.length !== 1) return false;
        operations.push([this.ownerNotes, this.ownerNotes.rows.filter((row) => row !== matches[0])]);
      } else {
        const key = normalize(ownerNote.text);
        const prior = this.ownerNotes.rows.find((row) => normalize(row.text) === key);
        const next = this.ownerNotes.rows.filter((row) => row !== prior);
        next.unshift({ id: prior?.id ?? randomUUID(), creatorId: userId, text: ownerNote.text, updatedAt: now });
        operations.push([this.ownerNotes, next]);
      }
    }
    // Full lists reject new entries rather than evicting another chat's records.
    return operations.every(([list, rows]) => !list.disabled && rows.length <= list.limit && rows.every(list.valid))
      && operations.every(([list, rows]) => list.save(rows));
  }
}
