import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { allowMediaTool, mediaHookDecision, policyScript } from '../src/media-policy.js';

function setupMediaDir(t) {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), 'qq-media-policy-')));
  const mediaDir = join(parent, 'media');
  mkdirSync(mediaDir);
  t.after(() => rmSync(parent, { recursive: true, force: true, maxRetries: 3 }));
  const touch = (rel, content = 'demo') => {
    const full = join(mediaDir, rel);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content);
    return full;
  };
  return { parent, mediaDir, touch };
}

test('allowMediaTool 放行 search_web 并拒绝非只读文件工具和非法参数结构', (t) => {
  const { mediaDir, touch } = setupMediaDir(t);
  const png = touch('pic.png');

  assert.equal(allowMediaTool('search_web', null, ''), true);
  assert.equal(allowMediaTool('search_web', { query: 'test' }, mediaDir), true);

  for (const badTool of ['write_file', 'edit_file', 'run_command', 'delete_file', '', null]) {
    assert.equal(allowMediaTool(badTool, { Path: png }, mediaDir), false);
  }
  for (const badArgs of [null, undefined, [], 'path', {}, { StartLine: 1 }]) {
    assert.equal(allowMediaTool('read_file', badArgs, mediaDir), false);
  }
  // Both Path and AbsolutePath simultaneously, or unknown fields
  assert.equal(allowMediaTool('read_file', { Path: png, AbsolutePath: png }, mediaDir), false);
  assert.equal(allowMediaTool('read_file', { Path: png, ExtraField: true }, mediaDir), false);
  assert.equal(allowMediaTool('read_file', { Path: png }, ''), false);

  // Both view_file and read_file with case-insensitive Path / AbsolutePath & line range fields
  assert.equal(allowMediaTool('view_file', { AbsolutePath: png }, mediaDir), true);
  assert.equal(allowMediaTool('read_file', { path: png, StartLine: 1, EndLine: 20, ByteOffset: 0 }, mediaDir), true);
  // Relative path anchored at dirname(mediaDir)
  assert.equal(allowMediaTool('read_file', { Path: `${basename(mediaDir)}/pic.png` }, mediaDir), true);
});

test('allowMediaTool 拦截路径穿越、ADS 冒号、UNC 路径、越界、扩展名黑名单、目录、硬链接与符号链接', (t) => {
  const { parent, mediaDir, touch } = setupMediaDir(t);
  const png = touch('safe.png');
  const outside = join(parent, 'secret.txt');
  writeFileSync(outside, 'secret');
  const exe = touch('malware.exe');
  const noExt = touch('README');
  const subDir = join(mediaDir, 'folder.png');
  mkdirSync(subDir);

  assert.equal(allowMediaTool('read_file', { Path: outside }, mediaDir), false);
  assert.equal(allowMediaTool('read_file', { Path: join(mediaDir, '..', 'secret.txt') }, mediaDir), false);
  assert.equal(allowMediaTool('read_file', { Path: `${basename(mediaDir)}/../secret.txt` }, mediaDir), false);
  assert.equal(allowMediaTool('read_file', { Path: ` ${png}` }, mediaDir), false);
  assert.equal(allowMediaTool('read_file', { Path: `${png}\x00` }, mediaDir), false);
  assert.equal(allowMediaTool('read_file', { Path: `${png}:ads` }, mediaDir), false);
  assert.equal(allowMediaTool('read_file', { Path: '//server/share/a.png' }, mediaDir), false);
  assert.equal(allowMediaTool('read_file', { Path: '\\\\server\\share\\a.png' }, mediaDir), false);
  assert.equal(allowMediaTool('read_file', { Path: exe }, mediaDir), false);
  assert.equal(allowMediaTool('read_file', { Path: noExt }, mediaDir), false);
  assert.equal(allowMediaTool('read_file', { Path: subDir }, mediaDir), false);
  assert.equal(allowMediaTool('read_file', { Path: join(mediaDir, 'missing.png') }, mediaDir), false);

  // Hardlink (nlink > 1) rejected
  const hard = join(mediaDir, 'hard.png');
  linkSync(png, hard);
  assert.equal(allowMediaTool('read_file', { Path: hard }, mediaDir), false);
  assert.equal(allowMediaTool('read_file', { Path: png }, mediaDir), false);

  // Non-canonical mediaDir (symlink / Windows directory junction) rejected
  const freshPng = touch('fresh.png');
  const linkedMediaDir = join(parent, 'media-link');
  let dirLinkCreated = false;
  try {
    symlinkSync(mediaDir, linkedMediaDir, process.platform === 'win32' ? 'junction' : 'dir');
    dirLinkCreated = true;
  } catch { /* fallback if OS prohibits directory links */ }
  if (dirLinkCreated) {
    assert.equal(allowMediaTool('read_file', { Path: join(linkedMediaDir, 'fresh.png') }, linkedMediaDir), false);
    assert.equal(allowMediaTool('read_file', { Path: freshPng }, linkedMediaDir), false);
  }

  // Symlink check when OS permits creating symlinks without elevation
  const sym = join(mediaDir, 'sym.txt');
  let symlinkCreated = false;
  try {
    symlinkSync(outside, sym);
    symlinkCreated = true;
  } catch { /* Windows without Developer Mode may return EPERM */ }
  if (symlinkCreated) {
    assert.equal(allowMediaTool('read_file', { Path: sym }, mediaDir), false);
  }
});

