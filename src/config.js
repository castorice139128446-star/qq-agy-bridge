import { appendFileSync, mkdirSync, readFileSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

function ipv4ToMapped(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4 || parts.some((p) => !/^\d{1,3}$/.test(p) || Number(p) > 255)) return '';
  const n = parts.map(Number);
  return `[::ffff:${((n[0] << 8) | n[1]).toString(16)}:${((n[2] << 8) | n[3]).toString(16)}]`;
}

export const isQqId = (value) => typeof value === 'string' && /^[1-9]\d{0,19}$/.test(value);
export const isLoopback = (hostname) => ['localhost', '127.0.0.1', '[::1]'].includes(hostname);
const stripBrackets = (value) => value.replace(/^\[|\]$/gu, '');
export const blockedHost = (hostname, extra = process.env.QQ_AGY_BLOCKED_HOSTS ?? '') => {
  if (typeof hostname !== 'string' || !hostname || !extra) return false;
  const rawTarget = hostname.trim().toLowerCase();
  const target = stripBrackets(rawTarget);
  const entries = String(extra).split(',').map((item) => item.trim().toLowerCase()).filter(Boolean);
  return entries.some((entry) => {
    if (entry === rawTarget || stripBrackets(entry) === target) return true;
    const mapped = ipv4ToMapped(entry);
    if (mapped && (mapped === rawTarget || stripBrackets(mapped) === target)) return true;
    try {
      const parsed = new URL('http://' + entry).hostname;
      return parsed === rawTarget || stripBrackets(parsed) === target;
    } catch { return false; }
  });
};

const example = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function merge(defaults, given, name = 'config') {
  if (!isObject(given)) throw new Error(`${name} 必须是对象`);
  for (const key of Object.keys(given)) {
    if (!key.startsWith('_') && !Object.hasOwn(defaults, key)) throw new Error(`未知配置项 ${name}.${key}`);
  }
  return Object.fromEntries(Object.entries(defaults).filter(([key]) => !key.startsWith('_')).map(([key, fallback]) => {
    const value = Object.hasOwn(given, key) ? given[key] : fallback;
    const path = `${name}.${key}`;
    if (isObject(fallback)) return [key, merge(fallback, value, path)];
    if (Array.isArray(fallback)) {
      if (!Array.isArray(value) || !value.every((item) => typeof item === 'string' && item.trim())) {
        throw new Error(`${path} 必须为非空字符串的数组`);
      }
      return [key, [...new Set(value.map((item) => item.trim()))]];
    }
    if (typeof value !== typeof fallback) throw new Error(`${path} 的类型应为 ${typeof fallback === 'boolean' ? '布尔值（true 或 false）' : typeof fallback}`);
    return [key, value];
  }));
}

function int(value, name, min, max) {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`${name} 必须是 ${min} 至 ${max} 的整数`);
}

function endpoint(value, name, protocols, localOnly) {
  let url;
  try { url = new URL(value); } catch { throw new Error(`${name} 不是有效 URL`); }
  if (!protocols.includes(url.protocol) || url.username || url.password || url.hash || blockedHost(url.hostname)
    || (localOnly && !isLoopback(url.hostname))) {
    throw new Error(`${name} 的协议、主机或 URL 格式不允许`);
  }
  return url;
}

