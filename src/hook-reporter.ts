/**
 * Ultra-lightweight Antigravity lifecycle hook reporter.
 * Zero npm dependencies; reads hook JSON on stdin, forwards to the local Agy Pet
 * daemon with a tight timeout, and ALWAYS outputs `{}` with exit code 0 (fail-open).
 */
import { readFileSync } from 'node:fs';
import { request } from 'node:http';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

interface RuntimeRecord {
  port?: number;
  token?: string;
}

function getRuntimeFile(): string {
  const home =
    process.env.AGY_PET_HOME && process.env.AGY_PET_HOME.trim() !== ''
      ? resolve(process.env.AGY_PET_HOME.trim())
      : join(homedir(), '.agy-pet');
  return join(home, 'runtime.json');
}

function readStdin(timeoutMs = 150): Promise<string> {
  return new Promise((done) => {
    if (process.stdin.isTTY) {
      done('');
      return;
    }
    const chunks: Buffer[] = [];
    let finished = false;
    const finish = (): void => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      done(Buffer.concat(chunks).toString('utf8'));
    };
    const timer = setTimeout(finish, timeoutMs);
    process.stdin.on('data', (chunk: Buffer) => chunks.push(chunk));
    process.stdin.once('end', finish);
    process.stdin.once('error', finish);
    process.stdin.resume();
  });
}

function postToDaemon(port: number, token: string, body: string, timeoutMs = 200): Promise<void> {
  return new Promise((done) => {
    const headers: Record<string, string | number> = {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(body),
      'x-agy-pet-token': token,
    };
    if (process.env.ANTIGRAVITY_LS_ADDRESS) {
      headers['x-agy-ls-address'] = process.env.ANTIGRAVITY_LS_ADDRESS;
    }
    if (process.env.ANTIGRAVITY_CSRF_TOKEN) {
      headers['x-agy-csrf-token'] = process.env.ANTIGRAVITY_CSRF_TOKEN;
    }
    const req = request(
      {
        hostname: '127.0.0.1',
        port,
        path: '/api/hook',
        method: 'POST',
        timeout: timeoutMs,
        headers,
      },
      (res) => {
        res.resume();
        res.once('end', done);
      },
    );
    req.once('timeout', () => {
      req.destroy();
      done();
    });
    req.once('error', () => done());
    req.end(body);
  });
}

async function main(): Promise<void> {
  try {
    const rtRaw = readFileSync(getRuntimeFile(), 'utf8');
    const rt = JSON.parse(rtRaw) as RuntimeRecord;
    if (typeof rt.port !== 'number' || typeof rt.token !== 'string') return;

    const rawStdin = (await readStdin()).trim();
    if (!rawStdin) return;

    // Validate JSON before forwarding
    JSON.parse(rawStdin);
    await postToDaemon(rt.port, rt.token, rawStdin);
  } catch {
    // Fail open: never block or error the Antigravity agent loop
  } finally {
    process.stdout.write('{}\n');
  }
}

void main();
