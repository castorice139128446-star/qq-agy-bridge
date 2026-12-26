import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as wait } from 'node:timers/promises';

const args = process.argv.slice(2);
const arg = (flag) => args[args.indexOf(flag) + 1];
const emit = (value) => console.log(JSON.stringify(value));
const traceFile = args.includes('--mock-trace') ? arg('--mock-trace') : '';
const trace = (event, fields = {}) => {
  if (traceFile) appendFileSync(traceFile, JSON.stringify({ event, pid: process.pid, ...fields }) + '\n');
};
if (args.includes('--print=/hooks')) {
  trace('policy');
  const source = join(process.env.USERPROFILE, '.gemini', 'config', 'hooks.json');
  const [[name, settings]] = Object.entries(JSON.parse(readFileSync(source, 'utf8')));
  const [{ matcher, hooks: [{ command, type }] }] = settings.PreToolUse;
  const found = args.includes('--mock-no-policy') ? [] : [{ name, source, enabled: true, actions: [{ event: 'PreToolUse', matcher, command, type }] }];
  emit({ command: { data: { hooks: found } } });
} else await run();

async function run() {
  assert(args.includes('--print='));
  assert(args.includes('--sandbox'));
  assert(args.includes('--disable-slash-commands'));
  assert(!args.includes('--dangerously-skip-permissions'));
  assert.equal(arg('--input-format'), 'stream-json');
  assert.equal(arg('--output-format'), 'stream-json');
  assert.equal(arg('--agent'), 'qq-bridge-chat');
  assert.equal(arg('--mode'), 'plan');
  const settings = JSON.parse(arg('--settings'));
  assert.equal(settings.toolPermission, 'request-review');
  assert.equal(settings.allowNonWorkspaceAccess, false);
  assert(settings.permissions.deny.includes('command(*)'));
  assert(settings.permissions.deny.includes('write_file(*)'));
  assert.deepEqual(settings.permissions.allow, process.env.QQ_AGY_MEDIA_TOOLS === 'off' ? [] : [
    'read_file(' + process.env.QQ_AGY_MEDIA_DIR.replaceAll('\\', '/') + ')',
  ]);
  assert.equal(basename(process.cwd()), 'sandbox-cwd');
  assert.equal(basename(process.env.USERPROFILE), 'agy-profile');
  assert.equal(process.env.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');

  const resume = args.includes('--conversation') ? arg('--conversation') : '';
  const id = resume || randomUUID();
  const effort = arg('--effort');
  if (resume === 'lost') {
    emit({ event: 'result', result: { status: 'ERROR', error: 'Conversation not found' } });
    process.exitCode = 1;
    return;
  }
  emit({ event: 'init', conversation_id: id, init: { agent: 'qq-bridge-chat', permission_mode: 'request-review' } });

  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let turns = 0;
  for await (const line of lines) {
    const { event, message } = JSON.parse(line);
    assert.equal(event, 'user');
    const { content } = message;
    trace('turn', { id, effort, ...(args.includes('--mock-trace-prompts') ? { prompt: content } : {}) });
    if (content === 'TIMEOUT') await wait(60_000);
    if (content === 'UNSAFE') {
      emit({ event: 'step_update', step_update: { step_type: 'tool_call', tool_info: { name: 'run_command' } } });
      continue;
    }
    if (content === 'CRASH') process.exit(9);
    if (['QUOTA', 'CANCELED', 'INTERRUPTED'].includes(content)) {
      emit({ event: 'result', result: { status: content === 'QUOTA' ? 'ERROR' : content,
        error: { code: 429, message: 'RESOURCE_EXHAUSTED' } } });
      continue;
    }
    if (content === 'PROVIDER_ERROR') {
      emit({ event: 'result', result: { status: 'ERROR', error: 'Authentication required' } });
      process.exitCode = 1;
      break;
    }
    let response = content === 'PID' ? String(process.pid) : '收到';
    if (content === 'BLANK') response = '';
    if (content.includes('日记至多')) response = JSON.stringify({ journal: [], group: [], users: {} });
    if (content.includes('历史原话、引用') || content.startsWith('继续当前') && content.includes('回复本轮 focus')) {
      const data = JSON.parse(content.split('\n').at(-1));
      response = data.recall.some((line) => line.includes('[#101]') && line.includes('桂花乌龙'))
        ? '["记得，阿梨之前提到桂花乌龙。","是 #101 那条。"]' : `档位 ${effort}`;
      if (data.focus.some((line) => line.includes('轮换后测试'))) response = resume ? '仍在旧会话' : '已创建新会话';
      if (args.includes('--mock-stickers')) {
        if (data.media?.images?.length) {
          const { handle } = data.media.images[0][0];
          response = '这猫也太逗了 [[SEND_STICKER: 坏指令]]\n[[COLLECT_STICKER: ' + handle + ' | 猫猫笑翻了 | 笑, 猫]]';
        } else if (data.stickers?.length) response = '[[SEND_STICKER: ' + data.stickers[0].id + ']]';
      }
    }
    emit({ event: 'result', result: { status: 'SUCCESS', response, conversation_id: id, num_turns: ++turns } });
  }
}
