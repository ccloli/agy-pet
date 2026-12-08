import { execFile } from 'node:child_process';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { Readable } from 'node:stream';
import type { ReadableStream as NodeWebReadableStream } from 'node:stream/web';
import tls from 'node:tls';
import { promisify } from 'node:util';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';

const execFileAsync = promisify(execFile);

const SYSTEM_PROXY_CACHE_TTL_MS = 30_000;
const MAX_REDIRECTS = 10;

export interface ParsedProxyConfig {
  protocol: 'http:' | 'https:' | 'socks5:';
  host: string;
  port: number;
  username?: string;
  password?: string;
  rawUrl: string;
}

export interface SystemProxyInfo {
  httpProxy?: string;
  httpsProxy?: string;
  socksProxy?: string;
  noProxy: string[];
}

let cachedSystemProxy: { fetchedAt: number; info: SystemProxyInfo | null } | null = null;

function stripBrackets(host: string): string {
  return host.replace(/^\[|\]$/g, '');
}

function isLoopbackHost(hostname: string): boolean {
  const h = stripBrackets(hostname).toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h.endsWith('.localhost');
}

export function normalizeProxyUrl(raw: string, defaultScheme = 'http'): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    return trimmed;
  }
  return `${defaultScheme}://${trimmed}`;
}

export function parseProxyUrl(raw: string): ParsedProxyConfig | null {
  const normalized = normalizeProxyUrl(raw);
  if (!normalized) return null;
  let u: URL;
  try {
    u = new URL(normalized);
  } catch {
    return null;
  }

  const rawProto = u.protocol.toLowerCase();
  let protocol: ParsedProxyConfig['protocol'];
  let defaultPort: number;
  if (rawProto === 'http:') {
    protocol = 'http:';
    defaultPort = 80;
  } else if (rawProto === 'https:') {
    protocol = 'https:';
    defaultPort = 443;
  } else if (rawProto === 'socks5:' || rawProto === 'socks5h:' || rawProto === 'socks:') {
    protocol = 'socks5:';
    defaultPort = 1080;
  } else {
    return null;
  }

  const host = stripBrackets(u.hostname);
  if (!host) return null;
  const port = u.port ? Number(u.port) : defaultPort;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;

  return {
    protocol,
    host,
    port,
    ...(u.username ? { username: decodeURIComponent(u.username) } : {}),
    ...(u.password ? { password: decodeURIComponent(u.password) } : {}),
    rawUrl: normalized,
  };
}

export function matchesNoProxy(targetUrl: URL, noProxyEntries: string[]): boolean {
  const host = stripBrackets(targetUrl.hostname).toLowerCase();
  if (isLoopbackHost(host)) return true;

  const targetPort = targetUrl.port || (targetUrl.protocol === 'https:' ? '443' : '80');

  for (const rawEntry of noProxyEntries) {
    const entry = rawEntry.trim().toLowerCase();
    if (!entry) continue;
    if (entry === '*') return true;
    if (entry === '<local>') {
      if (!host.includes('.')) return true;
      continue;
    }

    // Support wildcard prefix/suffix patterns from Windows ProxyOverride (e.g. 127.*, *.local)
    if (entry.includes('*')) {
      const escaped = entry
        .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
        .replace(/\\\*/g, '.*')
        .replace(/\*/g, '.*');
      if (new RegExp(`^${escaped}$`, 'i').test(host)) return true;
      continue;
    }

    let patternHost = entry;
    let patternPort = '';
    const colonIdx = entry.lastIndexOf(':');
    if (colonIdx > 0 && !entry.includes(']')) {
      const maybePort = entry.slice(colonIdx + 1);
      if (/^\d+$/.test(maybePort)) {
        patternHost = entry.slice(0, colonIdx);
        patternPort = maybePort;
      }
    }
    if (patternPort && patternPort !== targetPort) continue;

    if (patternHost.startsWith('.')) {
      const suffix = patternHost.slice(1);
      if (host === suffix || host.endsWith(patternHost)) return true;
    } else if (host === patternHost || host.endsWith(`.${patternHost}`)) {
      return true;
    }
  }
  return false;
}

