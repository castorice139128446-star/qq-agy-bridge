const systemClock = { now: Date.now, setTimeout, clearTimeout };

export class GroupProactive {
  constructor(config, { store, gate, bursts, reply, clock = systemClock, log = console }) {
    Object.assign(this, { store, gate, bursts, reply, clock, log });
    this.settings = config.groupProactive;
    this.ignoreBotIds = [...new Set(config.trigger.ignoreBotIds)];
    this.allBotIds = [...new Set([...config.trigger.knownBotIds, ...config.trigger.ignoreBotIds])];
    this.lastScannedMsgId = new Map();
    this.stats = { lastScanAt: null, checked: 0, sent: 0, skipped: 0 };
    this.account = '';
  }

  setAccount(account) {
    if (this.stopped || !this.settings.enabled || account === this.account) return;
    this.account = account;
    this.nextAt = this.clock.now() + this.settings.startupDelayMs;
    this.active?.controller.abort();
    this.schedule();
  }

  schedule() {
    this.clock.clearTimeout(this.timer);
    if (!this.account || this.stopped || this.active) return;
    this.timer = this.clock.setTimeout(() => this.startScan(), Math.max(0, this.nextAt - this.clock.now()));
    this.timer?.unref?.();
  }

  startScan() {
    if (!this.account || this.stopped || this.active) return;
    const active = { controller: new AbortController() };
    this.active = active;
    this.nextAt = this.clock.now() + this.settings.intervalMs;
    const { signal } = active.controller;
    active.task = this.scan(signal).catch(() => {
      if (!signal.aborted) this.log.warn('群聊巡视失败');
    }).finally(() => {
      this.active = null;
      if (!signal.aborted) this.stats.lastScanAt = new Date(this.clock.now()).toISOString();
      this.schedule();
    });
  }

  eligible(chatKey) {
    const now = this.clock.now();
    const latestSelfAt = this.store.latestSelfTimestamp(chatKey);
    if (latestSelfAt && now - latestSelfAt < this.settings.minGapAfterBotMs) return null;
    const afterId = Math.max(this.lastScannedMsgId.get(chatKey) ?? 0, this.store.latestSelfId(chatKey));
    const sinceTs = now - this.settings.maxMessageAgeMs;
    const human = this.store.groupHumanActivity(chatKey, afterId, this.allBotIds, sinceTs);
    if (!human?.count) return null;
    const active = this.store.groupHumanActivity(chatKey, afterId, this.ignoreBotIds, sinceTs);
    if (!active || active.count < this.settings.minHumanMessages || now - active.latestTs > this.settings.maxMessageAgeMs) return null;
    return { chatKey, afterId, sinceTs, latestTs: active.latestTs };
  }

  async scan(signal) {
    const groups = this.store.groupChatKeys()
      .filter((key) => this.gate.allows(key) && !this.bursts.isBusy(key))
      .map((key) => this.eligible(key)).filter(Boolean)
      .sort((a, b) => b.latestTs - a.latestTs).slice(0, this.settings.maxGroupsPerScan);
    const counts = { checked: 0, sent: 0, skipped: 0 };
    for (const { chatKey } of groups) {
      if (signal.aborted) break;
      await this.bursts.runExclusive(chatKey, async (active) => {
        const candidate = this.eligible(chatKey);
        if (active.aborted || !candidate) return;
        const rows = this.store.groupHumanTail(chatKey, candidate.afterId, this.ignoreBotIds, 8, candidate.sinceTs);
        if (!rows.length) return;
        if (rows.every((row) => this.allBotIds.includes(row.sender_id))) {
          const [human] = this.store.groupHumanTail(chatKey, candidate.afterId, this.allBotIds, 1, candidate.sinceTs);
          if (!human) return;
          rows.unshift(human);
        }
        counts.checked++;
        this.stats.checked++;
        const result = await this.reply(chatKey, rows, active);
        if (result === 'sent' || result === 'skipped') {
          this.lastScannedMsgId.set(chatKey, rows.at(-1).id);
          counts[result]++;
          this.stats[result]++;
        }
      }, signal);
    }
    if (!signal.aborted && counts.checked > 0) this.log.info?.(`群聊巡视 检查=${counts.checked} 已发=${counts.sent} 静默=${counts.skipped}`);
  }

  health() { return { enabled: this.settings.enabled, ...this.stats }; }

  stop() {
    this.stopped = true;
    this.clock.clearTimeout(this.timer);
    this.active?.controller.abort();
    return this.active?.task ?? Promise.resolve();
  }
}
