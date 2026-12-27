import { spawn } from 'node:child_process';
import { timingSafeEqual } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname } from 'node:path';

const CFG_PATH = process.env.HAKIMI_OPS_CONFIG || '/etc/hakimi/ops.json';
const cfg = JSON.parse(readFileSync(CFG_PATH, 'utf8'));

const LISTEN_HOST = '127.0.0.1';
const LISTEN_PORT = Number(cfg.port || 3212);
const OPS_TOKEN = String(cfg.token || '');
const BRIDGE_DIR = String(cfg.bridgeDir || '/opt/qq-agy-bridge');
const HANDOVER_PATH = String(cfg.handoverPath || '/opt/qq-agy-bridge/HANDOVER.md');
const STATE_PATH = String(cfg.statePath || '/var/lib/hakimi-ops/session.json');
const PROFILE_DIR = String(cfg.profileDir || '/var/lib/hakimi-ops/agy-profile');
const AGY_BIN = String(cfg.agyBin || '/usr/local/bin/agy');
const MODEL = String(cfg.model || 'gemini-4-neon-xhigh');
const EFFORT = String(cfg.effort || 'xhigh');
const TURN_TIMEOUT_MS = Number(cfg.turnTimeoutMs || 12 * 60_000);
const MAX_QUEUED = Number(cfg.maxQueued || 3);
const ONEBOT_HTTP_URL = String(cfg.onebotHttpUrl || 'http://127.0.0.1:3000').replace(/\/$/u, '');
const ONEBOT_TOKEN_PATH = String(cfg.bridgeConfigPath || '/opt/qq-agy-bridge/config.json');

const expectedToken = Buffer.from(OPS_TOKEN);
const CONVERSATION_RE = /^[a-z0-9][a-z0-9._-]{3,127}$/iu;

function validToken(authHeader) {
  const m = /^Bearer\s+(\S+)$/iu.exec(authHeader || '');
  if (!m) return false;
  const given = Buffer.from(m[1]);
  return given.length === expectedToken.length && timingSafeEqual(given, expectedToken);
}

function loadState() {
  try {
    const raw = JSON.parse(readFileSync(STATE_PATH, 'utf8'));
    return {
      conversationId: typeof raw.conversationId === 'string' && CONVERSATION_RE.test(raw.conversationId) ? raw.conversationId : '',
      turnCount: Number.isSafeInteger(raw.turnCount) ? raw.turnCount : 0,
      lastStatus: typeof raw.lastStatus === 'string' ? raw.lastStatus : 'idle',
      lastFinishedAt: typeof raw.lastFinishedAt === 'string' ? raw.lastFinishedAt : null,
      lastSummary: typeof raw.lastSummary === 'string' ? raw.lastSummary : '',
    };
  } catch {
    return { conversationId: '', turnCount: 0, lastStatus: 'idle', lastFinishedAt: null, lastSummary: '' };
  }
}

function saveState(state) {
  mkdirSync(dirname(STATE_PATH), { recursive: true });
  const tmp = `${STATE_PATH}.tmp.${process.pid}`;
  writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, STATE_PATH);
  chmodSync(STATE_PATH, 0o600);
}

function readOneBotToken() {
  if (cfg.onebotToken) return String(cfg.onebotToken);
  try {
    const bc = JSON.parse(readFileSync(ONEBOT_TOKEN_PATH, 'utf8'));
    return String(bc?.onebot?.httpToken || bc?.onebot?.accessToken || '');
  } catch {
    return '';
  }
}

