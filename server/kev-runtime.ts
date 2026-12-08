import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { Agent, request, type AgentOptions, type IncomingMessage } from 'node:http';
import { join, resolve } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { KEV_DEFAULT_ENDPOINT, KEV_DEFAULT_MODEL } from '../shared/types.js';
import type { KevConfig, KevRuntime } from './kev.js';
import { childEnvironment } from './providers/process.js';
import { HttpError } from './security.js';

const RELEASE = 'b12977';
const MODEL = 'Kev-0.8B-Q8_0.gguf';
const SERVER = 'llama-server.exe';
const MANIFEST_SHA256 = '1c2d1b97e88188761689ba34eb5f28b784e73981cebd4e1c100802baff8f755c';
const MANIFEST_MAX_BYTES = 16 * 1024;
const MODEL_LIST_MAX_BYTES = 32 * 1024;
const LISTENING = /(?:^|\n)[^\r\n]{0,256}\blistening on http:\/\/127\.0\.0\.1:8009[ \t]*\r?\n/;
const timings = { startup: 30_000, probe: 900, poll: 150, stop: 2_000, retry: 5_000 };

interface Artifact { name: string; size: number; sha256: string }
interface RuntimeOptions {
  platform?: NodeJS.Platform;
  arch?: string;
  manifestSha256?: string;
  readModels?: (signal: AbortSignal) => Promise<IncomingMessage>;
  launch?: (file: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) => ChildProcess;
  timings?: Partial<typeof timings>;
}
type Probe = 'ready' | 'occupied' | 'absent';

function unavailable(message: string) {
  return new HttpError(503, message);
}

function samePath(actual: string, expected: string) {
  return process.platform === 'win32' ? actual.toLowerCase() === expected.toLowerCase() : actual === expected;
}

async function directory(path: string) {
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink() || !samePath(await realpath(path), path)) {
    throw unavailable('KEV requires ordinary local installation directories');
  }
}

async function snapshot(path: string, size?: number) {
  const info = await lstat(path, { bigint: true });
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1n ||
      (size !== undefined && info.size !== BigInt(size)) || !samePath(await realpath(path), path)) {
    throw unavailable('A managed KEV file is linked or has the wrong size');
  }
  return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':');
}

function sha256(bytes: Uint8Array) {
  return createHash('sha256').update(bytes).digest('hex');
}

function manifest(bytes: Buffer, expectedHash: string): { files: Artifact[]; model: Artifact } {
  if (sha256(bytes) !== expectedHash) throw unavailable('The managed KEV release manifest does not match its pin');
  const data = JSON.parse(bytes.toString('utf8')) as Record<string, unknown>;
  const validHash = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
  const validSize = (value: unknown, max: number): value is number =>
    typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= max;
  if (data.version !== 1 || data.runtimeRelease !== RELEASE || data.modelFile !== MODEL ||
      !validSize(data.modelSize, 1024 ** 3) || !validHash(data.modelSha256) ||
      !Array.isArray(data.files) || data.files.length < 1 || data.files.length > 40) {
    throw unavailable('The managed KEV release manifest is invalid');
  }
  const names = new Set<string>();
  const files = data.files.map((entry: unknown): Artifact => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw unavailable('The managed KEV runtime file list is invalid');
    }
    const { name, size, sha256 } = entry as Record<string, unknown>;
    if (typeof name !== 'string' || !(name === SERVER || name === 'LICENSE-LLVM-OpenMP' || /^[a-z0-9-]{1,64}\.dll$/.test(name)) ||
        names.has(name) || !validSize(size, 32 * 1024 ** 2) || !validHash(sha256)) {
      throw unavailable('The managed KEV runtime file list is invalid');
    }
    names.add(name);
    return { name, size, sha256 };
  });
  if (!names.has(SERVER)) throw unavailable('The managed KEV server is missing from the manifest');
  return { files, model: { name: MODEL, size: data.modelSize, sha256: data.modelSha256 } };
}

