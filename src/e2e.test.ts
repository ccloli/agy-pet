import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

test('plugin manifest and JSON configs match Antigravity structural rules', () => {
  const plugin = JSON.parse(readFileSync(resolve('plugin.json'), 'utf8')) as Record<
    string,
    unknown
  >;
  assert.equal(plugin.name, 'agy-pet');
  assert.equal(plugin.displayName, 'Agy Pet');
  assert.ok(existsSync(resolve(String(plugin.logo))));

  const hooks = JSON.parse(readFileSync(resolve('hooks.json'), 'utf8')) as {
    'agy-pet-status': Record<string, unknown>;
  };
  assert.ok(Array.isArray(hooks['agy-pet-status'].SessionStart));
  assert.ok(Array.isArray(hooks['agy-pet-status'].PreInvocation));
  assert.ok(Array.isArray(hooks['agy-pet-status'].PostInvocation));
  assert.ok(Array.isArray(hooks['agy-pet-status'].Stop));
  assert.equal(hooks['agy-pet-status'].PreToolUse, undefined);
  assert.ok(Array.isArray(hooks['agy-pet-status'].PostToolUse));

  const mcp = JSON.parse(readFileSync(resolve('mcp_config.json'), 'utf8')) as {
    mcpServers: { pet: { command: string; args: string[] } };
  };
  assert.equal(mcp.mcpServers.pet.command, 'node');
  assert.ok(mcp.mcpServers.pet.args.includes('${PLUGIN_ROOT}/dist/mcp-server.mjs'));

  const sidecar = JSON.parse(
    readFileSync(resolve('sidecars/reply-bridge/sidecar.json'), 'utf8'),
  ) as { command: string; args: string[]; restart_policy: string };
  assert.equal(sidecar.command, 'node');
  assert.equal(sidecar.restart_policy, 'always');
});

test('built dist bundles integrate end-to-end: MCP server + hook reporter + reply bridge', async (t) => {
  const mcpBundle = resolve('dist/mcp-server.mjs');
  const hookBundle = resolve('dist/hook-reporter.mjs');
  const replyBundle = resolve('dist/reply-bridge.mjs');

  if (!existsSync(mcpBundle) || !existsSync(hookBundle) || !existsSync(replyBundle)) {
    t.skip('Run npm run build before E2E bundle verification');
    return;
  }

  const sandbox = mkdtempSync(join(tmpdir(), 'agy-pet-e2e-'));
  const agyHome = join(sandbox, 'agy-home');
  const dataDir = join(sandbox, 'data');
  const logFile = join(sandbox, 'agentapi-calls.json');

  // Create a cross-platform mock agentapi script to verify reply-bridge forwarding
  const mockBin = join(sandbox, 'mock-agentapi.mjs');
  writeFileSync(
    mockBin,
    `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(logFile)}, JSON.stringify(process.argv.slice(2)));\n`,
  );

  const env: Record<string, string> = {
    ...Object.fromEntries(
      Object.entries(process.env).filter(
        (entry): entry is [string, string] => typeof entry[1] === 'string',
      ),
    ),
    AGY_PET_HOME: agyHome,
    AGY_PET_NO_UI: '1',
    CODEX_HOME: join(sandbox, 'empty-codex'),
    DSH_HOME: join(sandbox, 'empty-dsh'),
    PLUGIN_ROOT: resolve('.'),
    AGY_PET_AGENTAPI_BIN: mockBin,
  };

  // Start optional reply-bridge sidecar first
  const bridgeProc = spawn(process.execPath, [replyBundle], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await new Promise<void>((resReady, rejReady) => {
    const timer = setTimeout(() => rejReady(new Error('reply-bridge start timeout')), 5_000);
    bridgeProc.stderr?.on('data', (chunk) => {
      if (String(chunk).includes('listening on')) {
        clearTimeout(timer);
        resReady();
      }
    });
    bridgeProc.once('exit', (code) => {
      clearTimeout(timer);
      rejReady(new Error(`reply-bridge exited early: ${code}`));
    });
  });

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [mcpBundle, '--data-dir', dataDir],
    env,
  });
  const client = new Client({ name: 'agy-pet-e2e-test', version: '0.1.0' });

  try {
    await client.connect(transport);

    const tools = await client.listTools();
    const names = tools.tools.map((item) => item.name);
    assert.ok(names.includes('get_pet_status'));
    assert.ok(names.includes('list_pets'));
    assert.ok(names.includes('import_pet'));
    assert.ok(names.includes('install_gallery_pet'));

    // Empty library status check
    const emptyList = await client.callTool({ name: 'list_pets', arguments: {} });
    const listText = (emptyList.content as Array<{ text?: string }>)[0]?.text ?? '';
    assert.match(listText, /No pets are installed yet/);

    // Fire built dist/hook-reporter.mjs with a Stop event
    await new Promise<void>((resHook, rejHook) => {
      const hookChild = execFile(process.execPath, [hookBundle], { env });
      let out = '';
      hookChild.stdout?.on('data', (d) => (out += String(d)));
      hookChild.once('error', rejHook);
      hookChild.once('exit', (code) => {
        assert.equal(code, 0);
        assert.equal(out.trim(), '{}');
        resHook();
      });
      hookChild.stdin?.end(
        JSON.stringify({
          hookEventName: 'Stop',
          conversationId: 'conv-e2e-42',
          cwd: '/projects/agy-pet',
          terminationReason: 'NO_TOOL_CALL',
        }),
      );
    });

    const statusRes = await client.callTool({ name: 'get_pet_status', arguments: {} });
    const statusText = (statusRes.content as Array<{ text?: string }>)[0]?.text ?? '';
    assert.match(statusText, /Agent state: done/);
    assert.match(statusText, /Reply bridge sidecar: connected/);

    // Verify same-origin UI routes serve pet.html & manager.html
    const rt = JSON.parse(readFileSync(join(agyHome, 'runtime.json'), 'utf8')) as {
      port: number;
      token: string;
    };
    const petHtml = await fetch(`http://127.0.0.1:${rt.port}/ui/pet.html`);
    assert.equal(petHtml.status, 200);
    assert.match(petHtml.headers.get('content-type') ?? '', /text\/html/);
    const managerHtml = await fetch(`http://127.0.0.1:${rt.port}/ui/manager.html`);
    assert.equal(managerHtml.status, 200);
    const badUi = await fetch(`http://127.0.0.1:${rt.port}/ui/secret.json`);
    assert.equal(badUi.status, 404);

    // Trigger text reply via daemon -> reply-bridge -> mock agentapi
    const replyResp = await fetch(`http://127.0.0.1:${rt.port}/api/reply`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-agy-pet-token': rt.token,
      },
      body: JSON.stringify({ conversationId: 'conv-e2e-42', text: '继续执行下一步' }),
    });
    const replyJson = (await replyResp.json()) as { ok: boolean; error?: string };
    assert.equal(replyJson.ok, true, replyJson.error);

    const forwardedArgs = JSON.parse(readFileSync(logFile, 'utf8')) as string[];
    assert.deepEqual(forwardedArgs, ['send-message', '--as-user', 'conv-e2e-42', '继续执行下一步']);
  } finally {
    await client.close().catch(() => {});
    bridgeProc.kill();
    rmSync(sandbox, { recursive: true, force: true });
  }
});