export function makeConfig(overrides = {}) {
  const config = merge(example, overrides);
  const { bot, onebot, access, trigger, qqActions, groupProactive, rateLimit, memory, brain, presence, privateCatchup, qzoneDaily, qzoneComments, stickers, imageGen, fileTransfer } = config;
  if (!bot.name.trim() || !brain.agyBin.trim() || !/^\/[^\s/]+$/u.test(brain.deep.triggerPrefix)) {
    throw new Error('bot.name、brain.agyBin 及形如 /pro 的 brain.deep.triggerPrefix 必须有效');
  }
  if (bot.selfId && !isQqId(bot.selfId)) throw new Error('bot.selfId 必须为 QQ 号字符串或空字符串');
  for (const key of ['ownerIds', 'groupWhitelist', 'privateWhitelist']) {
    if (!access[key].every(isQqId)) throw new Error(`access.${key} 必须使用 QQ 号或群号字符串`);
  }
  endpoint(onebot.wsUrl, 'onebot.wsUrl', ['ws:', 'wss:'], true);
  endpoint(onebot.httpUrl, 'onebot.httpUrl', ['http:', 'https:'], true);
  const { agyOps } = config;
  endpoint(agyOps.url, 'agyOps.url', ['http:'], true);
  int(agyOps.timeoutMs, 'agyOps.timeoutMs', 1000, 60000);
  if (agyOps.enabled && !/^[\x21-\x7e]+$/u.test(agyOps.token)) {
    throw new Error('agyOps.token 必须为非空且不含空白的可打印 ASCII 字符串');
  }
  for (const key of ['ignoreBotIds', 'knownBotIds']) {
    if (!trigger[key].every(isQqId)) throw new Error(`trigger.${key} 必须使用 QQ 号字符串`);
  }
  int(trigger.maxBotTurns, 'trigger.maxBotTurns', 0, 20);
  int(qqActions.maxReadSteps, 'qqActions.maxReadSteps', 0, 4);
  int(qqActions.maxSendsPerTurn, 'qqActions.maxSendsPerTurn', 1, 5);
  int(qqActions.maxSendsPerHourPerChat, 'qqActions.maxSendsPerHourPerChat', 1, 60);
  int(qqActions.historyCount, 'qqActions.historyCount', 1, 20);
  int(groupProactive.intervalMs, 'groupProactive.intervalMs', 60000, 86400000);
  int(groupProactive.startupDelayMs, 'groupProactive.startupDelayMs', 0, 3600000);
  int(groupProactive.minHumanMessages, 'groupProactive.minHumanMessages', 1, 50);
  int(groupProactive.maxMessageAgeMs, 'groupProactive.maxMessageAgeMs', 60000, 86400000);
  int(groupProactive.minGapAfterBotMs, 'groupProactive.minGapAfterBotMs', 0, 86400000);
  int(groupProactive.maxGroupsPerScan, 'groupProactive.maxGroupsPerScan', 1, 20);
  for (const key of ['burstDebounceMs', 'cooldownMs']) int(trigger[key], `trigger.${key}`, 0, 60000);
  int(trigger.pokeCooldownMs, 'trigger.pokeCooldownMs', 0, 3600000);
  int(trigger.followUpWindowMs, 'trigger.followUpWindowMs', 0, 3600000);
  int(trigger.followUpDebounceMs, 'trigger.followUpDebounceMs', 0, 60000);
  int(trigger.followUpMaxChecks, 'trigger.followUpMaxChecks', 1, 100);
  for (const key of ['minDelayMs', 'maxDelayMs', 'dedupeWindowMs']) int(rateLimit[key], `rateLimit.${key}`, 0, 60000);
  if (rateLimit.minDelayMs > rateLimit.maxDelayMs) throw new Error('rateLimit.minDelayMs 必须小于或等于 maxDelayMs');
  for (const key of ['maxPerMinutePerChat', 'maxPerHourPerChat']) int(rateLimit[key], `rateLimit.${key}`, 0, 10000);
  int(memory.freshTailCount, 'memory.freshTailCount', 1, 100);
  int(memory.summaryEveryMessages, 'memory.summaryEveryMessages', 1, 200);
  int(memory.groupSummaryMinIntervalMs, 'memory.groupSummaryMinIntervalMs', 0, 3600000);
  int(memory.privateSummaryEveryMessages, 'memory.privateSummaryEveryMessages', 1, 200);
  int(memory.rotateAfterTurns, 'memory.rotateAfterTurns', 1, 200);
  int(memory.recallTopK, 'memory.recallTopK', 0, 10);
  for (const key of ['maxGroupProfileBytes', 'maxUserProfileBytes']) int(memory[key], `memory.${key}`, 0, 16000);
  int(brain.maxWorkers, 'brain.maxWorkers', 1, 8);
  int(brain.maxIdleWorkers, 'brain.maxIdleWorkers', 0, brain.maxWorkers);
  int(brain.idleMs, 'brain.idleMs', 10000, 3600000);
  int(brain.queueTimeoutMs, 'brain.queueTimeoutMs', 1000, 300000);
  for (const tier of ['chat', 'code', 'deep', 'summarizer']) {
    if (!brain[tier].model.trim() || !['low', 'medium', 'high', 'xhigh', 'max'].includes(brain[tier].effort)
      || brain[tier].sandbox === false) throw new Error(`brain.${tier} 的模型、思考强度或沙箱配置无效`);
    int(brain[tier].timeoutMs, `brain.${tier}.timeoutMs`, 1, 300000);
  }
  const fallback = brain.openaiFallback;
  if (fallback.enabled) {
    const url = endpoint(fallback.baseUrl, 'brain.openaiFallback.baseUrl', ['http:', 'https:'], false);
    if (url.search || (url.protocol === 'http:' && !isLoopback(url.hostname)) || !fallback.model.trim() || !fallback.apiKey.trim()) {
      throw new Error('备用 API 需要模型、API Key 和有效地址。远程端点必须使用 HTTPS');
    }
  }
  int(config.healthPort, 'healthPort', 0, 65535);
  for (const key of ['onlineStatus', 'offlineStatus', 'extStatus', 'batteryStatus']) int(presence[key], `presence.${key}`, 0, 0xffffffff);
  int(privateCatchup.delayMs, 'privateCatchup.delayMs', 0, 300000);
  int(privateCatchup.maxAgeMs, 'privateCatchup.maxAgeMs', 60000, 604800000);
  int(privateCatchup.historyCount, 'privateCatchup.historyCount', 1, 30);
  int(privateCatchup.maxFriends, 'privateCatchup.maxFriends', 1, 500);
  int(config.replyStyle.casualMaxChars, 'replyStyle.casualMaxChars', 1, 1000);
  int(config.repeatChain.minCount, 'repeatChain.minCount', 2, 100);
  int(config.repeatChain.windowMs, 'repeatChain.windowMs', 1, 86400000);
  int(config.repeatChain.cooldownMs, 'repeatChain.cooldownMs', 0, 86400000);
  int(config.groupWelcome.batchWindowMs, 'groupWelcome.batchWindowMs', 0, 60000);
  int(config.groupWelcome.cooldownMs, 'groupWelcome.cooldownMs', 0, 86400000);
  for (const key of ['groupMinChars', 'privateMinChars', 'minLines']) int(config.longForward[key], 'longForward.' + key, 1, 100000);
  int(config.reminders.maxPerChat, 'reminders.maxPerChat', 1, 50);
  int(config.reminders.maxTotal, 'reminders.maxTotal', 1, 500);
  int(config.reminders.maxLeadDays, 'reminders.maxLeadDays', 1, 365);
  int(config.friendRequest.greetDelayMs, 'friendRequest.greetDelayMs', 0, 60000);
  for (const key of ['maxFileBytes', 'flashThresholdBytes']) int(fileTransfer[key], `fileTransfer.${key}`, 1048576, 2147483648);
  int(fileTransfer.maxDiskBytes, 'fileTransfer.maxDiskBytes', 10485760, 21474836480);
  for (const key of ['downloadTimeoutMs', 'uploadTimeoutMs']) int(fileTransfer[key], `fileTransfer.${key}`, 1000, 1800000);
  int(fileTransfer.retentionHours, 'fileTransfer.retentionHours', 1, 168);
  int(fileTransfer.maxQueued, 'fileTransfer.maxQueued', 0, 16);
  int(fileTransfer.maxPerHourPerChat, 'fileTransfer.maxPerHourPerChat', 1, 60);
  int(qzoneDaily.hour, 'qzoneDaily.hour', 0, 23);
  int(qzoneDaily.minute, 'qzoneDaily.minute', 0, 59);
  int(qzoneDaily.startupCatchupDelayMs, 'qzoneDaily.startupCatchupDelayMs', 0, 300000);
  if (qzoneDaily.topics.length > 20 || qzoneDaily.topics.some((topic) => /[\x00-\x1f\x7f\u2028\u2029]/u.test(topic) || Array.from(topic).length > 30)) {
    throw new Error('qzoneDaily.topics 最多 20 项，每项不超过 30 字且不能包含换行或控制字符');
  }
  int(qzoneComments.intervalMs, 'qzoneComments.intervalMs', 60000, 86400000);
  int(qzoneComments.startupDelayMs, 'qzoneComments.startupDelayMs', 0, 3600000);
  int(qzoneComments.maxPosts, 'qzoneComments.maxPosts', 1, 20);
  int(qzoneComments.maxRepliesPerRun, 'qzoneComments.maxRepliesPerRun', 1, 20);
  int(qzoneComments.maxDraftsPerRun, 'qzoneComments.maxDraftsPerRun', 1, 30);
  int(qzoneComments.maxLikesPerRun, 'qzoneComments.maxLikesPerRun', 0, 20);
  int(qzoneComments.maxFriendPostAgeMs, 'qzoneComments.maxFriendPostAgeMs', 3600000, 2592000000);
  int(stickers.maxCount, 'stickers.maxCount', 1, 300);
  int(stickers.maxCatalogInPrompt, 'stickers.maxCatalogInPrompt', 1, 200);
  const { imageSearch } = config;
  int(imageSearch.maxQueued, 'imageSearch.maxQueued', 0, 16);
  int(imageSearch.maxPerHourPerChat, 'imageSearch.maxPerHourPerChat', 1, 60);
  int(imageSearch.maxCountPerTurn, 'imageSearch.maxCountPerTurn', 1, 6);
  int(imageSearch.keepFiles, 'imageSearch.keepFiles', 1, 200);
  int(imageSearch.timeoutMs, 'imageSearch.timeoutMs', 3000, 120000);
  int(imageGen.maxQueued, 'imageGen.maxQueued', 0, 32);
  int(imageGen.maxPerHourPerChat, 'imageGen.maxPerHourPerChat', 1, 60);
  int(imageGen.keepFiles, 'imageGen.keepFiles', 1, 200);
  if (typeof imageGen.agy?.enabled !== 'boolean' || typeof imageGen.agy?.model !== 'string'
    || !imageGen.agy.model.trim() || /[\x00-\x1f\x7f]/u.test(imageGen.agy.model)) {
    throw new Error('imageGen.agy 配置无效');
  }
  int(imageGen.agy.timeoutMs, 'imageGen.agy.timeoutMs', 1000, 900000);
  int(imageGen.agy.cooldownMs, 'imageGen.agy.cooldownMs', 1, 3600000);
  int(imageGen.codex.timeoutMs, 'imageGen.codex.timeoutMs', 1, 900000);
  int(imageGen.codex.cooldownMs, 'imageGen.codex.cooldownMs', 1, 3600000);
  int(imageGen.relay.timeoutMs, 'imageGen.relay.timeoutMs', 1, 1800000);
  int(imageGen.relay.downloadTimeoutMs, 'imageGen.relay.downloadTimeoutMs', 1, 900000);
  if (!imageGen.codex.bin.trim()) throw new Error('imageGen.codex.bin 不能为空');
  const relay = imageGen.relay;
  if (relay.baseUrl || relay.apiKey) {
    const url = endpoint(relay.baseUrl, 'imageGen.relay.baseUrl', ['https:'], false);
    if (url.search || !/^[\x21-\x7e]{1,4096}$/u.test(relay.apiKey) || !relay.model.trim()) {
      throw new Error('绘图中转需要 HTTPS 地址、API Key 和模型');
    }
  }
  return config;
}

