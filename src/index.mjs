import { Bridge, BackendError } from './bridge.mjs';
import { UsageCacheStore } from './cache.mjs';
import { prepare, response, errorBody, historyPrefixHash, assistantHistoryHash } from './protocol.mjs';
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
    if (options.effort !== undefined && (typeof options.effort !== 'string' || !['low', 'medium', 'high', 'xhigh', 'max'].includes(options.effort.trim().toLowerCase()))) {
      throw new Error('effort must be one of low, medium, high, xhigh, max');
    }
    if (options.releaseMirror !== undefined && typeof options.releaseMirror !== 'string') {
      throw new Error('releaseMirror must be a URL prefix string');
    }
    if (options.persistUsageCache !== undefined && typeof options.persistUsageCache !== 'boolean') {
      throw new Error('persistUsageCache must be a boolean');
    }
    if (options.webSearch !== undefined && typeof options.webSearch !== 'boolean') {
      throw new Error('webSearch must be a boolean');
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

    const isLoopbackOrigin = ['localhost', '127.0.0.1', '[::1]'].includes(upstream.hostname);
    const redactText = value => String(value ?? '')
      .replace(/:\/\/[^\s/@]+@/g, '://***@')
      .replace(/(sessionKey\s*=\s*)[^;\s,"']+/gi, '$1[REDACTED]')
      .replace(/sk-ant-[A-Za-z0-9_-]+/g, 'sk-ant-[REDACTED]');
    const redactProxy = proxy => (!proxy || proxy === 'direct' ? 'direct' : redactText(proxy));
    const log = (level, message) => {
      try {
        const res = input?.client?.app?.log?.({
          body: { service: PROVIDER, level, message: redactText(message) },
        });
        if (res && typeof res.catch === 'function') res.catch(() => {});
      } catch {
        // Logging must never break request execution.
      }
    };
    const logFailure = (action, proxy, error) => {
      const status = typeof error?.status === 'number' ? error.status : 502;
      const detail = error instanceof Error ? error.message : String(error ?? 'unknown error');
      const level = status >= 500 ? 'error' : 'warn';
      log(level, `${action} failed (HTTP ${status}, proxy=${redactProxy(proxy)}): ${detail}`);
    };

    const resolveProxy = async () => {
      const configured = typeof options.proxy === 'string' ? options.proxy.trim() : '';
      if (configured) return configured;
      if (typeof input?.magpie?.proxy === 'function') {
        try {
          const resolved = await input.magpie.proxy(origin);
          if (typeof resolved === 'string' && resolved.trim()) return resolved.trim();
          return 'direct';
        } catch (error) {
          log('warn', `magpie.proxy lookup failed: ${error instanceof Error ? error.message : String(error)}`);
          return 'direct';
        }
      }
      if (!isLoopbackOrigin) {
        const envProxy = upstream.protocol === 'http:'
          ? (process.env.MAGPIE_HTTP_PROXY || process.env.MAGPIE_http_proxy || process.env.MAGPIE_ALL_PROXY || process.env.MAGPIE_all_proxy || '')
          : (process.env.MAGPIE_HTTPS_PROXY || process.env.MAGPIE_https_proxy || process.env.MAGPIE_ALL_PROXY || process.env.MAGPIE_all_proxy || '');
        if (envProxy.trim()) return envProxy.trim();
      }
      return 'direct';
    };

    const command = async (method, auth, extra = {}) => {
      if (auth?.type !== 'api' || typeof auth.key !== 'string') throw new BackendError('Sign in with a Claude sessionKey or Cookie', 401);
      const proxy = await resolveProxy();
      return { method, auth: { key: auth.key }, origin, proxy, ...extra };
    };

    const probeCatalog = async (auth, { fresh = false, signal, action = 'catalog' } = {}) => {
      if (auth?.type !== 'api' || typeof auth.key !== 'string' || !auth.key.trim()) {
        throw new BackendError('Sign in with a Claude sessionKey or Cookie', 401);
      }
      const owner = sessionOwner(auth.key);
      const cmd = await command('catalog', auth, { fresh: Boolean(fresh) });
      try {
        const cat = await bridge.call(cmd, signal);
        const email = typeof cat?.email === 'string' ? cat.email.trim() : '';
        const plan = typeof cat?.plan === 'string' && cat.plan ? cat.plan : 'Claude Web';
        const tier = typeof cat?.tier === 'string' && cat.tier ? cat.tier : 'unknown';
        const models = Array.isArray(cat?.models) ? cat.models : [];
        usageStore.recordPlan(owner, plan, tier);
        return { email, plan, tier, models };
      } catch (error) {
        if (!signal?.aborted) logFailure(action, cmd.proxy, error);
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
              const cat = await probeCatalog({ type: 'api', key }, { fresh: true, signal: ctx?.signal, action: 'sign-in' });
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
              let resolvedProxy = 'direct';
              try {
                if (new URL(url).pathname !== '/v1/messages' || (init.method ?? 'POST').toUpperCase() !== 'POST') throw new BackendError('This provider serves Anthropic Messages only', 400);
                const headers = new Headers(init.headers);
                const headerEffort = headers.get('x-magpie-effort') ?? '';
                const p = prepare(init.body, options, { headerEffort });
                const named = [
                  'x-claudeweb-conversation',
                  'x-magpie-session',
                  'x-session-affinity',
                  'x-session-id',
                  'x-opencode-session',
                  'session_id',
                  'session-id',
                  'x-claude-code-session-id',
                  'x-conversation-id',
                ].map(name => headers.get(name)?.trim()).find(Boolean);
                const subagent = headers.get('x-magpie-subagent')?.trim() ?? '';
                if (!p.completion.conversation_id && named) {
                  p.completion.conversation_id = digest(subagent ? `${named}\0subagent\0${subagent}` : named);
                }
                const auth = await getAuth();
                const authOwner = typeof auth?.key === 'string' && auth.key.trim() ? sessionOwner(auth.key) : '';
                if (authOwner) {
                  p.onMessageLimit = limit => usageStore.recordQuota(authOwner, limit);
                }
                const cmd = await command('complete', auth, { completion: p.completion });
                resolvedProxy = cmd.proxy;
                const owner = authOwner || sessionOwner(auth.key);
                // Even when clients omit session headers, derive a stable implicit
                // session key from (model, contextKey, firstMessageHash) so multi-turn
                // histories (including A -> B -> A account failback) reuse the active
                // Claude web conversation & cache per (session, account, proxy).
                let id = p.completion.conversation_id;
                if (!id && p.completion.history.length > 0) {
                  id = digest(['implicit', p.completion.model, p.completion.context_key, p.completion.history[0]].join('\0'));
                  p.completion.conversation_id = id;
                }
                let backendId = id;
                let matchedBaseLen = 0;
                let binding;
                if (id) {
                  const now = Date.now();
                  for (const [key, value] of bindings) if (now - value.used >= 30 * 60_000) bindings.delete(key);
                  // Key per (session, account, proxy) so temporary failover A -> B does not
                  // clobber A's binding; when traffic returns B -> A, A resumes its original
                  // conversation and appends only the intervening B turns + new turn as a delta.
                  const bindingKey = `${id}\0${owner}\0${cmd.proxy}`;
                  const prior = bindings.get(bindingKey);
                  if (!prior && bindings.size >= 2048) throw new BackendError('Conversation binding capacity is busy; wait for idle sessions to expire', 429, '60');
                  const sameContext = prior && prior.model === p.completion.model && prior.contextKey === p.completion.context_key;
                  backendId = prior ? prior.backendId : id;
                  let activeTurns = sameContext && Array.isArray(prior.turns) ? prior.turns : [];
                  let toolNonce = sameContext && prior.toolNonce ? prior.toolNonce : p.toolNonce;

                  if (sameContext && activeTurns.length > 0 && p.completion.request_key !== prior.lastRequestKey) {
                    p.setToolNonce(toolNonce);
                    let matched = null;
                    for (let i = activeTurns.length - 1; i >= 0; i--) {
                      const turn = activeTurns[i];
                      if (
                        p.completion.history.length > turn.reqLen + 1 &&
                        p.completion.history[turn.reqLen] === turn.assistantHash &&
                        historyPrefixHash(p.completion.history, turn.reqLen) === turn.reqHash
                      ) {
                        matched = turn;
                        break;
                      }
                    }
                    if (matched) {
                      const delta = p.formatDelta(matched.reqLen + 1);
                      if (delta) {
                        matchedBaseLen = matched.reqLen;
                        p.completion.base_history_length = matched.reqLen;
                        p.completion.delta_prompt = delta;
                        const dImgs = p.deltaImages(matched.reqLen + 1);
                        if (dImgs.length) p.completion.delta_images = dImgs;
                      }
                    } else {
                      // History diverged or assistant output was edited: force fresh
                      // conversation with full prompt instead of duplicating context.
                      p.completion.base_history_length = -1;
                      activeTurns = [];
                      toolNonce = randomUUID().replaceAll('-', '');
                      p.setToolNonce(toolNonce);
                    }
                  } else {
                    p.setToolNonce(toolNonce);
                  }

                  binding = {
                    owner,
                    proxy: cmd.proxy,
                    backendId,
                    model: p.completion.model,
                    contextKey: p.completion.context_key,
                    toolNonce,
                    turns: activeTurns,
                    lastRequestKey: sameContext ? (prior.lastRequestKey ?? '') : '',
                    used: now,
                  };
                  bindings.set(bindingKey, binding);

                  const reqLen = p.completion.history.length;
                  const reqHash = historyPrefixHash(p.completion.history, reqLen);
                  p.onAssistantCompleted = assistantBlocks => {
                    const assistantHash = assistantHistoryHash(assistantBlocks);
                    const kept = binding.turns.filter(t => (matchedBaseLen > 0 ? t.reqLen <= matchedBaseLen : true) && t.reqLen < reqLen);
                    kept.push({ reqLen, reqHash, assistantHash });
                    binding.turns = kept.length > 64 ? kept.slice(-64) : kept;
                    binding.lastRequestKey = p.completion.request_key;
                    binding.used = Date.now();
                  };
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
                  matchedBaseLen = 0;
                  p.completion.base_history_length = 0;
                  delete p.completion.delta_prompt;
                  delete p.completion.delta_images;
                  if (binding) {
                    binding.backendId = backendId;
                    binding.turns = [];
                    binding.lastRequestKey = '';
                    binding.used = Date.now();
                  }
                  source = await openTurn(backendId, randomUUID());
                }
                return await response(source, p, init.signal);
              } catch (error) {
                source?.close();
                if (init.signal?.aborted) throw init.signal.reason ?? error;
                logFailure('request', resolvedProxy, error);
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
            const cat = await probeCatalog(auth, { fresh: true, signal, action: 'usage' });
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
            const detail = error instanceof BackendError && error.message ? error.message : '';
            if (status === 401 || status === 403) {
              const reason = detail
                ? (detail.includes(String(status)) ? detail : `HTTP ${status}: ${detail}`)
                : `HTTP ${status}`;
              return {
                plan,
                error: `Sign-in has expired or been refused (${reason}); please sign in again`,
                signIn: 'expired',
              };
            }
            if (status === 429) {
              const wait = error.retryAfter ? ` (retry after ${error.retryAfter}s)` : '';
              const extra = detail && !detail.startsWith('Claude web returned HTTP 429') ? `: ${detail}` : (detail.includes('(') ? ` ${detail.slice(detail.indexOf('('))}` : '');
              return {
                plan,
                ...(quotaWindows.length ? { windows: quotaWindows } : {}),
                error: `Claude account is rate limited (HTTP 429)${wait}${extra}`,
                signIn: 'kept',
              };
            }
            return {
              plan,
              ...(quotaWindows.length ? { windows: quotaWindows } : {}),
              error: detail || 'Credential check failed',
              signIn: 'kept',
            };
          }
        },
      },
      provider: {
        id: PROVIDER,
        async models(provider, { auth, signal, refresh } = {}) {
          if (!auth) return provider.models;
          const cat = await probeCatalog(auth, { fresh: Boolean(refresh), signal, action: 'models' });
          return Object.fromEntries(cat.models.map(m => {
            const efforts = Array.isArray(m.efforts) ? m.efforts.filter(level => typeof level === 'string' && level) : [];
            const reasoning = Boolean(m.supportsThinking || efforts.length > 0);
            const supportsImage = Boolean(m.supportsImages);
            const supportsWebSearch = Boolean(m.supportsWebSearch);
            const variants = Object.fromEntries(efforts.map(level => [level, {}]));
            return [m.id, {
              id: m.id,
              name: m.name || m.id,
              api: { id: m.id, url: 'https://claude-web.invalid/v1', npm: '@ai-sdk/anthropic' },
              // These are adapter planning limits, not claims about the subscription's limits.
              limit: { context: options.contextLimit ?? 200_000, output: options.outputLimit ?? 8192 },
              capabilities: {
                reasoning,
                toolcall: true,
                attachment: supportsImage,
                input: { text: true, image: supportsImage },
                output: { text: true },
              },
              ...(efforts.length ? { variants } : {}),
              ...(supportsWebSearch ? { searchTool: true } : {}),
            }];
          }));
        },
      },
    };
  },
};