async function hashFile(path: string, signal: AbortSignal) {
  const digest = createHash('sha256');
  for await (const bytes of createReadStream(path, { signal })) digest.update(bytes);
  return digest.digest('hex');
}

async function readManifest(path: string) {
  const file = await open(path, 'r');
  try {
    const buffer = Buffer.alloc(MANIFEST_MAX_BYTES + 1);
    const result = await file.read(buffer, 0, buffer.length, 0);
    if (result.bytesRead > MANIFEST_MAX_BYTES) throw unavailable('The managed KEV release manifest exceeds its size limit');
    return buffer.subarray(0, result.bytesRead);
  } finally {
    await file.close();
  }
}

async function readModelList(response: IncomingMessage): Promise<unknown> {
  if (response.statusCode !== 200) {
    response.destroy();
    return undefined;
  }
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of response) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += bytes.length;
      if (size > MODEL_LIST_MAX_BYTES) return undefined;
      chunks.push(bytes);
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } finally {
    response.destroy();
  }
}

function advertisesKev(data: unknown): boolean {
  if (!data || typeof data !== 'object') return false;
  const list = data as { data?: unknown; models?: unknown };
  const exact = (entry: unknown, key: string) => {
    if (!entry || typeof entry !== 'object') return false;
    const item = entry as Record<string, unknown>;
    return item[key] === KEV_DEFAULT_MODEL &&
      (!Array.isArray(item.capabilities) || item.capabilities.includes('decisions'));
  };
  return Array.isArray(list.data) && list.data.some(entry => exact(entry, 'id')) ||
    Array.isArray(list.models) && list.models.some(entry => exact(entry, 'name'));
}

async function waitFor<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  let cancel!: () => void;
  const abort = new Promise<never>((_resolve, reject) => {
    cancel = () => reject(signal.reason);
    signal.addEventListener('abort', cancel, { once: true });
  });
  try {
    return await Promise.race([operation, abort]);
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

class RuntimeChild {
  readonly finished: Promise<void>;
  listening = false;
  ready = false;
  closed = false;
  failed = false;

  constructor(readonly child: ChildProcess) {
    this.finished = new Promise(resolveClose => {
      child.once('close', () => {
        this.closed = true;
        resolveClose();
      });
    });
    child.on('error', () => { this.failed = true; });
    // Pinned b12977 announces the successful listener from the owned process. Discard all
    // other output, keeping only enough text to recognize a line split between chunks.
    for (const stream of [child.stdout, child.stderr]) {
      let tail = '';
      stream?.on('error', () => { this.failed = true; });
      stream?.on('data', (chunk: Buffer) => {
        if (!this.listening) {
          const text = tail + chunk.toString('utf8');
          this.listening = LISTENING.test(text);
          tail = this.listening ? '' : text.slice(-512);
        }
      });
    }
  }

  alive() {
    return !this.closed && !this.failed && this.child.pid !== undefined &&
      this.child.exitCode === null && this.child.signalCode === null;
  }

  async stop(timeout: number) {
    this.ready = false;
    for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
      if (this.closed) return;
      // The retained child handle cannot terminate an unrelated process that reused its PID.
      if (this.child.pid !== undefined && this.child.exitCode === null && this.child.signalCode === null) {
        try { this.child.kill(signal); } catch { /* Wait for the actual close event. */ }
      }
      try {
        await waitFor(this.finished, AbortSignal.timeout(timeout));
        return;
      } catch {
        // An unconfirmed child remains owned so the application can retry shutdown.
      }
    }
    throw unavailable('Managed KEV shutdown could not be confirmed');
  }
}