function redactSecrets(text) {
  let out = String(text || '');
  const secrets = [OPS_TOKEN, readOneBotToken()].filter(Boolean);
  for (const s of secrets) out = out.replaceAll(s, '[REDACTED]');
  out = out.replace(/(?:Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/giu, 'Bearer [REDACTED]');
  out = out.replace(/\bsk-[A-Za-z0-9_-]{12,}\b/gu, '[REDACTED]');
  out = out.replace(/\b(?:p_skey|skey|pt4_token|webui\.token)\s*[=:]\s*[^\s;,]+/giu, '[REDACTED]');
  return out;
}

function splitReply(text, maxChars = 900) {
  const clean = redactSecrets(text).replace(/\r\n/gu, '\n').trim();
  if (!clean) return ['已完成，但没有返回文字输出。'];
  const chars = Array.from(clean);
  const chunks = [];
  for (let i = 0; i < chars.length && chunks.length < 4; i += maxChars) {
    chunks.push(chars.slice(i, i + maxChars).join(''));
  }
  if (chars.length > maxChars * 4) {
    chunks[chunks.length - 1] += '\n…（回复较长已截断，可发 /agy 继续展开细节）';
  }
  return chunks;
}

async function sendQq(job, bodyText) {
  const token = readOneBotToken();
  const action = job.scope === 'group' ? 'send_group_msg' : 'send_private_msg';
  const targetKey = job.scope === 'group' ? 'group_id' : 'user_id';
  const chunks = splitReply(bodyText, 900);
  for (const chunk of chunks) {
    const message = '【AGY运维】\n' + chunk;
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = 'Bearer ' + token;
    const numericPeer = Number(job.peerId);
    const targetPeer = Number.isSafeInteger(numericPeer) ? numericPeer : job.peerId;
    const res = await fetch(`${ONEBOT_HTTP_URL}/${action}`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ [targetKey]: targetPeer, message }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      console.error(`[hakimi-ops] OneBot HTTP ${res.status} sending to ${job.chatKey}`);
    } else {
      try {
        const body = await res.json();
        if (body && typeof body.retcode === 'number' && body.retcode !== 0) {
          console.error(`[hakimi-ops] OneBot retcode=${body.retcode} sending to ${job.chatKey}`);
        }
      } catch { /* ignore non-JSON OneBot response */ }
    }
  }
}

function buildAgyEnv() {
  const temp = `${PROFILE_DIR}/tmp`;
  mkdirSync(`${PROFILE_DIR}/.gemini`, { recursive: true });
  mkdirSync(`${PROFILE_DIR}/.config`, { recursive: true });
  mkdirSync(`${PROFILE_DIR}/.local/share`, { recursive: true });
  mkdirSync(`${PROFILE_DIR}/.cache`, { recursive: true });
  mkdirSync(temp, { recursive: true });
  return {
    PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    HOME: PROFILE_DIR,
    GEMINI_HOME: `${PROFILE_DIR}/.gemini`,
    XDG_CONFIG_HOME: `${PROFILE_DIR}/.config`,
    XDG_DATA_HOME: `${PROFILE_DIR}/.local/share`,
    XDG_CACHE_HOME: `${PROFILE_DIR}/.cache`,
    TMPDIR: temp,
    LANG: 'C.UTF-8',
    LC_ALL: 'C.UTF-8',
    AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
    NODE_OPTIONS: '--max-old-space-size=256',
  };
}

function parseAgyJsonOutput(stdout, fallbackId) {
  const trimmed = String(stdout || '').replace(/^\uFEFF/u, '').trim();
  if (!trimmed) return { text: '', conversationId: fallbackId, isError: true, error: '空输出' };
  let records = [];
  try {
    const single = JSON.parse(trimmed);
    records = Array.isArray(single) ? single : [single];
  } catch {
    for (const line of trimmed.split(/\r?\n/u)) {
      if (!line.trim()) continue;
      try { records.push(JSON.parse(line)); } catch { /* ignore non-JSON progress lines */ }
    }
  }
  if (!records.length) {
    return { text: trimmed, conversationId: fallbackId, isError: false, error: '' };
  }
  const initRec = records.find((r) => r?.event === 'init');
  const resRec = records.findLast((r) => r && typeof r === 'object' && (r.event === 'result' || !r.event));
  const payload = resRec?.result && typeof resRec.result === 'object' ? resRec.result : resRec;
  const cid = payload?.conversation_id || resRec?.conversation_id || initRec?.conversation_id || initRec?.init?.conversation_id || fallbackId || '';
  const validCid = typeof cid === 'string' && CONVERSATION_RE.test(cid) ? cid : fallbackId;
  const isError = Boolean(payload?.is_error || payload?.error || (payload?.status && !/^(?:ok|success)$/iu.test(payload.status)));
  const text = String(payload?.response ?? payload?.text ?? payload?.result ?? '').trim();
  const errMsg = typeof payload?.error === 'string' ? payload.error : '';
  return { text, conversationId: validCid, isError, error: errMsg };
}

function killGroup(child) {
  if (child?.pid > 0) {
    try { process.kill(-child.pid, 'SIGKILL'); return; } catch { /* already gone */ }
  }
  try { child?.kill('SIGKILL'); } catch { /* already gone */ }
}

