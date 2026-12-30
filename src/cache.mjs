import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, rename, writeFile, chmod } from 'node:fs/promises';

const CACHE_APP_NAME = 'magpie-claudeweb2api';
const MAX_ACCOUNTS = 256;
const MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

export function defaultCacheDir() {
  if (process.platform === 'win32') {
    const base = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
    return join(base, CACHE_APP_NAME);
  }
  if (process.platform === 'darwin') {
    return join(homedir(), 'Library', 'Caches', CACHE_APP_NAME);
  }
  const base = process.env.XDG_CACHE_HOME || join(homedir(), '.cache');
  return join(base, CACHE_APP_NAME);
}

export function parseResetMs(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value < 1e11 ? value * 1000 : value;
  if (typeof value === 'string' && value.trim()) {
    const ms = Date.parse(value);
    if (Number.isFinite(ms)) return ms;
  }
  return null;
}

export function parseMessageLimit(limit) {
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
}

// Stores only sanitized metadata keyed by sha256(sessionKey): plan/tier and 5h/7d quota snapshots.
// Never persists cookies, sessionKeys, emails, org UUIDs, or conversation content.
export class UsageCacheStore {
  #file;
  #persist;
  #loaded = false;
  #entries = new Map();
  #saveTimer = null;
  #saving = Promise.resolve();

  constructor({ cacheDir, persist = true } = {}) {
    this.#persist = persist !== false;
    this.#file = this.#persist ? join(cacheDir ?? defaultCacheDir(), 'usage-cache.json') : null;
  }

  #ensureLoaded() {
    if (this.#loaded) return;
    this.#loaded = true;
    if (!this.#persist || !this.#file) return;
    try {
      const raw = JSON.parse(readFileSync(this.#file, 'utf8'));
      if (!raw || raw.version !== 1 || !raw.accounts || typeof raw.accounts !== 'object') return;
      const now = Date.now();
      for (const [owner, entry] of Object.entries(raw.accounts)) {
        if (!/^[a-f0-9]{64}$/.test(owner) || !entry || typeof entry !== 'object') continue;
        const updatedAt = typeof entry.updatedAt === 'number' && Number.isFinite(entry.updatedAt) ? entry.updatedAt : 0;
        if (now - updatedAt > MAX_AGE_MS) continue;
        const windows = {};
        if (entry.windows && typeof entry.windows === 'object') {
          for (const key of ['5h', '7d']) {
            const w = entry.windows[key];
            if (!w || typeof w !== 'object') continue;
            windows[key] = {
              status: typeof w.status === 'string' ? w.status : '',
              used: typeof w.used === 'number' && Number.isFinite(w.used) ? w.used : null,
              resetsAt: typeof w.resetsAt === 'number' && Number.isFinite(w.resetsAt) ? w.resetsAt : null,
            };
          }
        }
        this.#entries.set(owner, {
          plan: typeof entry.plan === 'string' ? entry.plan : '',
          tier: typeof entry.tier === 'string' ? entry.tier : '',
          windows,
          updatedAt,
        });
      }
      this.#trim();
    } catch {
      // Missing or unreadable cache is non-fatal; start cleanly in memory.
    }
  }

  #trim() {
    const now = Date.now();
    for (const [owner, entry] of this.#entries) {
      if (now - entry.updatedAt > MAX_AGE_MS) this.#entries.delete(owner);
    }
    while (this.#entries.size > MAX_ACCOUNTS) {
      const oldest = this.#entries.keys().next().value;
      this.#entries.delete(oldest);
    }
  }

  #touch(owner) {
    this.#ensureLoaded();
    const existing = this.#entries.get(owner) ?? { plan: '', tier: '', windows: {}, updatedAt: 0 };
    if (this.#entries.has(owner)) this.#entries.delete(owner);
    existing.updatedAt = Date.now();
    this.#entries.set(owner, existing);
    this.#trim();
    return existing;
  }

  #scheduleSave() {
    if (!this.#persist || !this.#file) return;
    if (this.#saveTimer) clearTimeout(this.#saveTimer);
    this.#saveTimer = setTimeout(() => {
      this.#saveTimer = null;
      void this.#writeNow();
    }, 500);
    this.#saveTimer.unref?.();
  }

  async #writeNow() {
    if (!this.#persist || !this.#file) return;
    const payload = JSON.stringify({
      version: 1,
      accounts: Object.fromEntries(this.#entries),
    }, null, 2) + '\n';
    const file = this.#file;
    this.#saving = this.#saving.catch(() => {}).then(async () => {
      try {
        await mkdir(dirname(file), { recursive: true });
        const tmp = `${file}.tmp-${randomUUID()}`;
        await writeFile(tmp, payload, { encoding: 'utf8', mode: 0o600 });
        if (process.platform !== 'win32') await chmod(tmp, 0o600).catch(() => {});
        await rename(tmp, file);
      } catch {
        // Cache persistence is best-effort and must never fail API traffic.
      }
    });
    return this.#saving;
  }

  recordPlan(owner, plan, tier) {
    if (!owner) return;
    const entry = this.#touch(owner);
    if (typeof plan === 'string' && plan) entry.plan = plan;
    if (typeof tier === 'string' && tier) entry.tier = tier;
    this.#scheduleSave();
  }

  recordQuota(owner, limit) {
    if (!owner) return;
    const parsed = parseMessageLimit(limit);
    if (!parsed) return;
    const entry = this.#touch(owner);
    entry.windows = { ...entry.windows, ...parsed.windows };
    this.#scheduleSave();
  }

  getPlan(owner) {
    this.#ensureLoaded();
    return this.#entries.get(owner)?.plan || 'Claude Web';
  }

  buildQuotaWindows(owner, now = Date.now()) {
    this.#ensureLoaded();
    const entry = this.#entries.get(owner);
    if (!entry?.windows) return [];
    const out = [];
    for (const [key, name, span] of [['5h', '5h', 5 * 3600], ['7d', '7d', 7 * 86400]]) {
      const win = entry.windows[key];
      if (!win) continue;
      if (win.resetsAt !== null && now >= win.resetsAt) {
        out.push({ name, used: 0, span, display: '0% (reset)' });
        continue;
      }
      const item = { name, span };
      if (win.used !== null) item.used = win.used;
      if (win.resetsAt !== null) item.resetsAt = win.resetsAt;
      out.push(item);
    }
    return out;
  }

  async flush() {
    if (this.#saveTimer) {
      clearTimeout(this.#saveTimer);
      this.#saveTimer = null;
    }
    await this.#writeNow();
  }
}