export class ManagedKevRuntime implements KevRuntime {
  private readonly shutdown = new AbortController();
  private readonly clock: typeof timings;
  private readonly kevDir: string;
  private readonly runtimeParent: string;
  private readonly runtimeDir: string;
  private readonly modelDir: string;
  private readonly scriptsDir: string;
  private readonly modelPath: string;
  private readonly agent = new Agent({ keepAlive: false, maxSockets: 1, proxyEnv: {} } as AgentOptions);
  private operation?: Promise<void>;
  private closing?: Promise<void>;
  private child?: RuntimeChild;
  private verifiedMetadata?: string;
  private retryAfter = 0;

  constructor(private readonly dataDir: string, private readonly installDirectory: string, private readonly options: RuntimeOptions = {}) {
    this.clock = { ...timings, ...options.timings };
    this.kevDir = resolve(dataDir, 'kev');
    this.runtimeParent = join(this.kevDir, 'runtime');
    this.runtimeDir = join(this.runtimeParent, RELEASE);
    this.modelDir = join(this.kevDir, 'models');
    this.scriptsDir = resolve(installDirectory, 'scripts');
    this.modelPath = join(this.modelDir, MODEL);
  }

  async ensureReady(config: KevConfig, signal: AbortSignal) {
    signal.throwIfAborted();
    if (config.endpoint !== KEV_DEFAULT_ENDPOINT || config.model !== KEV_DEFAULT_MODEL) return;
    this.shutdown.signal.throwIfAborted();
    if (!this.operation) {
      const operation = this.startOrProbe();
      this.operation = operation;
      const settled = () => { if (this.operation === operation) this.operation = undefined; };
      void operation.then(settled, settled);
    }
    // The caller's short decision budget can expire during the first cold start. The single
    // owned startup attempt has its own deadline and remains cancellable by Relay shutdown.
    await waitFor(this.operation, signal);
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.shutdown.abort(unavailable('Managed KEV is closing'));
    const closing = this.closeOwned();
    this.closing = closing;
    const settled = () => { if (this.closing === closing) this.closing = undefined; };
    void closing.then(settled, settled);
    return closing;
  }

  private async closeOwned() {
    this.agent.destroy();
    await this.operation?.catch(() => {});
    if (this.child) await this.stop(this.child);
  }

  private async stop(child: RuntimeChild) {
    await child.stop(this.clock.stop);
    if (this.child === child) this.child = undefined;
  }

