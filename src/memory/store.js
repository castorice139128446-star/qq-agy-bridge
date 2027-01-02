import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { readChatKey } from '../onebot.js';

const pendingRecallMs = 5 * 60 * 1000;
const words = /\p{Script=Han}+|[\p{Letter}\p{Number}]+/gu;
const han = /^\p{Script=Han}/u;
const newGroupHumans = "WHERE chat_key = ? AND scope = 'group' AND id > ? AND recalled = 0 AND is_self = 0 AND local_only = 0"
  + ' AND sender_id NOT IN (SELECT value FROM json_each(?)) AND ts >= ?';
const summaryEligible = `AND m.local_only = 0 AND (? IS NULL OR ((m.scope = 'private' OR m.is_self = 0)
  AND m.sender_id NOT IN (SELECT value FROM json_each(?))))`;
const promptSessionColumns = {
  last_seen_msg_id: 'INTEGER NOT NULL DEFAULT 0',
  persona_hash: "TEXT NOT NULL DEFAULT ''",
  prompt_memory: "TEXT NOT NULL DEFAULT '{}'",
};

export function tokenize(text) {
  const tokens = [];
  // Separate Han before matching other words so a Latin word cannot swallow adjacent Han.
  for (const match of text.normalize('NFKC').toLowerCase().replace(/\p{Script=Han}+/gu, ' $& ').matchAll(words)) {
    const word = match[0];
    if (!han.test(word)) {
      tokens.push(word);
      continue;
    }
    const characters = Array.from(word);
    if (characters.length === 1) tokens.push(word);
    for (let index = 1; index < characters.length; index++) tokens.push(characters[index - 1] + characters[index]);
  }
  return tokens;
}