export function loadConfig(root) {
  let raw;
  try { raw = readFileSync(join(root, 'config.json'), 'utf8'); } catch (error) {
    if (error.code === 'ENOENT') throw new Error('缺少 config.json。先运行 Copy-Item config.example.json config.json，再编辑白名单、QQ 号和 OneBot 配置。');
    throw error;
  }
  let parsed;
  try { parsed = JSON.parse(raw.replace(/^\uFEFF/u, '')); } catch { throw new Error('config.json 格式无效，请检查双引号、逗号和括号'); }
  return makeConfig(parsed);
}

const shanghaiTimestamp = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});

export function makeRedactor(config) {
  const secrets = [config.onebot.accessToken, config.onebot.httpToken, config.brain.openaiFallback.apiKey,
    config.imageGen?.relay.apiKey, config.agyOps?.token];
  for (const value of [config.onebot.wsUrl, config.onebot.httpUrl]) {
    const params = new URL(value).searchParams;
    for (const [key, secret] of params) if (/token|secret|key/i.test(key)) secrets.push(secret);
  }
  const variants = [...new Set(secrets.filter(Boolean).flatMap((token) => [token, encodeURIComponent(token), new URLSearchParams({ t: token }).toString().slice(2)]))]
    .sort((a, b) => b.length - a.length);
  const secretPattern = variants.length ? new RegExp(variants.map((token) => RegExp.escape(token)).join('|'), 'gu') : null;
  return (text) => secretPattern ? text.replace(secretPattern, '[REDACTED]') : text;
}

