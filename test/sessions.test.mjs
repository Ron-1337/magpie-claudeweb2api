import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { fork } from 'node:child_process';

test('stock host plugin reuses conversations, recreates on 409 or account/proxy switch, and cleans on owner exit', { timeout: 30_000 }, async t => {
  let creates = 0, deleted = 0;
  const turns = [];
  const deletionWaiters = [];
  const waitDeleted = count => deleted >= count ? Promise.resolve() : new Promise(resolve => deletionWaiters.push({ count, resolve }));
  const server = http.createServer((req, res) => {
    if (req.url === '/api/organizations') return res.end('[{"uuid":"org"}]');
    if (req.method === 'DELETE') { deleted++; for (const waiter of deletionWaiters) if (deleted >= waiter.count) waiter.resolve(); res.writeHead(204); return res.end(); }
    if (!req.url.endsWith('/completion')) return res.end(JSON.stringify({ uuid: 'conv-' + ++creates }));
    let body = '';
    req.on('data', part => { body += part; });
    req.on('end', () => {
      turns.push({ path: req.url, cookie: req.headers.cookie, body: JSON.parse(body) });
      res.setHeader('content-type', 'text/event-stream');
      res.end('data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"reply"}}\n\ndata: {"type":"message_stop"}\n\n');
    });
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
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
  t.after(async () => { await stop(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const hookNames = await rpc('load', { origin: `http://127.0.0.1:${server.address().port}`, persistUsageCache: false });
  assert.equal(hookNames.some(name => name.startsWith('magpie.')), false);
  let proxy;
  let auth = { type: 'api', key: 'account-one' };
  const loader = { async fetch(url, init) {
    const result = await rpc('fetch', { url, init, auth, proxy });
    return new Response(result.body, { status: result.status, headers: result.headers });
  } };
  const header = await rpc('headers', { sessionID: 'my-session', model: { providerID: 'claude-web' } });
  assert.match(header.headers['x-claudeweb-conversation'], /^[a-f0-9]{64}$/);
  const other = await rpc('headers', { sessionID: 'my-session', model: { providerID: 'other' } });
  assert.deepEqual(other.headers, {});
  const messages = [{ role: 'user', content: 'first' }];
  const ask = extra => loader.fetch('https://claude-web.invalid/v1/messages', { method: 'POST', headers: header.headers, body: JSON.stringify({ model: 'model', max_tokens: 100, messages, ...extra }) });
  assert.equal((await (await ask()).json()).content[0].text, 'reply');
  messages.push({ role: 'assistant', content: 'reply' }, { role: 'user', content: 'second' });
  assert.equal((await (await ask()).json()).content[0].text, 'reply');
  assert.equal(creates, 1);
  assert.equal(deleted, 0);
  assert.equal(turns[1].path, turns[0].path);
  assert.equal(turns[1].body.parent_message_uuid, turns[0].body.turn_message_uuids.assistant_message_uuid);
  // Turn 2 sends ONLY the incremental user message, not repeated full history.
  assert.equal(turns[1].body.prompt, 'second');
  assert.equal(turns[1].body.prompt.includes('first'), false);
  // Duplicate turn: backend returns 409, plugin transparently creates a fresh conversation and succeeds.
  const duplicate = await ask();
  assert.equal(duplicate.status, 200);
  assert.equal((await duplicate.json()).content[0].text, 'reply');
  assert.equal(creates, 2);
  assert.notEqual(turns[2].path, turns[1].path);
  // Next turn continues reusing the newly created conversation.
  messages.push({ role: 'assistant', content: 'reply' }, { role: 'user', content: 'third' });
  assert.equal((await (await ask()).json()).content[0].text, 'reply');
  assert.equal(creates, 2);
  assert.equal(turns[3].path, turns[2].path);
  assert.equal(turns[3].body.parent_message_uuid, turns[2].body.turn_message_uuids.assistant_message_uuid);
  // Account switch: creates a fresh conversation on the new account instead of 409.
  auth = { type: 'api', key: 'account-two' };
  const switched = await ask();
  assert.equal(switched.status, 200);
  assert.equal((await switched.json()).content[0].text, 'reply');
  assert.equal(creates, 3);
  assert.match(turns[4].cookie, /sessionKey=account-two/);
  assert.notEqual(turns[4].path, turns[3].path);
  // Proxy switch: attempts new conversation via new proxy instead of 409 (502 on unreachable proxy), then recovers on direct.
  proxy = 'http://127.0.0.1:9';
  const moved = await ask();
  assert.notEqual(moved.status, 409);
  assert.equal(moved.status, 502);
  await moved.body.cancel();
  assert.equal(creates, 3);
  proxy = 'direct';
  const backToDirect = await ask();
  assert.equal(backToDirect.status, 200);
  assert.equal((await backToDirect.json()).content[0].text, 'reply');
  assert.equal(creates, 4);
  const capped = await ask({ conversation_id: 'capped-dialogue', max_tokens: 1 });
  assert.equal((await capped.json()).stop_reason, 'max_tokens');
  await waitDeleted(1);
  const restarted = await ask({ conversation_id: 'capped-dialogue' });
  assert.equal(restarted.status, 200); await restarted.json();
  assert.equal(creates, 6, 'a locally truncated response must not keep an unseen upstream tail');
  await stop();
  assert.equal(host.exitCode, 0);
  if (process.platform !== 'win32') {
    await waitDeleted(6);
    assert.equal(deleted, 6);
  }
});

test('incremental delta reuse (tools, rewind, implicit session) and dynamic effort variants work end-to-end', { timeout: 30_000 }, async t => {
  let creates = 0;
  const turns = [];
  const server = http.createServer((req, res) => {
    if (req.url === '/api/organizations') {
      return res.end(JSON.stringify([{ uuid: 'org-1', analytics_subscription_plan: 'claude_free', capabilities: ['chat'] }]));
    }
    if (req.url === '/api/account') {
      return res.end(JSON.stringify({ email_address: 'cache.user@example.com' }));
    }
    if (req.url === '/api/organizations/org-1/model_selector/chat') {
      return res.end(JSON.stringify({
        model_selector_config: [{
          id: 'chat',
          models: [
            {
              id: 'claude-sonnet-5-6',
              name: 'Sonnet 5.6',
              section: 'main',
              thinking: {
                type: 'effort_and_mode',
                effort_options: [{ id: 'low' }, { id: 'medium' }, { id: 'high' }, { id: 'xhigh' }, { id: 'max' }],
                mode_options: [{ id: 'auto' }],
              },
            },
          ],
        }],
      }));
    }
    if (req.method === 'DELETE') {
      res.writeHead(204);
      return res.end();
    }
    if (req.url.endsWith('/chat_conversations')) {
      return res.end(JSON.stringify({ uuid: 'conv-' + ++creates }));
    }
    if (req.url.endsWith('/completion')) {
      let body = '';
      req.on('data', part => { body += part; });
      req.on('end', () => {
        const parsed = JSON.parse(body);
        turns.push({ path: req.url, body: parsed });
        res.setHeader('content-type', 'text/event-stream');
        // Extract the active tool delimiter from Turn 1 to emit a tool call on the tool test.
        const match = parsed.prompt.match(/\[MAGPIE_TOOL_([a-f0-9]+)\]/);
        if (match && parsed.prompt.includes('READ_FILE_NOW')) {
          const nonce = match[1];
          const text = `Reading now [MAGPIE_TOOL_${nonce}]{"name":"Read","input":{"file_path":"a.txt"}}[/MAGPIE_TOOL_${nonce}]`;
          res.end(`data: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text } })}\n\ndata: {"type":"message_stop"}\n\n`);
          return;
        }
        res.end(`data: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'ok-' + turns.length } })}\n\ndata: {"type":"message_stop"}\n\n`);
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
  const auth = { type: 'api', key: 'acc-cache' };

  // 1. provider.models exposes reasoning=true and dynamic effort variants from model_selector/chat.
  const listed = await rpc('models', { auth, refresh: true });
  assert.equal(listed.ok, true);
  assert.equal(listed.details['claude-sonnet-5-6'].capabilities.reasoning, true);
  assert.deepEqual(Object.keys(listed.details['claude-sonnet-5-6'].variants), ['low', 'medium', 'high', 'xhigh', 'max']);

  // 2. Tool-use multi-turn loop with x-magpie-effort switching (medium -> high) reuses SAME conv & sends ONLY tool_result delta!
  const tool = { name: 'Read', input_schema: { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'] } };
  const sessionHeaders = { 'x-magpie-session': 'tool-session', 'x-magpie-effort': 'medium' };
  const turn1Res = await rpc('fetch', {
    url: 'https://claude-web.invalid/v1/messages',
    init: {
      method: 'POST',
      headers: sessionHeaders,
      body: JSON.stringify({
        model: 'claude-sonnet-5-6',
        system: 'SUPER_LONG_SYSTEM_PROMPT',
        tools: [tool],
        max_tokens: 200,
        messages: [{ role: 'user', content: 'READ_FILE_NOW' }],
      }),
    },
    auth,
  });
  assert.equal(turn1Res.status, 200);
  const turn1Body = JSON.parse(turn1Res.body);
  assert.equal(turn1Body.stop_reason, 'tool_use');
  const toolUseBlock = turn1Body.content.find(b => b.type === 'tool_use');
  assert.ok(toolUseBlock);
  assert.equal(turns[0].body.effort, 'medium');
  assert.equal(turns[0].body.thinking_mode, 'auto');
  assert.match(turns[0].body.prompt, /SUPER_LONG_SYSTEM_PROMPT/);
  assert.match(turns[0].body.prompt, /Tool definitions:/);

  // Turn 2: send tool_result AND switch x-magpie-effort to 'high' -> SAME conv-1, delta only (no system/tools resend)!
  const turn2Messages = [
    { role: 'user', content: 'READ_FILE_NOW' },
    { role: 'assistant', content: turn1Body.content },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseBlock.id, content: 'hello from a.txt' }] },
  ];
  const turn2Res = await rpc('fetch', {
    url: 'https://claude-web.invalid/v1/messages',
    init: {
      method: 'POST',
      headers: { 'x-magpie-session': 'tool-session', 'x-magpie-effort': 'high' },
      body: JSON.stringify({
        model: 'claude-sonnet-5-6',
        system: 'SUPER_LONG_SYSTEM_PROMPT',
        tools: [tool],
        max_tokens: 200,
        messages: turn2Messages,
      }),
    },
    auth,
  });
  assert.equal(turn2Res.status, 200);
  assert.equal(creates, 1, 'effort switch & tool continuation must keep same conversation');
  assert.equal(turns[1].path, turns[0].path);
  assert.equal(turns[1].body.parent_message_uuid, turns[0].body.turn_message_uuids.assistant_message_uuid);
  assert.equal(turns[1].body.effort, 'high');
  assert.equal(turns[1].body.thinking_mode, 'auto');
  assert.match(turns[1].body.prompt, /hello from a\.txt/);
  assert.equal(turns[1].body.prompt.includes('SUPER_LONG_SYSTEM_PROMPT'), false);
  assert.equal(turns[1].body.prompt.includes('Tool definitions:'), false);

  // 3. Branch rewind: regenerate Turn 2 with a different tool_result -> STILL reuses conv-1 with parent=Turn 1 assistant!
  const turn3Messages = [
    { role: 'user', content: 'READ_FILE_NOW' },
    { role: 'assistant', content: turn1Body.content },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseBlock.id, content: 'updated a.txt' }] },
  ];
  const turn3Res = await rpc('fetch', {
    url: 'https://claude-web.invalid/v1/messages',
    init: {
      method: 'POST',
      headers: { 'x-magpie-session': 'tool-session', 'x-magpie-effort': 'max' },
      body: JSON.stringify({
        model: 'claude-sonnet-5-6',
        system: 'SUPER_LONG_SYSTEM_PROMPT',
        tools: [tool],
        max_tokens: 200,
        messages: turn3Messages,
      }),
    },
    auth,
  });
  assert.equal(turn3Res.status, 200);
  assert.equal(creates, 1, 'branch rewind must reuse existing conversation without recreating');
  assert.equal(turns[2].path, turns[0].path);
  assert.equal(turns[2].body.parent_message_uuid, turns[0].body.turn_message_uuids.assistant_message_uuid);
  assert.equal(turns[2].body.effort, 'max');
  assert.match(turns[2].body.prompt, /updated a\.txt/);
  assert.equal(turns[2].body.prompt.includes('SUPER_LONG_SYSTEM_PROMPT'), false);

  // 4. Headerless implicit session reuse: client omits ALL session headers, Turn 2 still hits conv-2 with delta!
  const imp1 = await rpc('fetch', {
    url: 'https://claude-web.invalid/v1/messages',
    init: {
      method: 'POST',
      body: JSON.stringify({
        model: 'claude-sonnet-5-6',
        system: 'IMPLICIT_SYS',
        max_tokens: 200,
        messages: [{ role: 'user', content: 'implicit hello' }],
      }),
    },
    auth,
  });
  assert.equal(imp1.status, 200);
  const imp1Text = JSON.parse(imp1.body).content[0].text;
  assert.equal(creates, 2);

  const imp2 = await rpc('fetch', {
    url: 'https://claude-web.invalid/v1/messages',
    init: {
      method: 'POST',
      body: JSON.stringify({
        model: 'claude-sonnet-5-6',
        system: 'IMPLICIT_SYS',
        max_tokens: 200,
        messages: [
          { role: 'user', content: 'implicit hello' },
          { role: 'assistant', content: imp1Text },
          { role: 'user', content: 'implicit follow-up' },
        ],
      }),
    },
    auth,
  });
  assert.equal(imp2.status, 200);
  assert.equal(creates, 2, 'headerless client must reuse implicit conversation');
  assert.equal(turns[4].path, turns[3].path);
  assert.equal(turns[4].body.parent_message_uuid, turns[3].body.turn_message_uuids.assistant_message_uuid);
  assert.equal(turns[4].body.prompt, 'implicit follow-up');
  assert.equal(turns[4].body.prompt.includes('IMPLICIT_SYS'), false);

  await stop();
  assert.equal(host.exitCode, 0);
});

test('A -> B -> A -> B account failover preserves each account conversation and appends only intervening turns', { timeout: 30_000 }, async t => {
  let creates = 0;
  let failAOnce = false;
  const turns = [];
  const server = http.createServer((req, res) => {
    const cookie = req.headers.cookie ?? '';
    const session = cookie.match(/sessionKey=([^;\s]+)/)?.[1] ?? '';
    if (req.url === '/api/organizations') {
      return res.end(JSON.stringify([{ uuid: 'org-' + session }]));
    }
    if (req.method === 'DELETE') {
      res.writeHead(204);
      return res.end();
    }
    if (req.url.endsWith('/chat_conversations')) {
      return res.end(JSON.stringify({ uuid: `${session}-conv-${++creates}` }));
    }
    if (req.url.endsWith('/completion')) {
      let body = '';
      req.on('data', part => { body += part; });
      req.on('end', () => {
        if (session === 'acc-A' && failAOnce) {
          failAOnce = false;
          res.writeHead(503, { 'cf-ray': '9transient-TPE', server: 'cloudflare' });
          return res.end();
        }
        const parsed = JSON.parse(body);
        turns.push({ session, path: req.url, body: parsed });
        res.setHeader('content-type', 'text/event-stream');
        const reply = `reply-from-${session}-turn-${turns.length}`;
        res.end(`data: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: reply } })}\n\ndata: {"type":"message_stop"}\n\n`);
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
  const authA = { type: 'api', key: 'acc-A' };
  const authB = { type: 'api', key: 'acc-B' };
  const messages = [{ role: 'user', content: 'turn-1-on-A' }];
  const call = (auth, msgs) => rpc('fetch', {
    url: 'https://claude-web.invalid/v1/messages',
    init: {
      method: 'POST',
      headers: { 'x-magpie-session': 'failback-session' },
      body: JSON.stringify({ model: 'claude-sonnet-5-6', system: 'LONG_SYSTEM_PROMPT', max_tokens: 200, messages: msgs }),
    },
    auth,
  });

  // 1. Turn 1 on Account A -> creates acc-A-conv-1 with full prompt.
  const r1 = await call(authA, messages);
  assert.equal(r1.status, 200);
  const a1 = JSON.parse(r1.body).content[0].text;
  assert.equal(creates, 1);
  assert.match(turns[0].body.prompt, /LONG_SYSTEM_PROMPT/);

  // 2. Turn 2 tries Account A -> transient 503; Magpie fails over to Account B -> creates acc-B-conv-2 with full prompt.
  messages.push({ role: 'assistant', content: a1 }, { role: 'user', content: 'turn-2-failover-to-B' });
  failAOnce = true;
  const r2FailA = await call(authA, messages);
  assert.equal(r2FailA.status, 503);
  const r2B = await call(authB, messages);
  assert.equal(r2B.status, 200);
  const b2 = JSON.parse(r2B.body).content[0].text;
  assert.equal(creates, 2);
  assert.equal(turns[1].session, 'acc-B');
  assert.match(turns[1].body.prompt, /LONG_SYSTEM_PROMPT/);

  // 3. Turn 3 fails back to Account A -> MUST reuse acc-A-conv-1 (parent=Turn 1 A) and append ONLY Turn 2 (B) + Turn 3!
  messages.push({ role: 'assistant', content: b2 }, { role: 'user', content: 'turn-3-back-on-A' });
  const r3A = await call(authA, messages);
  assert.equal(r3A.status, 200);
  const a3 = JSON.parse(r3A.body).content[0].text;
  assert.equal(creates, 2, 'returning to Account A must reuse acc-A-conv-1 without creating a new conversation');
  assert.equal(turns[2].session, 'acc-A');
  assert.equal(turns[2].path, turns[0].path);
  assert.equal(turns[2].body.parent_message_uuid, turns[0].body.turn_message_uuids.assistant_message_uuid);
  assert.equal(turns[2].body.prompt.includes('LONG_SYSTEM_PROMPT'), false, 'must not resend system prompt');
  assert.equal(turns[2].body.prompt.includes('turn-1-on-A'), false, 'must not resend Turn 1');
  assert.match(turns[2].body.prompt, /turn-2-failover-to-B/);
  assert.match(turns[2].body.prompt, new RegExp(b2));
  assert.match(turns[2].body.prompt, /turn-3-back-on-A/);

  // 4. Turn 4 switches back to Account B -> MUST reuse acc-B-conv-2 (parent=Turn 2 B) and append ONLY Turn 3 (A) + Turn 4!
  messages.push({ role: 'assistant', content: a3 }, { role: 'user', content: 'turn-4-back-on-B' });
  const r4B = await call(authB, messages);
  assert.equal(r4B.status, 200);
  assert.equal(creates, 2, 'returning to Account B must also reuse acc-B-conv-2');
  assert.equal(turns[3].session, 'acc-B');
  assert.equal(turns[3].path, turns[1].path);
  assert.equal(turns[3].body.parent_message_uuid, turns[1].body.turn_message_uuids.assistant_message_uuid);
  assert.equal(turns[3].body.prompt.includes('LONG_SYSTEM_PROMPT'), false);
  assert.equal(turns[3].body.prompt.includes('turn-2-failover-to-B'), false);
  assert.match(turns[3].body.prompt, /turn-3-back-on-A/);
  assert.match(turns[3].body.prompt, new RegExp(a3));
  assert.match(turns[3].body.prompt, /turn-4-back-on-B/);

  await stop();
  assert.equal(host.exitCode, 0);
});

test('image input declares image capability, uploads via /api/{org}/upload, and sends only delta images on follow-up', { timeout: 30_000 }, async t => {
  let uploads = 0;
  const seenFiles = [];
  const consumedFiles = new Set();
  const server = http.createServer((req, res) => {
    if (req.url === '/api/organizations') {
      return res.end(JSON.stringify([{ uuid: 'org-vis', analytics_subscription_plan: 'claude_free', capabilities: ['chat'] }]));
    }
    if (req.url === '/api/account') {
      return res.end(JSON.stringify({ email_address: 'vision@example.com' }));
    }
    if (req.url === '/api/organizations/org-vis/model_selector/chat') {
      return res.end(JSON.stringify({
        model_selector_config: [{
          id: 'chat',
          models: [
            {
              id: 'claude-sonnet-5-6',
              name: 'Sonnet 5.6',
              section: 'main',
              capabilities: { mm_images: true },
              thinking: { type: 'effort_and_mode', effort_options: [{ id: 'medium' }] },
            },
          ],
        }],
      }));
    }
    if (req.method === 'POST' && req.url === '/api/org-vis/upload') {
      req.resume();
      req.on('end', () => {
        res.end(JSON.stringify({ file_uuid: `vis-file-${++uploads}` }));
      });
      return;
    }
    if (req.method === 'DELETE') {
      res.writeHead(204);
      return res.end();
    }
    if (req.url.endsWith('/chat_conversations')) {
      return res.end('{"uuid":"conv-vis"}');
    }
    if (req.url.endsWith('/completion')) {
      let body = '';
      req.on('data', part => { body += part; });
      req.on('end', () => {
        const parsed = JSON.parse(body);
        const files = parsed.files ?? [];
        for (const f of files) {
          if (consumedFiles.has(f)) {
            res.writeHead(404, { 'content-type': 'application/json' });
            return res.end(JSON.stringify({ error: { type: 'not_found_error', message: "Couldn't open a file." } }));
          }
          consumedFiles.add(f);
        }
        seenFiles.push(files);
        res.setHeader('content-type', 'text/event-stream');
        res.end(`data: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'saw-' + seenFiles.length } })}\n\ndata: {"type":"message_stop"}\n\n`);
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
  const auth = { type: 'api', key: 'vision-acc' };

  const listed = await rpc('models', { auth, refresh: true });
  assert.equal(listed.ok, true);
  assert.equal(listed.details['claude-sonnet-5-6'].capabilities.input.image, true);
  assert.equal(listed.details['claude-sonnet-5-6'].capabilities.attachment, true);

  const png1 = Buffer.from('test-png-data-1').toString('base64');
  const png2 = Buffer.from('test-png-data-2').toString('base64');
  const messages = [
    {
      role: 'user',
      content: [
        { type: 'text', text: 'what is in image 1?' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png1 } },
      ],
    },
  ];
  const r1 = await rpc('fetch', {
    url: 'https://claude-web.invalid/v1/messages',
    init: { method: 'POST', headers: { 'x-magpie-session': 'vis-sess' }, body: JSON.stringify({ model: 'claude-sonnet-5-6', max_tokens: 100, messages }) },
    auth,
  });
  assert.equal(r1.status, 200);
  const a1 = JSON.parse(r1.body).content[0].text;

  // Turn 2: text-only follow-up must NOT re-upload image 1.
  messages.push({ role: 'assistant', content: a1 }, { role: 'user', content: 'thanks, any more details?' });
  const r2 = await rpc('fetch', {
    url: 'https://claude-web.invalid/v1/messages',
    init: { method: 'POST', headers: { 'x-magpie-session': 'vis-sess' }, body: JSON.stringify({ model: 'claude-sonnet-5-6', max_tokens: 100, messages }) },
    auth,
  });
  assert.equal(r2.status, 200);
  const a2 = JSON.parse(r2.body).content[0].text;

  // Turn 3: tool_result with image 2 uploads ONLY image 2.
  messages.push(
    { role: 'assistant', content: a2 },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: png2 } }] }] },
  );
  const r3 = await rpc('fetch', {
    url: 'https://claude-web.invalid/v1/messages',
    init: { method: 'POST', headers: { 'x-magpie-session': 'vis-sess' }, body: JSON.stringify({ model: 'claude-sonnet-5-6', max_tokens: 100, messages }) },
    auth,
  });
  assert.equal(r3.status, 200);

  assert.equal(uploads, 2);
  assert.deepEqual(seenFiles, [['vis-file-1'], [], ['vis-file-2']]);

  // Turn 4: dynamic tool list expansion changes context_key and rebuilds the conversation;
  // both historical images must be uploaded freshly (never reusing consumed file_uuids).
  messages.push({ role: 'assistant', content: JSON.parse(r3.body).content[0].text }, { role: 'user', content: 'summarize both images' });
  const r4 = await rpc('fetch', {
    url: 'https://claude-web.invalid/v1/messages',
    init: {
      method: 'POST',
      headers: { 'x-magpie-session': 'vis-sess' },
      body: JSON.stringify({
        model: 'claude-sonnet-5-6',
        max_tokens: 100,
        tools: [{ name: 'Read', input_schema: { type: 'object', properties: { path: { type: 'string' } } } }],
        messages,
      }),
    },
    auth,
  });
  assert.equal(r4.status, 200);
  assert.equal(uploads, 4);
  assert.deepEqual(seenFiles[3], ['vis-file-3', 'vis-file-4']);

  await stop();
  assert.equal(host.exitCode, 0);
});

test('on-demand web search declares searchTool=true, forwards web_search_v0, and returns Anthropic search blocks', { timeout: 30_000 }, async t => {
  const seenTools = [];
  const server = http.createServer((req, res) => {
    if (req.url === '/api/organizations') {
      return res.end(JSON.stringify([{ uuid: 'org-ws', analytics_subscription_plan: 'claude_free', capabilities: ['chat'] }]));
    }
    if (req.url === '/api/account') {
      return res.end(JSON.stringify({ email_address: 'search@example.com' }));
    }
    if (req.url === '/api/organizations/org-ws/model_selector/chat') {
      return res.end(JSON.stringify({
        model_selector_config: [{
          id: 'chat',
          models: [
            {
              id: 'claude-sonnet-5-6',
              name: 'Sonnet 5.6',
              section: 'main',
              capabilities: { mm_images: true, web_search: true },
              thinking: { type: 'effort_and_mode', effort_options: [{ id: 'medium' }] },
            },
          ],
        }],
      }));
    }
    if (req.method === 'DELETE') {
      res.writeHead(204);
      return res.end();
    }
    if (req.url.endsWith('/chat_conversations')) {
      return res.end('{"uuid":"conv-ws"}');
    }
    if (req.url.endsWith('/completion')) {
      let body = '';
      req.on('data', part => { body += part; });
      req.on('end', () => {
        const parsed = JSON.parse(body);
        seenTools.push(parsed.tools ?? []);
        res.setHeader('content-type', 'text/event-stream');
        if ((parsed.tools ?? []).some(x => x.type === 'web_search_v0')) {
          res.write('data: {"type":"content_block_start","content_block":{"type":"tool_use","id":"toolu_s1","name":"web_search","input":{"query":"magpie search"}}}\n\n');
          res.write('data: {"type":"content_block_stop"}\n\n');
          res.write('data: {"type":"content_block_start","content_block":{"type":"tool_result","tool_use_id":"toolu_s1","name":"web_search","content":[{"type":"knowledge","title":"Magpie Docs","url":"https://magpie.example/docs"}]}}\n\n');
          res.write('data: {"type":"content_block_stop"}\n\n');
          res.write('data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Found Magpie Docs."}}\n\n');
        } else {
          res.write('data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Plain reply."}}\n\n');
        }
        res.end('data: {"type":"message_stop"}\n\n');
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
  const auth = { type: 'api', key: 'search-acc' };

  const listed = await rpc('models', { auth, refresh: true });
  assert.equal(listed.ok, true);
  assert.equal(listed.details['claude-sonnet-5-6'].searchTool, true);

  // 1. Plain request keeps tools: [] (does not enable web search unnecessarily).
  const plainRes = await rpc('fetch', {
    url: 'https://claude-web.invalid/v1/messages',
    init: { method: 'POST', body: JSON.stringify({ model: 'claude-sonnet-5-6', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] }) },
    auth,
  });
  assert.equal(plainRes.status, 200);
  assert.deepEqual(seenTools[0], []);

  // 2. Request offering Anthropic web_search_20250305 enables web_search_v0 and translates search blocks.
  const searchRes = await rpc('fetch', {
    url: 'https://claude-web.invalid/v1/messages',
    init: {
      method: 'POST',
      headers: { 'x-magpie-session': 'ws-sess' },
      body: JSON.stringify({
        model: 'claude-sonnet-5-6',
        max_tokens: 200,
        tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 3 }],
        messages: [{ role: 'user', content: 'search magpie' }],
      }),
    },
    auth,
  });
  assert.equal(searchRes.status, 200);
  assert.deepEqual(seenTools[1], [{ type: 'web_search_v0', name: 'web_search' }]);
  const body = JSON.parse(searchRes.body);
  assert.equal(body.content[0].type, 'server_tool_use');
  assert.equal(body.content[1].type, 'web_search_tool_result');
  assert.equal(body.content[1].content[0].url, 'https://magpie.example/docs');
  assert.equal(body.content[2].text, 'Found Magpie Docs.');

  await stop();
  assert.equal(host.exitCode, 0);
});


test('x-session-affinity header binds session continuity and isolates sibling sessions and subagents', { timeout: 30_000 }, async t => {
  let created = 0;
  const seen = [];
  const server = http.createServer((req, res) => {
    if (req.url === '/api/organizations') {
      return res.end(JSON.stringify([{ uuid: 'org-aff', analytics_subscription_plan: 'claude_free', capabilities: ['chat'] }]));
    }
    if (req.method === 'DELETE') {
      res.writeHead(204);
      return res.end();
    }
    if (req.url.endsWith('/chat_conversations')) {
      return res.end(JSON.stringify({ uuid: `conv-aff-${++created}` }));
    }
    if (req.url.endsWith('/completion')) {
      let body = '';
      req.on('data', part => { body += part; });
      req.on('end', () => {
        const parsed = JSON.parse(body);
        const conv = req.url.split('/').at(-2);
        seen.push({ conv, prompt: parsed.prompt });
        res.setHeader('content-type', 'text/event-stream');
        res.end(`data: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'reply-' + seen.length } })}\n\ndata: {"type":"message_stop"}\n\n`);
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
  const auth = { type: 'api', key: 'aff-acc' };

  // Turn 1 on affinity session A.
  const r1 = await rpc('fetch', {
    url: 'https://claude-web.invalid/v1/messages',
    init: { method: 'POST', headers: { 'x-session-affinity': 'aff-a' }, body: JSON.stringify({ model: 'claude-sonnet-5-6', max_tokens: 100, messages: [{ role: 'user', content: 'turn 1' }] }) },
    auth,
  });
  assert.equal(r1.status, 200);
  const a1 = JSON.parse(r1.body).content[0].text;

  // Interleaved turn on affinity session B with identical first message must get its own conversation.
  const rB = await rpc('fetch', {
    url: 'https://claude-web.invalid/v1/messages',
    init: { method: 'POST', headers: { 'x-session-affinity': 'aff-b' }, body: JSON.stringify({ model: 'claude-sonnet-5-6', max_tokens: 100, messages: [{ role: 'user', content: 'turn 1' }] }) },
    auth,
  });
  assert.equal(rB.status, 200);

  // Subagent under affinity session A must also get its own isolated conversation.
  const rSub = await rpc('fetch', {
    url: 'https://claude-web.invalid/v1/messages',
    init: { method: 'POST', headers: { 'x-session-affinity': 'aff-a', 'x-magpie-subagent': 'child-1' }, body: JSON.stringify({ model: 'claude-sonnet-5-6', max_tokens: 100, messages: [{ role: 'user', content: 'subagent task' }] }) },
    auth,
  });
  assert.equal(rSub.status, 200);

  // Turn 2 on affinity session A resumes conv-aff-1 with delta prompt only.
  const r2 = await rpc('fetch', {
    url: 'https://claude-web.invalid/v1/messages',
    init: {
      method: 'POST',
      headers: { 'x-session-affinity': 'aff-a' },
      body: JSON.stringify({
        model: 'claude-sonnet-5-6',
        max_tokens: 100,
        messages: [
          { role: 'user', content: 'turn 1' },
          { role: 'assistant', content: a1 },
          { role: 'user', content: 'turn 2 delta' },
        ],
      }),
    },
    auth,
  });
  assert.equal(r2.status, 200);

  assert.equal(created, 3);
  assert.equal(seen[0].conv, 'conv-aff-1');
  assert.equal(seen[1].conv, 'conv-aff-2');
  assert.equal(seen[2].conv, 'conv-aff-3');
  assert.equal(seen[3].conv, 'conv-aff-1');
  assert.equal(seen[3].prompt, 'turn 2 delta');

  await stop();
  assert.equal(host.exitCode, 0);
});
