import { Bridge, BackendError } from './bridge.mjs';
import { prepare, response, errorBody } from './protocol.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';

const PROVIDER = 'claude-web';
const ORIGIN = 'https://claude.ai';

// Only this object is exported: Magpie interprets exported functions as plugin entry points.
export default {
  id: 'magpie-claudeweb2api',
  async server(input, options = {}) {
    if (!options || typeof options !== 'object' || Array.isArray(options)) throw new Error('Plugin options must be an object');
    if (options.proxy !== undefined && typeof options.proxy !== 'string') throw new Error('proxy must be a URL string or "direct"');
    const origin = options.origin ?? ORIGIN;
    const upstream = new URL(origin);
    if (upstream.username || upstream.password || upstream.search || upstream.hash || !['', '/'].includes(upstream.pathname) ||
        (upstream.protocol !== 'https:' && !(upstream.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(upstream.hostname)))) {
      throw new Error('origin must be an HTTPS origin (HTTP is allowed only on loopback for local tests)');
    }
    for (const name of ['contextLimit', 'outputLimit']) {
      if (options[name] !== undefined && (!Number.isSafeInteger(options[name]) || options[name] < 1)) throw new Error(`${name} must be a positive integer`);
    }
    for (const name of ['locale', 'timezone']) {
      if (options[name] !== undefined && (typeof options[name] !== 'string' || !options[name].trim())) throw new Error(`${name} must be a nonempty string`);
    }
    const icon = `data:image/png;base64,${(await readFile(new URL('../assets/icon-small.png', import.meta.url))).toString('base64')}`;
    const bridge = new Bridge();
    // Track the active backend conversation per session/account/proxy.
    // Reuse when unchanged; transparently allocate a fresh conversation on switch or 409.
    const bindings = new Map();
    // Track per-account probe slots so manual refreshes bypass the Go backend's 60s model cache
    // while sharing the same sessionKey guard and sending an identical trimmed Cookie upstream.
    const probeSlots = new Map();
    // Keep each account's latest passively captured message_limit windows (5h / 7d) in memory.
    const quotaSnapshots = new Map();
    const parseResetMs = value => {
      if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value < 1e11 ? value * 1000 : value;
      if (typeof value === 'string' && value.trim()) {
        const ms = Date.parse(value);
        if (Number.isFinite(ms)) return ms;
      }
      return null;
    };
    const parseMessageLimit = limit => {
      if (!limit || typeof limit !== 'object') return null;
      const windows = {};
      if (limit.windows && typeof limit.windows === 'object') {
        for (const [key, entry] of Object.entries(limit.windows)) {
          if (!entry || typeof entry !== 'object') continue;
          const used = typeof entry.utilization === 'number' && Number.isFinite(entry.utilization)
            ? Math.max(0, Math.round(entry.utilization * 1000) / 10)
            : null;
          const resetsAt = parseResetMs(entry.resets_at ?? entry.resetsAt);
          if (used === null && resetsAt === null) continue;
          windows[key] = {
            status: typeof entry.status === 'string' ? entry.status : '',
            used,
            resetsAt,
          };
        }
      }
      if (!windows['5h'] && limit.resolved?.limit && typeof limit.resolved.limit === 'object') {
        const resolved = limit.resolved.limit;
        const used = typeof resolved.percent === 'number' && Number.isFinite(resolved.percent)
          ? Math.max(0, Math.round(resolved.percent * 10) / 10)
          : null;
        const resetsAt = parseResetMs(resolved.resets_at ?? resolved.resetsAt);
        if (used !== null || resetsAt !== null) {
          windows['5h'] = {
            status: typeof limit.type === 'string' ? limit.type : '',
            used,
            resetsAt,
          };
        }
      }
      if (!Object.keys(windows).length) return null;
      return { type: typeof limit.type === 'string' ? limit.type : '', windows, capturedAt: Date.now() };
    };
    const recordQuota = (owner, limit) => {
      const parsed = parseMessageLimit(limit);
      if (!parsed) return;
      if (quotaSnapshots.has(owner)) quotaSnapshots.delete(owner);
      quotaSnapshots.set(owner, parsed);
      while (quotaSnapshots.size > 256) {
        const oldest = quotaSnapshots.keys().next().value;
        quotaSnapshots.delete(oldest);
      }
    };
    const buildQuotaWindows = owner => {
      const snap = quotaSnapshots.get(owner);
      if (!snap) return [];
      const now = Date.now();
      const out = [];
      for (const [key, name, span] of [['5h', '5h', 5 * 3600], ['7d', '7d', 7 * 86400]]) {
        const entry = snap.windows[key];
        if (!entry) continue;
        if (entry.resetsAt !== null && now >= entry.resetsAt) {
          out.push({ name, used: 0, span, display: '0% (reset)' });
          continue;
        }
        const win = { name, span };
        if (entry.used !== null) win.used = entry.used;
        if (entry.resetsAt !== null) win.resetsAt = entry.resetsAt;
        out.push(win);
      }
      return out;
    };
    const digest = value => createHash('sha256').update(value).digest('hex');
    const sessionOwner = key => {
      const cookie = key.trim();
      const session = cookie.includes('=') ? cookie.split(';').map(x => x.trim()).find(x => x.startsWith('sessionKey='))?.slice(11) : cookie;
      return digest(session ?? cookie);
    };
    // Check the bundled executable on loading, even before the first account signs in.
    await bridge.start();
    const command = (method, auth, extra = {}) => {
      if (auth?.type !== 'api' || typeof auth.key !== 'string') throw new BackendError('Sign in with a Claude sessionKey or Cookie', 401);
      // The Go transport does not use the host's Bun fetch proxy routing.
      return { method, auth: { key: auth.key }, origin, proxy: options.proxy ?? 'direct', ...extra };
    };
    const probeModels = async (auth, { fresh = false, signal } = {}) => {
      if (auth?.type !== 'api' || typeof auth.key !== 'string' || !auth.key.trim()) {
        throw new BackendError('Sign in with a Claude sessionKey or Cookie', 401);
      }
      const now = Date.now();
      for (const [k, entry] of probeSlots) if (now - entry.used >= 30 * 60_000) probeSlots.delete(k);
      const proxy = options.proxy ?? 'direct';
      const bucketKey = `${sessionOwner(auth.key)}\0${proxy}`;
      let entry = probeSlots.get(bucketKey);
      if (!entry) {
        entry = { used: now, slots: new Map() };
        probeSlots.set(bucketKey, entry);
      }
      entry.used = now;
      let slot = 0;
      if (fresh) {
        let picked = -1;
        for (let s = 0; s <= 8; s++) {
          if (now - (entry.slots.get(s) ?? 0) >= 60_000) { picked = s; break; }
        }
        if (picked >= 0) {
          slot = picked;
        } else {
          let oldestAt = Infinity;
          for (const [s, at] of entry.slots) {
            if (at < oldestAt) { oldestAt = at; slot = s; }
          }
        }
      }
      let probeKey = slot === 0 ? auth.key : auth.key.trim() + ' '.repeat(slot);
      if (slot > 0 && probeKey === auth.key) probeKey += ' ';
      const probeAuth = slot === 0 ? auth : { ...auth, key: probeKey };
      try {
        const ids = await bridge.call(command('models', probeAuth), signal);
        entry.slots.set(slot, Date.now());
        return ids;
      } catch (error) {
        if (error instanceof BackendError && error.status === 403) error.signIn = 'expired';
        throw error;
      }
    };
    return {
      'chat.headers': async ({ sessionID, model }, output) => {
        if (model?.providerID === PROVIDER && typeof sessionID === 'string' && sessionID) output.headers['x-claudeweb-conversation'] = digest(sessionID);
      },
      config: async cfg => {
        cfg.provider ??= {};
        cfg.provider[PROVIDER] ??= { name: 'Claude Web', npm: '@ai-sdk/anthropic', api: 'https://claude-web.invalid/v1', models: {} };
      },
      auth: {
        provider: PROVIDER,
        icon,
        maxConcurrency: 1,
        methods: [{ type: 'api', label: 'Claude sessionKey or full Cookie', placeholder: 'sk-ant-sid… or sessionKey=…; …' }],
        async loader(getAuth) {
          return {
            baseURL: 'https://claude-web.invalid/v1',
            // Never send the saved Cookie in gateway header fields.
            apiKey: 'managed-locally',
            async fetch(url, init = {}) {
              let source;
              try {
                if (new URL(url).pathname !== '/v1/messages' || (init.method ?? 'POST').toUpperCase() !== 'POST') throw new BackendError('This provider serves Anthropic Messages only', 400);
                const p = prepare(init.body, options);
                const headers = new Headers(init.headers);
                const named = ['x-claudeweb-conversation', 'x-magpie-session', 'x-session-id', 'x-opencode-session', 'session_id'].map(name => headers.get(name)).find(Boolean);
                if (!p.completion.conversation_id && named) p.completion.conversation_id = digest(named);
                const auth = await getAuth();
                const authOwner = typeof auth?.key === 'string' ? sessionOwner(auth.key) : '';
                if (authOwner) {
                  p.onMessageLimit = limit => recordQuota(authOwner, limit);
                }
                const cmd = command('complete', auth, { completion: p.completion });
                const id = p.completion.conversation_id;
                let backendId = id;
                let owner;
                if (id) {
                  const now = Date.now();
                  for (const [key, value] of bindings) if (now - value.used >= 30 * 60_000) bindings.delete(key);
                  owner = sessionOwner(auth.key);
                  const prior = bindings.get(id);
                  if (!prior && bindings.size >= 1024) throw new BackendError('Conversation binding capacity is busy; wait for idle sessions to expire', 429, '60');
                  // Reuse the active backend conversation for the same account & proxy;
                  // start a fresh backend conversation on account/proxy switch instead of returning 409.
                  backendId = !prior ? id : (prior.owner === owner && prior.proxy === cmd.proxy ? prior.backendId : randomUUID());
                  bindings.set(id, { owner, proxy: cmd.proxy, backendId, used: now });
                }
                const openTurn = async (conversationId, turnKey) => {
                  const turnCmd = { ...cmd, completion: { ...p.completion, conversation_id: conversationId, turn_key: turnKey } };
                  const upstreamSource = await bridge.open(turnCmd, init.signal);
                  let closed = false, receivedHead = false;
                  const close = () => {
                    if (closed) return;
                    closed = true;
                    upstreamSource.close();
                    if (conversationId && receivedHead && !p.keepConversation) {
                      // A fast upstream may already have committed before the
                      // local parser stops. Discard also covers that late race.
                      void bridge.call({ ...turnCmd, method: 'discard', completion: { conversation_id: conversationId, turn_key: turnKey } }).catch(() => {});
                    }
                  };
                  const wrapped = { next: () => upstreamSource.next(), close, return: () => upstreamSource.return(), [Symbol.asyncIterator]() { return this; } };
                  try {
                    const first = await wrapped.next();
                    if (first.done || first.value.event !== 'head') throw new BackendError('Backend returned no response headers');
                    receivedHead = true;
                    return wrapped;
                  } catch (error) {
                    wrapped.close();
                    throw error;
                  }
                };
                try {
                  source = await openTurn(backendId, p.completion.turn_key);
                } catch (error) {
                  // On 409 (e.g. duplicate turn retry), transparently recreate a fresh backend conversation once.
                  if (!id || error?.status !== 409 || init.signal?.aborted) throw error;
                  backendId = randomUUID();
                  bindings.set(id, { owner, proxy: cmd.proxy, backendId, used: Date.now() });
                  source = await openTurn(backendId, randomUUID());
                }
                return await response(source, p, init.signal);
              } catch (error) {
                source?.close();
                if (init.signal?.aborted) throw init.signal.reason ?? error;
                const headers = { 'cache-control': 'no-store' };
                if (error.retryAfter) headers['retry-after'] = error.retryAfter;
                if (error.signIn === 'expired') headers['x-magpie-sign-in'] = 'expired';
                return Response.json(errorBody(error), { status: error.status ?? 502, headers });
              }
            },
          };
        },
        async usage(getAuth, _provider, { signal } = {}) {
          const auth = await getAuth();
          if (auth?.type !== 'api' || typeof auth.key !== 'string' || !auth.key.trim()) {
            return { plan: 'Claude Web', error: 'Sign in with a Claude sessionKey or Cookie', signIn: 'expired' };
          }
          const owner = sessionOwner(auth.key);
          const quotaWindows = buildQuotaWindows(owner);
          try {
            const ids = await probeModels(auth, { fresh: true, signal });
            return {
              plan: 'Claude Web',
              windows: [
                ...quotaWindows,
                { name: 'Credential', aside: true, display: `Valid (${ids.length} models)` },
              ],
              signIn: 'renewed',
            };
          } catch (error) {
            if (signal?.aborted) throw signal.reason ?? error;
            const status = error?.status;
            if (status === 401 || status === 403) {
              return {
                plan: 'Claude Web',
                error: `Sign-in has expired or been refused (HTTP ${status}); please sign in again`,
                signIn: 'expired',
              };
            }
            if (status === 429) {
              const wait = error.retryAfter ? ` (retry after ${error.retryAfter}s)` : '';
              return {
                plan: 'Claude Web',
                ...(quotaWindows.length ? { windows: quotaWindows } : {}),
                error: `Claude account is rate limited (HTTP 429)${wait}`,
                signIn: 'kept',
              };
            }
            return {
              plan: 'Claude Web',
              ...(quotaWindows.length ? { windows: quotaWindows } : {}),
              error: error instanceof BackendError ? error.message : 'Credential check failed',
              signIn: 'kept',
            };
          }
        },
      },
      provider: {
        id: PROVIDER,
        async models(provider, { auth, signal, refresh } = {}) {
          if (!auth) return provider.models;
          const ids = await probeModels(auth, { fresh: Boolean(refresh), signal });
          return Object.fromEntries(ids.map(id => [id, {
            id, name: id, api: { id, url: 'https://claude-web.invalid/v1', npm: '@ai-sdk/anthropic' },
            // These are adapter planning limits, not claims about the subscription's limits.
            limit: { context: options.contextLimit ?? 200_000, output: options.outputLimit ?? 8192 },
            capabilities: { reasoning: false, toolcall: true, attachment: false, input: { text: true, image: false }, output: { text: true } },
          }]));
        },
      },
    };
  },
};