export function resolveEnvProxyForUrl(
  targetUrl: URL,
  env: NodeJS.ProcessEnv = process.env,
): ParsedProxyConfig | null {
  const noProxyRaw = env.NO_PROXY || env.no_proxy || '';
  const noProxyList = noProxyRaw
    .split(/[,;\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (matchesNoProxy(targetUrl, noProxyList)) {
    return null;
  }

  const candidates =
    targetUrl.protocol === 'https:'
      ? [env.HTTPS_PROXY, env.https_proxy, env.ALL_PROXY, env.all_proxy]
      : [env.HTTP_PROXY, env.http_proxy, env.ALL_PROXY, env.all_proxy];

  for (const raw of candidates) {
    if (!raw || !raw.trim()) continue;
    const parsed = parseProxyUrl(raw);
    if (parsed) return parsed;
  }
  return null;
}

export function parseWindowsRegProxy(output: string): SystemProxyInfo | null {
  const enableMatch = /^\s*ProxyEnable\s+REG_DWORD\s+(0x[0-9a-f]+|\d+)/im.exec(output);
  if (!enableMatch) return null;
  const enabled = Number(enableMatch[1]);
  if (!enabled) return null;

  const serverMatch = /^\s*ProxyServer\s+REG_SZ\s+(.+)$/im.exec(output);
  if (!serverMatch) return null;
  const serverRaw = serverMatch[1]!.trim();
  if (!serverRaw) return null;

  const overrideMatch = /^\s*ProxyOverride\s+REG_SZ\s+(.+)$/im.exec(output);
  const noProxy = overrideMatch
    ? overrideMatch[1]!
        .split(/[;,\s]+/)
        .map((s) => s.trim())
        .filter(Boolean)
    : [];

  const info: SystemProxyInfo = { noProxy };
  if (serverRaw.includes('=')) {
    for (const part of serverRaw.split(';')) {
      const eq = part.indexOf('=');
      if (eq <= 0) continue;
      const scheme = part.slice(0, eq).trim().toLowerCase();
      const addr = part.slice(eq + 1).trim();
      if (!addr) continue;
      if (scheme === 'http') {
        info.httpProxy = normalizeProxyUrl(addr, 'http') ?? undefined;
      } else if (scheme === 'https') {
        info.httpsProxy = normalizeProxyUrl(addr, 'http') ?? undefined;
      } else if (scheme === 'socks' || scheme === 'socks5') {
        info.socksProxy = normalizeProxyUrl(addr, 'socks5') ?? undefined;
      }
    }
  } else {
    const normalized = normalizeProxyUrl(serverRaw, 'http');
    if (normalized) {
      info.httpProxy = normalized;
      info.httpsProxy = normalized;
    }
  }

  return info.httpProxy || info.httpsProxy || info.socksProxy ? info : null;
}

export function parseMacScutilProxy(output: string): SystemProxyInfo | null {
  const readVal = (key: string): string | null => {
    const m = new RegExp(`^\\s*${key}\\s*:\\s*(.+)$`, 'm').exec(output);
    return m ? m[1]!.trim() : null;
  };

  const info: SystemProxyInfo = { noProxy: [] };

  if (readVal('HTTPEnable') === '1') {
    const host = readVal('HTTPProxy');
    const port = readVal('HTTPPort');
    if (host && port) info.httpProxy = `http://${host}:${port}`;
  }
  if (readVal('HTTPSEnable') === '1') {
    const host = readVal('HTTPSProxy');
    const port = readVal('HTTPSPort');
    if (host && port) info.httpsProxy = `http://${host}:${port}`;
  }
  if (readVal('SOCKSEnable') === '1') {
    const host = readVal('SOCKSProxy');
    const port = readVal('SOCKSPort');
    if (host && port) info.socksProxy = `socks5://${host}:${port}`;
  }

  const exBlock = /ExceptionsList\s*:\s*<array>\s*\{([\s\S]*?)\}/m.exec(output);
  if (exBlock) {
    for (const line of exBlock[1]!.split(/\r?\n/)) {
      const m = /^\s*\d+\s*:\s*(.+)$/.exec(line);
      if (m?.[1]?.trim()) {
        info.noProxy.push(m[1].trim());
      }
    }
  }

  return info.httpProxy || info.httpsProxy || info.socksProxy ? info : null;
}

async function detectSystemProxy(): Promise<SystemProxyInfo | null> {
  const now = Date.now();
  if (cachedSystemProxy && now - cachedSystemProxy.fetchedAt < SYSTEM_PROXY_CACHE_TTL_MS) {
    return cachedSystemProxy.info;
  }

  let info: SystemProxyInfo | null = null;
  try {
    if (process.platform === 'win32') {
      const { stdout } = await execFileAsync(
        'reg',
        ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
        { timeout: 1_500, windowsHide: true },
      );
      info = parseWindowsRegProxy(stdout);
    } else if (process.platform === 'darwin') {
      const { stdout } = await execFileAsync('scutil', ['--proxy'], { timeout: 1_500 });
      info = parseMacScutilProxy(stdout);
    }
  } catch {
    info = null;
  }

  cachedSystemProxy = { fetchedAt: now, info };
  return info;
}

export async function resolveProxyForUrl(
  targetUrl: URL,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ParsedProxyConfig | null> {
  if (isLoopbackHost(targetUrl.hostname)) return null;

  const noProxyRaw = env.NO_PROXY || env.no_proxy || '';
  const envNoProxy = noProxyRaw
    .split(/[,;\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (matchesNoProxy(targetUrl, envNoProxy)) {
    return null;
  }

  // 1. Explicit proxy environment variables take top priority
  const envProxy = resolveEnvProxyForUrl(targetUrl, env);
  if (envProxy) return envProxy;

  // Allow disabling OS system proxy auto-detection in tests or custom environments
  if (env.AGY_PET_DISABLE_SYSTEM_PROXY === '1') {
    return null;
  }

  // 2. Fallback to OS system proxy (Windows WinINet / macOS scutil)
  const sys = await detectSystemProxy();
  if (!sys) return null;
  if (matchesNoProxy(targetUrl, sys.noProxy)) return null;

  const raw =
    targetUrl.protocol === 'https:'
      ? sys.httpsProxy || sys.httpProxy || sys.socksProxy
      : sys.httpProxy || sys.socksProxy;
  return raw ? parseProxyUrl(raw) : null;
}

class ProxyConnectError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = 'ProxyConnectError';
    if (cause !== undefined) {
      (this as Error & { cause?: unknown }).cause = cause;
    }
  }
}

function getAbortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  const err = new Error(
    typeof signal.reason === 'string' ? signal.reason : 'The operation was aborted',
  );
  err.name = 'AbortError';
  return err;
}

function connectHttpTunnel(
  proxy: ParsedProxyConfig,
  targetHost: string,
  targetPort: number,
  signal?: AbortSignal,
): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(getAbortError(signal));
      return;
    }

    const sock: net.Socket =
      proxy.protocol === 'https:'
        ? tls.connect({
            host: proxy.host,
            port: proxy.port,
            servername: net.isIP(proxy.host) === 0 ? proxy.host : undefined,
          })
        : net.connect({ host: proxy.host, port: proxy.port });

    let settled = false;
    let buf = Buffer.alloc(0);

    const cleanup = (): void => {
      sock.off('data', onData);
      sock.off('error', onError);
      sock.off('close', onClose);
      signal?.removeEventListener('abort', onAbort);
    };

    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      sock.destroy();
      reject(err);
    };

    const onAbort = (): void => {
      fail(getAbortError(signal!));
    };

    const onError = (err: Error): void => {
      fail(new ProxyConnectError(`HTTP proxy connection error: ${err.message}`, err));
    };

    const onClose = (): void => {
      fail(new ProxyConnectError('HTTP proxy closed connection before tunnel established'));
    };

    const onData = (chunk: Buffer): void => {
      buf = Buffer.concat([buf, chunk]);
      if (buf.length > 64 * 1024) {
        fail(new ProxyConnectError('HTTP proxy response headers too large'));
        return;
      }
      const sepIdx = buf.indexOf('\r\n\r\n');
      if (sepIdx === -1) return;

      const headerBlock = buf.subarray(0, sepIdx).toString('latin1');
      const statusLine = headerBlock.split('\r\n')[0] ?? '';
      if (!/^HTTP\/1\.[01]\s+200\b/.test(statusLine)) {
        fail(new ProxyConnectError(`HTTP proxy CONNECT rejected (${statusLine})`));
        return;
      }

      settled = true;
      cleanup();
      const remainder = buf.subarray(sepIdx + 4);
      if (remainder.length > 0) {
        sock.unshift(remainder);
      }
      resolve(sock);
    };

    signal?.addEventListener('abort', onAbort, { once: true });
    sock.on('data', onData);
    sock.once('error', onError);
    sock.once('close', onClose);

    const connectEvent = proxy.protocol === 'https:' ? 'secureConnect' : 'connect';
    sock.once(connectEvent, () => {
      const hostPort = `${targetHost.includes(':') ? `[${targetHost}]` : targetHost}:${targetPort}`;
      const lines = [
        `CONNECT ${hostPort} HTTP/1.1`,
        `Host: ${hostPort}`,
        'Proxy-Connection: keep-alive',
      ];
      if (proxy.username !== undefined) {
        const creds = Buffer.from(`${proxy.username}:${proxy.password ?? ''}`, 'utf8').toString(
          'base64',
        );
        lines.push(`Proxy-Authorization: Basic ${creds}`);
      }
      sock.write(`${lines.join('\r\n')}\r\n\r\n`);
    });
  });
}

