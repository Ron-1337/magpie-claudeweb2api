import plugin from '../../src/index.mjs';

let hooks, loader, auth, options;
let hostProxy = '';
const logs = [];
process.on('message', async ({ id, action, value }) => {
  if (action === 'exit') process.exit(0);
  try {
    let result;
    if (action === 'load') {
      const { useMagpieHost, ...pluginOptions } = value ?? {};
      options = pluginOptions;
      const input = useMagpieHost ? {
        client: {
          app: {
            log: async opts => {
              const body = opts?.body ?? opts ?? {};
              logs.push({ service: body.service, level: body.level, message: body.message });
              return { data: true };
            },
          },
        },
        magpie: {
          proxy: async () => hostProxy,
        },
      } : {};
      hooks = await plugin.server(input, options);
      loader = await hooks.auth.loader(async () => auth);
      result = Object.keys(hooks);
    } else if (action === 'setHostProxy') {
      hostProxy = value?.proxy ?? '';
      result = { ok: true };
    } else if (action === 'logs') {
      result = logs.splice(0);
    } else if (action === 'headers') {
      const output = { headers: {} };
      await hooks['chat.headers'](value, output);
      result = output;
    } else if (action === 'fetch') {
      auth = value.auth;
      if ('proxy' in value) options.proxy = value.proxy;
      const response = await loader.fetch(value.url, value.init);
      result = { status: response.status, headers: [...response.headers], body: await response.text() };
    } else if (action === 'models') {
      auth = value.auth;
      if ('proxy' in value) options.proxy = value.proxy;
      try {
        const models = await hooks.provider.models({ models: {} }, { auth, refresh: value.refresh });
        result = { ok: true, models: Object.keys(models), details: models };
      } catch (error) {
        result = { ok: false, status: error.status, signIn: error.signIn, message: error.message };
      }
    } else if (action === 'usage') {
      auth = value.auth;
      if ('proxy' in value) options.proxy = value.proxy;
      result = await hooks.auth.usage(async () => auth, {});
    } else if (action === 'methods') {
      result = hooks.auth.methods.map(m => ({
        type: m.type,
        label: m.label,
        hasAuthorize: typeof m.authorize === 'function',
        prompts: (m.prompts ?? []).map(p => ({ type: p.type, key: p.key, message: p.message })),
      }));
    } else if (action === 'authorize') {
      if ('proxy' in value) options.proxy = value.proxy;
      result = await hooks.auth.methods[value.index ?? 0].authorize(value.inputs ?? {}, {});
    } else throw new Error(`Unknown test action: ${action}`);
    process.send({ id, result });
  } catch (error) {
    process.send({ id, error: error.message });
  }
});