test('allowMediaTool 严格校验各类媒体选项及与文件扩展名的匹配关系', (t) => {
  const { mediaDir, touch } = setupMediaDir(t);
  const files = {
    img: touch('a.webp'),
    aud: touch('a.mp3'),
    vid: touch('a.mp4'),
    doc: touch('a.pdf'),
    xls: touch('a.xlsx'),
    txt: touch('a.md'),
  };

  // Valid options matching respective file categories
  assert.equal(allowMediaTool('read_file', { Path: files.img, ImageOptions: { MediaResolution: 'high' } }, mediaDir), true);
  assert.equal(allowMediaTool('read_file', { Path: files.aud, AudioOptions: { StartTime: 0, EndTime: 5000 } }, mediaDir), true);
  assert.equal(allowMediaTool('read_file', {
    Path: files.vid,
    VideoOptions: { StartTime: 0, EndTime: 10000, FPS: 0.5, ContentLayers: ['frames', 'transcript'], MediaResolution: 'medium' },
  }, mediaDir), true);
  assert.equal(allowMediaTool('read_file', {
    Path: files.doc,
    DocumentOptions: { StartPage: 2, EndPage: 2, ContentLayers: ['page_image', 'page_text'], MediaResolution: 'low' },
  }, mediaDir), true);
  assert.equal(allowMediaTool('read_file', {
    Path: files.xls,
    SpreadsheetOptions: { SheetIndex: 1, VisibleCells: 'A1:AZ200', ContentLayers: ['data', 'formulas'], MediaResolution: 'medium' },
  }, mediaDir), true);
  assert.equal(allowMediaTool('read_file', { Path: files.txt }, mediaDir), true);

  // Mismatched options vs file extension, and multiple option objects
  assert.equal(allowMediaTool('read_file', { Path: files.txt, ImageOptions: { MediaResolution: 'low' } }, mediaDir), false);
  assert.equal(allowMediaTool('read_file', { Path: files.img, AudioOptions: { StartTime: 0 } }, mediaDir), false);
  assert.equal(allowMediaTool('read_file', { Path: files.aud, VideoOptions: { FPS: 1 } }, mediaDir), false);
  assert.equal(allowMediaTool('read_file', { Path: files.doc, SpreadsheetOptions: { SheetIndex: 1 } }, mediaDir), false);
  assert.equal(allowMediaTool('read_file', { Path: files.xls, DocumentOptions: { StartPage: 1 } }, mediaDir), false);
  assert.equal(allowMediaTool('read_file', { Path: files.img, ImageOptions: {}, AudioOptions: {} }, mediaDir), false);

  // Invalid ImageOptions
  for (const opt of [null, [], { MediaResolution: 'ultra' }, { Unknown: 'low' }]) {
    assert.equal(allowMediaTool('read_file', { Path: files.img, ImageOptions: opt }, mediaDir), false);
  }

  // Invalid AudioOptions
  for (const opt of [
    null, [], { StartTime: -1 }, { StartTime: 1.5 }, { StartTime: 10, EndTime: 10 },
    { StartTime: 20, EndTime: 10 }, { Other: 1 },
  ]) {
    assert.equal(allowMediaTool('read_file', { Path: files.aud, AudioOptions: opt }, mediaDir), false);
  }

  // Invalid VideoOptions
  for (const opt of [
    null, [], { FPS: 0 }, { FPS: 24.1 }, { FPS: Number.NaN }, { MediaResolution: '4k' },
    { StartTime: 5, EndTime: 5 }, { ContentLayers: [] }, { ContentLayers: ['frames', 'audio', 'transcript', 'frames'] },
    { ContentLayers: ['invalid'] }, { Extra: 1 },
  ]) {
    assert.equal(allowMediaTool('read_file', { Path: files.vid, VideoOptions: opt }, mediaDir), false);
  }

  // Invalid DocumentOptions
  for (const opt of [
    null, [], { StartPage: 0 }, { EndPage: 0 }, { StartPage: 5, EndPage: 4 }, { StartPage: 1.5 },
    { ContentLayers: [] }, { ContentLayers: ['page_image', 'page_text', 'page_image'] },
    { ContentLayers: ['bad'] }, { MediaResolution: 'raw' }, { Extra: 1 },
  ]) {
    assert.equal(allowMediaTool('read_file', { Path: files.doc, DocumentOptions: opt }, mediaDir), false);
  }

  // Invalid SpreadsheetOptions
  for (const opt of [
    null, [], { SheetIndex: 0 }, { VisibleCells: 'A0' }, { VisibleCells: 'AAAA1' }, { VisibleCells: 'A1:B2:C3' },
    { ContentLayers: [] }, { ContentLayers: ['invalid'] }, { MediaResolution: 'huge' }, { Extra: 1 },
  ]) {
    assert.equal(allowMediaTool('read_file', { Path: files.xls, SpreadsheetOptions: opt }, mediaDir), false);
  }
});