function connectSocks5Tunnel(
  proxy: ParsedProxyConfig,
  targetHost: string,
  targetPort: number,
  signal?: AbortSignal,
): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(getAbortError(signal));
      return;
    }

    const hostBuf = Buffer.from(targetHost, 'utf8');
    if (hostBuf.length > 255) {
      reject(new Error(`Target hostname too long for SOCKS5: ${targetHost}`));
      return;
    }

    const sock = net.connect({ host: proxy.host, port: proxy.port });
    let settled = false;
    let stage: 'greeting' | 'auth' | 'connect' = 'greeting';
    let buf = Buffer.alloc(0);

    const hasAuth = proxy.username !== undefined;

    const cleanup = (): void => {
      sock.off('data', onData);
      sock.off('error', onError);
      sock.off('close', onClose);
      signal?.removeEventListener('abort', onAbort);
    };

    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      sock.destroy();
      reject(err);
    };

    const sendConnectRequest = (): void => {
      stage = 'connect';
      const req = Buffer.alloc(7 + hostBuf.length);
      req[0] = 0x05; // SOCKS5
      req[1] = 0x01; // CONNECT
      req[2] = 0x00; // RSV
      req[3] = 0x03; // ATYP = DOMAINNAME (remote DNS resolution)
      req[4] = hostBuf.length;
      hostBuf.copy(req, 5);
      req.writeUInt16BE(targetPort, 5 + hostBuf.length);
      sock.write(req);
    };

    const onAbort = (): void => fail(getAbortError(signal!));
    const onError = (err: Error): void =>
      fail(new ProxyConnectError(`SOCKS5 proxy connection error: ${err.message}`, err));
    const onClose = (): void =>
      fail(new ProxyConnectError('SOCKS5 proxy closed connection during handshake'));

    const onData = (chunk: Buffer): void => {
      buf = Buffer.concat([buf, chunk]);

      if (stage === 'greeting') {
        if (buf.length < 2) return;
        const ver = buf[0];
        const method = buf[1];
        buf = buf.subarray(2);
        if (ver !== 0x05) {
          fail(new ProxyConnectError(`Invalid SOCKS5 version byte: ${ver}`));
          return;
        }
        if (method === 0x00) {
          sendConnectRequest();
        } else if (method === 0x02 && hasAuth) {
          stage = 'auth';
          const uBuf = Buffer.from(proxy.username ?? '', 'utf8');
          const pBuf = Buffer.from(proxy.password ?? '', 'utf8');
          if (uBuf.length > 255 || pBuf.length > 255) {
            fail(new ProxyConnectError('SOCKS5 credentials exceed 255 bytes'));
            return;
          }
          const authReq = Buffer.alloc(3 + uBuf.length + pBuf.length);
          authReq[0] = 0x01;
          authReq[1] = uBuf.length;
          uBuf.copy(authReq, 2);
          authReq[2 + uBuf.length] = pBuf.length;
          pBuf.copy(authReq, 3 + uBuf.length);
          sock.write(authReq);
        } else {
          fail(
            new ProxyConnectError(
              `SOCKS5 proxy auth method unsupported (0x${method?.toString(16)})`,
            ),
          );
          return;
        }
      }

      if (stage === 'auth') {
        if (buf.length < 2) return;
        const status = buf[1];
        buf = buf.subarray(2);
        if (status !== 0x00) {
          fail(new ProxyConnectError(`SOCKS5 authentication failed (status=${status})`));
          return;
        }
        sendConnectRequest();
      }

      if (stage === 'connect') {
        if (buf.length < 4) return;
        if (buf[0] !== 0x05) {
          fail(new ProxyConnectError(`Invalid SOCKS5 reply version: ${buf[0]}`));
          return;
        }
        if (buf[1] !== 0x00) {
          fail(new ProxyConnectError(`SOCKS5 CONNECT failed (reply=0x${buf[1]?.toString(16)})`));
          return;
        }
        const atyp = buf[3];
        let needed = 4;
        if (atyp === 0x01) {
          needed += 4 + 2;
        } else if (atyp === 0x04) {
          needed += 16 + 2;
        } else if (atyp === 0x03) {
          if (buf.length < 5) return;
          needed += 1 + buf[4]! + 2;
        } else {
          fail(new ProxyConnectError(`Unsupported SOCKS5 ATYP: ${atyp}`));
          return;
        }
        if (buf.length < needed) return;

        settled = true;
        cleanup();
        const remainder = buf.subarray(needed);
        if (remainder.length > 0) {
          sock.unshift(remainder);
        }
        resolve(sock);
      }
    };

    signal?.addEventListener('abort', onAbort, { once: true });
    sock.on('data', onData);
    sock.once('error', onError);
    sock.once('close', onClose);
    sock.once('connect', () => {
      sock.write(hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]));
    });
  });
}

