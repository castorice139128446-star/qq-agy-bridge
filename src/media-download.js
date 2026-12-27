import { lookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { blockedHost } from './config.js';

const restricted = new BlockList();
for (const [ip, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 3],
]) restricted.addSubnet(ip, bits);
const fakeIPv4 = new BlockList();
fakeIPv4.addSubnet('198.18.0.0', 15);
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
for (const [ip, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) {
  restricted.addSubnet(ip, bits, 'ipv6');
}

export function publicAddress(ip) {
  if (typeof ip !== 'string' || ip.includes('%') || blockedHost(ip)) return false;
  const family = isIP(ip);
  if (family === 4) return !restricted.check(ip);
  return family === 6 && globalV6.check(ip, 'ipv6') && !restricted.check(ip, 'ipv6');
}

function acceptsFakeIPv4(hostname) {
  const name = hostname.replace(/\.$/u, '');
  return name.includes('.') && name.split('.').every(Boolean)
    && !/(?:^|\.)(?:local|localhost|lan|internal|home\.arpa|localdomain)$/iu.test(name);
}

export function webUrl(value) {
  if (typeof value !== 'string' || value.length > 4096) return null;
  let url;
  try { url = new URL(value); } catch { return null; }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
  url.hash = '';
  return url;
}

function getResponse(url, options) {
  return new Promise((resolve, reject) => {
    const request = url.protocol === 'https:' ? httpsRequest : httpRequest;
    request(url, options, resolve).on('error', reject).end();
  });
}

function abortable(promise, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.throwIfAborted();
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve(promise).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

export async function withPublicResponse(value, consume, {
  timeoutMs = 8000, maxRedirects = 5, enforceUrl = () => true, signal: parent, resolveHost = lookup, request = getResponse,
  headers: custom = {},
} = {}) {
  const outgoing = { 'User-Agent': 'qq-agy-bridge/1.0', 'Accept-Encoding': 'identity' };
  for (const [key, value] of Object.entries(custom)) {
    const name = ['Referer', 'User-Agent', 'Accept-Language'].find((header) => header.toLowerCase() === key.toLowerCase());
    if (!name || typeof value !== 'string' || !/^[\x20-\x7e]{1,512}$/u.test(value)
      || (name === 'Referer' && !webUrl(value))) throw new Error('下载请求头不允许');
    outgoing[name] = value;
  }
  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = parent ? AbortSignal.any([parent, deadline]) : deadline;
  let url = webUrl(value);
  for (let redirects = 0; redirects <= maxRedirects; redirects++) {
    signal.throwIfAborted();
    if (!url || !enforceUrl(url)) throw new Error('网页地址不允许');
    const host = url.hostname.replace(/^\[|\]$/gu, '');
    if (blockedHost(host)) throw new Error('拒绝访问非公网地址');
    const family = isIP(host);
    const addresses = family ? [{ address: host, family }] : await abortable(resolveHost(host, { all: true, order: 'verbatim' }), signal);
    // The proxy may synthesize IPv4 DNS answers. The exception applies only to qualified external names.
    const allowFake = !family && acceptsFakeIPv4(host);
    const valid = ({ address, family }) => isIP(address) === family && (publicAddress(address)
      || (allowFake && family === 4 && !blockedHost(address) && fakeIPv4.check(address)));
    if (!addresses.length || !addresses.every(valid)) {
      throw new Error('拒绝访问非公网地址');
    }
    // Pin the checked address of each hop. Node must never resolve the hostname again when connecting.
    const chosen = addresses.find((item) => item.family === 4) ?? addresses[0];
    const response = await request(url, {
      agent: false, signal, family: chosen.family,
      lookup: (_host, options, callback) => options.all ? callback(null, [chosen]) : callback(null, chosen.address, chosen.family),
      headers: { ...outgoing },
    });
    const { statusCode, headers } = response;
    if ([301, 302, 303, 307, 308].includes(statusCode) && typeof headers.location === 'string') {
      response.destroy();
      if (redirects === maxRedirects) throw new Error('重定向超过上限');
      const next = webUrl(new URL(headers.location, url).href);
      if (next?.origin !== url.origin) delete outgoing.Referer;
      url = next;
      continue;
    }
    try {
      signal.throwIfAborted();
      return await consume(response, url, signal);
    } finally { response.destroy(); }
  }
  throw new Error('重定向超过上限');
}

export function downloadPublic(value, { maxBytes = 2 * 1024 * 1024, accept = () => true, headersOnly = false, ...options } = {}) {
  return withPublicResponse(value, async (response, url) => {
    const { statusCode, headers } = response;
    const type = String(headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
    if (headersOnly && statusCode >= 200 && statusCode < 300) {
      return { url: url.href, body: Buffer.alloc(0), type };
    }
    if (statusCode < 200 || statusCode >= 300 || !accept(type)
      || !['', 'identity'].includes(headers['content-encoding'] ?? '') || Number(headers['content-length']) > maxBytes) {
      throw new Error('网页响应类型、状态或长度不允许');
    }
    let size = 0;
    const chunks = [];
    for await (const chunk of response) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += bytes.length;
      if (size > maxBytes) throw new Error('下载超过长度上限');
      chunks.push(bytes);
    }
    return { url: url.href, body: Buffer.concat(chunks, size), type };
  }, options);
}
