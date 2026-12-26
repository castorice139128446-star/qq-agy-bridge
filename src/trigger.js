import { readChatKey } from './onebot.js';

export class TriggerGate {
  constructor(config, store, { now = Date.now } = {}) {
    this.config = config;
    this.store = store;
    this.owners = new Set(config.access.ownerIds);
    this.ignoredBots = new Set(config.trigger.ignoreBotIds);
    this.knownBots = new Set(config.trigger.knownBotIds);
    this.botStreak = new Map();
    this.groups = new Set(config.access.groupWhitelist);
    this.private = new Set(config.access.privateWhitelist);
    this.now = now;
    this.pokeUntil = new Map();
    this.pokeSweepAt = 0;
    this.followUps = new Map();
    this.followUpSweepAt = 0;
    this.followUpGeneration = 0;
    this.softAliases = (config.trigger.softAliases ?? []).map((alias) => alias.trim().toLowerCase()).filter(Boolean);
    this.aliases = [...new Set([config.bot.name, ...config.bot.aliases])].map((alias) => alias.trim()).filter(Boolean);
  }

  allows(chatKey) {
    const { scope, id } = readChatKey(chatKey);
    const { allowAllGroups, allowAllPrivate, allowOwnerPrivate } = this.config.access;
    if (scope === 'group') return allowAllGroups || this.groups.has(id);
    return allowAllPrivate || this.private.has(id) || (allowOwnerPrivate && this.owners.has(id));
  }

  isIgnored(senderId) {
    return this.ignoredBots.has(senderId);
  }

  isKnownBot(senderId) { return this.knownBots.has(senderId); }
  isOwner(senderId) { return this.owners.has(senderId); }

  resetBotStreak(chatKey) { this.botStreak.delete(chatKey); }

  canRespond(message) {
    return !this.isIgnored(message.senderId) && (!this.isKnownBot(message.senderId) || this.canRespondToBot(message.chatKey));
  }

  canRespondToBot(chatKey) {
    return (this.botStreak.get(chatKey)?.count ?? 0) < this.config.trigger.maxBotTurns;
  }

  botTurn(chatKey) {
    if (!this.botStreak.has(chatKey)) this.botStreak.set(chatKey, { count: 0 });
    return this.botStreak.get(chatKey);
  }

  noteBotReply(chatKey, turn) {
    if (this.botStreak.get(chatKey) === turn) turn.count++;
  }

  isDeep(message) {
    if (message.isPoke || this.isIgnored(message.senderId) || !this.owners.has(message.senderId)) return false;
    const prefix = this.config.brain.deep.triggerPrefix;
    return message.text === prefix || (message.text.startsWith(prefix) && /\s/u.test(message.text[prefix.length] ?? ''));
  }

  classify(message) {
    return this.classifyDetail(message).tier;
  }

  classifyDetail(message) {
    const none = { tier: null, reason: null };
    const chat = (reason) => ({ tier: 'chat', reason });
    if (message.isSelf || !this.canRespond(message) || !this.allows(message.chatKey)) return none;
    if (message.isPoke) return this.classifyPoke(message.chatKey) ? chat('poke') : none;
    if (this.isDeep(message)) return { tier: 'deep', reason: 'deep' };
    if (message.scope === 'private') return message.content ? chat('private') : none;
    const options = this.config.trigger;
    if (this.config.imageGen.enabled && /^(?:\/画|\/draw(?=\s|$)|(?:帮我|给我|能不能帮我)(?:画(?:一张|个|一幅)|生成(?:一张|个|一幅)|改(?:这张图|一下这张图)))/iu.test(message.text)) return chat('draw');
    if (options.replyOnAt && message.atMe) return chat('at');
    if (options.replyOnReplyToBot && message.replyToMid && this.store.byMid(message.chatKey, message.replyToMid)?.is_self) return chat('reply');
    const text = message.text.toLowerCase();
    if (options.keywords.some((keyword) => text.includes(keyword.toLowerCase()))) return chat('keyword');
    if (options.replyOnName && !this.directedElsewhere(message)) {
      if (this.aliases.some((alias) => text.includes(alias.toLowerCase()))) return chat('name');
      if (this.softAliases.some((alias) => text.includes(alias))) return chat('soft_name');
    }
    return none;
  }

  classifyPoke(chatKey) {
    const { replyOnPoke, pokeCooldownMs } = this.config.trigger;
    if (!replyOnPoke) return null;
    if (!pokeCooldownMs) return 'chat';
    const now = this.now();
    if ((this.pokeUntil.get(chatKey) ?? 0) > now) return null;
    if (now >= this.pokeSweepAt) {
      for (const [key, until] of this.pokeUntil) if (until <= now) this.pokeUntil.delete(key);
      this.pokeSweepAt = now + pokeCooldownMs;
    }
    this.pokeUntil.set(chatKey, now + pokeCooldownMs);
    return 'chat';
  }

  noteGroupReply(chatKey) {
    const { followUpWindowMs } = this.config.trigger;
    if (!followUpWindowMs) return;
    const now = this.now();
    if (now >= this.followUpSweepAt) {
      for (const [key, window] of this.followUps) if (window.until <= now) this.followUps.delete(key);
      this.followUpSweepAt = now + followUpWindowMs;
    }
    this.followUps.set(chatKey, { id: ++this.followUpGeneration, until: now + followUpWindowMs, checks: 0 });
  }

