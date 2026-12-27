import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import { test } from 'node:test';
import { downloadPublic, publicAddress, webUrl, withPublicResponse } from '../src/media-download.js';

async function startLocalServer(t, handler) {
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve()));
  });
  return { port, server };
}

function localRequest(port, calls = []) {
  return (url, options) => new Promise((resolve, reject) => {
    const pinned = [];
    options.lookup(url.hostname, { all: true }, (err, list) => pinned.push({ all: true, err, list }));
    options.lookup(url.hostname, {}, (err, address, family) => pinned.push({ all: false, err, address, family }));
    calls.push({ url: url.href, headers: options.headers, family: options.family, agent: options.agent, pinned });
    const req = httpRequest({
      hostname: '127.0.0.1',
      port,
      path: url.pathname + url.search,
      headers: { ...options.headers, 'x-orig-host': url.host },
      signal: options.signal,
    }, resolve);
    req.on('error', reject);
    req.end();
  });
}

test('publicAddress 识别公网与私网/保留/回环/多播/链路本地 IPv4 与 IPv6 地址', () => {
  for (const ok of [
    '1.1.1.1', '8.8.8.8', '93.184.216.34',
    '172.15.255.255', '172.32.0.1',
    '100.63.255.255', '100.128.0.1',
    '198.17.255.255', '198.20.0.1',
    '2606:4700:4700::1111', '2400:3200::1',
  ]) {
    assert.equal(publicAddress(ok), true, `应判定为公网地址: ${ok}`);
  }

  for (const blocked of [
    '', null, undefined, 'example.com',
    '0.0.0.0', '0.1.2.3', '10.0.0.1', '100.64.0.1', '100.127.255.254',
    '127.0.0.1', '127.255.255.254', '169.254.169.254',
    '172.16.0.1', '172.31.255.254',
    '192.0.0.1', '192.0.2.1', '192.88.99.1', '192.168.0.1',
    '198.18.0.1', '198.19.255.254', '198.51.100.1', '203.0.113.1',
    '224.0.0.1', '240.0.0.1', '255.255.255.255',
    '::1', '::', 'fc00::1', 'fd12::1', 'fe80::1', 'fe80::1%eth0', '2606:4700::1%1',
    '::ffff:127.0.0.1', '2001::1', '2001:db8::1', '2002::1', '3fff::1', 'ff02::1',
  ]) {
    assert.equal(publicAddress(blocked), false, `应拒绝非公网地址: ${String(blocked)}`);
  }
});

test('webUrl 仅放行不含凭据的 http/https 地址、剥离 hash 并限制长度', () => {
  const parsed = webUrl('https://example.com/a/b?x=1#section');
  assert.equal(parsed?.href, 'https://example.com/a/b?x=1');
  assert.equal(webUrl('http://example.com')?.href, 'http://example.com/');

  for (const bad of [
    null, 123, '', 'not-a-url',
    'ftp://example.com/a', 'file:///etc/passwd', 'javascript:alert(1)', 'data:text/plain,hi',
    'https://user:pass@example.com/', 'https://user@example.com/', 'https://:pass@example.com/',
    'https://example.com/' + 'a'.repeat(4090),
  ]) {
    assert.equal(webUrl(bad), null, `应拒绝非法 URL: ${String(bad).slice(0, 40)}`);
  }
});

