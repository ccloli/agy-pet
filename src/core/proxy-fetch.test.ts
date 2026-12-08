import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import {
  buildElectronProxyConfig,
  formatNetworkError,
  matchesNoProxy,
  parseMacScutilProxy,
  parseProxyUrl,
  parseWindowsRegProxy,
  proxyAwareFetch,
  resolveEnvProxyForUrl,
} from './proxy-fetch.ts';

test('parseProxyUrl and resolveEnvProxyForUrl support http, https, socks5, bare host:port, and NO_PROXY', () => {
  assert.deepEqual(parseProxyUrl('socks5://127.0.0.1:11808'), {
    protocol: 'socks5:',
    host: '127.0.0.1',
    port: 11808,
    rawUrl: 'socks5://127.0.0.1:11808',
  });
  assert.deepEqual(parseProxyUrl('socks5h://user:p%40ss@[::1]:1080'), {
    protocol: 'socks5:',
    host: '::1',
    port: 1080,
    username: 'user',
    password: 'p@ss',
    rawUrl: 'socks5h://user:p%40ss@[::1]:1080',
  });
  assert.deepEqual(parseProxyUrl('127.0.0.1:7890'), {
    protocol: 'http:',
    host: '127.0.0.1',
    port: 7890,
    rawUrl: 'http://127.0.0.1:7890',
  });

  const env: NodeJS.ProcessEnv = {
    HTTPS_PROXY: 'socks5://127.0.0.1:11808',
    HTTP_PROXY: 'http://127.0.0.1:11809',
    NO_PROXY: 'localhost,.internal.local,example.org:8443',
  };
  assert.equal(resolveEnvProxyForUrl(new URL('https://codex-pets.net/api/pets'), env)?.port, 11808);
  assert.equal(resolveEnvProxyForUrl(new URL('http://codex-pets.net/api/pets'), env)?.port, 11809);
  assert.equal(resolveEnvProxyForUrl(new URL('http://127.0.0.1:19888/health'), env), null);
  assert.equal(resolveEnvProxyForUrl(new URL('https://api.internal.local/v1'), env), null);
  assert.equal(resolveEnvProxyForUrl(new URL('https://example.org:8443/v1'), env), null);
  assert.equal(resolveEnvProxyForUrl(new URL('https://example.org/v1'), env)?.port, 11808);

  assert.equal(matchesNoProxy(new URL('https://foo.corp.local/a'), ['*.corp.local']), true);
  assert.equal(matchesNoProxy(new URL('https://intranet/a'), ['<local>']), true);
  assert.equal(matchesNoProxy(new URL('https://codex-pets.net/a'), ['<local>']), false);
});

test('parseWindowsRegProxy, parseMacScutilProxy, and buildElectronProxyConfig parse OS & env settings', () => {
  const winSingle = parseWindowsRegProxy(`
HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    127.0.0.1:11809
    ProxyOverride    REG_SZ    <local>;localhost;127.*
`);
  assert.deepEqual(winSingle, {
    httpProxy: 'http://127.0.0.1:11809',
    httpsProxy: 'http://127.0.0.1:11809',
    noProxy: ['<local>', 'localhost', '127.*'],
  });

  const winPerScheme = parseWindowsRegProxy(`
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    http=127.0.0.1:7890;https=127.0.0.1:7890;socks=127.0.0.1:7891
`);
  assert.equal(winPerScheme?.httpsProxy, 'http://127.0.0.1:7890');
  assert.equal(winPerScheme?.socksProxy, 'socks5://127.0.0.1:7891');

  const winDisabled = parseWindowsRegProxy(`
    ProxyEnable    REG_DWORD    0x0
    ProxyServer    REG_SZ    127.0.0.1:11809
`);
  assert.equal(winDisabled, null);

  const macInfo = parseMacScutilProxy(`
<dictionary> {
  ExceptionsList : <array> {
    0 : *.local
    1 : 169.254/16
  }
  HTTPEnable : 1
  HTTPPort : 7890
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 7890
  HTTPSProxy : 127.0.0.1
  SOCKSEnable : 1
  SOCKSPort : 7891
  SOCKSProxy : 127.0.0.1
}
`);
  assert.deepEqual(macInfo, {
    httpProxy: 'http://127.0.0.1:7890',
    httpsProxy: 'http://127.0.0.1:7890',
    socksProxy: 'socks5://127.0.0.1:7891',
    noProxy: ['*.local', '169.254/16'],
  });

  assert.deepEqual(
    buildElectronProxyConfig({
      HTTPS_PROXY: 'socks5h://127.0.0.1:11808',
      HTTP_PROXY: 'socks5://127.0.0.1:11808',
      NO_PROXY: 'internal.test',
    }),
    {
      proxyRules: 'socks5://127.0.0.1:11808,direct://',
      proxyBypassRules: '<local>,localhost,127.0.0.1,[::1],internal.test',
    },
  );
  assert.equal(buildElectronProxyConfig({}), null);
});