export class MemoryStore {
  constructor(file, { now = Date.now } = {}) {
    if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
    this.now = now;
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY, chat_key TEXT NOT NULL, scope TEXT NOT NULL CHECK (scope IN ('group','private')),
        msg_id TEXT NOT NULL, sender_id TEXT NOT NULL, sender_name TEXT NOT NULL,
        reply_to_mid TEXT NOT NULL, content TEXT NOT NULL, ts INTEGER NOT NULL,
        recalled INTEGER NOT NULL DEFAULT 0, is_self INTEGER NOT NULL DEFAULT 0, media_json TEXT NOT NULL DEFAULT '[]',
        UNIQUE(chat_key, msg_id)
      );
      CREATE INDEX IF NOT EXISTS messages_chat_recent ON messages(chat_key, recalled, id DESC);
      CREATE INDEX IF NOT EXISTS messages_sender_recent ON messages(sender_id, ts DESC, id DESC) WHERE recalled = 0 AND is_self = 0;
      CREATE INDEX IF NOT EXISTS messages_wake_sender ON messages(chat_key, sender_id, ts DESC) WHERE recalled = 0 AND is_self = 0;
      CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
        terms, chat_key UNINDEXED, tokenize='unicode61 remove_diacritics 2'
      );
      CREATE TABLE IF NOT EXISTS pending_recalls (
        chat_key TEXT NOT NULL, msg_id TEXT NOT NULL, expires_at INTEGER NOT NULL,
        PRIMARY KEY(chat_key, msg_id)
      );
      CREATE INDEX IF NOT EXISTS pending_recalls_expiry ON pending_recalls(expires_at);
      CREATE TABLE IF NOT EXISTS chat_sessions (
        chat_key TEXT PRIMARY KEY, conversation_id TEXT NOT NULL DEFAULT '', turn_count INTEGER NOT NULL DEFAULT 0,
        rotations INTEGER NOT NULL DEFAULT 0, summary_cursor INTEGER NOT NULL DEFAULT 0,
        recall_epoch INTEGER NOT NULL DEFAULT 0,
        last_seen_msg_id INTEGER NOT NULL DEFAULT 0, persona_hash TEXT NOT NULL DEFAULT '', prompt_memory TEXT NOT NULL DEFAULT '{}'
      );
    `);
    this.statements = new Map();
    this.nextSweep = 0;
    this.transaction(() => {
      const messageColumns = this.db.prepare('PRAGMA table_info(messages)').all();
      if (!messageColumns.some((column) => column.name === 'local_only')) {
        this.db.exec('ALTER TABLE messages ADD COLUMN local_only INTEGER NOT NULL DEFAULT 0');
      }
      if (!messageColumns.some((column) => column.name === 'media_json')) {
        this.db.exec("ALTER TABLE messages ADD COLUMN media_json TEXT NOT NULL DEFAULT '[]'");
      }
      if (!messageColumns.some((column) => column.name === 'reply_target')) {
        this.db.exec("ALTER TABLE messages ADD COLUMN reply_target TEXT NOT NULL DEFAULT ''");
      }
      const columns = new Set(this.db.prepare('PRAGMA table_info(chat_sessions)').all().map((column) => column.name));
      for (const [name, definition] of Object.entries(promptSessionColumns)) {
        if (!columns.has(name)) this.db.exec(`ALTER TABLE chat_sessions ADD COLUMN ${name} ${definition}`);
      }
    });
  }

  query(sql) {
    if (!this.statements.has(sql)) this.statements.set(sql, this.db.prepare(sql));
    return this.statements.get(sql);
  }

  transaction(work) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const value = work();
      this.db.exec('COMMIT');
      return value;
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore if SQLite already rolled back */ }
      throw error;
    }
  }

  insert(message) {
    const { chatKey, scope, msgId, senderId, senderName, replyToMid = '', replyTarget = '', content, ts, isSelf = false, media = [] } = message;
    if (readChatKey(chatKey).scope !== scope || !msgId) throw new Error('消息编号或会话范围无效');
    return this.transaction(() => {
      const now = this.now();
      if (now >= this.nextSweep) {
        this.query('DELETE FROM pending_recalls WHERE expires_at <= ?').run(now);
        this.nextSweep = now + 60000;
      }
      const pending = this.query('SELECT 1 FROM pending_recalls WHERE chat_key = ? AND msg_id = ? AND expires_at > ?').get(chatKey, msgId, now);
      const local = Boolean(message.localOnly);
      const placeholder = content === '[AGY运维指令]' ? '[AGY运维指令]' : '[本地管理]';
      const quotedLocal = replyToMid && this.byMid(chatKey, replyToMid)?.local_only;
      const inserted = this.query(`INSERT INTO messages
        (chat_key, scope, msg_id, sender_id, sender_name, reply_to_mid, content, ts, recalled, is_self, media_json, reply_target, local_only)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(chat_key, msg_id) DO NOTHING RETURNING id`)
        .get(chatKey, scope, msgId, senderId, local ? '' : senderName, local || quotedLocal ? '' : replyToMid,
          local ? placeholder : content, ts, Number(Boolean(pending)), Number(isSelf),
          local ? '[]' : JSON.stringify(media), local ? '' : replyTarget, Number(local));
      if (!inserted) return null;
      const terms = !pending && !isSelf && !local ? tokenize(content).join(' ') : '';
      if (terms) this.query('INSERT INTO messages_fts(rowid, terms, chat_key) VALUES (?, ?, ?)').run(inserted.id, terms, chatKey);
      if (pending) this.query('DELETE FROM pending_recalls WHERE chat_key = ? AND msg_id = ?').run(chatKey, msgId);
      return { id: inserted.id, recalled: Boolean(pending) };
    });
  }

  recall(chatKey, msgId) {
    readChatKey(chatKey);
    return this.transaction(() => {
      const row = this.query('SELECT id, recalled, local_only FROM messages WHERE chat_key = ? AND msg_id = ?').get(chatKey, msgId);
      if (!row) {
        this.query(`INSERT INTO pending_recalls(chat_key, msg_id, expires_at) VALUES (?, ?, ?)
          ON CONFLICT(chat_key, msg_id) DO UPDATE SET expires_at = excluded.expires_at`).run(chatKey, msgId, this.now() + pendingRecallMs);
        return false;
      }
      if (row.recalled) return false;
      this.query('UPDATE messages SET recalled = 1 WHERE chat_key = ? AND id = ?').run(chatKey, row.id);
      if (row.local_only) return false; // Local commands never contributed to the model session.
      this.query('DELETE FROM messages_fts WHERE chat_key = ? AND rowid = ?').run(chatKey, row.id);
      this.query(`INSERT INTO chat_sessions(chat_key, recall_epoch) VALUES (?, 1) ON CONFLICT(chat_key) DO UPDATE SET
        recall_epoch = recall_epoch + 1, conversation_id = '', turn_count = 0,
        last_seen_msg_id = 0, persona_hash = '', prompt_memory = '{}'`).run(chatKey);
      return true;
    });
  }

  byMid(chatKey, msgId) {
    readChatKey(chatKey);
    return this.query('SELECT * FROM messages WHERE chat_key = ? AND msg_id = ? AND recalled = 0').get(chatKey, msgId);
  }

  latestSenderName(chatKey, senderId) {
    readChatKey(chatKey);
    return this.query(`SELECT sender_name FROM messages
      WHERE chat_key = ? AND sender_id = ? AND is_self = 0 AND recalled = 0 AND local_only = 0 AND sender_name NOT IN ('', sender_id)
      ORDER BY id DESC LIMIT 1`).get(chatKey, senderId)?.sender_name ?? '';
  }

  privatePeerIds() {
    return this.query("SELECT chat_key FROM messages WHERE scope = 'private' AND local_only = 0 GROUP BY chat_key ORDER BY MAX(id) DESC")
      .all().map(({ chat_key }) => readChatKey(chat_key).id);
  }

  hasPrivatePeer(chatKey) {
    if (readChatKey(chatKey).scope !== 'private') return false;
    return Boolean(this.query("SELECT 1 FROM messages WHERE chat_key = ? AND is_self = 0 AND recalled = 0 AND local_only = 0 LIMIT 1").get(chatKey));
  }

  latestSelfTimestamp(chatKey) {
    readChatKey(chatKey);
    return this.query('SELECT COALESCE(MAX(ts), 0) AS ts FROM messages WHERE chat_key = ? AND is_self = 1 AND local_only = 0').get(chatKey).ts;
  }

  latestSelfId(chatKey) {
    readChatKey(chatKey);
    return this.query('SELECT COALESCE(MAX(id), 0) AS id FROM messages WHERE chat_key = ? AND is_self = 1 AND local_only = 0').get(chatKey).id;
  }

  countMessagesAfter(chatKey, afterRowId) {
    readChatKey(chatKey);
    return this.query('SELECT COUNT(*) AS count FROM messages WHERE chat_key = ? AND id > ? AND recalled = 0 AND local_only = 0')
      .get(chatKey, afterRowId)?.count ?? 0;
  }

  groupChatKeys() {
    return this.query("SELECT DISTINCT chat_key FROM messages WHERE scope = 'group' AND local_only = 0").all().map(({ chat_key }) => chat_key);
  }

  groupHumanActivity(chatKey, afterId, botIds, sinceTs = 0) {
    if (readChatKey(chatKey).scope !== 'group') return null;
    return this.query('SELECT COUNT(*) AS count, MAX(ts) AS latestTs FROM messages ' + newGroupHumans)
      .get(chatKey, afterId, JSON.stringify(botIds), sinceTs);
  }

  groupHumanTail(chatKey, afterId, botIds, limit, sinceTs = 0) {
    if (readChatKey(chatKey).scope !== 'group') return [];
    return this.query('SELECT id, msg_id, sender_id, sender_name, ts, content, media_json, reply_to_mid FROM messages ' + newGroupHumans + ' ORDER BY id DESC LIMIT ?')
      .all(chatKey, afterId, JSON.stringify(botIds), sinceTs, limit).reverse();
  }

  wakeMessages(chatKey, anchor, recentMs, excluded) {
    const { scope } = readChatKey(chatKey);
    const lastReply = this.query(`SELECT MAX(m.id) AS id FROM messages m LEFT JOIN messages quoted
      ON quoted.chat_key = m.chat_key AND quoted.msg_id = m.reply_to_mid
      WHERE m.chat_key = ? AND m.is_self = 1 AND m.local_only = 0 AND m.id < ? AND m.ts >= ?
      AND (? OR m.reply_target = ? OR quoted.sender_id = ? OR instr(' ' || m.content || ' ', ' @' || ? || ' ') > 0)`)
      .get(chatKey, anchor.id, anchor.ts - recentMs, Number(scope === 'private'), anchor.sender_id, anchor.sender_id, anchor.sender_id).id ?? 0;
    return this.query(`SELECT * FROM messages WHERE chat_key = ? AND sender_id = ? AND ts BETWEEN ? AND ?
      AND id > ? AND id < ? AND recalled = 0 AND is_self = 0 AND local_only = 0 AND msg_id NOT LIKE 'poke:%'
      AND trim(replace(content, '@你', '')) <> '' AND msg_id NOT IN (SELECT value FROM json_each(?))
      ORDER BY id DESC LIMIT 2`).all(chatKey, anchor.sender_id, anchor.ts - recentMs, anchor.ts, lastReply, anchor.id, JSON.stringify(excluded));
  }

  annotateSelf(chatKey, msgId, senderId, content, replyTarget = '', replyToMid = '') {
    readChatKey(chatKey);
    return this.query("UPDATE messages SET content = coalesce(?, content), reply_target = coalesce(nullif(?, ''), reply_target), reply_to_mid = coalesce(nullif(?, ''), reply_to_mid) WHERE chat_key = ? AND msg_id = ? AND sender_id = ? AND is_self = 1 AND local_only = 0")
      .run(content, replyTarget, replyToMid, chatKey, msgId, senderId).changes > 0;
  }

  recentMediaMessage(chatKey, senderId, sinceTs, excludedSenders = [], types = ['image']) {
    readChatKey(chatKey);
    const allowed = new Set(types);
    const rows = this.query(`SELECT id, sender_id, sender_name, msg_id, ts, media_json FROM messages
      WHERE chat_key = ? AND ts >= ? AND recalled = 0 AND is_self = 0 AND local_only = 0
        AND sender_id NOT IN (SELECT value FROM json_each(?)) AND media_json <> '[]'
      ORDER BY (sender_id = ?) DESC, ts DESC, id DESC`)
      .iterate(chatKey, sinceTs, JSON.stringify(excludedSenders), senderId);
    for (const row of rows) {
      let media;
      try { media = JSON.parse(row.media_json); } catch { continue; }
      if (Array.isArray(media) && media.some((part) => allowed.has(part?.type))) return { ...row, media };
    }
    return null;
  }

  recentImageMessage(chatKey, senderId, sinceTs, excludedSenders = []) {
    return this.recentMediaMessage(chatKey, senderId, sinceTs, excludedSenders, ['image']);
  }

  recentVideoMessage(chatKey, { sinceTs = 0, anchorTs = 0, excludedSenders = [] } = {}) {
    readChatKey(chatKey);
    const excluded = JSON.stringify(excludedSenders);
    const findIn = (minTs, maxTs) => {
      const rows = this.query(`SELECT id, sender_id, msg_id, ts, media_json FROM messages
        WHERE chat_key = ? AND ts >= ? AND (? <= 0 OR ts <= ?) AND recalled = 0 AND is_self = 0 AND local_only = 0
          AND sender_id NOT IN (SELECT value FROM json_each(?)) AND media_json <> '[]'
        ORDER BY ts DESC, id DESC`)
        .iterate(chatKey, minTs, maxTs, maxTs, excluded);
      for (const row of rows) {
        let media;
        try { media = JSON.parse(row.media_json); } catch { continue; }
        if (Array.isArray(media) && media.some((part) => part?.type === 'video')) return { ...row, media };
      }
      return null;
    };
    if (anchorTs > 0) {
      const nearAnchor = findIn(Math.max(0, anchorTs - 10 * 60 * 1000), anchorTs);
      if (nearAnchor) return nearAnchor;
    }
    return findIn(sinceTs, 0);
  }

  mediaMessage(chatKey, msgId) {
    readChatKey(chatKey);
    const row = this.query('SELECT content, recalled, media_json, local_only FROM messages WHERE chat_key = ? AND msg_id = ?').get(chatKey, msgId);
    if (row?.local_only) return { content: '', media: [], recalled: Boolean(row.recalled) };
    if (row) return { content: row.content, recalled: Boolean(row.recalled), media: JSON.parse(row.media_json) };
    const pending = this.query('SELECT 1 FROM pending_recalls WHERE chat_key = ? AND msg_id = ? AND expires_at > ?').get(chatKey, msgId, this.now());
    if (pending) return { recalled: true };
  }

  mediaMeta(chatKey, msgId) {
    readChatKey(chatKey);
    const row = this.query('SELECT id, reply_to_mid, ts, is_self, sender_id, sender_name, recalled, local_only FROM messages WHERE chat_key = ? AND msg_id = ?').get(chatKey, msgId);
    if (!row || row.local_only || row.recalled) return null;
    return {
      id: row.id, replyToMid: row.reply_to_mid ?? '', ts: row.ts,
      isSelf: Boolean(row.is_self), senderId: row.sender_id ?? '', senderName: row.sender_name ?? '',
    };
  }

  evidenceIntact(chatKey, ids) {
    if (chatKey !== null) readChatKey(chatKey);
    const unique = [...new Set(ids)];
    if (!unique.length) return true;
    return this.query(`SELECT COUNT(*) AS n FROM messages WHERE recalled = 0 AND local_only = 0
      AND (? IS NULL OR chat_key = ?) AND id IN (SELECT value FROM json_each(?))`)
      .get(chatKey, chatKey, JSON.stringify(unique)).n === unique.length;
  }

  fresh(chatKey, count) {
    readChatKey(chatKey);
    return this.query('SELECT * FROM messages WHERE chat_key = ? AND recalled = 0 AND local_only = 0 ORDER BY id DESC LIMIT ?').all(chatKey, count).reverse();
  }

  messagesSince(chatKey, after, through, limit = -1) {
    readChatKey(chatKey);
    return this.query('SELECT * FROM messages WHERE chat_key = ? AND recalled = 0 AND local_only = 0 AND id > ? AND id <= ? ORDER BY id DESC LIMIT ?')
      .all(chatKey, after, through, limit).reverse();
  }

  search(chatKey, terms, excluded, count, {
    crossChatMemory = false, seenFrom = 0, seenThrough = 0,
    allowedPrivateKeys = null, allowedGroupKeys = null, ignoredBotIds = [],
  } = {}) {
    readChatKey(chatKey);
    const match = [...new Set(terms)].filter(Boolean).slice(0, 40).map((term) => `"${term.replaceAll('"', '""')}"`).join(' OR ');
    if (!match || !count) return [];
    const privJson = allowedPrivateKeys === null ? null : JSON.stringify(allowedPrivateKeys);
    const grpJson = allowedGroupKeys === null ? null : JSON.stringify(allowedGroupKeys);
    const ignoredJson = JSON.stringify(ignoredBotIds);
    return this.query(`SELECT m.* FROM messages_fts AS f JOIN messages AS m ON m.id = f.rowid AND m.chat_key = f.chat_key
      WHERE messages_fts MATCH ? AND (? OR m.chat_key = ?) AND m.recalled = 0 AND m.is_self = 0 AND m.local_only = 0
        AND m.sender_id NOT IN (SELECT value FROM json_each(?))
        AND (? IS NULL OR m.scope <> 'private' OR m.chat_key IN (SELECT value FROM json_each(?)))
        AND (? IS NULL OR m.scope <> 'group' OR m.chat_key IN (SELECT value FROM json_each(?)))
        AND m.id NOT IN (SELECT value FROM json_each(?))
        AND (m.chat_key <> ? OR m.id NOT BETWEEN ? AND ?)
      ORDER BY bm25(messages_fts), m.id DESC LIMIT ?`).all(
      match, Number(crossChatMemory), chatKey, ignoredJson,
      privJson, privJson, grpJson, grpJson,
      JSON.stringify(excluded), chatKey, seenFrom, seenThrough, count,
    );
  }

  recentBySenders(chatKey, senderIds, excluded, count, {
    includePrivate = true, allowedPrivateKeys = null, allowedGroupKeys = null, ignoredBotIds = [],
  } = {}) {
    readChatKey(chatKey);
    if (!count || !senderIds.length) return [];
    const privJson = allowedPrivateKeys === null ? null : JSON.stringify(allowedPrivateKeys);
    const grpJson = allowedGroupKeys === null ? null : JSON.stringify(allowedGroupKeys);
    const ignoredJson = JSON.stringify(ignoredBotIds);
    return this.query(`SELECT * FROM messages WHERE chat_key <> ? AND recalled = 0 AND is_self = 0 AND local_only = 0
      AND (? OR scope <> 'private')
      AND sender_id NOT IN (SELECT value FROM json_each(?))
      AND (? IS NULL OR scope <> 'private' OR chat_key IN (SELECT value FROM json_each(?)))
      AND (? IS NULL OR scope <> 'group' OR chat_key IN (SELECT value FROM json_each(?)))
      AND sender_id IN (SELECT value FROM json_each(?)) AND id NOT IN (SELECT value FROM json_each(?))
      ORDER BY (chat_key = 'private:' || sender_id) DESC, ts DESC, id DESC LIMIT ?`)
      .all(chatKey, Number(includePrivate), ignoredJson, privJson, privJson, grpJson, grpJson, JSON.stringify(senderIds), JSON.stringify(excluded), count);
  }

  recentCrossChat(chatKey, senderIds, excluded, { sinceTs = 0, limit = 8, includePrivate = true, ignoredBotIds = [] } = {}) {
    const { scope, id } = readChatKey(chatKey);
    if (!limit || !senderIds.length) return [];
    const sendersJson = JSON.stringify(senderIds);
    const excludedSet = new Set(excluded);
    const excludedJson = JSON.stringify(excluded);
    const ignoredJson = JSON.stringify(ignoredBotIds);
    const anchors = this.query(`SELECT * FROM messages
      WHERE chat_key <> ? AND recalled = 0 AND is_self = 0 AND local_only = 0
        AND ts >= ? AND (? OR scope <> 'private')
        AND sender_id IN (SELECT value FROM json_each(?))
      ORDER BY ts DESC, id DESC LIMIT ?`)
      .all(chatKey, sinceTs, Number(includePrivate), sendersJson, limit * 2);
    const humans = anchors.filter((row) => !excludedSet.has(row.id));
    if (scope === 'private') {
      const byId = new Map();
      const targetGroups = [];
      for (const row of anchors) {
        if (row.scope === 'group' && !targetGroups.some((g) => g.chatKey === row.chat_key)) {
          targetGroups.push({ chatKey: row.chat_key, anchorId: row.id, latestTs: row.ts });
        }
      }
      if (!targetGroups.length) {
        const shared = this.speakerGroups(id, 4);
        const recentFloor = sinceTs + 90 * 60000;
        if (shared.length) {
          const latest = this.query(`SELECT chat_key, MAX(id) AS anchorId, MAX(ts) AS latestTs FROM messages
            WHERE chat_key IN (SELECT value FROM json_each(?)) AND recalled = 0 AND local_only = 0
              AND ts >= ? AND sender_id NOT IN (SELECT value FROM json_each(?))
            GROUP BY chat_key ORDER BY latestTs DESC LIMIT 1`)
            .get(JSON.stringify(shared), recentFloor, ignoredJson);
          if (latest?.chat_key) targetGroups.push({ chatKey: latest.chat_key, anchorId: latest.anchorId, latestTs: latest.latestTs });
        }
      }
      for (const group of targetGroups.slice(0, 2)) {
        const before = this.query(`SELECT * FROM messages
          WHERE chat_key = ? AND recalled = 0 AND local_only = 0 AND ts >= ?
            AND sender_id NOT IN (SELECT value FROM json_each(?))
            AND id < ? AND id NOT IN (SELECT value FROM json_each(?))
          ORDER BY id DESC LIMIT 2`).all(group.chatKey, sinceTs, ignoredJson, group.anchorId, excludedJson);
        const fromAnchor = this.query(`SELECT * FROM messages
          WHERE chat_key = ? AND recalled = 0 AND local_only = 0 AND ts >= ?
            AND sender_id NOT IN (SELECT value FROM json_each(?))
            AND id >= ? AND id NOT IN (SELECT value FROM json_each(?))
          ORDER BY id ASC LIMIT ?`).all(group.chatKey, sinceTs, ignoredJson, group.anchorId, excludedJson, limit);
        const tail = this.query(`SELECT * FROM messages
          WHERE chat_key = ? AND recalled = 0 AND local_only = 0 AND ts >= ?
            AND sender_id NOT IN (SELECT value FROM json_each(?))
            AND id NOT IN (SELECT value FROM json_each(?))
          ORDER BY id DESC LIMIT ?`).all(group.chatKey, Math.max(sinceTs, group.latestTs - 120000), ignoredJson, excludedJson, limit);
        for (const row of [...before, ...fromAnchor, ...tail]) byId.set(row.id, row);
      }
      for (const row of humans) byId.set(row.id, row);
      return [...byId.values()].sort((a, b) => b.ts - a.ts || b.id - a.id).slice(0, limit).reverse();
    }
    const privateKeys = includePrivate ? senderIds.map((uid) => `private:${uid}`).filter((key) => key !== chatKey) : [];
    const groupKeys = [...new Set(anchors.filter((row) => row.scope === 'group').map((row) => row.chat_key))];
    const selfRows = [];
    if (privateKeys.length) {
      selfRows.push(...this.query(`SELECT * FROM messages
        WHERE chat_key IN (SELECT value FROM json_each(?)) AND recalled = 0 AND is_self = 1 AND local_only = 0
          AND ts >= ? AND id NOT IN (SELECT value FROM json_each(?))
        ORDER BY ts DESC, id DESC LIMIT ?`)
        .all(JSON.stringify(privateKeys), sinceTs, excludedJson, limit * 2));
    }
    if (groupKeys.length) {
      const groupSelf = this.query(`SELECT * FROM messages
        WHERE chat_key IN (SELECT value FROM json_each(?)) AND recalled = 0 AND is_self = 1 AND local_only = 0
          AND ts >= ? AND id NOT IN (SELECT value FROM json_each(?))
        ORDER BY ts DESC, id DESC LIMIT ?`)
        .all(JSON.stringify(groupKeys), sinceTs, excludedJson, limit * 3);
      const senderSet = new Set(senderIds);
      const humanByChat = new Map();
      for (const row of anchors) {
        if (row.scope !== 'group') continue;
        const list = humanByChat.get(row.chat_key) ?? [];
        list.push(row);
        humanByChat.set(row.chat_key, list);
      }
      for (const row of groupSelf) {
        const peers = humanByChat.get(row.chat_key) ?? [];
        const near = senderSet.has(row.reply_target)
          || peers.some((peer) => row.id > peer.id && row.id - peer.id <= 4 && row.ts >= peer.ts && row.ts - peer.ts <= 120000);
        if (near) selfRows.push(row);
      }
    }
    const byId = new Map();
    for (const row of [...humans, ...selfRows]) byId.set(row.id, row);
    return [...byId.values()].sort((a, b) => b.ts - a.ts || b.id - a.id).slice(0, limit).reverse();
  }

  speakerGroups(senderId, limit = 6) {
    return this.query(`SELECT chat_key FROM messages
      WHERE sender_id = ? AND scope = 'group' AND recalled = 0 AND is_self = 0 AND local_only = 0
      GROUP BY chat_key ORDER BY MAX(ts) DESC LIMIT ?`).all(senderId, limit).map(({ chat_key }) => chat_key);
  }

  session(chatKey) {
    readChatKey(chatKey);
    return this.query('SELECT * FROM chat_sessions WHERE chat_key = ?').get(chatKey)
      ?? { conversation_id: '', turn_count: 0, rotations: 0, summary_cursor: 0, recall_epoch: 0, last_seen_msg_id: 0, persona_hash: '', prompt_memory: '{}' };
  }

  saveTurn(chatKey, conversationId, epoch, { lastSeenMsgId = 0, personaHash = '', memory = {} } = {}) {
    readChatKey(chatKey);
    return this.query(`INSERT INTO chat_sessions(chat_key, conversation_id, turn_count, last_seen_msg_id, persona_hash, prompt_memory)
      VALUES (?, ?, 1, ?, ?, ?)
      ON CONFLICT(chat_key) DO UPDATE SET conversation_id = excluded.conversation_id,
        turn_count = CASE WHEN chat_sessions.conversation_id = excluded.conversation_id THEN turn_count + 1 ELSE 1 END,
        last_seen_msg_id = excluded.last_seen_msg_id, persona_hash = excluded.persona_hash, prompt_memory = excluded.prompt_memory
      WHERE recall_epoch = ?`).run(chatKey, conversationId,
      lastSeenMsgId, conversationId ? personaHash : '', conversationId ? JSON.stringify(memory) : '{}', epoch).changes === 1;
  }

  rotate(chatKey, epoch, threshold) {
    readChatKey(chatKey);
    return this.query(`UPDATE chat_sessions SET conversation_id = '', turn_count = 0, rotations = rotations + 1,
      last_seen_msg_id = 0, persona_hash = '', prompt_memory = '{}'
      WHERE chat_key = ? AND recall_epoch = ? AND turn_count >= ?`).run(chatKey, epoch, threshold).changes === 1;
  }

  resetConversation(chatKey, epoch) {
    readChatKey(chatKey);
    this.query(`UPDATE chat_sessions SET conversation_id = '', turn_count = 0,
      last_seen_msg_id = 0, persona_hash = '', prompt_memory = '{}' WHERE chat_key = ? AND recall_epoch = ?`).run(chatKey, epoch);
  }

  advanceSummary(chatKey, cursor) {
    readChatKey(chatKey);
    this.query(`INSERT INTO chat_sessions(chat_key, summary_cursor) VALUES (?, ?)
      ON CONFLICT(chat_key) DO UPDATE SET summary_cursor = MAX(summary_cursor, excluded.summary_cursor)`).run(chatKey, cursor);
  }

  unsummarized(chatKey, after, through, limit) {
    readChatKey(chatKey);
    return this.query(`SELECT * FROM messages WHERE chat_key = ? AND recalled = 0 AND local_only = 0 AND id > ? AND id <= ?
      ORDER BY id LIMIT ?`).all(chatKey, after, through, limit);
  }

  hasSummaryBatch(chatKey, after, limit, excludedSenders) {
    readChatKey(chatKey);
    const excluded = excludedSenders == null ? null : JSON.stringify([...excludedSenders]);
    return Boolean(this.query(`SELECT 1 FROM messages AS m WHERE chat_key = ? AND recalled = 0 AND id > ?
      ${summaryEligible} ORDER BY id LIMIT 1 OFFSET ?`).get(chatKey, after, excluded, excluded, limit - 1));
  }

  latestId(chatKey) {
    readChatKey(chatKey);
    return this.query('SELECT COALESCE(MAX(id), 0) AS id FROM messages WHERE chat_key = ? AND local_only = 0').get(chatKey).id;
  }

  summaryChats(groupBatchSize, privateBatchSize = groupBatchSize, excludedSenders) {
    const excluded = excludedSenders == null ? null : JSON.stringify([...excludedSenders]);
    return this.query(`SELECT m.chat_key FROM messages AS m LEFT JOIN chat_sessions AS s USING (chat_key)
      WHERE m.recalled = 0 AND m.id > COALESCE(s.summary_cursor, 0) ${summaryEligible}
      GROUP BY m.chat_key HAVING COUNT(*) >= CASE WHEN m.scope = 'private' THEN ? ELSE ? END`)
      .all(excluded, excluded, privateBatchSize, groupBatchSize).map((row) => row.chat_key);
  }

  stats() {
    return this.query(`SELECT m.chat_key, m.scope, COUNT(*) AS messages, SUM(m.recalled) AS recalled,
      COALESCE(s.rotations, 0) AS rotations FROM messages AS m LEFT JOIN chat_sessions AS s USING (chat_key)
      WHERE m.local_only = 0 GROUP BY m.chat_key ORDER BY m.chat_key`).all();
  }

  close() { this.db.close(); }
}