test('withPublicResponse 校验请求头、SSRF 拦截、FakeIP 例外与 DNS 固定', async (t) => {
  const { port } = await startLocalServer(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('ok');
  });

  // Invalid URL & enforceUrl rejection
  await assert.rejects(() => downloadPublic('file:///etc/hosts'), /网页地址不允许/u);
  await assert.rejects(
    () => downloadPublic('https://example.com/a', { enforceUrl: () => false }),
    /网页地址不允许/u,
  );

  // Header whitelist & sanitization
  for (const headers of [
    { Authorization: 'Bearer x' },
    { Cookie: 'a=1' },
    { Referer: 'ftp://example.com' },
    { Referer: 'https://u:p@example.com' },
    { 'User-Agent': 'bad\r\nheader' },
    { 'User-Agent': '中文UA' },
    { 'Accept-Language': 'a'.repeat(513) },
  ]) {
    await assert.rejects(() => downloadPublic('https://example.com/', { headers }), /下载请求头不允许/u);
  }

  // Literal private / FakeIP / loopback rejected without even calling resolveHost
  for (const ipUrl of ['http://127.0.0.1/a', 'http://192.168.1.1/a', 'http://[::1]/a', 'http://198.18.0.1/a']) {
    await assert.rejects(
      () => downloadPublic(ipUrl, { resolveHost: () => assert.fail('字面 IP 不应触发 DNS 查询') }),
      /拒绝访问非公网地址/u,
    );
  }

  // Mixed DNS answer (public + private) or empty or family mismatch rejected
  for (const answers of [
    [],
    [{ address: '93.184.216.34', family: 4 }, { address: '127.0.0.1', family: 4 }],
    [{ address: '93.184.216.34', family: 6 }],
    [{ address: '2606:4700:4700::1111', family: 4 }],
  ]) {
    await assert.rejects(
      () => downloadPublic('https://example.com/a', { resolveHost: async () => answers }),
      /拒绝访问非公网地址/u,
    );
  }

  // FakeIP (198.18.0.0/15) allowed ONLY for qualified external hostnames, rejected for local/single-label domains
  for (const localName of ['http://intranet/a', 'http://box.local/a', 'http://a.localhost/a', 'http://a.lan/a', 'http://a.internal/a', 'http://a.home.arpa/a', 'http://a.localdomain/a']) {
    await assert.rejects(
      () => downloadPublic(localName, { resolveHost: async () => [{ address: '198.18.0.10', family: 4 }] }),
      /拒绝访问非公网地址/u,
    );
  }
  const fakeCalls = [];
  const fakeRes = await downloadPublic('http://cdn.example.com/img', {
    resolveHost: async () => [{ address: '198.18.0.10', family: 4 }],
    request: localRequest(port, fakeCalls),
  });
  assert.equal(fakeRes.body.toString('utf8'), 'ok');
  assert.equal(fakeCalls[0].pinned[0].list[0].address, '198.18.0.10');

  // Prefers IPv4 over IPv6 when both returned, pins lookup, disables agent, normalizes allowed headers
  const calls = [];
  const res = await downloadPublic('http://example.com/hello', {
    headers: { referer: 'https://ref.example/page', 'user-agent': 'CustomUA/2.0', 'accept-language': 'zh-CN' },
    resolveHost: async () => [
      { address: '2606:4700:4700::1111', family: 6 },
      { address: '93.184.216.34', family: 4 },
    ],
    request: localRequest(port, calls),
  });
  assert.equal(res.type, 'text/plain');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].agent, false);
  assert.equal(calls[0].family, 4);
  assert.equal(calls[0].headers.Referer, 'https://ref.example/page');
  assert.equal(calls[0].headers['User-Agent'], 'CustomUA/2.0');
  assert.equal(calls[0].headers['Accept-Language'], 'zh-CN');
  assert.equal(calls[0].headers['Accept-Encoding'], 'identity');
  assert.deepEqual(calls[0].pinned[0].list, [{ address: '93.184.216.34', family: 4 }]);
  assert.equal(calls[0].pinned[1].address, '93.184.216.34');
  assert.equal(calls[0].pinned[1].family, 4);
});

test('downloadPublic 通过本地 HTTP 服务验证重定向、跨源剥离 Referer、跳数上限与目标校验', async (t) => {
  const seen = [];
  const { port } = await startLocalServer(t, (req, res) => {
    seen.push({ host: req.headers['x-orig-host'], url: req.url, referer: req.headers.referer });
    if (req.url === '/hop1') {
      res.writeHead(302, { location: '/hop2' });
      return res.end();
    }
    if (req.url === '/hop2') {
      res.writeHead(307, { location: 'http://other.example/final' });
      return res.end();
    }
    if (req.url === '/final') {
      res.writeHead(200, { 'content-type': 'image/PNG; charset=binary' });
      return res.end(Buffer.from('PNGDATA'));
    }
    if (req.url === '/to-private') {
      res.writeHead(301, { location: 'http://127.0.0.1/secret' });
      return res.end();
    }
    if (req.url === '/loop') {
      res.writeHead(302, { location: '/loop' });
      return res.end();
    }
    res.writeHead(404).end();
  });

  const opts = {
    resolveHost: async () => [{ address: '93.184.216.34', family: 4 }],
    request: localRequest(port),
  };

  // Same-origin redirect keeps Referer; cross-origin redirect strips Referer
  const out = await downloadPublic('http://origin.example/hop1', {
    ...opts,
    headers: { Referer: 'https://ref.example/start' },
  });
  assert.equal(out.url, 'http://other.example/final');
  assert.equal(out.type, 'image/png');
  assert.equal(out.body.toString('utf8'), 'PNGDATA');
  assert.deepEqual(seen, [
    { host: 'origin.example', url: '/hop1', referer: 'https://ref.example/start' },
    { host: 'origin.example', url: '/hop2', referer: 'https://ref.example/start' },
    { host: 'other.example', url: '/final', referer: undefined },
  ]);

  // Redirect to private IP blocked
  await assert.rejects(() => downloadPublic('http://origin.example/to-private', opts), /拒绝访问非公网地址/u);

  // Redirect loop hits maxRedirects
  await assert.rejects(() => downloadPublic('http://origin.example/loop', { ...opts, maxRedirects: 2 }), /重定向超过上限/u);
});