function invokeAgy(promptText, conversationId) {
  return new Promise((resolve) => {
    const args = [
      '--print', promptText,
      '--output-format', 'json',
      '--model', MODEL,
      '--effort', EFFORT,
      '--dangerously-skip-permissions',
      '--mode', 'auto',
      '--no-server',
    ];
    if (conversationId) args.push('--conversation', conversationId);

    const child = spawn(AGY_BIN, args, {
      cwd: BRIDGE_DIR,
      env: buildAgyEnv(),
      detached: true,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    activeChild = child;

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let cancelled = false;

    const timer = setTimeout(() => {
      timedOut = true;
      killGroup(child);
    }, TURN_TIMEOUT_MS);

    activeCancel = () => {
      cancelled = true;
      killGroup(child);
    };

    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      if (stdout.length < 4 * 1024 * 1024) stdout += chunk;
    });
    child.stderr.setEncoding('utf8').on('data', (chunk) => {
      stderr = (stderr + chunk).slice(-32768);
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      if (activeChild === child) { activeChild = null; activeCancel = null; }
      resolve({ ok: false, cancelled, timedOut, conversationId, text: '', error: `启动 agy 失败：${err.message}` });
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      killGroup(child);
      if (activeChild === child) { activeChild = null; activeCancel = null; }
      if (cancelled) {
        resolve({ ok: false, cancelled: true, timedOut: false, conversationId, text: '', error: '已按你的要求中止本次运维任务。' });
        return;
      }
      if (timedOut) {
        resolve({ ok: false, cancelled: false, timedOut: true, conversationId, text: '', error: `执行超时（超过 ${Math.round(TURN_TIMEOUT_MS / 60000)} 分钟），已强制结束保护内存。` });
        return;
      }
      const parsed = parseAgyJsonOutput(stdout, conversationId);
      const resumeBroken = Boolean(conversationId && /conversation.{0,90}(?:not found|does not exist|cannot be loaded|could not be loaded)|(?:failed|unable).{0,45}resume/iu.test(`${parsed.error} ${stderr}`));
      if (code === 0 && !parsed.isError && parsed.text) {
        resolve({ ok: true, cancelled: false, timedOut: false, resumeBroken: false, conversationId: parsed.conversationId, text: parsed.text, error: '' });
      } else {
        const reason = parsed.error || stderr.trim().split(/\r?\n/u).slice(-3).join(' ') || `退出码=${code} 信号=${signal ?? 'none'}`;
        resolve({ ok: false, cancelled: false, timedOut: false, resumeBroken, conversationId: parsed.conversationId, text: parsed.text, error: reason.slice(0, 400) });
      }
    });
  });
}

let state = loadState();
const queue = [];
let busy = false;
let activeChild = null;
let activeCancel = null;

function buildPromptForTurn(userPrompt, isFirstTurn) {
  if (!isFirstTurn) {
    return [
      '【老大通过 QQ /agy 发来的新指令】',
      userPrompt,
      '',
      '（提醒：2核4G服务器注意内存红线，改代码后务必跑 sudo /usr/local/sbin/hakimi-safe-restart；最终直接用简洁直白的简体中文汇报结果，不要泄漏任何 Token/密码。）',
    ].join('\n');
  }
  return [
    '你是驻留在 Linux 2 核 4G 云服务器上的吉米奈专属运维工程师（由主人通过 QQ /agy 指令调用，全程共用同一持久会话）。',
    `请先使用 read_file 完整阅读交接文档 ${HANDOVER_PATH}，了解服务器架构、全部服务、历史改造、2核4G内存红线与安全重启流程（sudo /usr/local/sbin/hakimi-safe-restart），然后再执行下方老大的指令。`,
    '',
    '【老大的本次指令】',
    userPrompt,
    '',
    '（要求：全程使用简洁直白的简体中文汇报结果；不要贴大段原始日志，严禁输出任何密码/Token/Cookie。）',
  ].join('\n');
}