  followUpWindow(chatKey) {
    const window = this.followUps.get(chatKey);
    if (window && window.until > this.now()) return window;
    if (window) this.followUps.delete(chatKey);
    return null;
  }

  directedElsewhere(message) {
    if (message.atOther) return true;
    if (!message.replyToMid) return false;
    const quoted = this.store.byMid(message.chatKey, message.replyToMid);
    return !quoted?.is_self && quoted?.sender_id !== message.senderId;
  }

  availableFollowUp(chatKey, queuedWindow = null) {
    // A batch admitted before expiry can finish debouncing. New arrivals still require a live window.
    const window = queuedWindow ?? this.followUpWindow(chatKey);
    if (queuedWindow && this.now() > queuedWindow.until + this.config.trigger.followUpDebounceMs + 5000) return null;
    return window && window.checks < this.config.trigger.followUpMaxChecks ? window : null;
  }

  startFollowUp(chatKey, queuedWindow) {
    const window = this.availableFollowUp(chatKey, queuedWindow);
    if (!window) return false;
    window.checks++;
    return true;
  }
}

export class BurstQueue {
  constructor(settings, onBatch, { log = console, now = Date.now, setTimeout: schedule = setTimeout, clearTimeout: cancel = clearTimeout } = {}) {
    Object.assign(this, { settings, onBatch, log, now, schedule, cancel });
    this.chats = new Map();
    this.stopped = false;
  }

  offer(message, tier, followUp = null, reason = null) {
    this.enqueue({ message, tier, followUp, reason });
  }

  offerBatch(items, signal) {
    if (items.length) this.enqueue({ ...items[0], items, signal });
  }

  enqueue(item) {
    if (this.stopped) return;
    const { message, tier, followUp } = item;
    const key = message.chatKey;
    let state = this.chats.get(key);
    if (!tier && !followUp && !state?.pending.some((item) => item.tier && item.message.senderId === message.senderId)) return;
    if (!state) {
      state = { pending: [], lastStarted: -Infinity };
      this.chats.set(key, state);
    }
    const now = this.now();
    if (!state.pending.length) {
      state.firstAt = now;
      state.firstExplicitAt = null;
    }
    if (tier) state.firstExplicitAt ??= now;
    state.pending.push(item);
    if (state.pending.length > 12) {
      const expendable = state.pending.findIndex((item) => !item.tier);
      state.pending.splice(expendable === -1 ? 0 : expendable, 1);
    }
    state.updatedAt = now;
    state.exclusive?.abort();
    if (!state.running) this.arm(key, state);
  }

  isBusy(key) {
    const state = this.chats.get(key);
    return this.stopped || Boolean(state?.running || state?.pending.length);
  }

  runExclusive(key, task, signal) {
    if (this.isBusy(key) || signal?.aborted) return null;
    const state = this.chats.get(key) ?? { pending: [], lastStarted: -Infinity };
    this.cancel(state.timer);
    this.chats.set(key, state);
    state.exclusive = new AbortController();
    const active = signal ? AbortSignal.any([signal, state.exclusive.signal]) : state.exclusive.signal;
    state.running = Promise.resolve().then(() => active.aborted ? undefined : task(active))
      .finally(() => this.finish(key, state));
    return state.running;
  }

  arm(key, state) {
    this.cancel(state.timer);
    const { burstDebounceMs, followUpDebounceMs, cooldownMs } = this.settings;
    let debounce = state.firstExplicitAt === null ? followUpDebounceMs : burstDebounceMs;
    if (burstDebounceMs > 0) {
      const latest = state.pending.at(-1);
      const message = latest.items?.at(-1)?.message ?? latest.message;
      const text = (message.text ?? '').trim();
      const image = message.media?.some((part) => part.type === 'image');
      if (image ? !text : Array.from(text).length <= 24 && /这个|这张|你看|看看这个|还有这个|给你看|发你|来张|下面这|上面这|发这个/u.test(text)) {
        debounce = Math.min(5000, Math.max(burstDebounceMs, 2400));
      }
    }
    const firstAt = state.firstExplicitAt ?? state.firstAt;
    const due = Math.min(state.updatedAt + debounce, firstAt + 2 * debounce);
    const wait = Math.max(due, state.lastStarted + cooldownMs) - this.now();
    state.timer = this.schedule(() => {
      const batch = state.pending.splice(0).flatMap((item) => item.items
        ? item.items.map((entry) => ({ ...entry, signal: item.signal })) : [item]);
      state.lastStarted = this.now();
      state.running = Promise.resolve().then(() => this.onBatch(key, batch)).catch((error) => {
        this.log.warn(`会话处理失败 ${key}`, error);
      }).finally(() => this.finish(key, state));
    }, Math.max(0, wait));
  }

  finish(key, state) {
    state.running = null;
    state.exclusive = null;
    if (this.stopped) return;
    if (state.pending.length) this.arm(key, state);
    else {
      state.timer = this.schedule(() => this.chats.delete(key), Math.max(0, state.lastStarted + this.settings.cooldownMs - this.now()));
      state.timer?.unref?.();
    }
  }

  async stop() {
    this.stopped = true;
    for (const state of this.chats.values()) {
      this.cancel(state.timer);
      state.exclusive?.abort();
    }
    await Promise.all([...this.chats.values()].map((state) => state.running));
    this.chats.clear();
  }
}