function normalizeHeaders(headersInit?: HeadersInit): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headersInit) return out;
  const h = new Headers(headersInit);
  h.forEach((value, key) => {
    out[key] = value;
  });
  return out;
}

function buildResponseFromIncoming(
  res: http.IncomingMessage,
  method: string,
  signal?: AbortSignal,
): Response {
  const status = res.statusCode ?? 200;
  const statusText = res.statusMessage ?? '';
  const headers = new Headers();
  const encoding = (res.headers['content-encoding'] || '').toString().trim().toLowerCase();
  const shouldDecompress =
    method !== 'HEAD' &&
    status !== 204 &&
    status !== 304 &&
    (encoding === 'gzip' || encoding === 'deflate' || encoding === 'br');

  for (const [key, val] of Object.entries(res.headers)) {
    if (val === undefined) continue;
    const lower = key.toLowerCase();
    if (shouldDecompress && (lower === 'content-encoding' || lower === 'content-length')) {
      continue;
    }
    if (Array.isArray(val)) {
      for (const item of val) headers.append(key, item);
    } else {
      headers.set(key, val);
    }
  }

  if (method === 'HEAD' || status === 204 || status === 205 || status === 304) {
    res.resume();
    return new Response(null, { status, statusText, headers });
  }

  let bodyStream: Readable = res;
  if (shouldDecompress) {
    const decoder =
      encoding === 'gzip'
        ? createGunzip()
        : encoding === 'br'
          ? createBrotliDecompress()
          : createInflate();
    res.pipe(decoder);
    res.once('error', (err) => decoder.destroy(err));
    bodyStream = decoder;
  }

  if (signal) {
    const onAbort = (): void => {
      bodyStream.destroy(getAbortError(signal));
      res.destroy();
    };
    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener('abort', onAbort, { once: true });
      bodyStream.once('end', () => signal.removeEventListener('abort', onAbort));
      bodyStream.once('close', () => signal.removeEventListener('abort', onAbort));
      bodyStream.once('error', () => signal.removeEventListener('abort', onAbort));
    }
  }

  const webStream = Readable.toWeb(bodyStream) as unknown as BodyInit;
  return new Response(webStream, { status, statusText, headers });
}

