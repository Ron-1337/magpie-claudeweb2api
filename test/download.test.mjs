import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Bridge, platformBinaryName, releaseAssetUrl } from '../src/bridge.mjs';
import { UsageCacheStore } from '../src/cache.mjs';

const localBuiltBinary = fileURLToPath(new URL(`../bin/${platformBinaryName()}`, import.meta.url));

test('Bridge downloads matching platform binary from Release, verifies SHA-256, caches, and cleans old versions', { timeout: 25_000 }, async t => {
  const binData = await readFile(localBuiltBinary);
  const binHash = createHash('sha256').update(binData).digest('hex');
  const binName = platformBinaryName();
  const cacheDir = await mkdtemp(join(tmpdir(), 'magpie-claudeweb-dl-'));
  const oldVersionDir = join(cacheDir, 'bin', 'v0.1.0');
  await mkdir(oldVersionDir, { recursive: true });
  await writeFile(join(oldVersionDir, 'stale'), 'old');

  let checksumHits = 0;
  let binaryHits = 0;
  let corruptMode = false;

  const releaseServer = http.createServer((req, res) => {
    if (req.url === '/v9.9.9/checksums.json') {
      checksumHits++;
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ [binName]: binHash }));
    }
    if (req.url === `/v9.9.9/${binName}`) {
      binaryHits++;
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      return res.end(corruptMode ? Buffer.from('corrupted-binary') : binData);
    }
    res.writeHead(404);
    res.end('not found');
  });
  releaseServer.listen(0, '127.0.0.1');
  await once(releaseServer, 'listening');

  const releaseBaseUrl = `http://127.0.0.1:${releaseServer.address().port}/v9.9.9`;
  t.after(async () => {
    releaseServer.closeAllConnections();
    await new Promise(resolve => releaseServer.close(resolve));
    await rm(cacheDir, { recursive: true, force: true });
  });

  // 1. Corrupt binary is rejected by SHA-256 check and never persisted to cache.
  corruptMode = true;
  const badBridge = new Bridge({ version: '9.9.9', releaseBaseUrl, cacheDir });
  await assert.rejects(badBridge.start(), /SHA-256/i);
  await badBridge.dispose();
  await assert.rejects(stat(join(cacheDir, 'bin', 'v9.9.9', binName)));

  // 2. Concurrent starts trigger only one download (singleflight), start backend cleanly, and clean old versions.
  corruptMode = false;
  checksumHits = 0;
  binaryHits = 0;
  const bridgeA = new Bridge({ version: '9.9.9', releaseBaseUrl, cacheDir });
  await Promise.all([bridgeA.start(), bridgeA.start()]);
  assert.equal(checksumHits, 1);
  assert.equal(binaryHits, 1);
  await bridgeA.dispose();

  // Wait briefly for best-effort cleanup of older cached version folder.
  await new Promise(r => setTimeout(r, 100));
  await assert.rejects(stat(oldVersionDir));

  // 3. Second Bridge instance hits cached binary with zero network downloads.
  const bridgeB = new Bridge({ version: '9.9.9', releaseBaseUrl, cacheDir });
  await bridgeB.start();
  assert.equal(checksumHits, 1);
  assert.equal(binaryHits, 1);
  await bridgeB.dispose();

  // 4. Verify releaseAssetUrl helper with mirror support.
  assert.equal(
    releaseAssetUrl({ repo: 'Ron-1337/magpie-claudeweb2api', version: '0.2.0', asset: 'checksums.json' }),
    'https://github.com/Ron-1337/magpie-claudeweb2api/releases/download/v0.2.0/checksums.json',
  );
  assert.equal(
    releaseAssetUrl({ repo: 'Ron-1337/magpie-claudeweb2api', version: '0.2.0', releaseMirror: 'https://gh-proxy.com/', asset: 'checksums.json' }),
    'https://gh-proxy.com/https://github.com/Ron-1337/magpie-claudeweb2api/releases/download/v0.2.0/checksums.json',
  );
});

test('UsageCacheStore persists sanitized plan and 5h/7d windows across restarts without storing secrets', async t => {
  const cacheDir = await mkdtemp(join(tmpdir(), 'magpie-claudeweb-usage-'));
  t.after(() => rm(cacheDir, { recursive: true, force: true }));

  const ownerHash = createHash('sha256').update('sk-ant-sid01-secret-value').digest('hex');
  const future5h = Math.floor(Date.now() / 1000) + 7200;
  const future7d = Math.floor(Date.now() / 1000) + 86400;

  const storeA = new UsageCacheStore({ cacheDir, persist: true });
  storeA.recordPlan(ownerHash, 'Claude Free', 'free');
  storeA.recordQuota(ownerHash, {
    type: 'within_limit',
    windows: {
      '5h': { status: 'within_limit', resets_at: future5h, utilization: 0.12 },
      '7d': { status: 'within_limit', resets_at: future7d, utilization: 0.03 },
    },
  });
  await storeA.flush();

  const diskText = await readFile(join(cacheDir, 'usage-cache.json'), 'utf8');
  assert.equal(diskText.includes('sk-ant-sid01-secret-value'), false);

  const storeB = new UsageCacheStore({ cacheDir, persist: true });
  assert.equal(storeB.getPlan(ownerHash), 'Claude Free');
  assert.deepEqual(storeB.buildQuotaWindows(ownerHash), [
    { name: '5h', span: 18000, used: 12, resetsAt: future5h * 1000 },
    { name: '7d', span: 604800, used: 3, resetsAt: future7d * 1000 },
  ]);
});
