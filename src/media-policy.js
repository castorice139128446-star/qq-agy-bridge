import { readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, extname, isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const imageTypes = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);
const audioTypes = new Set(['.mp3', '.wav', '.ogg', '.m4a', '.flac']);
const videoTypes = new Set(['.mp4', '.webm']);
const documentTypes = new Set(['.pdf', '.docx', '.doc', '.pptx', '.ppt', '.odt', '.odp']);
const spreadsheetTypes = new Set(['.xlsx', '.xls', '.ods']);
const textTypes = new Set([
  '.txt', '.md', '.markdown', '.csv', '.tsv', '.json', '.xml', '.yaml', '.yml', '.log',
  '.ini', '.toml', '.conf', '.html', '.htm', '.css', '.js', '.mjs', '.cjs', '.ts',
  '.tsx', '.jsx', '.py', '.java', '.kt', '.c', '.cpp', '.h', '.hpp', '.go', '.rs',
  '.rb', '.php', '.sh', '.sql', '.bat', '.ps1',
]);
const allowedMediaTypes = new Set([...imageTypes, ...audioTypes, ...videoTypes, ...documentTypes, ...spreadsheetTypes, ...textTypes]);

function contained(root, path) {
  const child = relative(root, path);
  return Boolean(child) && !isAbsolute(child) && !/^\.\.(?:[\\/]|$)/u.test(child);
}

const nonNegInt = (value) => Number.isSafeInteger(value) && value >= 0;
const posInt = (value) => Number.isSafeInteger(value) && value >= 1;

function validImageOptions(value) {
  if (value === undefined) return true;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  if (keys.some((key) => !/^MediaResolution$/iu.test(key))) return false;
  return keys.every((key) => typeof value[key] === 'string' && /^(?:low|medium|high)$/iu.test(value[key]));
}

function validAudioOptions(value) {
  if (value === undefined) return true;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  if (keys.some((key) => !/^(?:StartTime|EndTime)$/iu.test(key))) return false;
  let start, end;
  for (const key of keys) {
    if (!nonNegInt(value[key])) return false;
    if (/^StartTime$/iu.test(key)) start = value[key];
    else end = value[key];
  }
  return start === undefined || end === undefined || end > start;
}

function validVideoOptions(value) {
  if (value === undefined) return true;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  if (keys.some((key) => !/^(?:StartTime|EndTime|FPS|ContentLayers|MediaResolution)$/iu.test(key))) return false;
  let start, end;
  for (const key of keys) {
    const item = value[key];
    if (/^StartTime$/iu.test(key)) {
      if (!nonNegInt(item)) return false;
      start = item;
    } else if (/^EndTime$/iu.test(key)) {
      if (!nonNegInt(item)) return false;
      end = item;
    } else if (/^FPS$/iu.test(key)) {
      if (typeof item !== 'number' || !Number.isFinite(item) || item <= 0 || item > 24) return false;
    } else if (/^MediaResolution$/iu.test(key)) {
      if (typeof item !== 'string' || !/^(?:low|medium|high)$/iu.test(item)) return false;
    } else if (/^ContentLayers$/iu.test(key)) {
      if (!Array.isArray(item) || !item.length || item.length > 3
        || !item.every((layer) => typeof layer === 'string' && /^(?:frames|audio|transcript)$/iu.test(layer))) return false;
    }
  }
  return start === undefined || end === undefined || end > start;
}

function validDocumentOptions(value) {
  if (value === undefined) return true;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  if (keys.some((key) => !/^(?:StartPage|EndPage|ContentLayers|MediaResolution)$/iu.test(key))) return false;
  let start, end;
  for (const key of keys) {
    const item = value[key];
    if (/^StartPage$/iu.test(key)) {
      if (!posInt(item)) return false;
      start = item;
    } else if (/^EndPage$/iu.test(key)) {
      if (!posInt(item)) return false;
      end = item;
    } else if (/^MediaResolution$/iu.test(key)) {
      if (typeof item !== 'string' || !/^(?:low|medium|high)$/iu.test(item)) return false;
    } else if (/^ContentLayers$/iu.test(key)) {
      if (!Array.isArray(item) || !item.length || item.length > 2
        || !item.every((layer) => typeof layer === 'string' && /^(?:page_image|page_text)$/iu.test(layer))) return false;
    }
  }
  return start === undefined || end === undefined || end >= start;
}

