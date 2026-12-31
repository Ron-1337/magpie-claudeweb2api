import plugin from '../../src/index.mjs';

let hooks, loader, auth, options;
process.on('message', async ({ id, action, value }) => {
  if (action === 'exit') process.exit(0);
  try {
    let result;
    if (action === 'load') {
      options = value;
      hooks = await plugin.server({}, options);
      loader = await hooks.auth.loader(async () => auth);
      result = Object.keys(hooks);
    } else if (action === 'headers') {
      const output = { headers: {} };
      await hooks['chat.headers'](value, output);
      result = output;
    } else if (action === 'fetch') {
      auth = value.auth;
      options.proxy = value.proxy;
      const response = await loader.fetch(value.url, value.init);
      result = { status: response.status, headers: [...response.headers], body: await response.text() };
    } else if (action === 'models') {
      auth = value.auth;
      options.proxy = value.proxy;
      try {
        const models = await hooks.provider.models({ models: {} }, { auth, refresh: value.refresh });
        result = { ok: true, models: Object.keys(models) };
      } catch (error) {
        result = { ok: false, status: error.status, signIn: error.signIn, message: error.message };
      }
    } else if (action === 'usage') {
      auth = value.auth;
      options.proxy = value.proxy;
      result = await hooks.auth.usage(async () => auth, {});
    } else if (action === 'methods') {
      result = hooks.auth.methods.map(m => ({
        type: m.type,
        label: m.label,
        hasAuthorize: typeof m.authorize === 'function',
        prompts: (m.prompts ?? []).map(p => ({ type: p.type, key: p.key, message: p.message })),
      }));
    } else if (action === 'authorize') {
      options.proxy = value.proxy;
      result = await hooks.auth.methods[value.index ?? 0].authorize(value.inputs ?? {}, {});
    } else throw new Error(`Unknown test action: ${action}`);
    process.send({ id, result });
  } catch (error) {
    process.send({ id, error: error.message });
  }
});