test('proxyAwareFetch routes HTTP requests through local HTTP and SOCKS5 proxies with redirect and gzip support', async () => {
  // 1. Target HTTP server (supports 302 redirect + gzipped JSON)
  const targetServer = http.createServer((req, res) => {
    if (req.url === '/redirect') {
      res.writeHead(302, { Location: '/data' });
      res.end();
      return;
    }
    const payload = gzipSync(Buffer.from(JSON.stringify({ ok: true, path: req.url }), 'utf8'));
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Content-Encoding': 'gzip',
      'Content-Length': String(payload.length),
    });
    res.end(payload);
  });
  await new Promise<void>((res) => targetServer.listen(0, '127.0.0.1', () => res()));
  const targetPort = (targetServer.address() as net.AddressInfo).port;

  // 2. Local mock HTTP forward proxy (intercepts http://mock.example.test/... -> targetServer)
  const seenHttpProxyUrls: string[] = [];
  const httpProxyServer = http.createServer((req, res) => {
    seenHttpProxyUrls.push(req.url ?? '');
    const parsed = new URL(req.url!);
    const upstream = http.request(
      {
        host: '127.0.0.1',
        port: targetPort,
        method: req.method,
        path: parsed.pathname + parsed.search,
      },
      (upRes) => {
        res.writeHead(upRes.statusCode ?? 200, upRes.headers);
        upRes.pipe(res);
      },
    );
    req.pipe(upstream);
  });
  await new Promise<void>((res) => httpProxyServer.listen(0, '127.0.0.1', () => res()));
  const httpProxyPort = (httpProxyServer.address() as net.AddressInfo).port;

  // 3. Local mock SOCKS5 proxy (accepts DOMAINNAME CONNECT -> tunnels to targetServer)
  const seenSocksTargets: string[] = [];
  const socksServer = net.createServer((client) => {
    let stage = 0;
    let buf = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      if (stage === 0) {
        if (buf.length < 2) return;
        const nMethods = buf[1]!;
        if (buf.length < 2 + nMethods) return;
        buf = buf.subarray(2 + nMethods);
        stage = 1;
        client.write(Buffer.from([0x05, 0x00]));
      }
      if (stage === 1) {
        if (buf.length < 5) return;
        const hostLen = buf[4]!;
        const needed = 5 + hostLen + 2;
        if (buf.length < needed) return;
        const host = buf.subarray(5, 5 + hostLen).toString('utf8');
        const port = buf.readUInt16BE(5 + hostLen);
        seenSocksTargets.push(`${host}:${port}`);
        const extra = buf.subarray(needed);
        client.off('data', onData);

        const upstream = net.connect({ host: '127.0.0.1', port: targetPort }, () => {
          client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
          if (extra.length > 0) upstream.write(extra);
          client.pipe(upstream);
          upstream.pipe(client);
        });
        upstream.on('error', () => client.destroy());
        client.on('error', () => upstream.destroy());
      }
    };
    client.on('data', onData);
  });
  await new Promise<void>((res) => socksServer.listen(0, '127.0.0.1', () => res()));
  const socksPort = (socksServer.address() as net.AddressInfo).port;

  try {
    // Test HTTP proxy with redirect + gzip
    const respHttp = await proxyAwareFetch(
      'http://mock.example.test/redirect',
      { headers: { Accept: 'application/json' } },
      { HTTP_PROXY: `http://127.0.0.1:${httpProxyPort}`, AGY_PET_DISABLE_SYSTEM_PROXY: '1' },
    );
    assert.equal(respHttp.status, 200);
    assert.deepEqual(await respHttp.json(), { ok: true, path: '/data' });
    assert.deepEqual(seenHttpProxyUrls, [
      'http://mock.example.test/redirect',
      'http://mock.example.test/data',
    ]);

    // Test SOCKS5 proxy with remote domain resolution + redirect + gzip
    const respSocks = await proxyAwareFetch(
      'http://mock.example.test/redirect',
      { headers: { Accept: 'application/json' } },
      { ALL_PROXY: `socks5://127.0.0.1:${socksPort}`, AGY_PET_DISABLE_SYSTEM_PROXY: '1' },
    );
    assert.equal(respSocks.status, 200);
    assert.deepEqual(await respSocks.json(), { ok: true, path: '/data' });
    assert.deepEqual(seenSocksTargets, ['mock.example.test:80', 'mock.example.test:80']);

    // Verify formatNetworkError includes cause code/message
    const cause = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
    const wrapped = new Error('fetch failed', { cause });
    assert.equal(formatNetworkError(wrapped), 'fetch failed (read ECONNRESET)');
  } finally {
    targetServer.close();
    httpProxyServer.close();
    socksServer.close();
  }
});