test('downloadPublic 验证大小上限、Content-Length 预检、编码与类型限制、headersOnly 及超时/取消', async (t) => {
  const { port } = await startLocalServer(t, (req, res) => {
    if (req.url === '/status-404') {
      res.writeHead(404, { 'content-type': 'text/plain' });
      return res.end('missing');
    }
    if (req.url === '/gzip') {
      res.writeHead(200, { 'content-type': 'text/plain', 'content-encoding': 'gzip' });
      return res.end('compressed');
    }
    if (req.url === '/big-header') {
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': '1000' });
      return res.end(Buffer.alloc(1000, 65));
    }
    if (req.url === '/big-stream') {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.write(Buffer.alloc(30, 65));
      res.write(Buffer.alloc(30, 66));
      return res.end();
    }
    if (req.url === '/slow-headers') {
      // Never send response headers until client aborts or server closes
      return;
    }
    if (req.url === '/slow') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.write('part1');
      // Intentionally keep open until client aborts or server closes
      return;
    }
    res.writeHead(200, { 'content-type': 'image/jpeg' });
    res.end(Buffer.from([1, 2, 3, 4]));
  });

  const opts = {
    resolveHost: async () => [{ address: '93.184.216.34', family: 4 }],
    request: localRequest(port),
  };

  // Non-2xx, disallowed accept(type), non-identity encoding, oversized Content-Length
  await assert.rejects(() => downloadPublic('http://example.com/status-404', opts), /网页响应类型、状态或长度不允许/u);
  await assert.rejects(
    () => downloadPublic('http://example.com/ok', { ...opts, accept: (type) => type === 'image/png' }),
    /网页响应类型、状态或长度不允许/u,
  );
  await assert.rejects(() => downloadPublic('http://example.com/gzip', opts), /网页响应类型、状态或长度不允许/u);
  await assert.rejects(() => downloadPublic('http://example.com/big-header', { ...opts, maxBytes: 100 }), /网页响应类型、状态或长度不允许/u);

  // Chunked stream exceeding maxBytes mid-stream
  await assert.rejects(() => downloadPublic('http://example.com/big-stream', { ...opts, maxBytes: 50 }), /下载超过长度上限/u);

  // headersOnly returns empty body on 2xx even when content-length > maxBytes
  const head = await downloadPublic('http://example.com/big-header', {
    ...opts,
    maxBytes: 10,
    headersOnly: true,
    accept: () => false,
  });
  assert.equal(head.type, 'application/octet-stream');
  assert.equal(head.body.length, 0);

  // Timeout aborts slow headers with TimeoutError and slow streaming body promptly
  await assert.rejects(
    () => downloadPublic('http://example.com/slow-headers', { ...opts, timeoutMs: 120 }),
    (err) => err?.name === 'TimeoutError' || err?.name === 'AbortError' || err?.code === 'ABORT_ERR',
  );
  const startedAt = Date.now();
  await assert.rejects(
    () => downloadPublic('http://example.com/slow', { ...opts, timeoutMs: 120 }),
    (err) => err?.name === 'TimeoutError' || err?.name === 'AbortError' || err?.message === 'aborted',
  );
  assert.ok(Date.now() - startedAt < 2000, '慢流超时应在短时间内中止');

  // Parent AbortController aborts pending DNS lookup promptly
  const ac = new AbortController();
  const pending = downloadPublic('http://example.com/ok', {
    ...opts,
    signal: ac.signal,
    resolveHost: () => new Promise(() => {}),
  });
  ac.abort(new Error('manual-cancel'));
  await assert.rejects(() => pending, /manual-cancel/u);

  // Response is destroyed in finally when consume callback throws
  let captured;
  await assert.rejects(
    () => withPublicResponse('http://example.com/ok', async (response) => {
      captured = response;
      throw new Error('consume-boom');
    }, opts),
    /consume-boom/u,
  );
  assert.equal(captured?.destroyed, true);
});