async function processQueue() {
  if (busy || !queue.length) return;
  busy = true;
  while (queue.length) {
    const job = queue.shift();
    const startedAt = Date.now();
    console.log(`[hakimi-ops] start job chat=${job.chatKey} conv=${state.conversationId || 'NEW'}`);
    try {
      const firstTurn = !state.conversationId;
      let res = await invokeAgy(buildPromptForTurn(job.prompt, firstTurn), state.conversationId);
      if (!res.ok && res.resumeBroken && state.conversationId) {
        console.warn('[hakimi-ops] saved conversation invalid, recreating with HANDOVER.md');
        state.conversationId = '';
        saveState(state);
        res = await invokeAgy(buildPromptForTurn(job.prompt, true), '');
      }
      const sec = Math.round((Date.now() - startedAt) / 1000);
      if (res.ok) {
        if (res.conversationId) state.conversationId = res.conversationId;
        state.turnCount += 1;
        state.lastStatus = `成功 (${sec}s)`;
        state.lastFinishedAt = new Date().toISOString();
        state.lastSummary = redactSecrets(res.text).slice(0, 120);
        saveState(state);
        await sendQq(job, `${res.text}\n\n（耗时 ${sec}s · 会话第 ${state.turnCount} 轮）`);
      } else {
        state.lastStatus = res.cancelled ? '已取消' : res.timedOut ? '超时' : '失败';
        state.lastFinishedAt = new Date().toISOString();
        state.lastSummary = redactSecrets(res.error).slice(0, 120);
        saveState(state);
        await sendQq(job, `本次执行未完成（${state.lastStatus}，耗时 ${sec}s）：\n${res.error}`);
      }
    } catch (err) {
      console.error('[hakimi-ops] job error:', err?.message || err);
      state.lastStatus = '异常';
      state.lastFinishedAt = new Date().toISOString();
      saveState(state);
      try { await sendQq(job, `运维执行异常：${err?.message || '未知错误'}`); } catch {}
    }
  }
  busy = false;
}

function readJson(req, maxBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > maxBytes) { req.destroy(); reject(new Error('too_large')); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!size) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(new Error('bad_json')); }
    });
    req.on('error', reject);
  });
}

const server = createServer(async (req, res) => {
  const send = (status, data) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(data));
  };
  if (!validToken(req.headers.authorization)) return send(401, { ok: false, error: 'unauthorized' });

  const [path] = (req.url || '/').split('?', 2);
  if (req.method === 'GET' && path === '/status') {
    return send(200, {
      ok: true,
      busy,
      queued: queue.length,
      model: MODEL,
      effort: EFFORT,
      conversationId: state.conversationId || null,
      turnCount: state.turnCount,
      lastStatus: state.lastStatus,
      lastFinishedAt: state.lastFinishedAt,
    });
  }

  if (req.method === 'POST' && path === '/reset') {
    if (busy) return send(409, { ok: false, error: '当前有任务正在执行，请先发 /agy 取消 或等待完成后再重置' });
    state = { conversationId: '', turnCount: 0, lastStatus: '已重置', lastFinishedAt: new Date().toISOString(), lastSummary: '' };
    saveState(state);
    return send(200, { ok: true });
  }

  if (req.method === 'POST' && path === '/cancel') {
    const dropped = queue.splice(0, queue.length).length;
    if (activeCancel) {
      activeCancel();
      return send(200, { ok: true, cancelled: true, dropped });
    }
    return send(200, { ok: true, cancelled: false, dropped });
  }

  if (req.method === 'POST' && path === '/run') {
    let body;
    try { body = await readJson(req); } catch { return send(400, { ok: false, error: '请求格式无效' }); }
    const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
    const scope = body.scope === 'group' ? 'group' : body.scope === 'private' ? 'private' : '';
    const peerId = typeof body.peerId === 'string' && /^[1-9]\d{4,19}$/u.test(body.peerId) ? body.peerId : '';
    const chatKey = typeof body.chatKey === 'string' ? body.chatKey : `${scope}:${peerId}`;
    if (!prompt || !scope || !peerId) return send(400, { ok: false, error: '缺少必要参数' });
    if (queue.length >= MAX_QUEUED) return send(429, { ok: false, error: `运维队列已满（最多排队 ${MAX_QUEUED} 条），请稍后再试` });

    const willQueue = busy || queue.length > 0;
    queue.push({ chatKey, scope, peerId, prompt });
    const position = busy ? queue.length : 0;
    void processQueue();
    return send(202, { ok: true, queued: willQueue, position, conversationId: state.conversationId || null });
  }

  return send(404, { ok: false, error: 'not_found' });
});

server.listen(LISTEN_PORT, LISTEN_HOST, () => {
  console.log(`[hakimi-ops] listening on http://${LISTEN_HOST}:${LISTEN_PORT} model=${MODEL} effort=${EFFORT}`);
});