async function sendSingleProxiedRequest(
  targetUrl: URL,
  proxy: ParsedProxyConfig,
  method: string,
  headers: Record<string, string>,
  bodyBuf: Buffer | null,
  signal?: AbortSignal,
): Promise<{ res: http.IncomingMessage }> {
  if (signal?.aborted) {
    throw getAbortError(signal);
  }

  const isHttpsTarget = targetUrl.protocol === 'https:';
  const targetHost = stripBrackets(targetUrl.hostname);
  const targetPort = targetUrl.port ? Number(targetUrl.port) : isHttpsTarget ? 443 : 80;

  const reqHeaders: Record<string, string> = { ...headers };
  if (!Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'host')) {
    reqHeaders.host = targetUrl.host;
  }
  if (bodyBuf && !Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'content-length')) {
    reqHeaders['content-length'] = String(bodyBuf.byteLength);
  }

  // Case 1: Plain HTTP target over HTTP/HTTPS proxy (direct proxy request with full URL)
  if (!isHttpsTarget && (proxy.protocol === 'http:' || proxy.protocol === 'https:')) {
    if (proxy.username !== undefined) {
      const creds = Buffer.from(`${proxy.username}:${proxy.password ?? ''}`, 'utf8').toString(
        'base64',
      );
      reqHeaders['proxy-authorization'] = `Basic ${creds}`;
    }
    const mod = proxy.protocol === 'https:' ? https : http;
    return new Promise((resolve, reject) => {
      const req = mod.request(
        {
          host: proxy.host,
          port: proxy.port,
          method,
          path: targetUrl.href,
          headers: reqHeaders,
          signal,
        },
        (res) => resolve({ res }),
      );
      req.once('error', (err) => {
        if (signal?.aborted) {
          reject(getAbortError(signal));
        } else {
          const code = (err as NodeJS.ErrnoException).code;
          if (code === 'ECONNREFUSED' || code === 'EHOSTUNREACH' || code === 'ENOTFOUND') {
            reject(new ProxyConnectError(`HTTP proxy connection error: ${err.message}`, err));
          } else {
            reject(err);
          }
        }
      });
      if (bodyBuf) req.write(bodyBuf);
      req.end();
    });
  }

  // Case 2: Tunneled connection (HTTPS via HTTP CONNECT, or HTTP/HTTPS via SOCKS5)
  const rawSock =
    proxy.protocol === 'socks5:'
      ? await connectSocks5Tunnel(proxy, targetHost, targetPort, signal)
      : await connectHttpTunnel(proxy, targetHost, targetPort, signal);

  let transportSock: net.Socket = rawSock;
  if (isHttpsTarget) {
    transportSock = tls.connect({
      socket: rawSock,
      servername: net.isIP(targetHost) === 0 ? targetHost : undefined,
      rejectUnauthorized: true,
    });
  }

  return new Promise((resolve, reject) => {
    const mod = isHttpsTarget ? https : http;
    const req = mod.request(
      {
        hostname: targetHost,
        port: targetPort,
        method,
        path: `${targetUrl.pathname}${targetUrl.search}`,
        headers: reqHeaders,
        createConnection: () => transportSock,
        signal,
      },
      (res) => resolve({ res }),
    );
    req.once('error', (err) => {
      transportSock.destroy();
      if (signal?.aborted) {
        reject(getAbortError(signal));
      } else {
        reject(err);
      }
    });
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

async function readInitBody(body: BodyInit | null | undefined): Promise<Buffer | null> {
  if (body == null) return null;
  if (typeof body === 'string') return Buffer.from(body, 'utf8');
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (ArrayBuffer.isView(body)) {
    return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  }
  if (body instanceof URLSearchParams) return Buffer.from(body.toString(), 'utf8');
  const temp = new Response(body);
  return Buffer.from(await temp.arrayBuffer());
}

/**
 * Drop-in `fetch`-compatible helper for outbound HTTP(S) requests that honors:
 *   1. Standard proxy environment variables (HTTPS_PROXY / HTTP_PROXY / ALL_PROXY / NO_PROXY),
 *      including http://, https://, and socks5:// / socks5h:// proxies.
 *   2. OS system proxy settings (Windows WinINet / macOS scutil) when env vars are unset.
 *   3. Automatic direct fallback if the configured local proxy refuses connections.
 */
export async function proxyAwareFetch(
  input: string | URL | Request,
  init?: RequestInit,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Response> {
  const initialUrlStr =
    typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  let currentUrl = new URL(initialUrlStr);
  let method = (init?.method || (input instanceof Request ? input.method : 'GET')).toUpperCase();
  const redirectMode = init?.redirect ?? 'follow';
  const signal = init?.signal ?? undefined;

  let headers = normalizeHeaders(
    init?.headers ?? (input instanceof Request ? input.headers : undefined),
  );
  let bodyBuf = await readInitBody(init?.body);

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const proxy = await resolveProxyForUrl(currentUrl, env);
    if (!proxy) {
      return fetch(currentUrl, {
        ...init,
        method,
        headers,
        body: bodyBuf ? new Uint8Array(bodyBuf) : undefined,
        redirect: redirectMode,
        signal,
      });
    }

    let incoming: http.IncomingMessage;
    try {
      const result = await sendSingleProxiedRequest(
        currentUrl,
        proxy,
        method,
        headers,
        bodyBuf,
        signal,
      );
      incoming = result.res;
    } catch (err) {
      // If the local proxy itself is unreachable (e.g. proxy client exited), try direct fetch
      if (err instanceof ProxyConnectError && !signal?.aborted) {
        return fetch(currentUrl, {
          ...init,
          method,
          headers,
          body: bodyBuf ? new Uint8Array(bodyBuf) : undefined,
          redirect: redirectMode,
          signal,
        });
      }
      throw err;
    }

    const status = incoming.statusCode ?? 200;
    const location = incoming.headers.location;
    const isRedirect =
      (status === 301 || status === 302 || status === 303 || status === 307 || status === 308) &&
      typeof location === 'string' &&
      location.trim() !== '';

    if (isRedirect && redirectMode === 'follow') {
      incoming.resume();
      const nextUrl = new URL(location, currentUrl);
      if (nextUrl.origin !== currentUrl.origin) {
        // Strip sensitive headers on cross-origin redirect
        const stripped: Record<string, string> = {};
        for (const [k, v] of Object.entries(headers)) {
          const lower = k.toLowerCase();
          if (lower === 'authorization' || lower === 'cookie' || lower === 'proxy-authorization') {
            continue;
          }
          stripped[k] = v;
        }
        headers = stripped;
      }
      if (status === 303 || ((status === 301 || status === 302) && method === 'POST')) {
        method = 'GET';
        bodyBuf = null;
      }
      currentUrl = nextUrl;
      continue;
    }

    return buildResponseFromIncoming(incoming, method, signal);
  }

  throw new Error(`Too many redirects while fetching ${initialUrlStr}`);
}

export function formatNetworkError(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const cause = (err as Error & { cause?: unknown }).cause;
  if (cause instanceof Error) {
    const code = (cause as Error & { code?: string }).code;
    const detail =
      code && !cause.message.includes(code) ? `${code}: ${cause.message}` : cause.message;
    if (detail && detail !== err.message) {
      return `${err.message} (${detail})`;
    }
  }
  return err.message;
}

export function buildElectronProxyConfig(
  env: NodeJS.ProcessEnv = process.env,
): { proxyRules: string; proxyBypassRules: string } | null {
  const httpsRaw = env.HTTPS_PROXY || env.https_proxy || env.ALL_PROXY || env.all_proxy || '';
  const httpRaw = env.HTTP_PROXY || env.http_proxy || env.ALL_PROXY || env.all_proxy || '';
  const httpsProxy = httpsRaw ? parseProxyUrl(httpsRaw) : null;
  const httpProxy = httpRaw ? parseProxyUrl(httpRaw) : null;

  const fmt = (p: ParsedProxyConfig | null): string | null => {
    if (!p || p.username !== undefined) return null;
    const host = p.host.includes(':') ? `[${p.host}]` : p.host;
    return `${p.protocol}//${host}:${p.port}`;
  };

  const httpsRule = fmt(httpsProxy);
  const httpRule = fmt(httpProxy);
  if (!httpsRule && !httpRule) return null;

  let proxyRules: string;
  if (httpsRule && httpRule && httpsRule !== httpRule) {
    proxyRules = `http=${httpRule};https=${httpsRule}`;
  } else {
    proxyRules = `${httpsRule || httpRule},direct://`;
  }

  const bypassItems = ['<local>', 'localhost', '127.0.0.1', '[::1]'];
  const noProxyRaw = env.NO_PROXY || env.no_proxy || '';
  for (const part of noProxyRaw.split(/[,;\s]+/)) {
    const clean = part.trim();
    if (clean && !bypassItems.includes(clean)) {
      bypassItems.push(clean);
    }
  }

  return {
    proxyRules,
    proxyBypassRules: bypassItems.join(','),
  };
}

export function clearSystemProxyCacheForTest(): void {
  cachedSystemProxy = null;
}

// Re-export type compatibility helper so callers don't duplicate ReadableStream imports
export type ProxyWebReadableStream = NodeWebReadableStream<Uint8Array>;
