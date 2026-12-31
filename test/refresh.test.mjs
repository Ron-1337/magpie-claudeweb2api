import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { fork } from 'node:child_process';

test('refresh and auth.usage perform live credential checks and report expired/valid states', { timeout: 25_000 }, async t => {
  let bootstrapHits = 0;
  const statusBySession = new Map([
    ['acc-valid', 200],
    ['acc-revoke-401', 200],
    ['acc-revoke-403', 200],
    ['acc-limited', 429],
  ]);
  const seenCookies = [];

  const server = http.createServer((req, res) => {
    const cookie = req.headers.cookie ?? '';
    seenCookies.push(cookie);
    const match = cookie.match(/sessionKey=([^;\s]+)/);
    const session = match?.[1] ?? '';
    const code = statusBySession.get(session) ?? 401;
    if (code === 429) {
      res.writeHead(429, { 'retry-after': '5' });
      return res.end();
    }
    if (code !== 200) {
      res.writeHead(code);
      return res.end('unauthorized');
    }
    if (req.url === '/api/organizations') return res.end('[{"uuid":"org"}]');
    if (req.url.startsWith('/edge-api/')) {
      bootstrapHits++;
      return res.end('{"claude_ai_available_models":{"models":[{"model_id":"claude-sonnet"},{"model_id":"claude-haiku"}]}}');
    }
    res.writeHead(404);
    res.end();
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  const host = fork(new URL('./fixtures/plugin-host.mjs', import.meta.url), [], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  let sequence = 0;
  const pending = new Map();
  host.on('message', ({ id, result, error }) => {
    const task = pending.get(id);
    if (!task) return;
    pending.delete(id);
    if (error) task.reject(new Error(error));
    else task.resolve(result);
  });
  const fail = error => { for (const task of pending.values()) task.reject(error); pending.clear(); };
  host.on('error', fail);
  host.on('exit', () => fail(new Error('Test plugin host exited')));
  const rpc = (action, value) => new Promise((resolve, reject) => {
    const id = ++sequence;
    pending.set(id, { resolve, reject });
    host.send({ id, action, value }, error => { if (error) { pending.delete(id); reject(error); } });
  });
  const stop = async () => {
    if (host.exitCode !== null || host.signalCode !== null) return;
    const exited = once(host, 'exit');
    host.send({ action: 'exit' });
    await exited;
  };
  t.after(async () => {
    await stop();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });

  await rpc('load', { origin: `http://127.0.0.1:${server.address().port}`, proxy: 'direct', persistUsageCache: false });

  // 1. Non-refresh models call populates cache; second non-refresh call uses cache.
  const validAuth = { type: 'api', key: 'acc-valid' };
  const firstModels = await rpc('models', { auth: validAuth, proxy: 'direct', refresh: false });
  assert.equal(firstModels.ok, true);
  assert.deepEqual(firstModels.models, ['claude-sonnet', 'claude-haiku']);
  assert.equal(bootstrapHits, 1);

  const cachedModels = await rpc('models', { auth: validAuth, proxy: 'direct', refresh: false });
  assert.equal(cachedModels.ok, true);
  assert.equal(bootstrapHits, 1);

  // 2. Manual refresh (refresh: true) bypasses the 60s model cache and checks upstream live.
  const refreshedModels = await rpc('models', { auth: validAuth, proxy: 'direct', refresh: true });
  assert.equal(refreshedModels.ok, true);
  assert.deepEqual(refreshedModels.models, ['claude-sonnet', 'claude-haiku']);
  assert.equal(bootstrapHits, 2);

  // 3. auth.usage performs a live check even right after models() and reports valid + renewed.
  const okUsage = await rpc('usage', { auth: validAuth, proxy: 'direct' });
  assert.equal(okUsage.signIn, 'renewed');
  assert.equal(okUsage.error, undefined);
  assert.equal(okUsage.windows.length, 1);
  assert.equal(okUsage.windows[0].aside, true);
  assert.match(okUsage.windows[0].display, /Valid \(2 models\)/);
  assert.equal(bootstrapHits, 3);

  // 4. Revoked credential (401) is detected immediately on models(..., { refresh: true })!
  const revoke401Auth = { type: 'api', key: 'acc-revoke-401' };
  assert.equal((await rpc('models', { auth: revoke401Auth, proxy: 'direct', refresh: false })).ok, true);
  statusBySession.set('acc-revoke-401', 401);
  const expired401 = await rpc('models', { auth: revoke401Auth, proxy: 'direct', refresh: true });
  assert.equal(expired401.ok, false);
  assert.equal(expired401.status, 401);
  assert.equal(expired401.signIn, 'expired');

  // 5. Revoked credential (403) is detected immediately on auth.usage() and marked expired!
  const revoke403Auth = { type: 'api', key: 'acc-revoke-403' };
  assert.equal((await rpc('models', { auth: revoke403Auth, proxy: 'direct', refresh: false })).ok, true);
  statusBySession.set('acc-revoke-403', 403);
  const expiredUsage = await rpc('usage', { auth: revoke403Auth, proxy: 'direct' });
  assert.equal(expiredUsage.signIn, 'expired');
  assert.match(expiredUsage.error, /403/);

  // 6. Rate-limited credential (429) is reported without falsely marking signIn expired.
  const limitedUsage = await rpc('usage', { auth: { type: 'api', key: 'acc-limited' }, proxy: 'direct' });
  assert.equal(limitedUsage.signIn, 'kept');
  assert.match(limitedUsage.error, /429/);

  // 7. Missing credential reports expired immediately.
  const missingUsage = await rpc('usage', { auth: null, proxy: 'direct' });
  assert.equal(missingUsage.signIn, 'expired');

  // 8. Verify trailing spaces used for probe slots never leaked into HTTP Cookie headers.
  assert.equal(seenCookies.some(c => /sessionKey=[^;]+\s/.test(c)), false);

  await stop();
  assert.equal(host.exitCode, 0);
});

test('passive message_limit capture populates 5h/7d windows and active_flags reports bans/restrictions', { timeout: 25_000 }, async t => {
  const future5h = Math.floor(Date.now() / 1000) + 3600;
  const future7d = Math.floor(Date.now() / 1000) + 86400;
  const past5h = Math.floor(Date.now() / 1000) - 60;
  const futureISO = new Date(Date.now() + 7200_000).toISOString();

  let currentLimit = {
    type: 'within_limit',
    windows: {
      '5h': { status: 'within_limit', resets_at: future5h, utilization: 0.04 },
      '7d': { status: 'within_limit', resets_at: future7d, utilization: 0.0 },
    },
  };

  const server = http.createServer((req, res) => {
    const cookie = req.headers.cookie ?? '';
    const session = cookie.match(/sessionKey=([^;\s]+)/)?.[1] ?? '';
    if (req.url === '/api/account') {
      if (session === 'acc-free') return res.end('{"email_address":"free.user@example.com"}');
      if (session === 'acc-pro') return res.end('{"email_address":"pro.user@example.com"}');
      if (session === 'acc-invalid') { res.writeHead(401); return res.end('unauthorized'); }
      res.writeHead(404);
      return res.end();
    }
    if (req.url === '/api/organizations') {
      if (session === 'acc-invalid') {
        res.writeHead(401);
        return res.end('unauthorized');
      }
      if (session === 'acc-banned') {
        return res.end(JSON.stringify([{ uuid: 'org', active_flags: [{ type: 'consumer_banned', expires_at: futureISO }] }]));
      }
      if (session === 'acc-restricted') {
        return res.end(JSON.stringify([{ uuid: 'org', active_flags: [{ type: 'consumer_restricted_mode', expires_at: futureISO }] }]));
      }
      if (session === 'acc-pro') {
        return res.end(JSON.stringify([{ uuid: 'org-pro', analytics_subscription_plan: 'claude_pro', capabilities: ['chat', 'claude_pro'] }]));
      }
      return res.end(JSON.stringify([{ uuid: 'org-free', analytics_subscription_plan: 'claude_free', capabilities: ['chat'], active_flags: [] }]));
    }
    if (req.url === '/api/organizations/org-free/model_selector/chat') {
      return res.end(JSON.stringify({
        model_selector_config: [{
          id: 'chat',
          models: [
            { id: 'claude-opus-5-6', name: 'Opus 5.6', section: 'main', disabled: true, disabled_reason: { type: 'upgrade_required', required_plan: 'pro' } },
            { id: 'claude-sonnet-5-6', name: 'Sonnet 5.6', section: 'main' },
            { id: 'claude-haiku-5-5', name: 'Haiku 5.5', section: 'main' },
          ],
        }],
      }));
    }
    if (req.url === '/api/organizations/org-pro/model_selector/chat') {
      return res.end(JSON.stringify({
        model_selector_config: [{
          id: 'chat',
          models: [
            { id: 'claude-opus-5-6', name: 'Opus 5.6', section: 'main' },
            { id: 'claude-sonnet-5-6', name: 'Sonnet 5.6', section: 'main' },
          ],
        }],
      }));
    }
    if (req.url.startsWith('/edge-api/')) {
      return res.end('{"claude_ai_available_models":{"models":[{"model_id":"claude-sonnet-5-6"}]}}');
    }
    if (req.method === 'DELETE') {
      res.writeHead(204);
      return res.end();
    }
    if (req.url.endsWith('/chat_conversations')) {
      return res.end('{"uuid":"conv-free"}');
    }
    if (req.url.endsWith('/completion')) {
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"hi"}}\n\n');
        res.write(`event: message_limit\ndata: ${JSON.stringify({ type: 'message_limit', message_limit: currentLimit })}\n\n`);
        res.end('event: message_stop\ndata: {"type":"message_stop"}\n\n');
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  const host = fork(new URL('./fixtures/plugin-host.mjs', import.meta.url), [], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  let sequence = 0;
  const pending = new Map();
  host.on('message', ({ id, result, error }) => {
    const task = pending.get(id);
    if (!task) return;
    pending.delete(id);
    if (error) task.reject(new Error(error));
    else task.resolve(result);
  });
  const fail = error => { for (const task of pending.values()) task.reject(error); pending.clear(); };
  host.on('error', fail);
  host.on('exit', () => fail(new Error('Test plugin host exited')));
  const rpc = (action, value) => new Promise((resolve, reject) => {
    const id = ++sequence;
    pending.set(id, { resolve, reject });
    host.send({ id, action, value }, error => { if (error) { pending.delete(id); reject(error); } });
  });
  const stop = async () => {
    if (host.exitCode !== null || host.signalCode !== null) return;
    const exited = once(host, 'exit');
    host.send({ action: 'exit' });
    await exited;
  };
  t.after(async () => {
    await stop();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });

  await rpc('load', { origin: `http://127.0.0.1:${server.address().port}`, proxy: 'direct', persistUsageCache: false });

  const methods = await rpc('methods', {});
  assert.equal(methods.length, 1);
  assert.equal(methods[0].type, 'api');
  assert.equal(methods[0].hasAuthorize, true);
  assert.equal(methods[0].prompts.some(p => p.type === 'password' && p.key === 'cookie'), true);

  // Sign-in via authorize resolves email & plan into metadata so Magpie names the account by email.
  const freeSignIn = await rpc('authorize', { inputs: { cookie: 'acc-free' }, proxy: 'direct' });
  assert.deepEqual(freeSignIn, {
    type: 'success',
    key: 'acc-free',
    metadata: { email: 'free.user@example.com', plan: 'Claude Free' },
  });
  const badSignIn = await rpc('authorize', { inputs: { cookie: 'acc-invalid' }, proxy: 'direct' });
  assert.equal(badSignIn.type, 'failed');
  assert.match(badSignIn.error, /401/);

  const freeAuth = { type: 'api', key: 'acc-free' };
  const freeModels = await rpc('models', { auth: freeAuth, proxy: 'direct', refresh: false });
  assert.equal(freeModels.ok, true);
  assert.deepEqual(freeModels.models, ['claude-sonnet-5-6', 'claude-haiku-5-5']);

  const proAuth = { type: 'api', key: 'acc-pro' };
  const proModels = await rpc('models', { auth: proAuth, proxy: 'direct', refresh: false });
  assert.equal(proModels.ok, true);
  assert.deepEqual(proModels.models, ['claude-opus-5-6', 'claude-sonnet-5-6']);
  const proUsage = await rpc('usage', { auth: proAuth, proxy: 'direct' });
  assert.equal(proUsage.plan, 'Claude Pro');

  const reply = await rpc('fetch', {
    url: 'https://claude-web.invalid/v1/messages',
    init: { method: 'POST', body: JSON.stringify({ model: 'claude-sonnet-5-6', max_tokens: 100, messages: [{ role: 'user', content: '你好' }] }) },
    auth: freeAuth,
    proxy: 'direct',
  });
  assert.equal(reply.status, 200);

  const usage = await rpc('usage', { auth: freeAuth, proxy: 'direct' });
  assert.equal(usage.plan, 'Claude Free');
  assert.equal(usage.user, 'free.user@example.com');
  assert.equal(usage.signIn, 'renewed');
  assert.equal(usage.windows.length, 3);
  assert.deepEqual(usage.windows[0], { name: '5h', span: 18000, used: 4, resetsAt: future5h * 1000 });
  assert.deepEqual(usage.windows[1], { name: '7d', span: 604800, used: 0, resetsAt: future7d * 1000 });
  assert.equal(usage.windows[2].aside, true);

  // When a window's resets_at has already passed, report 0% (reset) instead of stale usage.
  currentLimit = {
    type: 'within_limit',
    windows: {
      '5h': { status: 'within_limit', resets_at: past5h, utilization: 0.85 },
    },
  };
  await rpc('fetch', {
    url: 'https://claude-web.invalid/v1/messages',
    init: { method: 'POST', body: JSON.stringify({ model: 'claude-sonnet-5-6', max_tokens: 100, messages: [{ role: 'user', content: 'again' }] }) },
    auth: freeAuth,
    proxy: 'direct',
  });
  const resetUsage = await rpc('usage', { auth: freeAuth, proxy: 'direct' });
  assert.deepEqual(resetUsage.windows[0], { name: '5h', used: 0, span: 18000, display: '0% (reset)' });

  // Banned active_flag -> signIn expired (HTTP 403).
  const bannedUsage = await rpc('usage', { auth: { type: 'api', key: 'acc-banned' }, proxy: 'direct' });
  assert.equal(bannedUsage.signIn, 'expired');
  assert.match(bannedUsage.error, /403/);

  // Restricted active_flag -> rate limited (HTTP 429) with retry-after.
  const restrictedUsage = await rpc('usage', { auth: { type: 'api', key: 'acc-restricted' }, proxy: 'direct' });
  assert.equal(restrictedUsage.signIn, 'kept');
  assert.match(restrictedUsage.error, /429/);
  assert.match(restrictedUsage.error, /retry after/i);

  await stop();
  assert.equal(host.exitCode, 0);
});