export function makeLogger(config, output = console, { logDir, now = Date.now } = {}) {
  const redact = makeRedactor(config);
  let sweptOn;
  return Object.fromEntries(['info', 'warn', 'error'].map((level) => [level, (...values) => {
    const message = values.map((value) => value instanceof Error ? value.message : String(value)).join(' ');
    const safe = redact(message);
    output[level](safe);
    if (!logDir) return;
    try {
      const time = now();
      const timestamp = shanghaiTimestamp.format(time);
      const date = timestamp.slice(0, 10);
      mkdirSync(logDir, { recursive: true });
      appendFileSync(join(logDir, 'bridge-' + date + '.log'),
        '[' + timestamp + '] [' + level.toUpperCase() + '] ' + safe.replace(/[\r\n\u2028\u2029]+/gu, ' ') + '\n', 'utf8');
      if (date === sweptOn) return;
      const cutoff = shanghaiTimestamp.format(time - 7 * 86400000).slice(0, 10);
      for (const file of readdirSync(logDir, { withFileTypes: true })) {
        const match = file.name.match(/^bridge-(\d{4}-\d{2}-\d{2})\.log$/u);
        if (file.isFile() && match && match[1] < cutoff) {
          try { unlinkSync(join(logDir, file.name)); } catch { /* keep console logging available */ }
        }
      }
      sweptOn = date;
    } catch { /* keep console logging available */ }
  }]));
}
