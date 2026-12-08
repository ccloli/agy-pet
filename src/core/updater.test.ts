import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { strToU8, zipSync } from 'fflate';
import {
  applyReleaseUpdate,
  checkLatestRelease,
  compareSemver,
  isAllowedReleaseDownloadUrl,
} from './updater.ts';

test('compareSemver and isAllowedReleaseDownloadUrl validate versions and trusted GitHub URLs', () => {
  assert.equal(compareSemver('0.2.0', '0.1.0') > 0, true);
  assert.equal(compareSemver('v1.0.0', '1.0.0'), 0);
  assert.equal(compareSemver('0.1.0-beta.1', '0.1.0') < 0, true);
  assert.equal(compareSemver('0.1.10', '0.1.2') > 0, true);

  assert.equal(
    isAllowedReleaseDownloadUrl(
      'https://github.com/ccloli/agy-pet/releases/latest/download/agy-pet.zip',
    ),
    true,
  );
  assert.equal(
    isAllowedReleaseDownloadUrl(
      'https://objects.githubusercontent.com/github-production-release-asset/123',
    ),
    true,
  );
  assert.equal(isAllowedReleaseDownloadUrl('https://evil.example.com/agy-pet.zip'), false);
  assert.equal(
    isAllowedReleaseDownloadUrl('http://github.com/ccloli/agy-pet/releases/download/v1/a.zip'),
    false,
  );
});

test('checkLatestRelease and applyReleaseUpdate extract runtime files and protect git checkouts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-pet-updater-'));
  try {
    writeFileSync(
      join(dir, 'plugin.json'),
      JSON.stringify({ name: 'agy-pet', version: '0.1.0', logo: 'assets/icons/peek-arch.png' }),
    );

    const mockCheckFetch = (async () =>
      new Response(
        JSON.stringify({
          tag_name: 'v0.2.0',
          name: 'Agy Pet v0.2.0',
          html_url: 'https://github.com/ccloli/agy-pet/releases/tag/v0.2.0',
          published_at: '2026-12-09T00:00:00Z',
          assets: [
            {
              name: 'agy-pet.zip',
              browser_download_url:
                'https://github.com/ccloli/agy-pet/releases/download/v0.2.0/agy-pet.zip',
              size: 1024,
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )) as unknown as typeof fetch;

    const info = await checkLatestRelease({ pluginRoot: dir, fetchImpl: mockCheckFetch });
    assert.equal(info.currentVersion, '0.1.0');
    assert.equal(info.latestVersion, '0.2.0');
    assert.equal(info.hasUpdate, true);
    assert.equal(info.canSelfUpdate, true);
    assert.equal(info.assetName, 'agy-pet.zip');

    const updateZip = zipSync({
      'agy-pet/plugin.json': strToU8(
        JSON.stringify({ name: 'agy-pet', version: '0.2.0', logo: 'assets/icons/hug-float.png' }),
      ),
      'agy-pet/dist/mcp-server.mjs': strToU8('console.log("updated");\n'),
      'agy-pet/install.sh': strToU8('#!/bin/sh\n'),
    });

    const mockDownloadFetch = (async () =>
      new Response(Buffer.from(updateZip), { status: 200 })) as unknown as typeof fetch;

    let afterCalled = false;
    const applied = await applyReleaseUpdate({
      pluginRoot: dir,
      downloadUrl: info.assetUrl,
      fetchImpl: mockDownloadFetch,
      afterExtract: () => {
        afterCalled = true;
      },
    });

    assert.equal(applied.ok, true);
    assert.equal(applied.previousVersion, '0.1.0');
    assert.equal(applied.updatedVersion, '0.2.0');
    assert.equal(afterCalled, true);
    assert.equal(JSON.parse(readFileSync(join(dir, 'plugin.json'), 'utf8')).version, '0.2.0');
    assert.equal(existsSync(join(dir, 'dist', 'mcp-server.mjs')), true);
    // Installer scripts are intentionally excluded from runtime plugin overwrite
    assert.equal(existsSync(join(dir, 'install.sh')), false);

    // Protect git checkouts from self-overwrite
    mkdirSync(join(dir, '.git'));
    await assert.rejects(
      () =>
        applyReleaseUpdate({
          pluginRoot: dir,
          downloadUrl: info.assetUrl,
          fetchImpl: mockDownloadFetch,
        }),
      /Git/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