function validSpreadsheetOptions(value) {
  if (value === undefined) return true;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  if (keys.some((key) => !/^(?:SheetIndex|VisibleCells|ContentLayers|MediaResolution)$/iu.test(key))) return false;
  for (const key of keys) {
    const item = value[key];
    if (/^SheetIndex$/iu.test(key)) {
      if (!posInt(item)) return false;
    } else if (/^VisibleCells$/iu.test(key)) {
      if (typeof item !== 'string' || !/^[A-Z]{1,3}[1-9]\d{0,6}(?::[A-Z]{1,3}[1-9]\d{0,6})?$/iu.test(item.trim())) return false;
    } else if (/^MediaResolution$/iu.test(key)) {
      if (typeof item !== 'string' || !/^(?:low|medium|high)$/iu.test(item)) return false;
    } else if (/^ContentLayers$/iu.test(key)) {
      if (!Array.isArray(item) || !item.length || item.length > 3
        || !item.every((layer) => typeof layer === 'string' && /^(?:data|formulas|visual)$/iu.test(layer))) return false;
    }
  }
  return true;
}

export function allowMediaTool(name, args, mediaDir) {
  if (name === 'search_web') return true;
  if (!['view_file', 'read_file'].includes(name) || !mediaDir || !args || typeof args !== 'object' || Array.isArray(args)) return false;
  const fields = Object.keys(args);
  const pathFields = fields.filter((key) => /^(?:AbsolutePath|Path)$/iu.test(key));
  if (pathFields.length !== 1 || fields.some((key) => !/^(?:AbsolutePath|Path|StartLine|EndLine|ByteOffset|ImageOptions|AudioOptions|VideoOptions|DocumentOptions|SpreadsheetOptions)$/iu.test(key))) return false;
  const imageOptKey = fields.find((key) => /^ImageOptions$/iu.test(key));
  const audioOptKey = fields.find((key) => /^AudioOptions$/iu.test(key));
  const videoOptKey = fields.find((key) => /^VideoOptions$/iu.test(key));
  const docOptKey = fields.find((key) => /^DocumentOptions$/iu.test(key));
  const sheetOptKey = fields.find((key) => /^SpreadsheetOptions$/iu.test(key));
  if ((imageOptKey ? 1 : 0) + (audioOptKey ? 1 : 0) + (videoOptKey ? 1 : 0) + (docOptKey ? 1 : 0) + (sheetOptKey ? 1 : 0) > 1) return false;
  if (imageOptKey && !validImageOptions(args[imageOptKey])) return false;
  if (audioOptKey && !validAudioOptions(args[audioOptKey])) return false;
  if (videoOptKey && !validVideoOptions(args[videoOptKey])) return false;
  if (docOptKey && !validDocumentOptions(args[docOptKey])) return false;
  if (sheetOptKey && !validSpreadsheetOptions(args[sheetOptKey])) return false;
  const path = args[pathFields[0]];
  if (typeof path !== 'string' || path.trim() !== path || /[\x00-\x1f]|\.\.(?=[\\/]|$)|^[\\/]{2}/u.test(path)) return false;
  if (path.replace(/^[a-z]:[\\/]/iu, '').includes(':')) return false;
  try {
    const root = realpathSync(mediaDir);
    if (relative(root, mediaDir)) return false;
    const target = resolve(dirname(root), path);
    const ext = extname(target).toLowerCase();
    if (!contained(root, target) || !allowedMediaTypes.has(ext)) return false;
    if (imageOptKey && !imageTypes.has(ext)) return false;
    if (audioOptKey && !audioTypes.has(ext)) return false;
    if (videoOptKey && !videoTypes.has(ext)) return false;
    if (docOptKey && !documentTypes.has(ext)) return false;
    if (sheetOptKey && !spreadsheetTypes.has(ext)) return false;
    const actual = realpathSync(target);
    if (!contained(root, actual) || relative(actual, target)) return false;
    const info = statSync(actual);
    return info.isFile() && info.nlink === 1;
  } catch { return false; }
}

export function mediaHookDecision(event, mediaDir, enabled = true) {
  if (enabled && event?.hookEventName === 'PreToolUse' && allowMediaTool(event.toolCall?.name, event.toolCall?.args, mediaDir)) {
    return { decision: 'auto_approve' };
  }
  return { decision: 'deny', reason: 'Bridge permits only web search and local media reads' };
}

export function runHook() {
  let event;
  try { event = JSON.parse(readFileSync(0, 'utf8')); } catch { /* input error is a denial */ }
  console.log(JSON.stringify(mediaHookDecision(event, process.env.QQ_AGY_MEDIA_DIR, process.env.QQ_AGY_MEDIA_TOOLS !== 'off')));
}

export const policyScript = fileURLToPath(import.meta.url);
