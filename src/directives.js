import { extname } from 'node:path';
import { webUrl } from './media-download.js';

const safeTextFileExts = new Set([
  '.txt', '.md', '.html', '.htm', '.svg', '.css', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx',
  '.json', '.csv', '.xml', '.yaml', '.yml', '.py', '.java', '.c', '.cpp', '.h', '.go', '.rs', '.sql', '.ini', '.toml', '.log',
]);
const maxTextFileBytes = 512 * 1024;

// Split text into top-level segments, recognizing [[SEND_TEXT_FILE: name]] ... [[/SEND_TEXT_FILE]]
// only when not already inside an outer markdown code fence.
function scanTextFileBlocks(text) {
  const lines = text.split(/\r?\n/u);
  const out = [];
  const blocks = [];
  let fence = null;
  let block = null;
  for (const line of lines) {
    if (block) {
      if (/^\s*\[\[\/SEND_TEXT_FILE\]\]\s*$/iu.test(line)) {
        blocks.push({ rawName: block.rawName, body: block.lines.join('\n'), closed: true });
        block = null;
      } else block.lines.push(line);
      continue;
    }
    const fenceMatch = /^(\s*)(`{3,}|~{3,})/u.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[2];
      if (!fence) fence = marker;
      else if (marker[0] === fence[0] && marker.length >= fence.length && !line.slice(fenceMatch[0].length).trim()) fence = null;
      out.push(line);
      continue;
    }
    if (!fence) {
      const open = /^\s*\[\[SEND_TEXT_FILE:\s*([^\[\]\r\n]+?)\s*\]\]\s*$/iu.exec(line);
      if (open) {
        block = { rawName: open[1].trim(), lines: [] };
        continue;
      }
    }
    out.push(line);
  }
  if (block) blocks.push({ rawName: block.rawName, body: block.lines.join('\n'), closed: false });
  return { stripped: out.join('\n'), blocks };
}

// Keep literal examples out of every action parser, including multiline inline spans.
// Unclosed fenced blocks extend to EOF, while a stray unclosed inline backtick is treated as plain text.
function mapCode(text, replace) {
  const marks = [...text.matchAll(/\x60+|~{3,}/gu)];
  let result = '', cursor = 0, opening;
  for (let i = 0; i < marks.length; i++) {
    const mark = marks[i];
    const delimiter = mark[0];
    const start = mark.index;
    const fence = delimiter.length >= 3 && !text.slice(text.lastIndexOf('\n', start - 1) + 1, start).trim();
    if (!opening) {
      if (!fence && delimiter.startsWith('~')) continue;
      if (!fence) {
        let hasClose = false;
        for (let j = i + 1; j < marks.length; j++) {
          if (marks[j][0] === delimiter) { hasClose = true; break; }
        }
        if (!hasClose) continue;
      }
      opening = { start, delimiter, fence };
    } else if (opening.fence
      ? fence && delimiter.startsWith(opening.delimiter) && /^[ \t]*(?:\r?\n|$)/u.test(text.slice(start + delimiter.length))
      : delimiter === opening.delimiter) {
      const end = start + delimiter.length;
      result += text.slice(cursor, opening.start) + replace(text.slice(opening.start, end));
      cursor = end;
      opening = null;
    }
  }
  if (opening) return result + text.slice(cursor, opening.start) + replace(text.slice(opening.start));
  return result + text.slice(cursor);
}

export function outsideCode(text) {
  return mapCode(text, () => '\uFFFC');
}

// Remove complete and malformed control blocks without swallowing later text
// when an unclosed block has no matching delimiter.
export function stripReplyDirectives(text, { stripQqLines = true } = {}) {
  if (typeof text !== 'string') return '';
  const withoutFiles = scanTextFileBlocks(text).stripped;
  const examples = [];
  let marker = '\uFFFC';
  while (withoutFiles.includes(marker)) marker += marker;
  const masked = mapCode(withoutFiles, (code) => marker + (examples.push(code) - 1) + marker);
  const clean = stripControls(masked, stripQqLines);
  return examples.length ? clean.replace(new RegExp(marker + '(\\d+)' + marker, 'gu'), (_, i) => examples[i]) : clean;
}

function stripControls(text, stripQqLines) {
  if (stripQqLines) text = text.replace(/^[^\S\r\n\u2028\u2029]*[\[［][^\S\r\n\u2028\u2029]*(?:[\[［][^\S\r\n\u2028\u2029]*)?(?:LIST|READ|SEND|POKE)_QQ[^\r\n\u2028\u2029]*/gimu, '');
  text = text.replace(/^[^\S\r\n\u2028\u2029]*[\[［][^\S\r\n\u2028\u2029]*(?:[\[［][^\S\r\n\u2028\u2029]*)?(?:SET|CANCEL)_REMINDER[^\r\n\u2028\u2029]*/gimu, '');
  const marks = [...text.matchAll(/[\[［][^\S\r\n\u2028\u2029]*(?:[\[［][^\S\r\n\u2028\u2029]*)?(?:(?:COLLECT|SEND)_STICKER|(?:GENERATE|QZONE|SEARCH)_IMAGE|SEND_ORIGINAL|SEARCH_(?:PAGE|ARTIST)|RESEND_LAST_IMAGE|(?:SAVE|DELETE)_COMBO|(?:LEARN|FORGET)_MEME|NOTE_EVENT|NOTE_OWNER|FORGET_OWNER_NOTE|DOWNLOAD_FILE|CODE_(?:TASK|EDIT)|(?:SET|CANCEL)_REMINDER|(?:LIST|READ|SEND|POKE)_QQ|REPLY_TO|REACT|FOLLOW_REPEAT|(NO_REPLY))/giu)];
  let cursor = 0;
  let clean = '';
  for (const [index, mark] of marks.entries()) {
    const start = mark.index;
    const end = start + mark[0].length;
    const line = text.slice(end, marks[index + 1]?.index).split(/[\r\n\u2028\u2029]/u, 1)[0];
    const closing = (mark[1] ? /[\]］](?:\s*[\]］])*/u : /[\]］]\s*[\]］]/u).exec(line);
    clean += text.slice(cursor, start);
    cursor = end + (closing ? closing.index + closing[0].length : line.length);
  }
  return clean + text.slice(cursor);
}

export function hasFollowRepeatDirective(text) {
  return typeof text === 'string' && /^[^\S\r\n]*\[\[FOLLOW_REPEAT\]\][^\S\r\n]*$/imu.test(outsideCode(text));
}

export function parseReplyToDirective(text) {
  if (typeof text !== 'string') return '';
  for (const line of outsideCode(text).split(/\r?\n/u)) {
    const match = /^\[\[REPLY_TO:\s*#?(-?\d{1,19})\s*\]\]$/iu.exec(line.trim());
    if (match && match[1] !== '0' && match[1] !== '-0') return match[1];
  }
  return '';
}

const emojiIds = new Map(Object.entries({
  '76': '赞 like thumbsup', '66': '爱心 heart 比心', '182': '笑哭 laugh lol', '277': '狗头 doge',
  '144': '鼓掌 applause', '128293': '火 fire', '5': '大哭 cry', '32': '疑问 question 问号',
  '14': '惊讶 shock', '124': 'ok',
}).flatMap(([id, names]) => names.split(' ').map((name) => [name, id])));

export function parseReactDirective(text) {
  if (typeof text !== 'string') return null;
  for (const line of outsideCode(text).split(/\r?\n/u)) {
    const match = /^\[\[REACT:\s*(?:(-?\d+)\s*\|\s*)?([^\s|\]]+)\s*\]\]$/iu.exec(line.trim());
    if (!match) continue;
    const emojiId = emojiIds.get(match[2].toLowerCase()) ?? match[2];
    if (/^[1-9]\d{0,6}$/u.test(emojiId)) return { msgId: match[1] ?? '', emojiId };
  }
  return null;
}

export function reminderTime(value, now) {
  const relative = /^\+(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?$/iu.exec(value);
  if (relative) {
    const [, d = 0, h = 0, m = 0] = relative;
    return now + (d * 1440 + h * 60 + Number(m)) * 60000;
  }
  if (!/^\d{4}-\d\d-\d\d (?:[01]\d|2[0-3]):[0-5]\d$/u.test(value)) return NaN;
  const iso = value.replace(' ', 'T') + ':00';
  const time = Date.parse(iso + 'Z');
  if (!Number.isFinite(time) || !new Date(time).toISOString().startsWith(iso)) return NaN;
  return Date.parse(iso + '+08:00');
}

export function reminderText(value, limit = 120) {
  if (typeof value !== 'string') return '';
  const clean = stripReplyDirectives(value.replace(/[\p{Cc}\p{Cf}]/gu, ''), { stripQqLines: false }).trim().toWellFormed();
  return /[\[［]{2}|[\]］]{2}|\[CQ:|[\u2028\u2029]/iu.test(clean) || Array.from(clean).length > limit ? '' : clean;
}

export function parseReminderDirectives(text, { now = Date.now(), maxLeadDays = 30 } = {}) {
  const creates = [];
  const cancels = [];
  if (typeof text !== 'string') return { creates, cancels };
  for (const line of outsideCode(text).split(/[\r\n\u2028\u2029]/u)) {
    const create = /^\[\[SET_REMINDER:\s*([^|]+)\|(.+)\]\]$/iu.exec(line.trim());
    if (create && creates.length < 2) {
      const dueAt = reminderTime(create[1].trim(), now);
      const content = reminderText(create[2]);
      if (content && Number.isSafeInteger(dueAt) && dueAt > now && dueAt - now <= maxLeadDays * 86400000) {
        creates.push({ dueAt, text: content });
      }
    }
    const cancel = /^\[\[CANCEL_REMINDER:(.+)\]\]$/iu.exec(line.trim());
    if (cancel && cancels.length < 2) {
      const query = reminderText(cancel[1], 60);
      if (query) cancels.push(query);
    }
  }
  return { creates, cancels };
}

export function parseQqActionDirectives(text, { maxSendsPerTurn = 2 } = {}) {
  const result = { query: null, sends: [], poke: null };
  if (typeof text !== 'string') return result;
  for (const line of outsideCode(text).split(/[\r\n\u2028\u2029]/u)) {
    const directive = line.trim();
    if (!result.query && /^\[\[LIST_QQ\]\]$/iu.test(directive)) result.query = { type: 'list' };
    const read = /^\[\[READ_QQ:\s*((?:private|group):[1-9]\d{0,19})\s*\]\]$/iu.exec(directive);
    if (!result.query && read) result.query = { type: 'read', chatKey: read[1].toLowerCase() };
    if (result.sends.length < maxSendsPerTurn) {
      const send = /^\[\[SEND_QQ:\s*((?:private|group):[1-9]\d{0,19})\s*\|\s*(.+)\]\]$/iu.exec(directive);
      if (send) {
        const text = stripReplyDirectives(send[2].replace(/[\p{Cc}\p{Cf}]/gu, ''), { stripQqLines: false }).trim().toWellFormed();
        if (text && !/\]\]/u.test(text) && Array.from(text).length <= 500) result.sends.push({ chatKey: send[1].toLowerCase(), text });
      }
    }
    if (!result.poke) {
      const poke = /^\[\[POKE_QQ:\s*(?:private:([1-9]\d{0,19})|group:([1-9]\d{0,19}):([1-9]\d{0,19}))\s*\]\]$/iu.exec(directive);
      if (poke) result.poke = { chatKey: poke[1] ? 'private:' + poke[1] : 'group:' + poke[2], userId: poke[1] ?? poke[3] };
    }
  }
  return result;
}

export function hasNoReplyDirective(text) {
  return typeof text === 'string' && /^[^\S\r\n]*\[\[NO_REPLY\]\][^\S\r\n]*$/imu.test(outsideCode(text));
}

export function safeFileName(value = '') {
  const cleaned = String(value).normalize('NFKC').toWellFormed().replace(/[\p{Cc}\p{Cf}<>:"/\\|?*]/gu, '')
    .replace(/\.{2,}/gu, '.').trim().replace(/^[. ]+|[. ]+$/gu, '');
  const name = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\s*\.|$)/iu.test(cleaned) ? '_' + cleaned : cleaned;
  let result = '';
  for (const char of Array.from(name).slice(0, 120)) {
    if (Buffer.byteLength(result + char) > 190) break;
    result += char;
  }
  return result.replace(/[. ]+$/gu, '');
}

export function parseFileDirective(text) {
  if (typeof text !== 'string') return null;
  for (const line of outsideCode(text).split(/[\r\n\u2028\u2029]/u)) {
    const match = /^\s*\[\[DOWNLOAD_FILE:\s*(https?:\/\/[^\s|]+?)(?:\s*\|\s*name\s*=\s*(.*?))?\s*\]\]\s*$/iu.exec(line);
    const url = match && webUrl(match[1]);
    if (url && url.href.length <= 4096) return { url: url.href, name: safeFileName(match[2]) };
  }
  return null;
}

export function unwrapCodeFence(text) {
  if (typeof text !== 'string') return '';
  const trimmed = text.replace(/^\uFEFF/u, '').trim();
  const whole = /^(`{3,}|~{3,})[^\r\n]*\r?\n([\s\S]*?)\r?\n\1\s*$/u.exec(trimmed);
  if (whole) return whole[2];
  let best = '';
  for (const match of trimmed.matchAll(/(?:^|\r?\n)(`{3,}|~{3,})[^\r\n]*\r?\n([\s\S]*?)\r?\n\1(?=[ \t]*(?:\r?\n|$))/gu)) {
    if (match[2].length > best.length) best = match[2];
  }
  return best || trimmed;
}

export function parseCodeDirective(text) {
  if (typeof text !== 'string') return null;
  for (const line of outsideCode(text).split(/[\r\n\u2028\u2029]/u)) {
    const match = /^\[\[CODE_(TASK|EDIT):\s*([^\[\]\uFFFC]+)\]\]$/iu.exec(line.trim());
    if (!match) continue;
    const mode = match[1].toUpperCase() === 'EDIT' ? 'edit' : 'new';
    let body = match[2];
    let fileName = '';
    const fileOpt = /\|\s*file\s*=\s*([^\r\n|]+?)\s*$/iu.exec(body);
    if (fileOpt) {
      body = body.slice(0, fileOpt.index);
      let candidate = safeFileName(fileOpt[1]);
      if (candidate) {
        const ext = extname(candidate).toLowerCase();
        if (!ext) {
          const stem = Array.from(candidate).slice(0, 116);
          while (Buffer.byteLength(stem.join('') + '.txt') > 190) stem.pop();
          candidate = stem.join('').trimEnd() + '.txt';
          fileName = candidate;
        } else if (safeTextFileExts.has(ext)) {
          fileName = candidate;
        }
      }
    }
    const prompt = Array.from(body.replace(/[\p{Cc}\p{Cf}]/gu, '').trim().toWellFormed()).slice(0, 3000).join('').trimEnd();
    if (!prompt) continue;
    return { mode, prompt, fileName };
  }
  return null;
}

export function parseTextFileDirective(text) {
  if (typeof text !== 'string') return null;
  for (const block of scanTextFileBlocks(text).blocks) {
    if (!block.closed) continue;
    let name = safeFileName(block.rawName);
    if (!name) continue;
    const ext = extname(name).toLowerCase();
    if (!ext) {
      const stem = Array.from(name).slice(0, 116);
      while (Buffer.byteLength(stem.join('') + '.txt') > 190) stem.pop();
      name = stem.join('').trimEnd() + '.txt';
    } else if (!safeTextFileExts.has(ext)) continue;
    let content = block.body.replace(/^\r?\n|\r?\n$/gu, '');
    const fenced = /^(`{3,}|~{3,})[^\r\n]*\r?\n([\s\S]*?)\r?\n\1\s*$/u.exec(content.trim());
    if (fenced) content = fenced[2];
    if (!content.trim() || Buffer.byteLength(content, 'utf8') > maxTextFileBytes) continue;
    return { name, content: content.toWellFormed() };
  }
  return null;
}

export function parseImageSearchDirective(text, maxCount = 4) {
  if (typeof text !== 'string') return null;
  for (const line of outsideCode(text).split(/[\r\n\u2028\u2029]/u)) {
    const match = /^\[\[SEARCH_IMAGE:\s*([^\[\]\uFFFC]+)\]\]$/iu.exec(line.trim());
    if (!match) continue;
    const [raw, ...options] = match[1].split('|');
    const query = Array.from(raw.replace(/[\p{Cc}\p{Cf}]/gu, '').trim().toWellFormed()).slice(0, 120).join('').trimEnd();
    if (!query) continue;
    let source = 'auto', count = 2, quality = 'hd';
    for (const option of options) {
      const [key, value] = option.toLowerCase().split('=').map((s) => s.trim());
      if (key === 'source' && ['auto', 'pixiv', 'danbooru', 'bing'].includes(value)) source = value;
      if (key === 'quality') quality = value === 'original' ? 'original' : 'hd';
      if (key === 'count' && /^-?\d+$/u.test(value)) count = Number(value);
    }
    return { query, source, count: Math.max(1, Math.min(4, maxCount, count)), quality };
  }
  return null;
}

export function parseOriginalImageDirective(text) {
  if (typeof text !== 'string') return null;
  for (const line of outsideCode(text).split(/[\r\n\u2028\u2029]/u)) {
    const match = /^\[\[SEND_ORIGINAL(?::\s*(-?\d{1,20})\s*)?\]\]$/iu.exec(line.trim());
    if (!match) continue;
    const msgId = match[1] ?? '';
    if (!msgId || (Number.isSafeInteger(Number(msgId)) && Number(msgId) !== 0)) return { msgId };
  }
  return null;
}

export const imageOrientations = ['square', 'landscape', 'portrait'];
export const maxDrawingPrompt = 3000;

export function parseImageDirective(text, { qzone = false } = {}) {
  if (typeof text !== 'string') return null;
  directive: for (const line of outsideCode(text).split(/[\r\n\u2028\u2029]/u)) {
    const match = /^\s*\[\[(GENERATE_IMAGE|QZONE_IMAGE):([^\[\]]+)\]\]\s*$/iu.exec(line);
    if (!match || (match[1].toUpperCase() === 'QZONE_IMAGE') !== qzone) continue;
    const [brief, ...options] = match[2].split('|');
    const prompt = brief.trim().toWellFormed();
    if (!prompt || prompt.length > maxDrawingPrompt || /[\x00-\x1f\x7f]/u.test(prompt)) continue;
    let orientation;
    let refs;
    for (const option of options) {
      const [key, value] = option.toLowerCase().split('=').map((part) => part.trim());
      if (option.indexOf('=') !== option.lastIndexOf('=')) continue directive;
      if (key === 'orientation' && !orientation && imageOrientations.includes(value)) orientation = value;
      else if (key === 'ref' && !refs && value) {
        if (!(qzone ? /^self$/u : /^(?:self|img[1-4])(?:\s*,\s*(?:self|img[1-4])){0,3}$/u).test(value)) continue directive;
        refs = [...new Set(value.split(/\s*,\s*/u))];
      } else continue directive;
    }
    return { prompt, orientation: orientation ?? 'square', refs: refs ?? [] };
  }
  return null;
}

function directiveLines(text) {
  return typeof text === 'string' ? outsideCode(text).split(/[\r\n\u2028\u2029]/u).map((line) => line.trim()) : [];
}

function searchTarget(text, pattern) {
  for (const line of directiveLines(text)) {
    const match = pattern.exec(line);
    if (match && Number.isSafeInteger(Number(match[1])) && Number(match[1])) return match;
  }
  return null;
}

export function parseSearchPageDirective(text) {
  const match = searchTarget(text, /^\[\[SEARCH_PAGE:\s*(-?\d{1,20})\s*\|\s*(next|prev|[1-9]\d{0,5})\s*\]\]$/iu);
  return match && { msgId: match[1], targetPage: Number(match[2]) || match[2].toLowerCase() };
}

export function parseSearchArtistDirective(text) {
  const match = searchTarget(text, /^\[\[SEARCH_ARTIST:\s*(-?\d{1,20})\s*\|\s*count\s*=\s*([1-4])\s*\]\]$/iu);
  return match && { msgId: match[1], count: Number(match[2]) };
}

export function parseResendDirective(text) {
  for (const line of directiveLines(text)) {
    const match = /^\[\[RESEND_LAST_IMAGE(?::\s*([1-5]))?\s*\]\]$/iu.exec(line);
    if (match) return Number(match[1] ?? 1);
  }
  return null;
}

const words = (value) => value.split(/[,，]/u).map((word) => word.trim());

export function validLessonText(value, limit, allowEmpty = false) {
  return typeof value === 'string' && value === value.trim() && (allowEmpty || value.length > 0)
    && value.length <= limit * 2 && Array.from(value).length <= limit && value.isWellFormed()
    && !/[\p{Cc}\p{Cf}\u2028\u2029\uFFFC\[\]［］|\x60]/u.test(value);
}

export function validWords(list, max) {
  return Array.isArray(list) && list.length >= 1 && list.length <= max && list.every((word) => validLessonText(word, 40));
}

// One mutation per collection per turn. Validate again at the storage boundary.
export function parseLearningDirectives(text) {
  const result = {};
  for (const line of directiveLines(text)) {
    const match = /^\[\[(SAVE_COMBO|DELETE_COMBO|LEARN_MEME|FORGET_MEME|NOTE_EVENT|NOTE_OWNER|FORGET_OWNER_NOTE):\s*([^\[\]\uFFFC]+)\]\]$/iu.exec(line);
    if (!match) continue;
    const op = match[1].toUpperCase();
    const fields = match[2].split('|').map((part) => part.trim());
    const [first, second, third, fourth] = fields;
    if (op === 'SAVE_COMBO' && fields.length === 4) {
      const triggers = words(first);
      const stickerId = /^sticker\s*=\s*(img[1-9]\d*|[a-f0-9]{8}|[a-f0-9]{32}|s\d{2,6})$/iu.exec(second)?.[1].toLowerCase();
      const order = /^order\s*=\s*(sticker_first|text_first)$/iu.exec(third)?.[1].toLowerCase();
      const text = /^text\s*=\s*(.*)$/iu.exec(fourth)?.[1];
      if (validWords(triggers, 5) && stickerId && order && validLessonText(text, 80, true)) {
        result.combo ??= { op, triggers, stickerId, order, text };
      }
    } else if (op === 'DELETE_COMBO' && fields.length === 1 && validLessonText(first, 40)) {
      result.combo ??= { op, target: first };
    } else if (op === 'LEARN_MEME' && (fields.length === 2 || fields.length === 3)) {
      const scope = fields.length === 2 ? 'global' : /^scope\s*=\s*(chat|global)$/iu.exec(third)?.[1].toLowerCase();
      const triggers = [...new Set(words(first))];
      if (scope && validWords(triggers, 5) && validLessonText(second, 120)) {
        result.meme ??= { op, trigger: triggers.join(','), triggers, reply: second, scope };
      }
    } else if (op === 'FORGET_MEME' && fields.length === 1 && validLessonText(first, 40)) {
      result.meme ??= { op, trigger: first };
    } else if (op === 'NOTE_EVENT' && (fields.length === 2 || fields.length === 3)) {
      const hours = /^(\d{1,6})h$/iu.exec(third ?? '48h');
      const keywords = words(second);
      if (hours && validLessonText(first, 60) && validWords(keywords, 8)) {
        result.event ??= { op, title: first, keywords, hours: Math.min(72, Math.max(6, Number(hours[1]))) };
      }
    } else if (op === 'NOTE_OWNER' && fields.length === 1 && validLessonText(first, 120)) {
      result.ownerNote ??= { op, text: first };
    } else if (op === 'FORGET_OWNER_NOTE' && fields.length === 1 && validLessonText(first, 60)) {
      result.ownerNote ??= { op, target: first };
    }
  }
  return result;
}