  private async probe(signal: AbortSignal): Promise<Probe> {
    signal.throwIfAborted();
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(this.clock.probe)]);
    try {
      const response = await (this.options.readModels?.(deadline) ?? new Promise<IncomingMessage>((resolveModelList, reject) => {
        request({ host: '127.0.0.1', port: 8009, path: '/v1/models', method: 'GET',
          agent: this.agent, signal: deadline }, resolveModelList).once('error', reject).end();
      }));
      return advertisesKev(await readModelList(response)) ? 'ready' : 'occupied';
    } catch (error) {
      signal.throwIfAborted();
      return !deadline.aborted && (error as NodeJS.ErrnoException | undefined)?.code === 'ECONNREFUSED' ? 'absent' : 'occupied';
    }
  }

  private async verifyInstallation(signal: AbortSignal) {
    try {
      for (const path of [resolve(this.installDirectory), this.scriptsDir, resolve(this.dataDir), this.kevDir,
        this.runtimeParent, this.runtimeDir, this.modelDir]) await directory(path);
      const manifestPath = join(this.scriptsDir, 'kev-runtime-release.json');
      const manifestMetadata = await snapshot(manifestPath);
      const { files, model } = manifest(await readManifest(manifestPath), this.options.manifestSha256 ?? MANIFEST_SHA256);
      const names = new Set(files.map(file => file.name));
      const verifyEntries = async () => {
        const entries = await readdir(this.runtimeDir);
        if (entries.length !== names.size || entries.some(name => !names.has(name))) {
          throw unavailable('The managed KEV runtime contains missing or unexpected files');
        }
      };
      await verifyEntries();
      const installed = [
        ...files.map(file => ({ ...file, path: join(this.runtimeDir, file.name) })),
        { ...model, path: this.modelPath },
      ];
      const proofs = await Promise.all(installed.map(file => snapshot(file.path, file.size)));
      const fingerprint = JSON.stringify([manifestMetadata, ...proofs]);
      if (fingerprint === this.verifiedMetadata) return;
      this.verifiedMetadata = undefined;
      for (const [index, file] of installed.entries()) {
        signal.throwIfAborted();
        if (await hashFile(file.path, signal) !== file.sha256 || await snapshot(file.path, file.size) !== proofs[index]) {
          throw unavailable('An installed KEV file does not match its release pin');
        }
      }
      await verifyEntries();
      const currentProofs = await Promise.all(installed.map(file => snapshot(file.path, file.size)));
      if (JSON.stringify([await snapshot(manifestPath), ...currentProofs]) !== fingerprint) {
        throw unavailable('The managed KEV installation changed during verification');
      }
      this.verifiedMetadata = fingerprint;
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof HttpError) throw error;
      throw unavailable('The managed KEV installation is missing or unreadable. Run scripts/setup-kev.ps1.');
    }
  }

  private async startOrProbe() {
    const signal = AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(this.clock.startup)]);
    if (this.child) {
      if (this.child.closed) {
        this.child = undefined;
        this.retryAfter = Date.now() + this.clock.retry;
      } else if (this.child.ready && this.child.alive()) {
        await this.verifyInstallation(signal);
        if (await this.probe(signal) === 'ready' && this.child.alive()) return;
        throw unavailable('The managed KEV process has not confirmed readiness');
      } else {
        throw unavailable('A previous managed KEV process has not confirmed shutdown');
      }
    }
    const existing = await this.probe(signal);
    if (existing !== 'absent') throw unavailable('The managed KEV port is occupied by a listener Relay does not own');
    if ((this.options.platform ?? process.platform) !== 'win32' || (this.options.arch ?? process.arch) !== 'x64') {
      throw unavailable('Managed KEV is available on Windows x64; configure an existing loopback KEV service here');
    }
    if (Date.now() < this.retryAfter) throw unavailable('Managed KEV startup is cooling down after a failed attempt');
    await this.verifyInstallation(signal);
    const currentListener = await this.probe(signal);
    if (currentListener !== 'absent') throw unavailable('The KEV port became occupied before startup');
    await this.verifyInstallation(signal);
    signal.throwIfAborted();

    const args = ['--model', this.modelPath, '--host', '127.0.0.1', '--port', '8009', '--alias', KEV_DEFAULT_MODEL,
      '-ngl', '0', '-c', '8192', '-np', '1', '--no-webui', '--no-slots', '--no-agent', '--cors-origins', 'localhost'];
    const executable = join(this.runtimeDir, SERVER);
    const env = childEnvironment();
    const windows = env.SystemRoot ?? env.SYSTEMROOT ?? env.WINDIR ?? 'C:\\Windows';
    // The app and system locations are sufficient for the verified runtime's dependencies.
    for (const key of Object.keys(env)) if (key.toLowerCase() === 'path') delete env[key];
    env.Path = [this.runtimeDir, join(windows, 'System32'), windows].join(';');
    const launch = this.options.launch ?? ((file, values, cwd, childEnv) =>
      spawn(file, values, { cwd, env: childEnv, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }));
    let child: RuntimeChild | undefined;
    try {
      child = new RuntimeChild(launch(executable, args, this.runtimeDir, env));
      this.child = child;
      for (;;) {
        signal.throwIfAborted();
        if (!child.alive()) throw unavailable('Managed KEV exited during startup');
        if (child.listening && await this.probe(signal) === 'ready' && this.child === child && child.alive()) {
          child.ready = true;
          return;
        }
        await pause(this.clock.poll, undefined, { signal });
      }
    } catch {
      this.retryAfter = Date.now() + this.clock.retry;
      if (child) await this.stop(child);
      this.shutdown.signal.throwIfAborted();
      throw unavailable('Managed KEV did not become ready');
    }
  }
}
