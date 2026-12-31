import { Bridge, BackendError } from './bridge.mjs';
import { UsageCacheStore } from './cache.mjs';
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
    if (options.releaseMirror !== undefined && typeof options.releaseMirror !== 'string') {
      throw new Error('releaseMirror must be a URL prefix string');
    }
    if (options.persistUsageCache !== undefined && typeof options.persistUsageCache !== 'boolean') {
      throw new Error('persistUsageCache must be a boolean');
    }
    if (options.cacheDir !== undefined && (typeof options.cacheDir !== 'string' || !options.cacheDir.trim())) {
      throw new Error('cacheDir must be a nonempty path string');
    }

    const icon = `data:image/png;base64,${(await readFile(new URL('../assets/icon-small.png', import.meta.url))).toString('base64')}`;
    const bridge = new Bridge({
      releaseMirror: options.releaseMirror,
      releaseBaseUrl: options.releaseBaseUrl,
      cacheDir: options.cacheDir,
    });
    const usageStore = new UsageCacheStore({
      cacheDir: options.cacheDir,
      persist: options.persistUsageCache !== false,
    });

    // Track the active backend conversation per session/account/proxy.
    // Reuse when unchanged; transparently allocate a fresh conversation on switch or 409.
    const bindings = new Map();
    const digest = value => createHash('sha256').update(value).digest('hex');
    const sessionOwner = key => {
      const cookie = key.trim();
      const session = cookie.includes('=') ? cookie.split(';').map(x => x.trim()).find(x => x.startsWith('sessionKey='))?.slice(11) : cookie;
      return digest(session ?? cookie);
    };

    const command = (method, auth, extra = {}) => {
      if (auth?.type !== 'api' || typeof auth.key !== 'string') throw new BackendError('Sign in with a Claude sessionKey or Cookie', 401);
      // The Go transport does not use the host's Bun fetch proxy routing.
      return { method, auth: { key: auth.key }, origin, proxy: options.proxy ?? 'direct', ...extra };
    };

    const probeCatalog = async (auth, { fresh = false, signal } = {}) => {
      if (auth?.type !== 'api' || typeof auth.key !== 'string' || !auth.key.trim()) {
        throw new BackendError('Sign in with a Claude sessionKey or Cookie', 401);
      }
      const owner = sessionOwner(auth.key);
      try {
        const cat = await bridge.call(command('catalog', auth, { fresh: Boolean(fresh) }), signal);
        const email = typeof cat?.email === 'string' ? cat.email.trim() : '';
        const plan = typeof cat?.plan === 'string' && cat.plan ? cat.plan : 'Claude Web';
        const tier = typeof cat?.tier === 'string' && cat.tier ? cat.tier : 'unknown';
        const models = Array.isArray(cat?.models) ? cat.models : [];
        usageStore.recordPlan(owner, plan, tier);
        return { email, plan, tier, models };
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
        methods: [{
          type: 'api',
          label: 'Claude sessionKey or full Cookie',
          prompts: [{
            type: 'password',
            key: 'cookie',
            message: 'Claude sessionKey or full Cookie',
            placeholder: 'sk-ant-sid… or sessionKey=…; …',
            validate(value) {
              const s = typeof value === 'string' ? value.trim() : '';
              if (!s) return 'Provide a Claude sessionKey or full Cookie';
              if (/[\r\n]/.test(s)) return 'Cookie must be a single line';
              return undefined;
            },
          }],
          async authorize(inputs = {}, ctx = {}) {
            const key = typeof inputs?.cookie === 'string' ? inputs.cookie.trim() : '';
            if (!key) return { type: 'failed', error: 'Provide a Claude sessionKey or full Cookie' };
            if (/[\r\n]/.test(key)) return { type: 'failed', error: 'Cookie must be a single line' };
            try {
              const cat = await probeCatalog({ type: 'api', key }, { fresh: true, signal: ctx?.signal });
              const metadata = {};
              if (cat.email) metadata.email = cat.email;
              if (cat.plan) metadata.plan = cat.plan;
              return { type: 'success', key, metadata };
            } catch (error) {
              return { type: 'failed', error: error instanceof Error ? error.message : 'Claude credential verification failed' };
            }
          },
        }],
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
                const authOwner = typeof auth?.key === 'string' && auth.key.trim() ? sessionOwner(auth.key) : '';
                if (authOwner) {
                  p.onMessageLimit = limit => usageStore.recordQuota(authOwner, limit);
                }
                const cmd = command('complete', auth, { completion: p.completion });
                const id = p.completion.conversation_id;
                let backendId = id;
                let owner;
                if (id) {
                  const now = Date.now();
                  for (const [key, value] of bindings) if (now - value.used >= 30 * 60_000) bindings.delete(key);
                  owner = authOwner || sessionOwner(auth.key);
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
          const quotaWindows = usageStore.buildQuotaWindows(owner);
          try {
            const cat = await probeCatalog(auth, { fresh: true, signal });
            return {
              plan: cat.plan,
              ...(cat.email ? { user: cat.email } : {}),
              windows: [
                ...quotaWindows,
                { name: 'Credential', aside: true, display: `Valid (${cat.models.length} models)` },
              ],
              signIn: 'renewed',
            };
          } catch (error) {
            if (signal?.aborted) throw signal.reason ?? error;
            const status = error?.status;
            const plan = usageStore.getPlan(owner);
            if (status === 401 || status === 403) {
              return {
                plan,
                error: `Sign-in has expired or been refused (HTTP ${status}); please sign in again`,
                signIn: 'expired',
              };
            }
            if (status === 429) {
              const wait = error.retryAfter ? ` (retry after ${error.retryAfter}s)` : '';
              return {
                plan,
                ...(quotaWindows.length ? { windows: quotaWindows } : {}),
                error: `Claude account is rate limited (HTTP 429)${wait}`,
                signIn: 'kept',
              };
            }
            return {
              plan,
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
          const cat = await probeCatalog(auth, { fresh: Boolean(refresh), signal });
          return Object.fromEntries(cat.models.map(m => [m.id, {
            id: m.id,
            name: m.name || m.id,
            api: { id: m.id, url: 'https://claude-web.invalid/v1', npm: '@ai-sdk/anthropic' },
            // These are adapter planning limits, not claims about the subscription's limits.
            limit: { context: options.contextLimit ?? 200_000, output: options.outputLimit ?? 8192 },
            capabilities: { reasoning: false, toolcall: true, attachment: false, input: { text: true, image: false }, output: { text: true } },
          }]));
        },
      },
    };
  },
};
