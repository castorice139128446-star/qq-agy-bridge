import { setTimeout as delay } from 'node:timers/promises';
import { isQqId } from './config.js';
import { idString, normalizeHistoryEvent } from './onebot.js';
import { ownerCommand, isOwnerReport, isAgyOpsText } from './owner-commands.js';

const counters = () => ({ friends: 0, messages: 0, checked: 0, failed: 0, uidFailed: 0, recovered: 0 });
const systemPeers = new Set(['10000', '10001', '66600000']);

export class PrivateCatchup {
  constructor(config, { client, gate, store, memory, offerBatch, log }) {
    Object.assign(this, { config, client, gate, store, memory, offerBatch, log });
    this.settings = config.privateCatchup;
    this.status = { state: this.settings.enabled ? 'idle' : 'disabled', ...counters() };
    this.tasks = new Set();
  }

  start(selfId, isCurrent) {
    if (!this.settings.enabled) return;
    this.cancel();
    const controller = new AbortController();
    this.controller = controller;
    const { signal } = controller;
    const current = () => !signal.aborted && isCurrent();
    this.status = { state: 'waiting', ...counters() };
    const task = delay(this.settings.delayMs, undefined, { signal, ref: false }).then(async () => {
      if (!current()) return;
      this.status.state = 'scanning';
      const counts = await this.scan(selfId, signal, current);
      if (!current()) return;
      this.status = { state: 'completed', ...counts };
      if (counts.messages) this.log.info?.(`私聊补回发现 ${counts.friends} 位好友共 ${counts.messages} 条离线消息`);
    }).catch(() => {
      if (!current()) return;
      this.status.state = 'failed';
      this.log.warn('私聊补回扫描失败');
    }).finally(() => this.tasks.delete(task));
    this.tasks.add(task);
  }

  cancel() {
    this.controller?.abort();
    this.controller = null;
    if (['waiting', 'scanning'].includes(this.status.state)) this.status.state = 'cancelled';
  }

  async stop() {
    this.cancel();
    await Promise.all(this.tasks);
  }

  async scan(selfId, signal, current) {
    const counts = counters();
    const deadline = performance.now() + 60000;
    const remaining = () => Math.floor(deadline - performance.now());
    let remote = [];
    try {
      const list = await this.client.action('get_friend_list', {}, { signal });
      if (!Array.isArray(list)) throw new Error('好友列表格式无效');
      remote = list.map((friend) => idString(friend?.user_id));
    } catch {
      if (current()) this.log.warn('私聊补回获取好友列表失败，将检查本地已知账号');
    }
    if (!current()) return counts;

    const { access } = this.config;
    const peers = new Set();
    for (const peer of [...access.ownerIds, ...access.privateWhitelist, ...this.store.privatePeerIds(), ...remote]) {
      if (!isQqId(peer) || peer === selfId || systemPeers.has(peer) || this.gate.isKnownBot(peer)
          || this.gate.isIgnored(peer) || !this.gate.allows('private:' + peer)) continue;
      peers.add(peer);
      if (peers.size >= this.settings.maxFriends) break;
    }

    for (const peer of peers) {
      if (!current() || remaining() < 1) break;
      counts.checked++;
      let records;
      for (let attempt = 0; attempt < 2 && current(); attempt++) {
        if (attempt && remaining() <= 500) break;
        if (attempt) await delay(500, undefined, { signal });
        if (!current() || remaining() < 1) break;
        try {
          const result = await this.client.action('get_friend_msg_history', {
            user_id: Number(peer) <= Number.MAX_SAFE_INTEGER ? Number(peer) : peer,
            count: this.settings.historyCount,
          }, { signal, timeoutMs: Math.max(1, Math.min(remaining(), 12000)) });
          if (!Array.isArray(result?.messages)) throw new Error('私聊历史格式无效');
          records = result.messages;
          break;
        } catch (error) {
          if (/failed to resolve UID/iu.test(error.wording ?? error.message)) {
            counts.uidFailed++;
            break;
          }
        }
      }
      if (!current()) break;
      if (!records) { counts.failed++; continue; }
      const batch = this.ingest(peer, selfId, records);
      if (batch.length) {
        this.offerBatch(batch, signal);
        counts.friends++;
        counts.messages += batch.length;
        counts.recovered += batch.length;
      }
    }
    if (counts.failed && current()) this.log.warn(`私聊补回获取 ${counts.failed} 位好友的历史失败`);
    return counts;
  }

  ingest(peer, selfId, records) {
    const chatKey = 'private:' + peer;
    const now = Date.now();
    const history = [];
    const sequences = new Map();
    for (const raw of records.slice(0, this.settings.historyCount)) {
      const ts = Number(raw?.time) * 1000;
      if (!Number.isSafeInteger(ts) || ts <= 0 || ts > now) continue;
      const message = normalizeHistoryEvent(raw, selfId, { scope: 'private', peerId: peer });
      if (message?.kind !== 'message' || message.scope !== 'private' || message.chatKey !== chatKey
          || (message.isSelf && message.senderId !== selfId)) continue;
      // Mirror the live path for reserved owner attempts with invalid attachments as well.
      if (!message.isSelf && this.gate.isOwner(message.senderId) && isAgyOpsText(message.text)) continue;
      if (message.isSelf ? isOwnerReport(message.content) : ownerCommand(message, raw, this.gate)) continue;
      const seq = Number(raw.message_seq ?? raw.msg_seq);
      if (Number.isSafeInteger(seq) && seq > 0) sequences.set(message, seq);
      history.push(message);
    }
    // When a whole second has reliable sequence numbers, use them even for newest-first pages.
    // Otherwise stable sorting retains the adapter's arrival order.
    const unordered = new Set(history.filter((row) => !sequences.has(row)).map((row) => row.ts));
    history.sort((a, b) => a.ts - b.ts || (unordered.has(a.ts) ? 0 : sequences.get(a) - sequences.get(b)));

    const lastSelf = history.findLastIndex((msg) => msg.isSelf);
    const latestSelfTs = Math.max(Math.floor(this.store.latestSelfTimestamp(chatKey) / 1000) * 1000, history[lastSelf]?.ts ?? 0);
    const unanswered = [];
    for (const [index, message] of history.entries()) {
      if (message.isSelf) message.senderName = this.config.bot.name;
      // Keep SQLite's insertion order chronological. The waterline above already includes every self message.
      if (!message.isSelf && now - message.ts > this.settings.maxAgeMs) continue;
      const saved = this.store.insert(message);
      if (!saved || saved.recalled) continue;
      this.memory.newMessage(chatKey);
      if (!message.isSelf && !this.gate.isKnownBot(message.senderId)) this.gate.resetBotStreak(chatKey);
      if (message.isSelf || message.ts < latestSelfTs || index <= lastSelf) continue;

      const tier = this.gate.classify(message);
      if (tier) unanswered.push({ message: { ...message, offlineCatchup: true }, tier });
    }
    return unanswered;
  }
}