test('mediaHookDecision 与 runHook 端到端决策、禁用开关及损坏输入拒放', (t) => {
  const { mediaDir, touch } = setupMediaDir(t);
  const png = touch('ok.png');
  const allowEvent = { hookEventName: 'PreToolUse', toolCall: { name: 'read_file', args: { Path: png } } };

  assert.deepEqual(mediaHookDecision(allowEvent, mediaDir, true), { decision: 'auto_approve' });
  assert.deepEqual(mediaHookDecision(allowEvent, mediaDir, false), {
    decision: 'deny',
    reason: 'Bridge permits only web search and local media reads',
  });
  assert.equal(mediaHookDecision({ ...allowEvent, hookEventName: 'PostToolUse' }, mediaDir).decision, 'deny');
  assert.equal(mediaHookDecision(null, mediaDir).decision, 'deny');

  // Exercise runHook via child process stdin + env vars
  const invoke = (input, env) => {
    const res = spawnSync(
      process.execPath,
      ['-e', 'import(process.argv[1]).then((m) => m.runHook())', pathToFileURL(policyScript).href],
      { input, encoding: 'utf8', env: { ...process.env, ...env } },
    );
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(res.stdout.trim());
  };

  assert.deepEqual(
    invoke(JSON.stringify(allowEvent), { QQ_AGY_MEDIA_DIR: mediaDir, QQ_AGY_MEDIA_TOOLS: 'on' }),
    { decision: 'auto_approve' },
  );
  assert.equal(
    invoke(JSON.stringify(allowEvent), { QQ_AGY_MEDIA_DIR: mediaDir, QQ_AGY_MEDIA_TOOLS: 'off' }).decision,
    'deny',
  );
  assert.equal(
    invoke('{malformed json', { QQ_AGY_MEDIA_DIR: mediaDir, QQ_AGY_MEDIA_TOOLS: 'on' }).decision,
    'deny',
  );
});
