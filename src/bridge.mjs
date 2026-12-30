import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { access, chmod, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, basename, join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { defaultCacheDir } from './cache.mjs';

export class BackendError extends Error {
  constructor(message, status = 502, retryAfter) {
    super(message);
    this.status = status;
    this.retryAfter = retryAfter;
    if (status === 401) this.signIn = 'expired';
  }
}

const MAX_QUEUE = 8 * 1024 * 1024;
const MAX_LINE = 4 * 1024 * 1024;
const MAX_COMMAND = 16 * 1024 * 1024 - 1;
const SHA256_RE = /^[a-f0-9]{64}$/i;

function loadPackageMeta() {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    const version = typeof pkg.version === 'string' && pkg.version.trim() ? pkg.version.trim() : '0.0.0';
    let repo = 'Ron-1337/magpie-claudeweb2api';
    const rawUrl = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url;
    if (typeof rawUrl === 'string') {
      const match = rawUrl.match(/github\.com[/:]([^/]+\/[^/.#?]+?)(?:\.git)?$/i);
      if (match) repo = match[1];
    }
    return { version, repo };
  } catch {
    return { version: '0.0.0', repo: 'Ron-1337/magpie-claudeweb2api' };
  }
}

const PKG_META = loadPackageMeta();

export function platformBinaryName(platform = process.platform, arch = process.arch) {
  const suffix = platform === 'win32' ? '.exe' : '';
  return `claudeweb-${platform}-${arch}${suffix}`;
}

export function releaseAssetUrl({ repo = PKG_META.repo, version = PKG_META.version, releaseBaseUrl, releaseMirror, asset }) {
  const base = releaseBaseUrl
    ? releaseBaseUrl.replace(/\/+$/, '')
    : `https://github.com/${repo}/releases/download/v${version}`;
  const raw = `${base}/${asset}`;
  if (!releaseMirror) return raw;
  const mirror = releaseMirror.trim();
  if (!mirror) return raw;
  if (mirror.includes('{url}')) return mirror.replaceAll('{url}', raw);
  return mirror.endsWith('/') ? `${mirror}${raw}` : `${mirror}/${raw}`;
}

async function fileExecutable(path) {
  try {
    await access(path, process.platform === 'win32' ? constants.F_OK : constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function sha256File(path) {
  return createHash('sha256').update(await readFile(path)).digest('hex');
}

async function verifyAgainstChecksums(binaryPath, checksumsPath) {
  try {
    const hashes = JSON.parse(await readFile(checksumsPath, 'utf8'));
    const expected = hashes?.[basename(binaryPath)];
    if (typeof expected !== 'string' || !SHA256_RE.test(expected)) return false;
    return (await sha256File(binaryPath)).toLowerCase() === expected.toLowerCase();
  } catch {
    return false;
  }
}

async function fetchBuffer(fetchImpl, url, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`Timed out downloading ${url}`)), timeoutMs);
  try {
    const res = await fetchImpl(url, { redirect: 'follow', signal: controller.signal });
    if (!res.ok) throw new BackendError(`Failed to download backend asset (HTTP ${res.status})`, 503);
    return Buffer.from(await res.arrayBuffer());
  } catch (error) {
    if (error instanceof BackendError) throw error;
    throw new BackendError(`Could not download backend asset: ${error?.message ?? 'network error'}`, 503);
  } finally {
    clearTimeout(timer);
  }
}

class Inbox {
  queue = [];
  bytes = 0;
  waiter = null;
  ended = false;
  error = null;
  push(value) {
    if (this.ended) return;
    const size = Buffer.byteLength(JSON.stringify(value));
    if (this.bytes + size > MAX_QUEUE) throw new BackendError('Backend stream consumer is too slow');
    if (this.waiter) { const resolve = this.waiter; this.waiter = null; resolve({ value, done: false }); }
    else { this.queue.push({ value, size }); this.bytes += size; }
  }
  end(error) {
    if (this.ended) return;
    this.ended = true;
    this.error = error;
    if (error) { this.queue.length = 0; this.bytes = 0; }
    if (this.waiter) { const resolve = this.waiter; this.waiter = null; resolve(null); }
  }
  async next() {
    if (this.queue.length) { const { value, size } = this.queue.shift(); this.bytes -= size; return { value, done: false }; }
    if (!this.ended) {
      const next = await new Promise(resolve => { this.waiter = resolve; });
      if (next) return next;
    }
    if (this.error) throw this.error;
    return { done: true };
  }
  [Symbol.asyncIterator]() { return this; }
}

export class Bridge {
  #child;
  #starting;
  #downloading;
  #pending = new Map();
  #closed = false;
  #explicitBinary;
  #binary;
  #preferLocal;
  #spawn;
  #stopping;
  #version;
  #repo;
  #releaseBaseUrl;
  #releaseMirror;
  #cacheDir;
  #fetch;

  constructor({
    binary,
    spawnProcess = spawn,
    version = PKG_META.version,
    repo = PKG_META.repo,
    releaseBaseUrl,
    releaseMirror,
    cacheDir,
    preferLocal,
    fetchImpl = globalThis.fetch,
  } = {}) {
    this.#explicitBinary = binary ?? null;
    this.#binary = binary ?? null;
    this.#preferLocal = preferLocal ?? !releaseBaseUrl;
    this.#spawn = spawnProcess;
    this.#version = version;
    this.#repo = repo;
    this.#releaseBaseUrl = releaseBaseUrl;
    this.#releaseMirror = releaseMirror;
    this.#cacheDir = cacheDir ?? defaultCacheDir();
    this.#fetch = fetchImpl;
  }

  async start() {
    if (this.#closed) throw new BackendError('Plugin backend is stopped');
    if (this.#starting) return this.#starting;
    this.#starting = this.#launch().catch(error => { this.#starting = null; throw error; });
    return this.#starting;
  }

  async #resolveBinary() {
    const name = platformBinaryName();

    // 1. Explicit binary path (used by tests or custom overrides).
    if (this.#explicitBinary) {
      if (!await fileExecutable(this.#explicitBinary)) {
        throw new BackendError(`No packaged backend for ${process.platform}/${process.arch}. Build with npm run build or install a release package.`, 503);
      }
      const siblingChecksums = join(dirname(this.#explicitBinary), 'checksums.json');
      if (await verifyAgainstChecksums(this.#explicitBinary, siblingChecksums)) {
        return this.#explicitBinary;
      }
      throw new BackendError('Packaged backend checksum is missing or invalid. Rebuild or reinstall the release package.', 503);
    }

    // 2. Local development binary under ../bin/ (if built via npm run build).
    if (this.#preferLocal) {
      const localBin = fileURLToPath(new URL(`../bin/${name}`, import.meta.url));
      const localChecksums = fileURLToPath(new URL('../bin/checksums.json', import.meta.url));
      if (await fileExecutable(localBin)) {
        if (await verifyAgainstChecksums(localBin, localChecksums)) {
          return localBin;
        }
        throw new BackendError('Local backend checksum is missing or invalid. Rebuild with npm run build.', 503);
      }
    }

    // 3. Versioned OS cache directory.
    const binRoot = join(this.#cacheDir, 'bin');
    const versionDir = join(binRoot, `v${this.#version}`);
    const cachedBin = join(versionDir, name);
    const cachedChecksums = join(versionDir, 'checksums.json');
    if (await fileExecutable(cachedBin) && await verifyAgainstChecksums(cachedBin, cachedChecksums)) {
      return cachedBin;
    }

    // 4. Download matching single-platform binary + checksums.json from GitHub Release (singleflight).
    if (!this.#downloading) {
      this.#downloading = this.#downloadReleaseBinary(binRoot, versionDir, name, cachedBin, cachedChecksums)
        .finally(() => { this.#downloading = null; });
    }
    return this.#downloading;
  }

  async #downloadReleaseBinary(binRoot, versionDir, name, cachedBin, cachedChecksums) {
    if (typeof this.#fetch !== 'function') {
      throw new BackendError('No fetch implementation available to download backend binary.', 503);
    }
    const checksumsUrl = releaseAssetUrl({
      repo: this.#repo,
      version: this.#version,
      releaseBaseUrl: this.#releaseBaseUrl,
      releaseMirror: this.#releaseMirror,
      asset: 'checksums.json',
    });
    const binaryUrl = releaseAssetUrl({
      repo: this.#repo,
      version: this.#version,
      releaseBaseUrl: this.#releaseBaseUrl,
      releaseMirror: this.#releaseMirror,
      asset: name,
    });

    const checksumsBuf = await fetchBuffer(this.#fetch, checksumsUrl, 30_000);
    let hashes;
    try { hashes = JSON.parse(checksumsBuf.toString('utf8')); }
    catch { throw new BackendError('Release checksums.json is invalid JSON.', 503); }
    const expectedHash = hashes?.[name];
    if (typeof expectedHash !== 'string' || !SHA256_RE.test(expectedHash)) {
      throw new BackendError(`Release checksums.json has no entry for ${name}.`, 503);
    }

    const binaryBuf = await fetchBuffer(this.#fetch, binaryUrl, 120_000);
    const actualHash = createHash('sha256').update(binaryBuf).digest('hex');
    if (actualHash.toLowerCase() !== expectedHash.toLowerCase()) {
      throw new BackendError(`Downloaded backend ${name} failed SHA-256 verification.`, 503);
    }

    if (this.#closed) throw new BackendError('Plugin backend is stopped');

    await mkdir(versionDir, { recursive: true });
    const tmpBin = join(versionDir, `.${name}.tmp-${randomUUID()}`);
    const tmpChecksums = join(versionDir, `.checksums.json.tmp-${randomUUID()}`);
    try {
      await writeFile(tmpBin, binaryBuf, { mode: 0o755 });
      if (process.platform !== 'win32') await chmod(tmpBin, 0o755);
      await rename(tmpBin, cachedBin);
      await writeFile(tmpChecksums, checksumsBuf, { mode: 0o644 });
      await rename(tmpChecksums, cachedChecksums);
    } catch (error) {
      await rm(tmpBin, { force: true }).catch(() => {});
      await rm(tmpChecksums, { force: true }).catch(() => {});
      throw new BackendError(`Could not save downloaded backend binary: ${error?.message ?? 'fs error'}`, 503);
    }

    // Best-effort cleanup of older cached versions.
    void readdir(binRoot).then(entries => Promise.all(
      entries
        .filter(entry => entry !== `v${this.#version}` && entry.startsWith('v'))
        .map(entry => rm(join(binRoot, entry), { recursive: true, force: true }).catch(() => {})),
    )).catch(() => {});

    return cachedBin;
  }

  async #launch() {
    this.#binary = await this.#resolveBinary();
    if (this.#closed) throw new BackendError('Plugin backend is stopped');
    // Credentials travel only through the pipe. Do not inherit CLI secrets or install tools at runtime.
    const env = {};
    for (const name of ['PATH', 'SystemRoot', 'WINDIR', 'SSL_CERT_FILE', 'SSL_CERT_DIR']) {
      if (process.env[name]) env[name] = process.env[name];
    }
    const child = this.#spawn(this.#binary, [], { cwd: dirname(this.#binary), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env });
    this.#child = child;
    // Backend stderr is never forwarded: transport diagnostics could include upstream credentials.
    child.stderr.resume();
    let buffer = '';
    child.stdout.setEncoding('utf8');
    await new Promise((resolve, reject) => {
      let ready = false;
      const timer = setTimeout(() => { child.kill(); reject(new BackendError('Backend startup timed out')); }, 10_000);
      const fail = error => {
        clearTimeout(timer);
        if (!ready) reject(error);
        if (this.#child !== child) return;
        for (const inbox of this.#pending.values()) inbox.end(error);
        this.#pending.clear();
        if (this.#child === child) { this.#child = null; this.#starting = null; }
      };
      child.once('error', () => fail(new BackendError('Could not start plugin backend')));
      child.once('exit', () => fail(new BackendError('Plugin backend exited')));
      child.stdin.on('error', () => { fail(new BackendError('Plugin backend pipe closed')); child.kill(); });
      child.stdout.on('data', chunk => {
        buffer += chunk;
        try {
          let newline;
          while ((newline = buffer.indexOf('\n')) >= 0) {
            if (newline > MAX_LINE) throw new BackendError('Backend frame is too large');
            const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
            if (Buffer.byteLength(line) > MAX_LINE) throw new BackendError('Backend frame is too large');
            const msg = JSON.parse(line);
            if (msg.event === 'ready') {
              if (msg.protocol !== 1) throw new BackendError('Backend protocol mismatch');
              ready = true; clearTimeout(timer); resolve(); continue;
            }
            const inbox = this.#pending.get(msg.id);
            if (!inbox) continue;
            if (msg.error) inbox.end(new BackendError(msg.error.message, msg.error.status, msg.error.retryAfter));
            else if (msg.event === 'done') inbox.end();
            else {
              try { inbox.push(msg); }
              catch (error) {
                // Backpressure belongs to this request; preserve other accounts
                // and the transport's stable browser identities.
                inbox.end(error);
                if (child.stdin.writable) child.stdin.write(JSON.stringify({ id: msg.id, method: 'abort' }) + '\n');
                continue;
              }
              if ('result' in msg) inbox.end();
            }
          }
          if (Buffer.byteLength(buffer) > MAX_LINE) throw new BackendError('Backend frame is too large');
        } catch (error) { fail(error instanceof BackendError ? error : new BackendError('Invalid backend frame')); child.kill(); }
      });
    });
  }

  async open(command, signal) {
    signal?.throwIfAborted();
    await this.start();
    if (this.#closed) throw new BackendError('Plugin backend is stopped');
    signal?.throwIfAborted();
    const id = randomUUID();
    const frame = JSON.stringify({ ...command, id }) + '\n';
    if (Buffer.byteLength(frame) > MAX_COMMAND) throw new BackendError('Backend request is too large', 413);
    if (this.#pending.size >= 64) throw new BackendError('Backend request capacity is busy', 429, '1');
    const inbox = new Inbox();
    this.#pending.set(id, inbox);
    const child = this.#child;
    const abort = () => {
      if (child?.stdin.writable) child.stdin.write(JSON.stringify({ id, method: 'abort' }) + '\n');
      inbox.end(signal?.reason instanceof Error ? signal.reason : new DOMException('Request aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', abort, { once: true });
    const finish = (cancel = false) => {
      if (cancel && !inbox.ended) abort();
      signal?.removeEventListener('abort', abort);
      this.#pending.delete(id);
    };
    try {
      if (!child?.stdin.writable) throw new BackendError('Backend pipe is unavailable');
      await new Promise((resolve, reject) => child.stdin.write(frame, error => error ? reject(new BackendError('Backend write failed')) : resolve()));
    } catch (error) { finish(); throw error; }
    if (signal?.aborted) abort();
    return {
      next: () => inbox.next(),
      return: async () => { finish(true); return { done: true }; },
      close: () => finish(true),
      [Symbol.asyncIterator]() { return this; },
    };
  }

  async call(command, signal) {
    const stream = await this.open(command, signal);
    try { const item = await stream.next(); if (item.done || !('result' in item.value)) throw new BackendError('Backend returned no result'); return item.value.result; }
    finally { stream.close(); }
  }

  dispose() {
    this.#stopping ??= this.#dispose();
    return this.#stopping;
  }

  async #dispose() {
    this.#closed = true;
    for (const inbox of this.#pending.values()) inbox.end(new BackendError('Plugin was removed', 503));
    this.#pending.clear();
    if (this.#starting) await this.#starting.catch(() => {});
    const child = this.#child;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise(resolve => child.once('exit', resolve));
    child.stdin.end();
    const timer = setTimeout(() => child.kill('SIGKILL'), 5_000);
    await exited;
    clearTimeout(timer);
  }
}
